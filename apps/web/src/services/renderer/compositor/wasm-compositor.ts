import {
	getCompositorCanvas,
	getLastFrameProfile,
	initCompositor,
	releaseTexture,
	renderFrame,
	resizeCompositor,
	uploadTexture,
} from "opencut-wasm";
import {
	incrementCounter,
	isRenderPerfEnabled,
	recordWasmFrameProfile,
} from "@/diagnostics/render-perf";
import { isCanvasUploadable, markCanvasUploadable } from "../canvas-uploadable";
import type {
	ExternalTextureDescriptor,
	FrameDescriptor,
	RenderedTextureDescriptor,
	TextureUploadDescriptor,
} from "./types";

/**
 * One slot in the derived-texture cache. The OffscreenCanvas is persistent —
 * we reuse and redraw into it across frames, which is the change that takes
 * the WebGL upload path off the per-frame critical path for static content.
 */
type TextureOwnership = { owner: string; interactive: boolean };

type RenderedCacheEntry = TextureOwnership & {
	kind: "rendered";
	canvas: OffscreenCanvas;
	contentHash: string;
	width: number;
	height: number;
};

type ExternalCacheEntry = TextureOwnership & {
	kind: "external";
	source: CanvasImageSource;
	width: number;
	height: number;
	uploadWidth: number;
	uploadHeight: number;
	contentHash?: string;
};

