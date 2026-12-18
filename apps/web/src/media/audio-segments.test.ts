import { expect, test } from "bun:test";
import {
	detectActiveAudioSegments,
	resolveAudioSampleWindows,
} from "./audio-segments";

function samplesWithActiveRanges({
	duration,
	ranges,
	sampleRate = 1000,
}: {
	duration: number;
	ranges: Array<{ start: number; end: number }>;
	sampleRate?: number;
}) {
	const samples = new Float32Array(duration * sampleRate);
	for (const range of ranges) {
		samples.fill(0.1, range.start * sampleRate, range.end * sampleRate);
	}
	return { samples, sampleRate };
}

test("returns no segments for silence or sub-200ms blips", () => {
	const audio = samplesWithActiveRanges({
		duration: 2,
		ranges: [{ start: 0.5, end: 0.6 }],
	});
	expect(detectActiveAudioSegments(audio)).toEqual([]);
});

test("merges short pauses and pads active boundaries", () => {
	const audio = samplesWithActiveRanges({
		duration: 3,
		ranges: [
			{ start: 0.5, end: 1 },
			{ start: 1.4, end: 1.8 },
		],
	});
	expect(detectActiveAudioSegments(audio)).toEqual([{ start: 0.4, end: 1.9 }]);
});

test("keeps segments separated by a real silence", () => {
	const audio = samplesWithActiveRanges({
		duration: 3,
		ranges: [
			{ start: 0.2, end: 0.6 },
			{ start: 1.5, end: 1.9 },
		],
	});
	expect(detectActiveAudioSegments(audio)).toEqual([
		{ start: 0.1, end: 0.7 },
		{ start: 1.4, end: 2 },
	]);
});

test("splits long active audio into at most 5 second model inputs", () => {
	const audio = samplesWithActiveRanges({
		duration: 65,
		ranges: [{ start: 0, end: 65 }],
	});
	const segments = detectActiveAudioSegments(audio);
	expect(segments).toHaveLength(13);
	expect(segments[0]).toEqual({ start: 0, end: 5 });
	expect(segments.at(-1)).toEqual({ start: 60, end: 65 });
	expect(segments.every((segment) => segment.end - segment.start <= 5)).toBe(true);
});

test("samples a long range uniformly with eight five-second windows", () => {
	const windows = resolveAudioSampleWindows({ start: 0, end: 3600 });
	expect(windows).toHaveLength(8);
	expect(windows[0]).toEqual({ start: 222.5, end: 227.5 });
	expect(windows.at(-1)).toEqual({ start: 3372.5, end: 3377.5 });
	expect(windows.every((window) => window.end - window.start <= 5)).toBe(true);
});

test("covers short ranges contiguously instead of sampling gaps", () => {
	expect(resolveAudioSampleWindows({ start: 0, end: 25 })).toEqual([
		{ start: 0, end: 5 },
		{ start: 5, end: 10 },
		{ start: 10, end: 15 },
		{ start: 15, end: 20 },
		{ start: 20, end: 25 },
	]);
	expect(resolveAudioSampleWindows({ start: 12, end: 20 })).toEqual([
		{ start: 12, end: 17 },
		{ start: 17, end: 20 },
	]);
});

test("limits detection and padding to the requested range", () => {
	const audio = samplesWithActiveRanges({
		duration: 4,
		ranges: [{ start: 0, end: 4 }],
	});
	expect(detectActiveAudioSegments({ ...audio, start: 1, end: 3 })).toEqual([
		{ start: 1, end: 3 },
	]);
});
