import { drawCssBackground } from "@/gradients";
import { getMaskDefinition } from "@/masks";
import { resolveMaskParamsAtTime } from "@/animation/mask-param-channel";
import { incrementCounter } from "@/diagnostics/render-perf";
import type { AnyBaseNode } from "../nodes/base-node";
import type { CanvasRenderer } from "../canvas-renderer";
import { createCanvasSurface } from "../canvas-utils";
import { BlurBackgroundNode } from "../nodes/blur-background-node";
import { ColorNode } from "../nodes/color-node";
import { EffectLayerNode } from "../nodes/effect-layer-node";
import { GraphicNode } from "../nodes/graphic-node";
import { HtmlNode } from "../nodes/html-node";
import { CodeRenderNode } from "../nodes/code-render-node";
import { ImageNode } from "../nodes/image-node";
import { RootNode } from "../nodes/root-node";
import { StickerNode } from "../nodes/sticker-node";
import { renderTextToContext, TextNode } from "../nodes/text-node";
import { VideoNode } from "../nodes/video-node";
import type {
	ResolvedVisualNodeState,
	ResolvedVisualSourceNodeState,
} from "../nodes/visual-node";
import type {
	FrameDescriptor,
	FrameItemDescriptor,
	LayerMaskDescriptor,
	QuadTransformDescriptor,
	TextureCanvasDrawFn,
	TextureUploadDescriptor,
} from "./types";
import { DEFAULT_GRAPHIC_SOURCE_SIZE } from "@/graphics";
import { getFontRevision } from "@/fonts/google-fonts";
import { renderCode } from "../code-render-runtime";
import { wasmCompositor } from "./wasm-compositor";

type RenderGuard = {
	signal?: AbortSignal;
	shouldRender?: () => boolean;
};

function assertRenderCurrent({ signal, shouldRender }: RenderGuard): void {
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException("Render aborted", "AbortError");
	}
	if (shouldRender && !shouldRender()) {
		throw new DOMException("Render superseded", "AbortError");
	}
}

export async function buildFrameDescriptor({
	node,
	renderer,
	signal,
	shouldRender,
}: {
	node: AnyBaseNode;
	renderer: CanvasRenderer;
} & RenderGuard): Promise<{
	frame: FrameDescriptor;
	textures: TextureUploadDescriptor[];
}> {
	const items: FrameItemDescriptor[] = [];
	const textures = new Map<string, TextureUploadDescriptor>();

	await collectNode({
		node,
		renderer,
		// Texture ids derive from this path; rooting it at the renderer keeps
		// renderers that share the compositor from colliding on ids.
		path: renderer.textureOwner,
		items,
		textures,
		signal,
		shouldRender,
	});

	incrementCounter({ name: "frameItems", by: items.length });
	incrementCounter({ name: "frameTextures", by: textures.size });

	return {
		frame: {
			width: renderer.width,
			height: renderer.height,
			clear: {
				color: [0, 0, 0, 1],
			},
			items,
		},
		textures: [...textures.values()],
	};
}