/** Long-edge cap for an external upload, after aspect-preserving downscale. */
function resolveUploadSize(texture: ExternalTextureDescriptor): {
	width: number;
	height: number;
} {
	const { width, height, maxUploadSize } = texture;
	if (!maxUploadSize) return { width, height };

	const longEdge = Math.max(width, height);
	if (longEdge <= maxUploadSize) return { width, height };

	const scale = maxUploadSize / longEdge;
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

class WasmCompositor {
	private canvas: HTMLCanvasElement | null = null;
	private initializedSize: { width: number; height: number } | null = null;
	private cache = new Map<string, RenderedCacheEntry | ExternalCacheEntry>();
	private downscaleScratch = new Map<string, OffscreenCanvas>();

	ensureInitialized({ width, height }: { width: number; height: number }) {
		if (!this.canvas) {
			initCompositor(width, height);
			this.canvas = getCompositorCanvas();
			this.initializedSize = { width, height };
			return;
		}

		if (
			!this.initializedSize ||
			this.initializedSize.width !== width ||
			this.initializedSize.height !== height
		) {
			resizeCompositor(width, height);
			this.initializedSize = { width, height };
		}
	}

	getWorkingCanvas(): HTMLCanvasElement {
		if (!this.canvas) {
			throw new Error("Compositor is not initialized");
		}
		return this.canvas;
	}

	/**
	 * Upload `textures` for `owner` (texture ids are already namespaced by the
	 * owner). Evicts the owner's textures missing from the list, plus textures
	 * of *other* owners of the same class: there is one live preview, and
	 * background renders replace each other. Textures of the other class are
	 * kept, so an export frame does not evict the preview's textures (and vice
	 * versa) when the two interleave.
	 */
	syncTextures({
		owner,
		interactive,
		textures,
	}: {
		owner: string;
		interactive: boolean;
		textures: TextureUploadDescriptor[];
	}) {
		const nextIds = new Set(textures.map((texture) => texture.id));
		for (const [previousId, entry] of this.cache) {
			const evict =
				entry.owner === owner
					? !nextIds.has(previousId)
					: entry.interactive === interactive;
			if (evict) this.release(previousId);
		}

		for (const texture of textures) {
			if (texture.kind === "external") {
				this.syncExternalTexture({ texture, owner, interactive });
			} else {
				this.syncRenderedTexture({ texture, owner, interactive });
			}
		}
	}

	releaseOwner({ owner }: { owner: string }) {
		for (const [id, entry] of this.cache) {
			if (entry.owner === owner) this.release(id);
		}
	}

	private release(id: string) {
		releaseTexture(id);
		this.cache.delete(id);
		this.downscaleScratch.delete(id);
	}

	render(frame: FrameDescriptor) {
		renderFrame(frame);
		if (isRenderPerfEnabled()) {
			recordWasmFrameProfile(
				getLastFrameProfile() as Array<{ name: string; durationMs: number }>,
			);
		}
	}

	private syncExternalTexture({
		texture,
		owner,
		interactive,
	}: {
		texture: ExternalTextureDescriptor;
	} & TextureOwnership) {
		const previous = this.cache.get(texture.id);
		const uploadSize = resolveUploadSize(texture);
		if (
			previous?.kind === "external" &&
			previous.source === texture.source &&
			previous.contentHash === texture.contentHash &&
			previous.width === texture.width &&
			previous.height === texture.height &&
			previous.uploadWidth === uploadSize.width &&
			previous.uploadHeight === uploadSize.height
		) {
			incrementCounter({ name: "textureCacheHit" });
			return;
		}

		incrementCounter({ name: "textureUpload" });
		incrementCounter({
			name: "textureUploadPixels",
			by: uploadSize.width * uploadSize.height,
		});
		// Downscaled uploads redraw into a per-texture scratch canvas. It may only
		// be reused (and inherit the "uploadable" mark, skipping the GPU-syncing
		// taint probe) when the source itself is a known origin-clean canvas —
		// otherwise a later cross-origin draw into the reused canvas would slip
		// past the probe and panic wgpu.
		// Pooled decoder frames arrive as HTMLCanvasElement on the main thread,
		// so they always need a copy; probing each pool canvas once (cached)
		// replaces a fresh canvas + GPU-syncing probe on every video frame.
		const sourceIsCleanCanvas =
			(texture.source instanceof OffscreenCanvas ||
				(typeof HTMLCanvasElement !== "undefined" &&
					texture.source instanceof HTMLCanvasElement)) &&
			isCanvasUploadable(texture.source);
		const needsCopy =
			!(texture.source instanceof OffscreenCanvas) ||
			uploadSize.width !== texture.width ||
			uploadSize.height !== texture.height;
		const scratch =
			needsCopy && sourceIsCleanCanvas
				? this.downscaleScratch.get(texture.id)
				: undefined;
		const source = ensureOffscreenCanvas({
			source: texture.source,
			width: uploadSize.width,
			height: uploadSize.height,
			sourceWidth: texture.width,
			sourceHeight: texture.height,
			scratch,
			label: `texture upload ${texture.id}`,
		});
		if (needsCopy && sourceIsCleanCanvas) {
			this.downscaleScratch.set(texture.id, source);
			markCanvasUploadable(source);
		} else {
			this.downscaleScratch.delete(texture.id);
		}
		// A tainted canvas makes wgpu's upload panic, which leaves the wasm
		// compositor permanently unusable, so drop the upload instead. The
		// texture is left out of the cache so a later frame can retry.
		if (!isCanvasUploadable(source)) {
			console.warn(
				`[compositor] Texture ${texture.id} is backed by a tainted canvas (cross-origin content); skipping upload.`,
			);
			return;
		}
		uploadTexture({
			id: texture.id,
			source,
			width: uploadSize.width,
			height: uploadSize.height,
		});
		this.cache.set(texture.id, {
			owner,
			interactive,
			kind: "external",
			source: texture.source,
			width: texture.width,
			height: texture.height,
			uploadWidth: uploadSize.width,
			uploadHeight: uploadSize.height,
			contentHash: texture.contentHash,
		});
	}

	private syncRenderedTexture({
		texture,
		owner,
		interactive,
	}: {
		texture: RenderedTextureDescriptor;
	} & TextureOwnership) {
		const previous = this.cache.get(texture.id);
		if (
			previous?.kind === "rendered" &&
			previous.contentHash === texture.contentHash &&
			previous.width === texture.width &&
			previous.height === texture.height
		) {
			incrementCounter({ name: "textureCacheHit" });
			return;
		}

		const canvas =
			previous?.kind === "rendered" &&
			previous.width === texture.width &&
			previous.height === texture.height
				? previous.canvas
				: createBackingCanvas({
						width: texture.width,
						height: texture.height,
					});

		const ctx = canvas.getContext("2d");
		if (!ctx) {
			throw new Error(`Failed to get 2d context for texture ${texture.id}`);
		}
		ctx.clearRect(0, 0, texture.width, texture.height);
		texture.draw(ctx);

		incrementCounter({ name: "textureUpload" });
		incrementCounter({
			name: "textureUploadPixels",
			by: texture.width * texture.height,
		});
		uploadTexture({
			id: texture.id,
			source: canvas,
			width: texture.width,
			height: texture.height,
		});
		this.cache.set(texture.id, {
			owner,
			interactive,
			kind: "rendered",
			canvas,
			contentHash: texture.contentHash,
			width: texture.width,
			height: texture.height,
		});
	}
}

export const wasmCompositor = new WasmCompositor();

function createBackingCanvas({
	width,
	height,
}: {
	width: number;
	height: number;
}): OffscreenCanvas {
	if (typeof OffscreenCanvas === "undefined") {
		throw new Error("OffscreenCanvas is not supported in this environment");
	}
	return new OffscreenCanvas(width, height);
}

function ensureOffscreenCanvas({
	source,
	width,
	height,
	sourceWidth,
	sourceHeight,
	scratch,
	label,
}: {
	source: CanvasImageSource;
	width: number;
	height: number;
	sourceWidth: number;
	sourceHeight: number;
	/** Reusable canvas for downscaled uploads (avoids a per-frame allocation). */
	scratch?: OffscreenCanvas;
	label: string;
}): OffscreenCanvas {
	const isResized = width !== sourceWidth || height !== sourceHeight;
	if (source instanceof OffscreenCanvas && !isResized) {
		return source;
	}

	if (typeof OffscreenCanvas === "undefined") {
		throw new Error(`OffscreenCanvas is required for ${label}`);
	}

	const canvas =
		scratch && scratch.width === width && scratch.height === height
			? scratch
			: new OffscreenCanvas(width, height);
	const context = canvas.getContext("2d");
	if (!context) {
		throw new Error(`Failed to get 2d context for ${label}`);
	}
	context.clearRect(0, 0, width, height);
	context.drawImage(source, 0, 0, width, height);
	return canvas;
}
