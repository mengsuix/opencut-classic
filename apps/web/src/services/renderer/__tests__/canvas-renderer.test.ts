/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Pure renderer mocks substitute browser canvases and frame descriptors. */
import { beforeEach, describe, expect, mock, test } from "bun:test";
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
const stages: string[] = [];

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
	buildFrameDescriptor: async ({ node }: { node: MockNode }) => {
		stages.push(`build:${node.params.frameId}`);
		return {
			frame: { frameId: buildHook ? await buildHook(node) : node.resolved?.frameId ?? 0 },
			textures: [],
		};
	},
}));
mock.module("../compositor/wasm-compositor", () => ({
	wasmCompositor: {
		ensureInitialized: ({ width, height }: { width: number; height: number }) => {
			sharedCanvas.width = width;
			sharedCanvas.height = height;
		},
		getCanvas: () => sharedCanvas,
		syncTextures: () => {},
		render: ({ frameId }: { frameId: number }) => {
			sharedCanvas.frameId = frameId;
			presents.push(frameId);
		},
	},
}));
const { CanvasRenderer } = await import("../canvas-renderer");

function targetCanvas() {
	const copied: Array<MockCanvas> = [];
	const canvas = {
		width: 100, height: 50,
		getContext: () => ({
			drawImage: (source: MockCanvas) => copied.push({ ...source }),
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
	frameComplete.mockClear();
});

describe("CanvasRenderer shared compositor snapshots", () => {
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