async function collectNode({
	node,
	renderer,
	path,
	items,
	textures,
	signal,
	shouldRender,
}: {
	node: AnyBaseNode;
	renderer: CanvasRenderer;
	path: string;
	items: FrameItemDescriptor[];
	textures: Map<string, TextureUploadDescriptor>;
} & RenderGuard): Promise<void> {
	if (node instanceof RootNode) {
		for (let index = 0; index < node.children.length; index++) {
			await collectNode({
				node: node.children[index],
				renderer,
				path: `${path}:${index}`,
				items,
				textures,
				signal,
				shouldRender,
			});
		}
		return;
	}

	if (node instanceof CodeRenderNode) {
		await collectCodeRenderNode({
			node,
			renderer,
			path,
			items,
			textures,
			signal,
			shouldRender,
		});
		return;
	}

	if (node instanceof ColorNode) {
		const textureId = `${path}:color`;
		const { width, height } = renderer;
		textures.set(textureId, {
			kind: "rendered",
			id: textureId,
			contentHash: `color:${node.params.color}:${width}x${height}`,
			width,
			height,
			draw: (ctx) => {
				if (/gradient\(/i.test(node.params.color)) {
					drawCssBackground({ ctx, width, height, css: node.params.color });
				} else {
					ctx.fillStyle = node.params.color;
					ctx.fillRect(0, 0, width, height);
				}
			},
		});
		items.push({
			type: "layer",
			textureId,
			transform: fullCanvasTransform(renderer),
			opacity: 1,
			blendMode: "normal",
			effectPassGroups: [],
			mask: null,
		});
		return;
	}

	if (node instanceof EffectLayerNode) {
		if (!node.resolved || node.resolved.passes.length === 0) {
			return;
		}
		items.push({
			type: "sceneEffect",
			effectPassGroups: [node.resolved.passes],
		});
		return;
	}

	if (node instanceof BlurBackgroundNode) {
		if (!node.resolved) {
			return;
		}
		const textureId = `${path}:blur-background`;
		const { width, height } = renderer;
		const { backdropSource, passes } = node.resolved;
		// Backdrop pixels come from a decoded video/image frame whose identity
		// already changes when it changes. Hashing the source reference is
		// enough to let us skip redraws on frozen frames.
		const contentHash = `blur:${identityKey(backdropSource.source)}:${backdropSource.width}x${backdropSource.height}:${width}x${height}`;
		textures.set(textureId, {
			kind: "rendered",
			id: textureId,
			contentHash,
			width,
			height,
			draw: (ctx) => {
				const coverScale = Math.max(
					width / backdropSource.width,
					height / backdropSource.height,
				);
				const scaledWidth = backdropSource.width * coverScale;
				const scaledHeight = backdropSource.height * coverScale;
				const offsetX = (width - scaledWidth) / 2;
				const offsetY = (height - scaledHeight) / 2;
				ctx.drawImage(
					backdropSource.source,
					offsetX,
					offsetY,
					scaledWidth,
					scaledHeight,
				);
			},
		});
		items.push({
			type: "layer",
			textureId,
			transform: fullCanvasTransform(renderer),
			opacity: 1,
			blendMode: "normal",
			effectPassGroups: [passes],
			mask: null,
		});
		return;
	}

	if (
		node instanceof VideoNode ||
		node instanceof ImageNode ||
		node instanceof StickerNode ||
		node instanceof GraphicNode ||
		node instanceof HtmlNode
	) {
		await collectVisualSourceNode({
			node,
			renderer,
			path,
			items,
			textures,
		});
		return;
	}

	if (node instanceof TextNode) {
		collectTextNode({
			node,
			renderer,
			path,
			items,
			textures,
		});
	}
}

async function collectCodeRenderNode({
	node,
	renderer,
	path,
	items,
	textures,
	signal,
	shouldRender,
}: {
	node: CodeRenderNode;
	renderer: CanvasRenderer;
	path: string;
	items: FrameItemDescriptor[];
	textures: Map<string, TextureUploadDescriptor>;
} & RenderGuard) {
	if (!node.resolved) return;
	const { progress, time, duration } = node.resolved;
	const mode = node.params.mode;
	if (mode === "transition" && (progress <= 0 || progress >= 1)) {
		await collectNode({
			node: progress <= 0 ? node.outgoing : node.incoming,
			renderer,
			path,
			items,
			textures,
			signal,
			shouldRender,
		});
		return;
	}
	if (mode === "effect" && (time < 0 || time >= duration)) {
		await collectNode({
			node: node.source,
			renderer,
			path,
			items,
			textures,
			signal,
			shouldRender,
		});
		return;
	}

	try {
		assertRenderCurrent({ signal, shouldRender });
		const snapshots = await Promise.all(
			node.children.map((child, index) =>
				renderNodeSnapshot({
					node: child,
					renderer,
					path: `${path}:input-${index}`,
					signal,
					shouldRender,
				}),
			),
		);
		if (snapshots.some((snapshot) => !snapshot)) {
			throw new Error("Code render requires all input frames");
		}
		const validSnapshots = snapshots.filter(
			(snapshot): snapshot is NodeSnapshot => snapshot !== null,
		);
		const result = await renderCode({
			code: node.params.code,
			width: renderer.width,
			height: renderer.height,
			inputs: validSnapshots.map((snapshot) => snapshot.canvas),
			time,
			duration,
			progress,
			params: node.params.codeParams,
		});
		const textureId = `${path}:code`;
		textures.set(textureId, {
			kind: "external",
			id: textureId,
			source: result.canvas,
			width: renderer.width,
			height: renderer.height,
			contentHash: result.contentHash,
		});

		if (mode === "generator" && node.resolved.visual) {
			const transform = computeVisualTransform({
				renderer,
				resolved: node.resolved.visual,
				sourceWidth: renderer.width,
				sourceHeight: renderer.height,
				pixelExact: node.params.pixelExact,
			});
			const { mask, strokeLayer } = buildMaskArtifacts({
				node,
				renderer,
				path,
				transform,
				textures,
			});
			items.push({
				type: "layer",
				textureId,
				transform,
				opacity: node.resolved.visual.opacity,
				blendMode: node.params.blendMode ?? "normal",
				effectPassGroups: node.resolved.visual.effectPasses,
				mask,
			});
			if (strokeLayer) items.push(strokeLayer);
			return;
		}

		items.push({
			type: "layer",
			textureId,
			transform: fullCanvasTransform(renderer),
			opacity: 1,
			blendMode: "normal",
			effectPassGroups: [],
			mask: null,
		});
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") throw error;
		console.warn(`[code-render:${mode}] Rendering failed`, error);
		if (mode !== "generator") throw error;
	}
}

type NodeSnapshot = {
	canvas: OffscreenCanvas;
	frame: FrameDescriptor;
	textures: TextureUploadDescriptor[];
};

function presentNodeSnapshot({
	snapshot,
	renderer,
	signal,
	shouldRender,
}: {
	snapshot: NodeSnapshot;
	renderer: CanvasRenderer;
} & RenderGuard): void {
	assertRenderCurrent({ signal, shouldRender });
	wasmCompositor.ensureInitialized({
		width: renderer.width,
		height: renderer.height,
	});
	wasmCompositor.syncTextures({
		owner: renderer.textureOwner,
		interactive: renderer.priority === "interactive",
		textures: snapshot.textures,
	});
	wasmCompositor.render(snapshot.frame);
}

async function renderNodeSnapshot({
	node,
	renderer,
	path,
	signal,
	shouldRender,
}: {
	node: AnyBaseNode;
	renderer: CanvasRenderer;
	path: string;
} & RenderGuard): Promise<NodeSnapshot | null> {
	const items: FrameItemDescriptor[] = [];
	const textureMap = new Map<string, TextureUploadDescriptor>();
	await collectNode({
		node,
		renderer,
		path,
		items,
		textures: textureMap,
		signal,
		shouldRender,
	});
	if (items.length === 0) return null;
	const snapshot: NodeSnapshot = {
		canvas: new OffscreenCanvas(renderer.width, renderer.height),
		frame: {
			width: renderer.width,
			height: renderer.height,
			clear: { color: [0, 0, 0, 0] },
			items,
		},
		textures: [...textureMap.values()],
	};
	presentNodeSnapshot({ snapshot, renderer, signal, shouldRender });
	const ctx = snapshot.canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is unavailable");
	ctx.drawImage(wasmCompositor.getWorkingCanvas(), 0, 0);
	return snapshot;
}

async function collectVisualSourceNode({
	node,
	renderer,
	path,
	items,
	textures,
}: {
	node: VideoNode | ImageNode | StickerNode | GraphicNode | HtmlNode;
	renderer: CanvasRenderer;
	path: string;
	items: FrameItemDescriptor[];
	textures: Map<string, TextureUploadDescriptor>;
}) {
	if (!node.resolved) {
		return;
	}

	const source =
		node instanceof GraphicNode
			? node.getSource({ resolvedParams: node.resolved.resolvedParams })
			: node.resolved.source;
	if (!source) {
		return;
	}

	const sourceWidth =
		node instanceof GraphicNode
			? DEFAULT_GRAPHIC_SOURCE_SIZE
			: (node.resolved as ResolvedVisualSourceNodeState).sourceWidth;
	const sourceHeight =
		node instanceof GraphicNode
			? DEFAULT_GRAPHIC_SOURCE_SIZE
			: (node.resolved as ResolvedVisualSourceNodeState).sourceHeight;

	const textureId = `${path}:source`;
	// 视频帧画在 pool 化复用的 canvas 上（同对象跨帧复用），对象 identity 无法
	// 区分帧内容；用源时间戳做内容哈希，帧变化时强制重新上传。静态源（图片等）
	// 不带哈希，保持 identity 快路径。
	const sourceTimestamp = (node.resolved as { sourceTimestamp?: number })
		.sourceTimestamp;
	const transform = computeVisualTransform({
		renderer,
		resolved: node.resolved,
		sourceWidth,
		sourceHeight,
		pixelExact: node.params.pixelExact,
	});
	const maxUploadSize =
		node instanceof VideoNode || node instanceof ImageNode
			? previewUploadCap({ renderer, transform })
			: undefined;
	textures.set(textureId, {
		kind: "external",
		id: textureId,
		source,
		width: sourceWidth,
		height: sourceHeight,
		...(typeof sourceTimestamp === "number"
			? { contentHash: `video:${sourceTimestamp.toFixed(4)}` }
			: {}),
		...(maxUploadSize ? { maxUploadSize } : {}),
	});
	const { mask, strokeLayer } = buildMaskArtifacts({
		node,
		renderer,
		path,
		transform,
		textures,
	});

	items.push({
		type: "layer",
		textureId,
		transform,
		opacity: node.resolved.opacity,
		blendMode: node.params.blendMode ?? "normal",
		effectPassGroups: node.resolved.effectPasses,
		mask,
	});
	if (strokeLayer) {
		items.push(strokeLayer);
	}
}

function collectTextNode({
	node,
	renderer,
	path,
	items,
	textures,
}: {
	node: TextNode;
	renderer: CanvasRenderer;
	path: string;
	items: FrameItemDescriptor[];
	textures: Map<string, TextureUploadDescriptor>;
}) {
	if (!node.resolved) {
		return;
	}

	const textureId = `${path}:text`;
	const { width, height } = renderer;
	// Text output is fully determined by node.params + node.resolved. Both are
	// plain data we can stringify cheaply; the resolved measured layout is the
	// expensive part of text setup, so stringifying it here is orders of
	// magnitude cheaper than re-rasterizing when nothing changed.
	const contentHash = `text:${width}x${height}:f${getFontRevision()}:${JSON.stringify({
		params: node.params,
		resolved: node.resolved,
	})}`;
	textures.set(textureId, {
		kind: "rendered",
		id: textureId,
		contentHash,
		width,
		height,
		draw: (ctx) => {
			renderTextToContext({ node, ctx });
		},
	});
	items.push({
		type: "layer",
		textureId,
		transform: fullCanvasTransform(renderer),
		opacity: node.resolved.opacity,
		blendMode: node.params.blendMode ?? "normal",
		effectPassGroups: node.resolved.effectPasses,
		mask: null,
	});
}

function computeVisualTransform({
	renderer,
	resolved,
	sourceWidth,
	sourceHeight,
	pixelExact,
}: {
	renderer: CanvasRenderer;
	resolved: ResolvedVisualNodeState;
	sourceWidth: number;
	sourceHeight: number;
	pixelExact?: boolean;
}): QuadTransformDescriptor {
	const containScale = pixelExact
		? 1
		: Math.min(renderer.width / sourceWidth, renderer.height / sourceHeight);
	const scaledWidth = sourceWidth * containScale * resolved.transform.scaleX;
	const scaledHeight = sourceHeight * containScale * resolved.transform.scaleY;
	const absWidth = Math.abs(scaledWidth);
	const absHeight = Math.abs(scaledHeight);

	return {
		centerX: renderer.width / 2 + resolved.transform.position.x,
		centerY: renderer.height / 2 + resolved.transform.position.y,
		width: absWidth,
		height: absHeight,
		rotationDegrees: resolved.transform.rotate,
		flipX: scaledWidth < 0,
		flipY: scaledHeight < 0,
	};
}

/** Upload caps snap to this step so animated scale doesn't reallocate the
 * GPU texture every frame (wgpu only reuses a texture of identical size). */
const PREVIEW_UPLOAD_BUCKET_PX = 256;

/**
 * Long-edge texture size actually visible on screen for a layer drawn at
 * `transform`, or undefined when the preview shows at least 1:1 (or this is
 * not a preview render). Only lowers the sampled texture resolution — layout,
 * effects and masks still run at canvas resolution.
 */
function previewUploadCap({
	renderer,
	transform,
}: {
	renderer: CanvasRenderer;
	transform: QuadTransformDescriptor;
}): number | undefined {
	const scale = renderer.displayScale;
	if (!scale || scale >= 1) return undefined;
	const onScreen = Math.max(transform.width, transform.height) * scale;
	return Math.max(
		PREVIEW_UPLOAD_BUCKET_PX,
		Math.ceil(onScreen / PREVIEW_UPLOAD_BUCKET_PX) * PREVIEW_UPLOAD_BUCKET_PX,
	);
}

function fullCanvasTransform(
	renderer: CanvasRenderer,
): QuadTransformDescriptor {
	return {
		centerX: renderer.width / 2,
		centerY: renderer.height / 2,
		width: renderer.width,
		height: renderer.height,
		rotationDegrees: 0,
		flipX: false,
		flipY: false,
	};
}

function buildMaskArtifacts({
	node,
	renderer,
	path,
	transform,
	textures,
}: {
	node:
		| VideoNode
		| ImageNode
		| StickerNode
		| GraphicNode
		| HtmlNode
		| CodeRenderNode;
	renderer: CanvasRenderer;
	path: string;
	transform: QuadTransformDescriptor;
	textures: Map<string, TextureUploadDescriptor>;
}): {
	mask: LayerMaskDescriptor | null;
	strokeLayer: FrameItemDescriptor | null;
} {
	const mask = node.params.masks?.[0];
	if (!mask) {
		return { mask: null, strokeLayer: null };
	}

	const definition = getMaskDefinition(mask.type);
	const localTime =
		node instanceof CodeRenderNode
			? (node.resolved?.visual?.localTime ?? 0)
			: (node.resolved?.localTime ?? 0);
	const maskParams = resolveMaskParamsAtTime({
		maskId: mask.id,
		params: mask.params,
		animations: node.params.animations,
		localTime,
	});

	if (definition.isActive?.(maskParams) === false) {
		return { mask: null, strokeLayer: null };
	}

	const { body } = definition.renderer;
	const usesOpaqueFastPath =
		body.kind === "drawWithFeather" &&
		maskParams.feather === 0 &&
		Boolean(body.opaqueFastPath);
	// drawWithFeather renderers encode feathering analytically in their canvas output
	// (e.g. split mask uses a linear gradient instead of JFA). The descriptor feather is
	// zeroed so the GPU compositor copies the mask texture as-is and does not run a second
	// JFA feather pass on top of an already-soft texture.
	const feather = body.kind === "drawWithFeather" ? 0 : maskParams.feather;

	const maskTextureId = `${path}:mask`;
	const { width: canvasWidth, height: canvasHeight } = renderer;
	const maskContentHash = `mask:${mask.type}:${JSON.stringify(maskParams)}:${transformHash(transform)}:${canvasWidth}x${canvasHeight}:body=${body.kind}:fastPath=${usesOpaqueFastPath}`;
	const drawMask: TextureCanvasDrawFn = (ctx) => {
		const { canvas: elementMaskCanvas, context: elementMaskCtx } =
			createCanvasSurface({
				width: Math.round(transform.width),
				height: Math.round(transform.height),
			});

		switch (body.kind) {
			case "fillPath": {
				const path2d = body.buildPath({
					resolvedParams: maskParams,
					width: transform.width,
					height: transform.height,
				});
				elementMaskCtx.fillStyle = "white";
				elementMaskCtx.fill(path2d);
				break;
			}
			case "drawOpaque":
				body.drawOpaque({
					resolvedParams: maskParams,
					ctx: elementMaskCtx,
					width: Math.round(transform.width),
					height: Math.round(transform.height),
				});
				break;
			case "drawWithFeather":
				if (usesOpaqueFastPath && body.opaqueFastPath) {
					const path2d = body.opaqueFastPath.buildPath({
						resolvedParams: maskParams,
						width: transform.width,
						height: transform.height,
					});
					elementMaskCtx.fillStyle = "white";
					elementMaskCtx.fill(path2d);
				} else {
					body.drawWithFeather({
						resolvedParams: maskParams,
						ctx: elementMaskCtx,
						width: Math.round(transform.width),
						height: Math.round(transform.height),
						feather: maskParams.feather,
					});
				}
				break;
		}

		drawTransformedCanvas({ ctx, source: elementMaskCanvas, transform });
	};
	textures.set(maskTextureId, {
		kind: "rendered",
		id: maskTextureId,
		contentHash: maskContentHash,
		width: canvasWidth,
		height: canvasHeight,
		draw: drawMask,
	});

	const stroke = definition.renderer.stroke;
	const hasStroke = maskParams.strokeWidth > 0 && Boolean(stroke);
	let strokeLayer: FrameItemDescriptor | null = null;
	if (hasStroke && stroke) {
		const strokeTextureId = `${path}:mask-stroke`;
		const strokeContentHash = `stroke:${mask.type}:${JSON.stringify(maskParams)}:${transformHash(transform)}:${canvasWidth}x${canvasHeight}:stroke=${stroke.kind}`;
		const drawStroke: TextureCanvasDrawFn = (ctx) => {
			const { canvas: strokeCanvas, context: strokeCtx } = createCanvasSurface({
				width: Math.round(transform.width),
				height: Math.round(transform.height),
			});

			switch (stroke.kind) {
				case "renderStroke":
					stroke.renderStroke({
						resolvedParams: maskParams,
						ctx: strokeCtx,
						width: transform.width,
						height: transform.height,
					});
					break;
				case "strokeFromPath": {
					const strokePath = stroke.buildStrokePath({
						resolvedParams: maskParams,
						width: transform.width,
						height: transform.height,
					});
					strokeCtx.strokeStyle = maskParams.strokeColor;
					strokeCtx.lineWidth = maskParams.strokeWidth;
					strokeCtx.stroke(strokePath);
					break;
				}
			}

			drawTransformedCanvas({ ctx, source: strokeCanvas, transform });
		};
		textures.set(strokeTextureId, {
			kind: "rendered",
			id: strokeTextureId,
			contentHash: strokeContentHash,
			width: canvasWidth,
			height: canvasHeight,
			draw: drawStroke,
		});
		strokeLayer = {
			type: "layer",
			textureId: strokeTextureId,
			transform: fullCanvasTransform(renderer),
			opacity: 1,
			blendMode: "normal",
			effectPassGroups: [],
			mask: null,
		};
	}

	return {
		mask: {
			textureId: maskTextureId,
			feather,
			inverted: maskParams.inverted,
		},
		strokeLayer,
	};
}

function drawTransformedCanvas({
	ctx,
	source,
	transform,
}: {
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
	source: CanvasImageSource;
	transform: QuadTransformDescriptor;
}) {
	const x = transform.centerX - transform.width / 2;
	const y = transform.centerY - transform.height / 2;
	const flipX = transform.flipX ? -1 : 1;
	const flipY = transform.flipY ? -1 : 1;
	const requiresTransform =
		transform.rotationDegrees !== 0 || flipX !== 1 || flipY !== 1;

	ctx.save();
	if (requiresTransform) {
		ctx.translate(transform.centerX, transform.centerY);
		ctx.rotate((transform.rotationDegrees * Math.PI) / 180);
		ctx.scale(flipX, flipY);
		ctx.translate(-transform.centerX, -transform.centerY);
	}
	ctx.drawImage(source, x, y, transform.width, transform.height);
	ctx.restore();
}

function transformHash(transform: QuadTransformDescriptor): string {
	return `${transform.centerX}:${transform.centerY}:${transform.width}:${transform.height}:${transform.rotationDegrees}:${transform.flipX ? 1 : 0}:${transform.flipY ? 1 : 0}`;
}

// Stable identity key for CanvasImageSource. Using a WeakMap → counter keeps
// hash string length bounded and avoids holding sources alive.
const identityKeys = new WeakMap<object, number>();
let nextIdentity = 1;
function identityKey(source: CanvasImageSource): string {
	if (typeof source === "object" && source !== null) {
		let key = identityKeys.get(source);
		if (key === undefined) {
			key = nextIdentity++;
			identityKeys.set(source, key);
		}
		return `@${key}`;
	}
	return "@?";
}
