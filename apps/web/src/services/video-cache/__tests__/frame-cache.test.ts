/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Fakes stand in for browser canvases, File and mediabunny objects. */
import { beforeEach, describe, expect, mock, test } from "bun:test";

const FPS = 24;
const GOP_SECONDS = 5;
const FRAME_COUNT = FPS * 20;

type FakeFrameCanvas = { width: number; height: number; frameIndex: number };
const stats = { canvasesCalls: [] as number[], yielded: 0 };

class FakeOffscreenCanvas {
	width: number;
	height: number;
	drawnFrom: FakeFrameCanvas | null = null;
	// Mirrors the browser OffscreenCanvas constructor signature.
	// eslint-disable-next-line opencut/prefer-object-params
	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
	}
	getContext() {
		return {
			globalCompositeOperation: "source-over",
			drawImage: (source: FakeFrameCanvas) => {
				this.drawnFrom = source;
			},
		};
	}
}
(globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas =
	FakeOffscreenCanvas;

function frameAt(index: number) {
	return {
		canvas: { width: 1080, height: 1920, frameIndex: index },
		timestamp: index / FPS,
		duration: 1 / FPS,
	};
}

mock.module("mediabunny", () => ({
	ALL_FORMATS: [],
	BlobSource: class {},
	Input: class {
		async getPrimaryVideoTrack() {
			return {
				canDecode: async () => true,
				canBeTransparent: async () => false,
			};
		}
		dispose() {}
	},
	CanvasSink: class {
		async *canvases(start: number) {
			stats.canvasesCalls.push(start);
			const first = Math.max(0, Math.floor(start * FPS + 1e-6));
			for (let index = first; index < FRAME_COUNT; index++) {
				stats.yielded++;
				yield frameAt(index);
			}
		}
	},
	EncodedPacketSink: class {
		async getKeyPacket(time: number) {
			return { timestamp: Math.floor(time / GOP_SECONDS) * GOP_SECONDS };
		}
	},
}));

// The query keeps this import distinct from the module instance that
// code-transition-resolve.test.ts replaces via mock.module (bun shares one
// module registry across the whole run).
const isolatedServicePath = "../service.ts?frame-cache-test";
const { VideoCache } = (await import(
	isolatedServicePath
)) as typeof import("../service");

const file = {} as File;
const previewSize = () => 512;

async function frameAtTime({
	cache,
	time,
	withPreviewSize = true,
}: {
	cache: InstanceType<typeof VideoCache>;
	time: number;
	withPreviewSize?: boolean;
}) {
	return cache.getFrameAt({
		mediaId: "m",
		file,
		time,
		prefetch: false,
		requestId: Symbol("request"),
		...(withPreviewSize ? { previewSize } : {}),
	});
}

/** Frame index shown by a result, whether decoded or served from cache. */
function shownIndex(
	frame: Awaited<ReturnType<typeof frameAtTime>>,
): number | undefined {
	const canvas = frame?.canvas as unknown as
		| FakeFrameCanvas
		| FakeOffscreenCanvas
		| undefined;
	if (!canvas) return undefined;
	return "frameIndex" in canvas ? canvas.frameIndex : canvas.drawnFrom?.frameIndex;
}

beforeEach(() => {
	stats.canvasesCalls.length = 0;
	stats.yielded = 0;
});

describe("VideoCache preview frame cache", () => {
	test("steps back after a backward seek are served from cache at native layout size", async () => {
		const cache = new VideoCache();
		await frameAtTime({ cache, time: 8 });
		stats.canvasesCalls.length = 0;

		const first = await frameAtTime({ cache, time: 7 });
		expect(stats.canvasesCalls).toEqual([6]);
		expect(shownIndex(first)).toBe(7 * FPS);

		const calls = stats.canvasesCalls.length;
		for (let step = 1; step <= FPS - 1; step++) {
			const time = 7 - step / FPS;
			const frame = await frameAtTime({ cache, time });
			expect(shownIndex(frame)).toBe(Math.round(time * FPS));
			expect(frame?.sourceWidth).toBe(1080);
			expect(frame?.sourceHeight).toBe(1920);
			expect(frame?.canvas.height).toBe(512);
		}
		expect(stats.canvasesCalls.length).toBe(calls);
	});

	test("without a preview size (export/background) nothing is cached", async () => {
		const cache = new VideoCache();
		await frameAtTime({ cache, time: 8, withPreviewSize: false });
		await frameAtTime({ cache, time: 7, withPreviewSize: false });
		await frameAtTime({ cache, time: 7 - 1 / FPS, withPreviewSize: false });
		expect(stats.canvasesCalls).toEqual([8, 7, 7 - 1 / FPS]);
	});

	test("a forward jump past 2s inside the current GOP keeps decoding forward", async () => {
		const cache = new VideoCache();
		await frameAtTime({ cache, time: 0.5 });
		const frame = await frameAtTime({ cache, time: 3.5 });
		expect(shownIndex(frame)).toBe(3.5 * FPS);
		expect(stats.canvasesCalls).toEqual([0.5]);
	});

	test("a forward jump into a later GOP restarts at that key frame", async () => {
		const cache = new VideoCache();
		await frameAtTime({ cache, time: 0.5 });
		await frameAtTime({ cache, time: 7 });
		expect(stats.canvasesCalls).toEqual([0.5, 7]);
	});
});
