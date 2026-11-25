import type { FrameRate } from "opencut-wasm";
import type { AnyBaseNode } from "./nodes/base-node";
import { createCanvasSurface } from "./canvas-utils";
import { buildFrameDescriptor } from "./compositor/frame-descriptor";
import { wasmCompositor } from "./compositor/wasm-compositor";
import { resolveRenderTree, throwIfAborted } from "./resolve";
import {
	measureSpanAsync,
	measureSpanSync,
	onRenderPerfFrameComplete,
} from "@/diagnostics/render-perf";

export type CanvasRendererParams = {
	width: number;
	height: number;
	fps: FrameRate;
};

let renderSlot: Promise<void> = Promise.resolve();

export class CanvasRenderer {
	canvas: OffscreenCanvas;
	context: OffscreenCanvasRenderingContext2D;
	width: number;
	height: number;
	fps: FrameRate;

	constructor({ width, height, fps }: CanvasRendererParams) {
		this.width = width;
		this.height = height;
		this.fps = fps;

		const surface = createCanvasSurface({ width, height });
		this.canvas = surface.canvas;
		this.context = surface.context;
	}

	getOutputCanvas(): HTMLCanvasElement {
		wasmCompositor.ensureInitialized({
			width: this.width,
			height: this.height,
		});
		return wasmCompositor.getCanvas();
	}

	setSize({ width, height }: { width: number; height: number }) {
		this.width = width;
		this.height = height;

		const surface = createCanvasSurface({ width, height });
		this.canvas = surface.canvas;
		this.context = surface.context;
	}

	async render({
		node,
		time,
		signal,
		cancelVideoDecode = false,
		requestId,
		shouldRender,
		targetCanvas,
	}: {
		node: AnyBaseNode;
		time: number;
		signal?: AbortSignal;
		cancelVideoDecode?: boolean;
		requestId?: symbol;
		shouldRender?: () => boolean;
		targetCanvas?: HTMLCanvasElement;
	}) {
		const task = renderSlot.then(async () => {
			const renderRequestId = requestId ?? Symbol("canvas-render");
			throwIfAborted(signal);
			if (shouldRender && !shouldRender()) return;
			await measureSpanAsync({
				name: "resolve",
				fn: () =>
					resolveRenderTree({
						node,
						renderer: this,
						time,
						signal,
						cancelVideoDecode,
						requestId: renderRequestId,
					}),
			});
			throwIfAborted(signal);
			const { frame, textures } = await measureSpanAsync({
				name: "buildFrame",
				fn: () =>
					buildFrameDescriptor({ node, renderer: this, signal, shouldRender }),
			});
			throwIfAborted(signal);
			// A newer render can supersede this one while it awaited resolve/build.
			// Skipping the upload + present step keeps a stale frame from
			// overwriting the compositor output, and avoids evicting textures the
			// newer render still needs (syncTextures releases anything not in its
			// own list).
			if (shouldRender && !shouldRender()) return;
			wasmCompositor.ensureInitialized({
				width: this.width,
				height: this.height,
			});
			measureSpanSync({
				name: "syncTextures",
				fn: () => wasmCompositor.syncTextures(textures),
			});
			measureSpanSync({
				name: "renderFrame",
				fn: () => wasmCompositor.render(frame),
			});
			if (targetCanvas) {
				const ctx = targetCanvas.getContext("2d");
				if (!ctx) {
					throw new Error("Failed to get target canvas context");
				}
				measureSpanSync({
					name: "drawImage",
					fn: () =>
						ctx.drawImage(
							wasmCompositor.getCanvas(),
							0,
							0,
							targetCanvas.width,
							targetCanvas.height,
						),
				});
			}
		});
		renderSlot = task.catch(() => {});
		return task;
	}

	async renderToCanvas({
		node,
		time,
		targetCanvas,
	}: {
		node: AnyBaseNode;
		time: number;
		targetCanvas: HTMLCanvasElement;
	}) {
		await this.render({ node, time, targetCanvas });
		onRenderPerfFrameComplete();
	}
}
