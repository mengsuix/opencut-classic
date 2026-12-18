/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Browser AudioBuffer and asset fixtures only expose the fields used by the reader. */
import { expect, mock, test } from "bun:test";
import type { MediaAsset } from "@/media/types";

const samples = new Float32Array(2000);
samples.fill(0.1, 500, 1000);
const close = mock(async () => {});
const resolve = mock(async (_args: {
	asset: MediaAsset;
	audioContext: AudioContext;
	start?: number;
	end?: number;
}) => ({
	length: samples.length,
	numberOfChannels: 1,
	sampleRate: 1000,
	getChannelData: () => samples,
}) as unknown as AudioBuffer);
mock.module("@/media/audio", () => ({
	createAudioContext: () => ({ close }),
	resolveAudioBufferForAsset: resolve,
}));
const { readAudioForUnderstanding } = await import("./audio-understanding");

function audioAsset(duration: number): MediaAsset {
	return {
		id: "voice",
		name: "voice.wav",
		type: "audio",
		duration,
		file: new File(["audio"], "voice.wav"),
	} as MediaAsset;
}

test("plans without decoding and range-decodes one active sample as WAV", async () => {
	const asset = audioAsset(2);
	const plan = await readAudioForUnderstanding({ asset });
	expect(plan.windows).toEqual([{ start: 0, end: 2 }]);
	expect(plan.coverage).toBe("full");
	expect(resolve).toHaveBeenCalledTimes(0);

	const sample = await readAudioForUnderstanding({ asset, sampleIndex: 0 });
	if (!("dataUrl" in sample)) throw new Error("Expected an audible sample");
	expect(sample.segment).toEqual({ start: 0.4, end: 1.1 });
	expect(sample.dataUrl).toStartWith("data:audio/wav;base64,");
	const bytes = Buffer.from(sample.dataUrl.split(",")[1], "base64");
	expect(bytes.subarray(0, 4).toString()).toBe("RIFF");
	expect(bytes.subarray(8, 12).toString()).toBe("WAVE");
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(resolve.mock.calls[0][0].start).toBe(0);
	expect(resolve.mock.calls[0][0].end).toBe(2);
	expect(close).toHaveBeenCalledTimes(1);
});

test("samples a one-hour asset in five-second windows without decoding the whole file", async () => {
	resolve.mockClear();
	close.mockClear();
	const asset = audioAsset(3600);
	const plan = await readAudioForUnderstanding({ asset });
	expect(plan.windows).toHaveLength(8);
	expect(plan.windows[0]).toEqual({ start: 222.5, end: 227.5 });
	expect(plan.windows.at(-1)).toEqual({ start: 3372.5, end: 3377.5 });
	expect(plan.coverage).toBe("sampled");
	expect(resolve).toHaveBeenCalledTimes(0);

	const sample = await readAudioForUnderstanding({ asset, sampleIndex: 0 });
	if (!("dataUrl" in sample)) throw new Error("Expected an audible sample");
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(resolve.mock.calls[0][0].start).toBe(222.5);
	expect(resolve.mock.calls[0][0].end).toBe(227.5);
	expect(sample.segment).toEqual({ start: 222.9, end: 223.6 });
});
