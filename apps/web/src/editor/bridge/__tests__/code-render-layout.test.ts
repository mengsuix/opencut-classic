import { describe, expect, mock, test } from "bun:test";
import type { VideoElement } from "@/timeline/types";
import type { MediaTime } from "@/wasm";

const TICKS = 1000;
mock.module("@/wasm", () => ({
	TICKS_PER_SECOND: TICKS,
	ZERO_MEDIA_TIME: 0,
	mediaTime: ({ ticks }: { ticks: number }) => ticks,
	mediaTimeFromSeconds: ({ seconds }: { seconds: number }) => seconds * TICKS,
	mediaTimeToSeconds: ({ time }: { time: number }) => time / TICKS,
	roundMediaTime: ({ time }: { time: number }) => Math.round(time),
	addMediaTime: ({ a, b }: { a: number; b: number }) => a + b,
	subMediaTime: ({ a, b }: { a: number; b: number }) => a - b,
	maxMediaTime: ({ a, b }: { a: number; b: number }) => Math.max(a, b),
	minMediaTime: ({ a, b }: { a: number; b: number }) => Math.min(a, b),
}));

const { mediaTime } = await import("@/wasm");
const { resolveCodeTransitionLayout, isSameSourceCut } =
	await import("../code-render-layout");

function video({
	id,
	startTime,
	duration,
	trimStart,
	trimEnd,
	sourceDuration = 10,
	rate,
}: {
	id: string;
	startTime: number;
	duration: number;
	trimStart: number;
	trimEnd: number;
	sourceDuration?: number;
	rate?: number;
}): VideoElement {
	return {
		id,
		type: "video",
		mediaId: "media-1",
		name: id,
		startTime: (startTime * TICKS) as MediaTime,
		duration: (duration * TICKS) as MediaTime,
		trimStart: (trimStart * TICKS) as MediaTime,
		trimEnd: (trimEnd * TICKS) as MediaTime,
		sourceDuration: (sourceDuration * TICKS) as MediaTime,
		...(rate === undefined ? {} : { retime: { rate } }),
		params: {},
	};
}

const outgoing = video({
	id: "a",
	startTime: 5,
	duration: 7.7333,
	trimStart: 24.45,
	trimEnd: 10,
	sourceDuration: 42.1833,
});
const incoming = video({
	id: "b",
	startTime: 12.7333,
	duration: 5,
	trimStart: 32.1833,
	trimEnd: 5,
	sourceDuration: 42.1833,
});

describe("isSameSourceCut", () => {
	test("uses the source axis for constant-rate video", () => {
		const a = video({
			id: "a",
			startTime: 0,
			duration: 5,
			trimStart: 0,
			trimEnd: 10,
			sourceDuration: 20,
			rate: 2,
		});
		const b = video({
			id: "b",
			startTime: 5,
			duration: 5,
			trimStart: 10,
			trimEnd: 0,
			sourceDuration: 20,
			rate: 2,
		});
		expect(isSameSourceCut({ outgoing: a, incoming: b })).toBe(true);
	});
});

