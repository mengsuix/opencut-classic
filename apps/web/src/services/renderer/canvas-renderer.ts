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
	/**
	 * `interactive` = the on-screen preview. It jumps ahead of queued background
	 * renders (export frames, snapshots, thumbnails, agent captures), decodes
	 * video on its own decoder and keeps its GPU textures while background
	 * renders run in between. Defaults to `background`.
	 */
	priority?: RenderPriority;
};

export type RenderPriority = "interactive" | "background";

/**
 * All renderers share one wasm compositor (one surface, one texture store) and
 * may share render trees (`node.resolved` lives on the node), so renders still
 * run one at a time end to end. The slot is a priority queue rather than a FIFO
 * chain: a preview frame waits for at most the render currently running, never
 * for a backlog of queued background frames.
 */
type SlotTask = { interactive: boolean; start: () => void };
const slotQueue: SlotTask[] = [];
let slotBusy = false;

function pumpRenderSlot(): void {
	if (slotBusy || slotQueue.length === 0) return;
	const index = slotQueue.findIndex((task) => task.interactive);
	const [next] = slotQueue.splice(index === -1 ? 0 : index, 1);
	slotBusy = true;
	next.start();
}

function runInRenderSlot({
	interactive,
	run,
}: {
	interactive: boolean;
	run: () => Promise<void>;
}): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		slotQueue.push({
			interactive,
			start: () => {
				run()
					.then(resolve, reject)
					.finally(() => {
						slotBusy = false;
						pumpRenderSlot();
					});
			},
		});
		pumpRenderSlot();
	});
}

let nextRendererId = 0;

export class CanvasRenderer {
	canvas: OffscreenCanvas;
	context: OffscreenCanvasRenderingContext2D;
	width: number;
	height: number;
	fps: FrameRate;
	private outputCanvas: HTMLCanvasElement;
	private outputContext: CanvasRenderingContext2D;
	/**
	 * Device pixels per canvas pixel at which the output is actually shown.
	 * Only the preview sets it (< 1 when a large project is shown in a small
	 * panel); video/image textures are then uploaded at on-screen size instead
	 * of source size. `null` = full quality (export, snapshots, agent capture).
	 */
	private _displayScale: number | null = null;
	readonly priority: RenderPriority;
	/** Namespace for this renderer's compositor textures. */
	readonly textureOwner: string;

	constructor({
		width,
		height,
		fps,
		priority = "background",
	}: CanvasRendererParams) {
		this.width = width;
		this.height = height;
		this.fps = fps;
		this.priority = priority;
		this.textureOwner = `r${nextRendererId++}`;

		const surface = createCanvasSurface({ width, height });
		this.canvas = surface.canvas;
		this.context = surface.context;

		this.outputCanvas = document.createElement("canvas");
		this.outputCanvas.width = width;
		this.outputCanvas.height = height;
		const outputContext = this.outputCanvas.getContext("2d");
		if (!outputContext) {
			throw new Error("Failed to create output canvas context");
		}
		this.outputContext = outputContext;
	}

	/**
	 * Free this renderer's GPU textures. Background renderers call it when
	 * done; otherwise their last frame's textures stay resident until the
	 * next background render evicts them.
	 */
	dispose(): void {
		wasmCompositor.releaseOwner({ owner: this.textureOwner });
	}

	get displayScale(): number | null {
		return this._displayScale;
	}

	/** Returns whether the value changed (callers then force a redraw). */
	setDisplayScale({ displayScale }: { displayScale: number | null }): boolean {
		if (this._displayScale === displayScale) return false;
		this._displayScale = displayScale;
		return true;
	}

	getOutputCanvas(): HTMLCanvasElement {
		return this.outputCanvas;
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
		return runInRenderSlot({
			interactive: this.priority === "interactive",
			run: async () => {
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
					fn: () =>
						wasmCompositor.syncTextures({
							owner: this.textureOwner,
							interactive: this.priority === "interactive",
							textures,
						}),
				});
				measureSpanSync({
					name: "renderFrame",
					fn: () => wasmCompositor.render(frame),
				});
				const targetContext = targetCanvas?.getContext("2d");
				if (targetCanvas && !targetContext) {
					throw new Error("Failed to get target canvas context");
				}
				measureSpanSync({
					name: "drawImage",
					fn: () => {
						if (this.outputCanvas.width !== frame.width) {
							this.outputCanvas.width = frame.width;
						}
						if (this.outputCanvas.height !== frame.height) {
							this.outputCanvas.height = frame.height;
						}
						this.outputContext.globalCompositeOperation = "copy";
						this.outputContext.drawImage(wasmCompositor.getWorkingCanvas(), 0, 0);
						if (targetCanvas && targetContext) {
							targetContext.drawImage(
								this.outputCanvas,
								0,
								0,
								targetCanvas.width,
								targetCanvas.height,
							);
						}
					},
				});
			},
		});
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
