import { beforeEach, expect, mock, test } from "bun:test";

const agentFetch = mock(async (_args: { path: string; init?: RequestInit }) => new Response());
const agentClient = await import("@/editor/ai/agent-client");
mock.module("@/editor/ai/agent-client", () => ({ ...agentClient, agentFetch }));
mock.module("@/core", () => ({
	EditorCore: { getInstance: () => { throw new Error("Editor not used in this test"); } },
}));
mock.module("@/media/processing", () => ({ processMediaAssets: mock() }));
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
const { generateSpeech } = await import("./service");

beforeEach(() => agentFetch.mockClear());

test("keeps the regular speech endpoint and defaults to normal speed", async () => {
	agentFetch.mockResolvedValue(new Response("audio", { headers: { "Content-Type": "audio/mpeg" } }));
	const generated = await generateSpeech({ text: "你好", referenceId: "voice-1", direction: "", format: "mp3" });
	expect(agentFetch).toHaveBeenCalledWith({
		path: "/api/agent/speech",
		init: expect.objectContaining({ method: "POST" }),
	});
	const request = agentFetch.mock.calls[0][0];
	expect(JSON.parse(String(request.init?.body))).toMatchObject({ speed: 1 });
	expect(generated.timestamps).toBeUndefined();
});

test("decodes timestamped audio and returns absolute word timings", async () => {
	const timestamps = [{ text: "Hello", start: 0, end: 0.5 }, { text: "world", start: 1, end: 1.5 }];
	agentFetch.mockResolvedValue(new Response(JSON.stringify({
		audioBase64: "YXVkaW8=",
		contentType: "audio/wav",
		timestamps,
	}), { headers: { "Content-Type": "application/json" } }));
	const generated = await generateSpeech({
		text: "Hello world",
		referenceId: "voice-1",
		direction: "",
		format: "wav",
		speed: 1.25,
		includeTimestamps: true,
	});
	const request = agentFetch.mock.calls[0][0];
	expect(request.path).toBe("/api/agent/speech/with-timestamps");
	expect(JSON.parse(String(request.init?.body))).toMatchObject({ speed: 1.25 });
	expect(await generated.blob.text()).toBe("audio");
	expect(generated.blob.type).toBe("audio/wav");
	expect(generated.timestamps).toEqual(timestamps);
});

test("uploads a one-shot reference asset with its transcript", async () => {
	agentFetch.mockResolvedValue(new Response("zero-shot", { headers: { "Content-Type": "audio/wav" } }));
	const referenceAudio = new File(["reference"], "reference.wav", { type: "audio/wav" });
	const generated = await generateSpeech({
		text: "新文案",
		referenceAudio,
		referenceText: "参考逐字稿",
		direction: "warm",
		format: "wav",
		speed: 1.5,
	});
	const request = agentFetch.mock.calls[0][0];
	expect(request.path).toBe("/api/agent/speech/zero-shot");
	const body = JSON.parse(String(request.init?.body));
	expect(body).toMatchObject({
		referenceText: "参考逐字稿",
		audioBase64: "cmVmZXJlbmNl",
		speed: 1.5,
	});
	expect(body).not.toHaveProperty("referenceId");
	expect(await generated.blob.text()).toBe("zero-shot");
});

test("sends a text voice description through the stateless zero-shot path", async () => {
	agentFetch.mockResolvedValue(new Response("designed", { headers: { "Content-Type": "audio/mpeg" } }));
	const generated = await generateSpeech({
		text: "New narration",
		voiceDescription: "soft gentle female narrator",
		language: "en",
		direction: "warm",
		format: "mp3",
		speed: 1.25,
	});
	const request = agentFetch.mock.calls[0][0];
	expect(request.path).toBe("/api/agent/speech/zero-shot");
	const body = JSON.parse(String(request.init?.body));
	expect(body).toMatchObject({
		voiceDescription: "soft gentle female narrator",
		language: "en",
		speed: 1.25,
	});
	expect(body).not.toHaveProperty("referenceId");
	expect(body).not.toHaveProperty("audioBase64");
	expect(await generated.blob.text()).toBe("designed");
});
