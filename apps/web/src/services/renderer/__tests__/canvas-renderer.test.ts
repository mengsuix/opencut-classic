/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Pure renderer mocks substitute browser canvases and frame descriptors. */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { BaseNode } from "../nodes/base-node";

type MockCanvas = { width: number; height: number; frameId: number };
const sharedCanvas: MockCanvas = { width: 0, height: 0, frameId: 0 };
const presents: number[] = [];
const frameComplete = mock(() => {});
type MockNode = BaseNode<{ frameId: number }, { frameId: number }>;
type ResolveArgs = { node: MockNode; time: number; requestId: symbol };
let latestRequest: symbol | undefined;
let resolveHook: ((args: ResolveArgs) => Promise<void>) | undefined;
let buildHook: ((node: MockNode) => Promise<number>) | undefined;
let renderHook: (() => void) | undefined;
const stages: string[] = [];
const originalDocument = globalThis.document;
const outputCopies = new WeakMap<object, number[]>();
const ensureInitialized = mock(({ width, height }: { width: number; height: number }) => {
	sharedCanvas.width = width;
	sharedCanvas.height = height;
});

function outputCanvas() {
	const copies: number[] = [];
	const canvas = {
		width: 0, height: 0, frameId: 0,
		getContext: () => context,
	};
	const context = {
		globalCompositeOperation: "source-over",
		drawImage: (source: MockCanvas) => {
			canvas.frameId = source.frameId;
			copies.push(source.frameId);
		},
	};
	outputCopies.set(canvas, copies);
	return canvas;
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => { resolve = release; });
	return { promise, resolve };
}

mock.module("../canvas-utils", () => ({
	createCanvasSurface: () => ({ canvas: {}, context: {} }),
}));
mock.module("@/diagnostics/render-perf", () => ({
	measureSpanAsync: async <T>({ fn }: { fn: () => Promise<T> }) => fn(),
	measureSpanSync: <T>({ fn }: { fn: () => T }) => fn(),
	onRenderPerfFrameComplete: frameComplete,
}));
mock.module("../resolve", () => ({
	resolveRenderTree: async (args: ResolveArgs) => {
		stages.push(`resolve:${args.node.params.frameId}`);
		if (resolveHook) return resolveHook(args);
		latestRequest = args.requestId;
		await Promise.resolve();
		args.node.resolved = {
			frameId: latestRequest === args.requestId ? args.node.params.frameId : 0,
		};
	},
	throwIfAborted: (signal?: AbortSignal) => {
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
	},
}));
mock.module("../compositor/frame-descriptor", () => ({
	buildFrameDescriptor: async ({ node, renderer }: {
		node: MockNode; renderer: { width: number; height: number };
	}) => {
		stages.push(`build:${node.params.frameId}`);
		return {
			frame: {
				frameId: buildHook ? await buildHook(node) : node.resolved?.frameId ?? 0,
				width: renderer.width, height: renderer.height,
			},
			textures: [],
		};
	},
}));
mock.module("../compositor/wasm-compositor", () => ({
	wasmCompositor: {
		ensureInitialized,
		getWorkingCanvas: () => sharedCanvas,
		syncTextures: () => {},
		render: ({ frameId }: { frameId: number }) => {
			sharedCanvas.frameId = frameId;
			presents.push(frameId);
			renderHook?.();
		},
	},
}));
const { CanvasRenderer } = await import("../canvas-renderer");

function targetCanvas() {
	const copied: Array<MockCanvas> = [];
	const canvas = {
		width: 100, height: 50,
		getContext: () => ({
			drawImage: ({ width, height, frameId }: MockCanvas) => copied.push({ width, height, frameId }),
		}),
	} as unknown as HTMLCanvasElement;
	return { canvas, copied };
}
function renderer({ width = 100, height = 50 } = {}) {
	return new CanvasRenderer({ width, height, fps: { numerator: 30, denominator: 1 } });
}