describe("resolveCodeTransitionLayout", () => {
	test("centers a same-source cut without modifying clips", () => {
		const before = structuredClone({ outgoing, incoming });
		const result = resolveCodeTransitionLayout({
			outgoing,
			incoming,
			duration: 1,
		});
		expect(result.layout).toBe("center");
		expect(result.startTime).toBeCloseTo(12.2333 * TICKS);
		expect(result.endTime).toBeCloseTo(13.2333 * TICKS);
		expect({ outgoing, incoming }).toEqual(before);
	});

	test("accepts a non-destructive cut for the same source", () => {
		const result = resolveCodeTransitionLayout({
			outgoing,
			incoming,
			duration: 1,
			layout: "cut",
		});
		expect(result.layout).toBe("cut");
		expect(result.startTime).toBeCloseTo(11.7333 * TICKS);
		expect(result.endTime).toBeCloseTo(12.7333 * TICKS);
	});

	test("keeps split-center as a non-destructive alias", () => {
		expect(
			resolveCodeTransitionLayout({
				outgoing,
				incoming,
				duration: 1,
				layout: "split-center",
			}),
		).toEqual(
			resolveCodeTransitionLayout({
				outgoing,
				incoming,
				duration: 1,
				layout: "center",
			}),
		);
	});

	test("keeps cut as auto for different sources", () => {
		expect(
			resolveCodeTransitionLayout({
				outgoing,
				incoming: { ...incoming, mediaId: "another" },
				duration: 1,
			}).layout,
		).toBe("cut");
	});

	test("supports centered transitions for image inputs", () => {
		const a = { ...outgoing, type: "image" as const };
		const b = { ...incoming, type: "image" as const };
		expect(
			resolveCodeTransitionLayout({
				outgoing: a,
				incoming: b,
				duration: 1,
				layout: "center",
			}).startTime,
		).toBeCloseTo(12.2333 * TICKS);
	});

	test("motion centers different sources without changing geometry or audio", () => {
		const a = { ...outgoing, isSourceAudioEnabled: true };
		const b = { ...incoming, mediaId: "other", isSourceAudioEnabled: true };
		const before = structuredClone({ a, b });
		const result = resolveCodeTransitionLayout({
			outgoing: a, incoming: b, duration: 1, inputPlayback: "motion",
		});
		expect(result.layout).toBe("center");
		expect(result.startTime).toBeCloseTo(12.2333 * TICKS);
		expect(result.endTime).toBeCloseTo(13.2333 * TICKS);
		expect({ a, b }).toEqual(before);
	});

	test("motion rejects cut windows and nonzero gaps instead of freezing", () => {
		for (const options of [
			{ layout: "cut" },
			{ incoming: { ...incoming, startTime: mediaTime({ ticks: incoming.startTime + 1 }) } },
		]) {
			expect(() => resolveCodeTransitionLayout({
				outgoing, incoming, duration: 1, inputPlayback: "motion", ...options,
			})).toThrow(/centered window/);
		}
	});

	test("motion rejects still images and frozen sources", () => {
		expect(() => resolveCodeTransitionLayout({
			outgoing: { ...outgoing, type: "image" }, incoming,
			duration: 1, inputPlayback: "motion",
		})).toThrow(/video inputs/);
		for (const inputs of [
			{ outgoing: { ...outgoing, freeze: true }, incoming },
			{ outgoing, incoming: { ...incoming, freeze: true } },
		]) {
			expect(() => resolveCodeTransitionLayout({
				...inputs, duration: 1, inputPlayback: "motion",
			})).toThrow(/freeze/);
		}
	});

	test("motion requires a full project frame on both sides", () => {
		expect(() => resolveCodeTransitionLayout({
			outgoing, incoming, duration: 0.05, inputPlayback: "motion",
			frameDuration: TICKS / 30,
		})).toThrow(/project frame/);
		expect(resolveCodeTransitionLayout({
			outgoing, incoming, duration: 0.05, inputPlayback: "motion",
			frameDuration: TICKS / 60,
		}).layout).toBe("center");
		expect(() => resolveCodeTransitionLayout({
			outgoing: { ...outgoing, duration: mediaTime({ ticks: 10 }) },
			incoming: { ...incoming, startTime: mediaTime({ ticks: outgoing.startTime + 10 }) },
			duration: 1, inputPlayback: "motion",
		})).toThrow(/project frame/);
	});

	test("motion rejects insufficient or unknown source footage within trims", () => {
		for (const sourceDuration of [undefined, mediaTime({ ticks: 32 * TICKS })]) {
			expect(() => resolveCodeTransitionLayout({
				outgoing: { ...outgoing, sourceDuration },
				incoming, duration: 1, inputPlayback: "motion",
			})).toThrow(/source footage/);
		}
		expect(() => resolveCodeTransitionLayout({
			outgoing, incoming: { ...incoming, trimEnd: mediaTime({ ticks: 10 * TICKS }) },
			duration: 1, inputPlayback: "motion",
		})).toThrow(/source footage/);
	});

	test("motion rejects keyframed source holds and invalid playback modes", () => {
		expect(() => resolveCodeTransitionLayout({
			outgoing: { ...outgoing, animations: {
				"retime.sourceTime": { keys: [
					{ id: "hold", time: mediaTime({ ticks: 0 }), value: 0, segmentToNext: "step", tangentMode: "flat" },
				] },
			} },
			incoming, duration: 1, inputPlayback: "motion",
		})).toThrow(/keyframed/);
		expect(() => resolveCodeTransitionLayout({
			outgoing, incoming, duration: 1, inputPlayback: "unknown",
		})).toThrow(/inputPlayback/);
	});

	test("rejects unknown layouts without changing clips", () => {
		expect(() =>
			resolveCodeTransitionLayout({
				outgoing,
				incoming,
				duration: 1,
				layout: "other",
			}),
		).toThrow(/layout/);
	});
});
