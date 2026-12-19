/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Isolated fixtures supply only the editor surface used by the service. */
import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";

const agentFetch = mock(async (_args: { path: string; init?: RequestInit }) => new Response());
const agentClient = await import("@/editor/ai/agent-client");
mock.module("@/editor/ai/agent-client", () => ({ ...agentClient, agentFetch }));
mock.module("@/core", () => ({
	EditorCore: { getInstance: () => { throw new Error("Editor must be supplied in this test"); } },
}));

const processed = {
	name: "音效.mp3",
	type: "audio" as const,
	duration: 2.5,
	file: new File(["audio"], "音效.mp3", { type: "audio/mpeg" }),
	url: "blob:sfx",
};
const processMediaAssets = mock(async () => [processed]);
mock.module("@/media/processing", () => ({ processMediaAssets }));
mock.module("@/wasm", () => ({
	TICKS_PER_SECOND: 1000,
	ZERO_MEDIA_TIME: 0,
	mediaTime: ({ ticks }: { ticks: number }) => ticks,
	mediaTimeFromSeconds: ({ seconds }: { seconds: number }) => seconds * 1000,
	mediaTimeToSeconds: ({ time }: { time: number }) => time / 1000,
	roundMediaTime: ({ time }: { time: number }) => Math.round(time),
	addMediaTime: ({ a, b }: { a: number; b: number }) => a + b,
	subMediaTime: ({ a, b }: { a: number; b: number }) => a - b,
	maxMediaTime: ({ a, b }: { a: number; b: number }) => Math.max(a, b),
	minMediaTime: ({ a, b }: { a: number; b: number }) => Math.min(a, b),
	clampMediaTime: ({ time, min, max }: { time: number; min: number; max: number }) => Math.min(max, Math.max(min, time)),
	roundFrameTime: ({ time }: { time: number }) => time,
	roundFrameTicks: ({ ticks }: { ticks: number }) => ticks,
	snapSeekMediaTime: ({ time }: { time: number }) => time,
	lastFrameMediaTime: ({ duration }: { duration: number }) => duration - 1,
	parseMediaTimecode: () => null,
}));

const addMediaAsset = mock(async () => ({ ...processed, id: "asset-1" }));
const insertElement = mock(() => "track-1");
const editor = {
	media: { addMediaAsset },
	project: { getActive: () => ({ metadata: { id: "project-1" } }) },
	timeline: { insertElement },
	playback: { getCurrentTime: () => 7000 },
} as unknown as EditorCore;
const download = spyOn(globalThis, "fetch");
const { generateSfxToTimeline } = await import("./service");

beforeEach(() => {
	agentFetch.mockClear();
	processMediaAssets.mockClear();
	addMediaAsset.mockClear();
	insertElement.mockClear();
	download.mockClear();
});

test("generates, imports and inserts an MP3 sound effect at the playhead", async () => {
	agentFetch.mockResolvedValue(new Response(JSON.stringify({
		url: "https://example.test/sfx.mp3",
		elapsedSeconds: 2.4,
	})));
	download.mockResolvedValue(new Response("audio", { headers: { "Content-Type": "audio/mpeg" } }));

	const result = await generateSfxToTimeline({
		prompt: "Thunder in the distance",
		duration: 2.5,
		loop: true,
		promptInfluence: 0.7,
		name: "远雷",
		editor,
	});

	const request = agentFetch.mock.calls[0][0];
	expect(request.path).toBe("/api/agent/sfx");
	expect(JSON.parse(String(request.init?.body))).toEqual({
		prompt: "Thunder in the distance",
		duration: 2.5,
		loop: true,
		prompt_influence: 0.7,
	});
	expect(download).toHaveBeenCalledWith("https://example.test/sfx.mp3");
	const file = processMediaAssets.mock.calls[0][0].files[0];
	expect(file.name).toBe("远雷.mp3");
	expect(file.type).toBe("audio/mpeg");
	expect(addMediaAsset).toHaveBeenCalledWith({ projectId: "project-1", asset: processed });
	expect(insertElement).toHaveBeenCalledWith({
		placement: { mode: "auto", trackType: "audio" },
		element: expect.objectContaining({
			mediaId: "asset-1",
			name: "音效.mp3",
			duration: 2500,
			startTime: 7000,
		}),
	});
	expect(result).toEqual({
		assetId: "asset-1",
		name: "音效.mp3",
		duration: 2.5,
		trackId: "track-1",
		elapsedSeconds: 2.4,
	});
});

test("surfaces gateway errors without downloading audio", async () => {
	agentFetch.mockResolvedValue(new Response(JSON.stringify({ detail: "模型任务失败" }), { status: 502 }));
	await expect(generateSfxToTimeline({
		prompt: "Thunder",
		duration: 5,
		loop: false,
		promptInfluence: 0.3,
		name: "雷声",
		editor,
	})).rejects.toThrow("模型任务失败");
	expect(download).not.toHaveBeenCalled();
});