beforeEach(() => {
	presents.length = 0;
	stages.length = 0;
	latestRequest = undefined;
	resolveHook = undefined;
	buildHook = undefined;
	renderHook = undefined;
	frameComplete.mockClear();
	ensureInitialized.mockClear();
	globalThis.document = { createElement: outputCanvas } as unknown as Document;
});
afterEach(() => { globalThis.document = originalDocument; });

describe("CanvasRenderer shared compositor snapshots", () => {
	test("outputs are stable independent canvases and getters never initialize or resize", async () => {
		const preview = renderer();
		const other = renderer({ width: 320, height: 180 });
		const visible = preview.getOutputCanvas() as unknown as MockCanvas;
		const otherVisible = other.getOutputCanvas() as unknown as MockCanvas;
		expect(visible).not.toBe(sharedCanvas);
		expect(visible).not.toBe(otherVisible);
		expect(ensureInitialized).not.toHaveBeenCalled();
		await preview.render({ node: new BaseNode({ frameId: 1 }), time: 1 });
		const workingBefore = { ...sharedCanvas };
		preview.setSize({ width: 640, height: 360 });
		expect(preview.getOutputCanvas()).toBe(visible);
		expect(other.getOutputCanvas()).toBe(otherVisible);
		expect(sharedCanvas).toEqual(workingBefore);
		expect(ensureInitialized).toHaveBeenCalledTimes(1);
		expect([visible.width, visible.height, visible.frameId]).toEqual([100, 50, 1]);
		await other.render({ node: new BaseNode({ frameId: 2 }), time: 2 });
		expect([otherVisible.width, otherVisible.height, otherVisible.frameId]).toEqual([320, 180, 2]);
		expect([visible.width, visible.height, visible.frameId]).toEqual([100, 50, 1]);
	});

	test("pending A/B snapshots stay hidden until one final commit and capture", async () => {
		const preview = renderer();
		const visible = preview.getOutputCanvas() as unknown as MockCanvas;
		await preview.render({ node: new BaseNode({ frameId: 1 }), time: 1 });
		preview.setSize({ width: 320, height: 180 });
		const entered = deferred();
		const nextSnapshot = deferred();
		const secondEntered = deferred();
		const release = deferred();
		buildHook = async () => {
			ensureInitialized({ width: 320, height: 180 });
			sharedCanvas.frameId = 10;
			entered.resolve();
			await nextSnapshot.promise;
			sharedCanvas.frameId = 20;
			secondEntered.resolve();
			await release.promise;
			return 2;
		};
		const target = targetCanvas();
		const pending = preview.renderToCanvas({
			node: new BaseNode({ frameId: 2 }), time: 2, targetCanvas: target.canvas,
		});
		await entered.promise;
		const queuedTarget = targetCanvas();
		const queued = renderer().renderToCanvas({
			node: new BaseNode({ frameId: 3 }), time: 3, targetCanvas: queuedTarget.canvas,
		});
		expect(sharedCanvas.frameId).toBe(10);
		expect([visible.width, visible.height, visible.frameId]).toEqual([100, 50, 1]);
		expect(outputCopies.get(visible)).toEqual([1]);
		expect(target.copied).toEqual([]);
		expect(stages).not.toContain("resolve:3");
		nextSnapshot.resolve();
		await secondEntered.promise;
		expect(sharedCanvas.frameId).toBe(20);
		expect([visible.width, visible.height, visible.frameId]).toEqual([100, 50, 1]);
		expect(outputCopies.get(visible)).toEqual([1]);
		expect(target.copied).toEqual([]);
		buildHook = undefined;
		release.resolve();
		await Promise.all([pending, queued]);
		expect(preview.getOutputCanvas()).toBe(visible);
		expect([visible.width, visible.height, visible.frameId]).toEqual([320, 180, 2]);
		expect(outputCopies.get(visible)).toEqual([1, 2]);
		expect(target.copied).toEqual([{ width: 320, height: 180, frameId: 2 }]);
		expect(queuedTarget.copied[0].frameId).toBe(3);
	});

	test.each(["failure", "abort", "superseded"] as const)("%s after snapshots preserves the last complete output and releases the slot", async (outcome: "failure" | "abort" | "superseded") => {
		const preview = renderer();
		const visible = preview.getOutputCanvas() as unknown as MockCanvas;
		await preview.render({ node: new BaseNode({ frameId: 1 }), time: 1 });
		preview.setSize({ width: 320, height: 180 });
		const entered = deferred();
		const release = deferred();
		const controller = new AbortController();
		let current = true;
		buildHook = async () => {
			sharedCanvas.frameId = 10;
			entered.resolve();
			await release.promise;
			if (outcome === "failure") throw new Error("Code render failed");
			return 2;
		};
		const target = targetCanvas();
		const pending = preview.render({
			node: new BaseNode({ frameId: 2 }), time: 2, signal: controller.signal,
			shouldRender: () => current, targetCanvas: target.canvas,
		});
		await entered.promise;
		if (outcome === "abort") controller.abort();
		if (outcome === "superseded") current = false;
		release.resolve();
		const [result] = await Promise.allSettled([pending]);
		expect(result.status).toBe(outcome === "superseded" ? "fulfilled" : "rejected");
		expect([visible.width, visible.height, visible.frameId]).toEqual([100, 50, 1]);
		expect(outputCopies.get(visible)).toEqual([1]);
		expect(target.copied).toEqual([]);
		buildHook = undefined;
		await preview.render({ node: new BaseNode({ frameId: 3 }), time: 3 });
		expect([visible.width, visible.height, visible.frameId]).toEqual([320, 180, 3]);
		expect(outputCopies.get(visible)).toEqual([1, 3]);
	});

	test("a failed final compositor render never publishes its working frame", async () => {
		const preview = renderer();
		const visible = preview.getOutputCanvas() as unknown as MockCanvas;
		await preview.render({ node: new BaseNode({ frameId: 1 }), time: 1 });
		preview.setSize({ width: 320, height: 180 });
		renderHook = () => { throw new Error("Compositor failed"); };
		await expect(preview.render({ node: new BaseNode({ frameId: 2 }), time: 2 })).rejects.toThrow("Compositor failed");
		expect(sharedCanvas.frameId).toBe(2);
		expect([visible.width, visible.height, visible.frameId]).toEqual([100, 50, 1]);
		expect(outputCopies.get(visible)).toEqual([1]);
		renderHook = undefined;
		await preview.render({ node: new BaseNode({ frameId: 3 }), time: 3 });
		expect(outputCopies.get(visible)).toEqual([1, 3]);
	});
	test("parallel renderToCanvas calls copy their own distinct frames", async () => {
		const targets = [targetCanvas(), targetCanvas(), targetCanvas()];
		await Promise.all(targets.map((target, index) => renderer().renderToCanvas({
			node: new BaseNode({ frameId: index + 1 }), time: index,
			targetCanvas: target.canvas,
		})));
		expect(presents).toEqual([1, 2, 3]);
		expect(targets.map((target) => target.copied[0].frameId)).toEqual([1, 2, 3]);
		expect(frameComplete).toHaveBeenCalledTimes(3);
	});

	test("capture copies before concurrent ordinary preview renders or resizes", async () => {
		const target = targetCanvas();
		await Promise.all([
			renderer().renderToCanvas({
				node: new BaseNode({ frameId: 1 }), time: 1, targetCanvas: target.canvas,
			}),
			renderer({ width: 320, height: 180 }).render({
				node: new BaseNode({ frameId: 2 }), time: 2,
			}),
		]);
		expect(presents).toEqual([1, 2]);
		expect(target.copied).toEqual([{ width: 100, height: 50, frameId: 1 }]);
		expect(frameComplete).toHaveBeenCalledTimes(1);
	});

	test("superseded renders neither present nor copy a target", async () => {
		const target = targetCanvas();
		await renderer().render({
			node: new BaseNode({ frameId: 1 }), time: 1, shouldRender: () => false,
			targetCanvas: target.canvas,
		});
		expect(presents).toEqual([]);
		expect(target.copied).toEqual([]);
	});

	test("all renderer instances finish resolve and build before the next request starts", async () => {
		await Promise.all([1, 2, 3].map((frameId) => renderer().render({
			node: new BaseNode({ frameId }), time: frameId,
		})));
		expect(stages).toEqual([
			"resolve:1", "build:1", "resolve:2", "build:2", "resolve:3", "build:3",
		]);
		expect(presents).toEqual([1, 2, 3]);
	});

	test("an interactive render runs before queued background renders", async () => {
		const gate = deferred();
		resolveHook = async ({ node }) => {
			node.resolved = { frameId: node.params.frameId };
			if (node.params.frameId === 1) await gate.promise;
		};
		const background = renderer();
		const preview = new (await import("../canvas-renderer")).CanvasRenderer({
			width: 100, height: 50, fps: { numerator: 30, denominator: 1 }, priority: "interactive",
		});
		const pending = [1, 2, 3].map((frameId) => background.render({
			node: new BaseNode({ frameId }), time: frameId,
		}));
		pending.push(preview.render({ node: new BaseNode({ frameId: 9 }), time: 9 }));
		gate.resolve();
		await Promise.all(pending);
		expect(presents).toEqual([1, 9, 2, 3]);
	});

	test("a shared render tree keeps each request's resolved time through build", async () => {
		resolveHook = async ({ node, time }) => {
			node.resolved = { frameId: time };
			await Promise.resolve();
		};
		const node = new BaseNode({ frameId: 0 });
		const targets = [targetCanvas(), targetCanvas()];
		await Promise.all(targets.map((target, index) => renderer().renderToCanvas({
			node, time: index + 1, targetCanvas: target.canvas,
		})));
		expect(targets.map((target) => target.copied[0].frameId)).toEqual([1, 2]);
	});

	test("internal snapshot texture state survives asynchronous code frame building", async () => {
		resolveHook = async ({ node }) => {
			node.resolved = { frameId: node.params.frameId };
		};
		let textureOwner = 0;
		buildHook = async (node) => {
			textureOwner = node.params.frameId;
			await Promise.resolve();
			return textureOwner === node.params.frameId ? textureOwner : 0;
		};
		const targets = [targetCanvas(), targetCanvas()];
		await Promise.all(targets.map((target, index) => renderer().renderToCanvas({
			node: new BaseNode({ frameId: index + 1 }), time: index,
			targetCanvas: target.canvas,
		})));
		expect(targets.map((target) => target.copied[0].frameId)).toEqual([1, 2]);
	});

	test("a failed build releases the slot for later captures", async () => {
		buildHook = async (node) => {
			if (node.params.frameId === 1) throw new Error("Build failed");
			return node.params.frameId;
		};
		const target = targetCanvas();
		const results = await Promise.allSettled([
			renderer().render({ node: new BaseNode({ frameId: 1 }), time: 1 }),
			renderer().renderToCanvas({
				node: new BaseNode({ frameId: 2 }), time: 2, targetCanvas: target.canvas,
			}),
		]);
		expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
		expect(target.copied[0].frameId).toBe(2);
	});

	test("aborted queued requests skip decode and release the slot", async () => {
		const controller = new AbortController();
		const first = renderer().render({ node: new BaseNode({ frameId: 1 }), time: 1 });
		const aborted = renderer().render({
			node: new BaseNode({ frameId: 2 }), time: 2, signal: controller.signal,
		});
		controller.abort();
		const last = renderer().render({ node: new BaseNode({ frameId: 3 }), time: 3 });
		const results = await Promise.allSettled([first, aborted, last]);
		expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
		expect(stages).toEqual(["resolve:1", "build:1", "resolve:3", "build:3"]);
		expect(presents).toEqual([1, 3]);
	});

	test("missing target context rejects after render instead of returning another frame", async () => {
		const canvas = { getContext: () => null } as unknown as HTMLCanvasElement;
		await expect(renderer().renderToCanvas({
			node: new BaseNode({ frameId: 1 }), time: 1, targetCanvas: canvas,
		})).rejects.toThrow("Failed to get target canvas context");
		expect(frameComplete).not.toHaveBeenCalled();
	});
});
