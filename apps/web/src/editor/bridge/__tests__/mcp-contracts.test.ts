/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, opencut/prefer-object-params -- Isolated MCP fixtures supply only the editor surface used by each handler. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { runInNewContext } from "node:vm";
import type { MediaAsset } from "@/media/types";
import type { EditorCore } from "@/core";
import type { SceneTracks, VideoElement } from "@/timeline/types";
import type { MediaTime } from "@/wasm";

mock.module("@/services/renderer/compositor/wasm-compositor", () => ({
	wasmCompositor: {},
}));
mock.module("opencut-wasm", () => ({ formatTimecode: () => "" }));
mock.module("@/editor/ai/reference-snapshot", () => ({
	describeSelectedElements: () => [],
}));
const loadHtml = mock(async (_args: { html: string; params: unknown; width: number; height: number; seconds?: number }) => ({ source: {} as OffscreenCanvas, width: 128, height: 72 }));
mock.module("@/services/renderer/nodes/html-node", () => ({
	HtmlNode: class {},
	extractHtmlParams: () => [],
	onHtmlContentSizeResolved: () => () => {},
	loadHtmlSource: loadHtml,
	isAnimatedHtml: ({ html }: { html: string }) => /@keyframes/.test(html),
	isScriptedHtml: ({ html }: { html: string }) => /<script/.test(html),
	resolveHtmlSize: ({ html }: { html: string }) => ({ width: Number(/data-width="(\d+)"/.exec(html)?.[1]), height: Number(/data-height="(\d+)"/.exec(html)?.[1]) }),
	getCachedHtmlContentSize: () => null,
}));
const agentClient = await import("@/editor/ai/agent-client");
mock.module("@/editor/ai/agent-client", () => ({ ...agentClient, GATEWAY_URL: "https://gateway.example", getGatewayToken: async () => "token" }));
const generatedAsset = (): Omit<MediaAsset, "id"> => ({ name: "fx.webm", type: "video", duration: 4, file: new File(["video"], "fx.webm", { type: "video/webm" }), url: "blob:fx", width: 1280, height: 720 });
const processAssets = mock(async () => [generatedAsset()]);
const saveAsset = mock(async (_args: { projectId: string; mediaAsset: MediaAsset }) => {});
const deleteAsset = mock(async (_args: { projectId: string; id: string }) => {});
const indexAsset = mock(async (_args: { projectId: string; mediaAsset: MediaAsset; indexed: boolean }) => {});
mock.module("@/media/processing", () => ({ processMediaAssets: processAssets }));
mock.module("@/services/storage/service", () => ({ storageService: { saveMediaAsset: saveAsset, deleteMediaAsset: deleteAsset, setMediaAssetIndexed: indexAsset } }));
const generatedSpeech = { assetId: "speech-1", name: "配音", duration: 2.5, trackId: "audio-1" };
const speechTimestamps = [{ text: "你好", start: 0, end: 0.5 }];
const generateSpeechToTimeline = mock(async (_args: { text: string; referenceId?: string; referenceAudio?: File; referenceText?: string; voiceDescription?: string; language?: string; direction: string; format: "mp3" | "wav"; speed: number; includeTimestamps: boolean; name: string; editor: EditorCore }) => ({ ...generatedSpeech, ...(_args.includeTimestamps ? { timestamps: speechTimestamps } : {}) }));
const speechVoices = { official: [{ id: "voice-1", title: "旁白", description: "", languages: ["zh"], sampleUrl: null, state: "trained", cloned: false }] };
const listSpeechVoices = mock(async () => speechVoices);
mock.module("@/services/speech/service", () => ({ generateSpeechToTimeline, listSpeechVoices }));
const generatedMusic = { assetId: "music-1", name: "配乐", duration: 30, trackId: "audio-1", elapsedSeconds: 510 };
const generateMusicToTimeline = mock(async (_args: { prompt: string; duration: number; name: string; editor: EditorCore }) => generatedMusic);
mock.module("@/services/music/service", () => ({ generateMusicToTimeline }));
const generatedSfx = { assetId: "sfx-1", name: "音效", duration: 5, trackId: "audio-1", elapsedSeconds: 2.4 };
const generateSfxToTimeline = mock(async (_args: { prompt: string; duration: number; loop: boolean; promptInfluence: number; name: string; editor: EditorCore }) => generatedSfx);
mock.module("@/services/sfx/service", () => ({ generateSfxToTimeline }));
let currentEditor: EditorCore;
mock.module("@/core", () => ({
	EditorCore: { getInstance: () => currentEditor },
}));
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
	clampMediaTime: ({
		time,
		min,
		max,
	}: {
		time: number;
		min: number;
		max: number;
	}) => Math.min(max, Math.max(min, time)),
	roundFrameTime: ({ time }: { time: number }) => time,
	roundFrameTicks: ({ ticks }: { ticks: number }) => ticks,
	snapSeekMediaTime: ({ time }: { time: number }) => time,
	lastFrameMediaTime: ({ duration }: { duration: number }) => duration - 1,
	parseMediaTimecode: () => null,
}));
const {
	BRIDGE_COMMANDS,
	buildSequenceResult,
	chunkSequenceFrames,
	resolveContactSheetLayout,
	resolveSequenceTimes,
} = await import("../registry");
const { registerDefaultMasks } = await import("@/masks");
const { UpsertKeyframeCommand } =
	await import("@/commands/timeline/element/keyframes/upsert-keyframe");
const { ReplaceRangeCommand } =
	await import("@/commands/timeline/element/replace-range");
const { SplitElementsCommand } =
	await import("@/commands/timeline/element/split-elements");
const { resolveMaskParamsAtTime } =
	await import("@/animation/mask-param-channel");
const { coerceParamValue, getParamNumericRange } = await import("@/params");
import type { Command } from "@/commands/base-command";
registerDefaultMasks();

test("video sampling defaults to eight frames and batches sheets by four", () => {
	expect(resolveSequenceTimes({ args: {}, durationSeconds: 80 })).toHaveLength(8);
	const frames = Array.from({ length: 24 }, (_, index) => ({
		time: index,
		canvas: {} as HTMLCanvasElement,
		signature: new Uint8Array(256),
	}));
	for (const [count, batches] of [[8, [4, 4]], [12, [4, 4, 4]], [24, [4, 4, 4, 4, 4, 4]]] as const) {
		const chunks = chunkSequenceFrames({ frames: frames.slice(0, count) });
		expect(chunks.map((chunk) => chunk.length)).toEqual([...batches]);
		if (count === 8) {
			const result = buildSequenceResult({
				sheets: chunks.map((chunk, index) => ({
					frames: chunk,
					canvas: {
						width: 964,
						height: 580,
						toDataURL: () => `data:image/jpeg;base64,sheet${index}`,
					} as unknown as HTMLCanvasElement,
				})),
				sampled: chunkSequenceFrames({ frames: frames.slice(0, count) }).flat(),
				kept: frames.slice(0, count),
			});
			expect(result.images).toHaveLength(2);
			expect(result.images.map((image) => image.frames)).toEqual([
				[0, 1, 2, 3],
				[4, 5, 6, 7],
			]);
		}
	}
});

test("contact sheets use 480px cells and cap the long edge at 2048px", () => {
	expect(resolveContactSheetLayout({ frameCount: 4, cellWidth: 480, cellHeight: 270 })).toMatchObject({
		columns: 2,
		rows: 2,
		width: 964,
		height: 580,
	});
	const vertical = resolveContactSheetLayout({
		frameCount: 4,
		cellWidth: 640,
		cellHeight: 1138,
	});
	expect(Math.max(vertical.width, vertical.height)).toBeLessThanOrEqual(2048);
	expect(vertical.columns).toBe(2);
	expect(vertical.rows).toBe(2);
});

function video(id: string, startTime = 5000): VideoElement {
	return {
		id,
		name: id,
		type: "video",
		mediaId: "source",
		params: {},
		startTime: startTime as MediaTime,
		duration: 2000 as MediaTime,
		trimStart: (startTime - 5000) as MediaTime,
		trimEnd: 0 as MediaTime,
	};
}
function fixture(elements: VideoElement[]) {
	const tracks: SceneTracks = {
		main: {
			id: "main",
			name: "main",
			type: "video",
			muted: false,
			hidden: false,
			elements,
		},
		overlay: [],
		audio: [],
	};
	const scene = { id: "scene", tracks };
	const writes = mock(
		({
			updates,
		}: {
			updates: Array<{ elementId: string; patch: Partial<VideoElement> }>;
		}) => {
			for (const update of updates) {
				const index = tracks.main.elements.findIndex(
					(e) => e.id === update.elementId,
				);
				const element = tracks.main.elements[index];
				tracks.main.elements[index] = {
					...element,
					...update.patch,
					params: { ...element.params, ...update.patch.params },
				};
			}
		},
	);
	const curves = mock(() => {});
	const execute = mock(({ command }: { command: Command }) =>
		command.execute(),
	);
	const upsert = mock(
		({
			keyframes,
		}: {
			keyframes: ConstructorParameters<typeof UpsertKeyframeCommand>[0][];
		}) => {
			for (const keyframe of keyframes)
				new UpsertKeyframeCommand(keyframe).execute();
		},
	);
	const project = {
		metadata: { id: "test", name: "test" },
		settings: { canvasSize: { width: 1280, height: 720 }, fps: 30 },
	};
	const editor = {
		scenes: {
			getActiveSceneOrNull: () => scene,
			getActiveScene: () => scene,
			getScenes: () => [scene],
		},
		project: { getActiveOrNull: () => project, getActive: () => project },
		timeline: {
			updateElements: writes,
			getTotalDuration: () => 9000,
			updateTracks: (next: SceneTracks) => {
				scene.tracks = next;
			},
			upsertKeyframes: upsert,
			updateKeyframeCurves: curves,
		},
		playback: {
			getCurrentTime: () => 0,
			getIsPlaying: () => false,
			getVolume: () => 1,
			isMuted: () => false,
		},
		selection: {
			getActiveSelectionKind: () => null,
			getSelectedElements: () => [],
			getSelectedKeyframes: () => [],
			getSelectedMaskPointSelection: () => null,
		},
		command: { canUndo: () => false, canRedo: () => false, execute },
		media: {
			getAssets: () => [
				{
					id: "source",
					name: "source",
					type: "video",
					duration: 100,
					width: 1280,
					height: 720,
				},
			],
		},
	} as unknown as EditorCore;
	currentEditor = editor;
	const run = (command: string, args: Record<string, unknown> = {}) =>
		BRIDGE_COMMANDS[command].run({ editor, args });
	return { tracks, writes, curves, run, editor, upsert, execute };
}

function pixel(canvas: Canvas, x: number, y: number) {
	return [...canvas.getContext("2d").getImageData(x, y, 1, 1).data];
}

function templateRasterizer(code: string, width = 80, height = 40, patterned = false) {
	const inputs = ["red", "blue"].map((color, index) => {
		const canvas = createCanvas(width, height);
		const ctx = canvas.getContext("2d");
		ctx.fillStyle = color;
		ctx.fillRect(0, 0, width, height);
		if (patterned) {
			ctx.fillStyle = index === 0 ? "lime" : "yellow";
			ctx.fillRect(width / 2, 0, width / 2, height);
		}
		return canvas;
	});
	const render = runInNewContext(`${code}; render`) as (
		ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>,
		frame: { inputs: typeof inputs; progress: number; width: number; height: number; params: { direction: string } },
	) => void;
	return (progress: number, direction = "clockwise") => {
		const canvas = createCanvas(width, height);
		render(canvas.getContext("2d"), { inputs, progress, width, height, params: { direction } });
		return canvas;
	};
}

describe("marks draft isolation", () => {
	let store: (typeof import("@/editor/ai/ai-chat-store"))["useAiChatStore"];

	beforeEach(async () => {
		({ useAiChatStore: store } = await import("@/editor/ai/ai-chat-store"));
		store.getState().clearReferences({ resetNumbering: true });
	});

	afterEach(() => store.getState().clearReferences({ resetNumbering: true }));

	function addMarks() {
		store.getState().addReference({ reference: { kind: "canvas", name: "区域", left: 0, top: 0, right: 1, bottom: 1, time: 1 } });
		store.getState().addReference({ reference: { kind: "time-range", name: "时间", startTime: 1, endTime: 2 } });
	}

	test("clears only named marks and preserves references added after reading", () => {
		const { run } = fixture([]);
		addMarks();
		expect(run("marks.get")).toMatchObject({ canvasRects: [{ id: "C1" }], timeRanges: [{ id: "T1" }] });
		addMarks();
		store.getState().addReference({ reference: { kind: "media", mediaId: "m", name: "素材", type: "image" } });
		expect(run("marks.clear", { refIds: ["C1", "T1", "M1", "C1", "unknown"], target: "canvasRects" })).toEqual({ cleared: "canvasRects", clearedRefIds: ["C1"] });
		expect(run("marks.clear", { refIds: ["C1", "T1", "M1"], target: "timeRanges" })).toEqual({ cleared: "timeRanges", clearedRefIds: ["T1"] });
		expect(run("marks.clear", { refIds: ["C1", "T1"] })).toEqual({ cleared: "all", clearedRefIds: [] });
		expect(store.getState().references.map((ref) => ref.refId)).toEqual(["C2", "T2", "M1"]);
	});

	test("cleanup for a sent snapshot never removes the next draft", () => {
		const { run } = fixture([]);
		addMarks();
		const sentIds = store.getState().references.map((ref) => ref.refId);
		store.getState().clearReferences();
		addMarks();
		expect(run("marks.clear", { refIds: sentIds })).toEqual({ cleared: "all", clearedRefIds: [] });
		expect(store.getState().references.map((ref) => ref.refId)).toEqual(["C2", "T2"]);
		expect(run("marks.clear", { refIds: ["C2", "T2"] })).toEqual({ cleared: "all", clearedRefIds: ["C2", "T2"] });
	});

	test("rejects unscoped or malformed cleanup before deleting anything", () => {
		const { run } = fixture([]);
		addMarks();
		for (const args of [{}, { target: "all" }, { refIds: null }, { refIds: "C1" }, { refIds: ["C1", 1] }, { refIds: ["C1", " "] }, ...["invalid", "", null, false, 1, {}, ["canvasRects"]].map((target) => ({ refIds: ["C1", "T1"], target }))]) {
			expect(() => run("marks.clear", args)).toThrow();
			expect(store.getState().references.map((ref) => ref.refId)).toEqual(["C1", "T1"]);
		}
		expect(run("marks.clear", { refIds: [] })).toEqual({ cleared: "all", clearedRefIds: [] });
	});
});

describe("MCP method contracts", () => {
	test("lists speech voices for referenceId discovery", async () => {
		listSpeechVoices.mockClear();
		const { run } = fixture([]);
		await expect(run("speech.list_voices")).resolves.toEqual(speechVoices);
		expect(listSpeechVoices).toHaveBeenCalledTimes(1);
	});

	test("generates speech onto the timeline and validates paid generation arguments", async () => {
		generateSpeechToTimeline.mockClear();
		const { run, editor } = fixture([]);
		await expect(run("speech.generate", {
			text: "  你好，世界  ",
			referenceId: " voice-1 ",
			direction: "warm, reassuring",
			format: "wav",
			speed: 1.25,
			includeTimestamps: true,
			name: "开场旁白",
		})).resolves.toEqual({ ...generatedSpeech, timestamps: speechTimestamps });
		expect(generateSpeechToTimeline).toHaveBeenLastCalledWith({
			text: "你好，世界",
			referenceId: "voice-1",
			direction: "warm, reassuring",
			format: "wav",
			speed: 1.25,
			includeTimestamps: true,
			name: "开场旁白",
			editor,
		});
		await run("speech.generate", { text: "默认格式", referenceId: "voice-1" });
		expect(generateSpeechToTimeline).toHaveBeenLastCalledWith({
			text: "默认格式",
			referenceId: "voice-1",
			direction: "",
			format: "mp3",
			speed: 1,
			includeTimestamps: false,
			name: expect.stringMatching(/^配音 \d{6}$/),
			editor,
		});
		for (const args of [
			{ text: " ", referenceId: "voice-1" },
			{ text: "旁白", referenceId: " " },
			{ text: "旁白", referenceId: "voice-1", format: "ogg" },
			{ text: "旁白", referenceId: "voice-1", speed: 0.4 },
			{ text: "旁白", referenceId: "voice-1", speed: 2.1 },
		]) {
			await expect(run("speech.generate", args)).rejects.toThrow();
		}
		expect(generateSpeechToTimeline).toHaveBeenCalledTimes(2);
	});

	test("generates one-shot speech from a reference asset without creating a cloud voice", async () => {
		generateSpeechToTimeline.mockClear();
		const { run, editor } = fixture([]);
		const audio = new File(["reference"], "reference.wav", { type: "audio/wav" });
		editor.media.getAssets = () => [
			{ id: "audio-ref", name: audio.name, type: "audio", duration: 12, file: audio } as MediaAsset,
			{ id: "video-ref", name: "video", type: "video", duration: 12, file: new File(["video"], "video.mp4") } as MediaAsset,
		];
		await run("speech.generate", {
			text: "单次参考音频配音",
			referenceAssetId: "audio-ref",
			referenceText: "这是参考音频的逐字稿。",
		});
		expect(generateSpeechToTimeline).toHaveBeenCalledWith(expect.objectContaining({
			referenceAudio: audio,
			referenceText: "这是参考音频的逐字稿。",
		}));
		expect(generateSpeechToTimeline.mock.calls[0][0]).not.toHaveProperty("referenceId");
		for (const args of [
			{ text: "缺少逐字稿", referenceAssetId: "audio-ref" },
			{ text: "路径冲突", referenceId: "voice-1", referenceAssetId: "audio-ref", referenceText: "逐字稿" },
			{ text: "缺少音色", referenceText: "逐字稿" },
			{ text: "错误素材", referenceAssetId: "video-ref", referenceText: "逐字稿" },
		]) {
			await expect(run("speech.generate", args)).rejects.toThrow();
		}
		expect(generateSpeechToTimeline).toHaveBeenCalledTimes(1);
	});

	test("generates a stateless voice from a text description", async () => {
		generateSpeechToTimeline.mockClear();
		const { run, editor } = fixture([]);
		await run("speech.generate", {
			text: "文字设计音色",
			voiceDescription: "soft gentle female narrator",
			language: "en",
		});
		expect(generateSpeechToTimeline).toHaveBeenCalledWith(expect.objectContaining({
			voiceDescription: "soft gentle female narrator",
			language: "en",
			editor,
		}));
		for (const args of [
			{ text: "路径冲突", referenceId: "voice-1", voiceDescription: "soft voice" },
			{ text: "缺少音色" },
		]) {
			await expect(run("speech.generate", args)).rejects.toThrow();
		}
		expect(generateSpeechToTimeline).toHaveBeenCalledTimes(1);
	});

	test("generates instrumental music through MCP and validates paid generation arguments", async () => {
		generateMusicToTimeline.mockClear();
		const { run, editor } = fixture([]);
		await expect(run("music.generate", {
			prompt: "  极简钢琴与弦乐，80 BPM，平稳铺底  ",
			duration: 30,
			name: "片头配乐",
		})).resolves.toEqual(generatedMusic);
		expect(generateMusicToTimeline).toHaveBeenLastCalledWith({
			prompt: "极简钢琴与弦乐，80 BPM，平稳铺底",
			duration: 30,
			name: "片头配乐",
			editor,
		});
		await run("music.generate", { prompt: "轻松的企业配乐" });
		expect(generateMusicToTimeline).toHaveBeenLastCalledWith({
			prompt: "轻松的企业配乐",
			duration: 60,
			name: expect.stringMatching(/^配乐 \d{6}$/),
			editor,
		});
		for (const args of [
			{},
			{ prompt: " " },
			{ prompt: "乐".repeat(1001) },
			{ prompt: "配乐", duration: 9 },
			{ prompt: "配乐", duration: 601 },
			{ prompt: "配乐", duration: 10.5 },
			{ prompt: "配乐", duration: Number.NaN },
			{ prompt: "配乐", duration: "60" },
		]) {
			await expect(run("music.generate", args)).rejects.toThrow();
		}
		expect(generateMusicToTimeline).toHaveBeenCalledTimes(2);
	});

	test("generates sound effects through MCP and validates paid generation arguments", async () => {
		generateSfxToTimeline.mockClear();
		const { run, editor } = fixture([]);
		await expect(run("sfx.generate", {
			prompt: "  脚步靠近，然后金属门打开  ",
			duration: 1.5,
			loop: true,
			promptInfluence: 0.7,
			name: "脚步与门",
		})).resolves.toEqual(generatedSfx);
		expect(generateSfxToTimeline).toHaveBeenLastCalledWith({
			prompt: "脚步靠近，然后金属门打开",
			duration: 1.5,
			loop: true,
			promptInfluence: 0.7,
			name: "脚步与门",
			editor,
		});
		await run("sfx.generate", { prompt: "远处雷声" });
		expect(generateSfxToTimeline).toHaveBeenLastCalledWith({
			prompt: "远处雷声",
			duration: 5,
			loop: false,
			promptInfluence: 0.3,
			name: expect.stringMatching(/^音效 \d{6}$/),
			editor,
		});
		for (const args of [
			{},
			{ prompt: " " },
			{ prompt: "声".repeat(451) },
			{ prompt: "音效", duration: 0.4 },
			{ prompt: "音效", duration: 30.1 },
			{ prompt: "音效", duration: Number.NaN },
			{ prompt: "音效", duration: "5" },
			{ prompt: "音效", loop: "false" },
			{ prompt: "音效", promptInfluence: -0.1 },
			{ prompt: "音效", promptInfluence: 1.1 },
			{ prompt: "音效", promptInfluence: Number.NaN },
		]) {
			await expect(run("sfx.generate", args)).rejects.toThrow();
		}
		expect(generateSfxToTimeline).toHaveBeenCalledTimes(2);
	});

	test("rejects a second mask before writing state", () => {
		const { tracks, writes, run } = fixture([video("a")]);
		const args = { trackId: "main", elementId: "a", maskType: "rectangle" };
		run("masks.add", args);
		expect(writes).toHaveBeenCalledTimes(1);
		expect(() => run("masks.add", args)).toThrow(/Only one mask/);
		expect(writes).toHaveBeenCalledTimes(1);
		expect(tracks.main.elements[0].masks).toHaveLength(1);
	});

	test("lists mask ranges in raw storage units, not UI percent", () => {
		const { run } = fixture([]);
		const result = run("masks.list") as {
			masks: Array<{
				type: string;
				params: Array<{
					key: string;
					max?: number;
					min?: number;
					displayMultiplier?: number;
				}>;
			}>;
		};
		const params = result.masks.find(
			(mask) => mask.type === "rectangle",
		)!.params;
		const centerX = params.find((param) => param.key === "centerX")!;
		expect(centerX.max).toBe(1);
		expect(centerX.min).toBe(-1);
		expect(centerX.displayMultiplier).toBeUndefined();
	});

	test("returns curve handles in seconds and round-trips their offsets", () => {
		const element = video("a");
		const key = {
			id: "key",
			time: 1000 as MediaTime,
			value: 0.5,
			segmentToNext: "bezier" as const,
			tangentMode: "broken" as const,
			leftHandle: { dt: -250 as MediaTime, dv: -0.1 },
			rightHandle: { dt: 500 as MediaTime, dv: 0.2 },
		};
		element.animations = {
			opacity: { keys: [key] },
			"effects.color.params.tint": { r: { keys: [key] } },
		};
		const { run, curves } = fixture([element]);
		type SerializedKey = {
			time: number;
			leftHandle: { dt: number; dv: number };
			rightHandle: { dt: number; dv: number };
		};
		const state = run("state.get") as {
			tracks: {
				main: {
					elements: Array<{
						animations: {
							opacity: { keys: SerializedKey[] };
							"effects.color.params.tint": { r: { keys: SerializedKey[] } };
						};
					}>;
				};
			};
		};
		const animations = state.tracks.main.elements[0].animations;
		const serialized = animations.opacity.keys[0];
		expect(serialized.time).toBe(6);
		expect(serialized.leftHandle).toEqual({ dt: -0.25, dv: -0.1 });
		expect(serialized.rightHandle).toEqual({ dt: 0.5, dv: 0.2 });
		expect(
			animations["effects.color.params.tint"].r.keys[0].leftHandle.dt,
		).toBe(-0.25);
		run("keyframes.update_curves", {
			keyframes: [
				{
					trackId: "main",
					elementId: "a",
					propertyPath: "opacity",
					componentKey: "value",
					keyframeId: "key",
					patch: {
						leftHandle: serialized.leftHandle,
						rightHandle: serialized.rightHandle,
					},
				},
			],
		});
		const written = (
			curves.mock.calls as unknown as Array<
				[{ keyframes: Array<{ patch: unknown }> }]
			>
		)[0][0].keyframes[0].patch;
		expect(written).toEqual({
			leftHandle: key.leftHandle,
			rightHandle: key.rightHandle,
		});
	});

	test("discovers fixed templates and their parameter contracts without exposing code", () => {
		const { run } = fixture([]);
		const commands = run("commands.list") as Array<{ name: string; description: string }>;
		expect(commands.find((item) => item.name === "transitions.list_templates")).toBeDefined();
		expect(commands.find((item) => item.name === "transitions.apply_template")?.description).toContain("fixed implementation and does not accept code");
		expect(commands.find((item) => item.name === "transitions.apply_template")?.description).not.toContain("read-only");
		const { templates } = run("transitions.list_templates") as {
			templates: Array<{ id: string; defaultInputPlayback: string; params: object; code?: string }>;
		};
		expect(templates.map((item) => item.id)).toEqual(["pointer-scan", "rotate"]);
		for (const template of templates) {
			expect(template).not.toHaveProperty("codeReadOnly");
			expect(template.code).toBeUndefined();
			expect(template.params).toEqual({ direction: { type: "string", values: ["clockwise", "counterclockwise"], default: "clockwise" } });
		}
		expect(templates.map((item) => item.defaultInputPlayback)).toEqual(["timeline", "motion"]);
	});

	test("applies pinned templates once with validated dynamics and no geometry or audio changes", () => {
		for (const templateId of ["pointer-scan", "rotate"]) {
			const { tracks, writes, run } = fixture([
				{ ...video("a"), isSourceAudioEnabled: true },
				{ ...video("b", 7000), isSourceAudioEnabled: true },
				video("c", 9000),
			]);
			const before = tracks.main.elements.map(({ params: _params, ...element }) => element);
			const result = run("transitions.apply_template", { templateId, trackId: "main", elementId: "a", duration: 1 });
			expect(result).toMatchObject({
				templateId, type: "custom", layout: "center",
				inputPlayback: templateId === "rotate" ? "motion" : "timeline",
				sampling: { audioRetimed: false },
				adjustment: { timelineShortenedBy: 0, shiftedFollowingElements: 0 },
			});
			expect(writes).toHaveBeenCalledTimes(1);
			expect(tracks.main.elements.map(({ params: _params, ...element }) => element)).toEqual(before);
			expect(tracks.main.elements[0].params).toMatchObject({
				"transition.templateId": templateId,
				"transition.param.direction": "clockwise",
			});
			const code = tracks.main.elements[0].params["transition.code"];
			run("transitions.apply_template", { templateId, trackId: "main", elementId: "a", duration: 1, params: { direction: "counterclockwise" } });
			expect(tracks.main.elements[0].params["transition.code"]).toBe(code);
			expect(tracks.main.elements[0].params["transition.param.direction"]).toBe("counterclockwise");
		}
	});

	test("rejects unknown template ids, parameters and types before any state changes", () => {
		const { tracks, writes, run, execute } = fixture([video("a"), video("b", 7000)]);
		const before = structuredClone(tracks);
		const args = { templateId: "rotate", trackId: "main", elementId: "a", duration: 1 };
		for (const invalid of [
			{ templateId: "unknown" }, { templateId: false },
			{ params: null }, { params: [] }, { params: "clockwise" },
			{ params: { needleColor: "red" } }, { params: { direction: false } },
			{ params: { direction: "left" } }, { code: "function render() {}" },
			{ duration: NaN }, { duration: "1" }, { inputPlayback: "invalid" },
			{ layout: false }, { layout: "unknown" }, { trackId: 1 }, { elementId: false },
		]) {
			expect(() => run("transitions.apply_template", { ...args, ...invalid })).toThrow();
			expect(tracks).toEqual(before);
		}
		expect(writes).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	test("template motion restrictions reuse the existing layout validation and timeline can be explicit", () => {
		const { tracks, writes, run } = fixture([video("a"), video("b", 7000)]);
		const args = { templateId: "rotate", trackId: "main", elementId: "a", duration: 1 };
		expect(() => run("transitions.apply_template", { ...args, layout: "cut" })).toThrow(/motion/);
		expect(writes).not.toHaveBeenCalled();
		tracks.main.elements[0] = { ...video("a"), type: "image" };
		expect(() => run("transitions.apply_template", args)).toThrow(/video inputs/);
		expect(writes).not.toHaveBeenCalled();
		expect(run("transitions.apply_template", { ...args, inputPlayback: "timeline", layout: "cut" })).toMatchObject({ inputPlayback: "timeline", layout: "cut" });
	});

	test("free code overwrites template identity and stale template parameters", () => {
		const { tracks, run } = fixture([video("a"), video("b", 7000)]);
		const args = { trackId: "main", elementId: "a", duration: 1 };
		run("transitions.apply_template", { ...args, templateId: "rotate" });
		run("code_render.apply", { ...args, mode: "transition", code: "function render() {}" });
		expect(tracks.main.elements[0].params).toMatchObject({
			"transition.templateId": "",
			"transition.param.direction": "", "transition.inputPlayback": "timeline",
		});
		run("transitions.apply_template", { ...args, templateId: "rotate" });
		const transitionParams = { ...tracks.main.elements[0].params };
		run("code_render.apply", { ...args, mode: "effect", code: "function render() {}" });
		expect(tracks.main.elements[0].params).toMatchObject(transitionParams);
	});

	test("general patches allow free transition code edits and clear stale template identity", () => {
		const { tracks, run } = fixture([video("a"), video("b", 7000)]);
		const args = { templateId: "rotate", trackId: "main", elementId: "a", duration: 1 };
		const patch = (params: Record<string, string | number>) => run("timeline.update_elements", {
			updates: [{ trackId: "main", elementId: "a", patch: { params } }],
		});
		run("transitions.apply_template", args);
		patch({ opacity: 0.75 });
		expect(tracks.main.elements[0].params["transition.templateId"]).toBe("rotate");
		patch({ "transition.code": "function render() {}" });
		expect(tracks.main.elements[0].params).toMatchObject({ "transition.templateId": "", "transition.code": "function render() {}", opacity: 0.75 });
		run("transitions.apply_template", args);
		patch({ "transition.type": "fade" });
		expect(tracks.main.elements[0].params).toMatchObject({ "transition.templateId": "", "transition.type": "fade" });
	});

	test("fixed scan pixels start at top with aligned clockwise/counterclockwise pointers and clean endpoints", () => {
		const { run, tracks } = fixture([video("a"), video("b", 7000)]);
		run("transitions.apply_template", { templateId: "pointer-scan", trackId: "main", elementId: "a", duration: 1 });
		const draw = templateRasterizer(String(tracks.main.elements[0].params["transition.code"]));
		const clockwise = draw(0.25);
		expect(pixel(clockwise, 65, 5)).toEqual([0, 0, 255, 255]);
		expect(pixel(clockwise, 65, 35)).toEqual([255, 0, 0, 255]);
		expect(pixel(clockwise, 78, 20).slice(0, 3).every((channel) => channel > 100)).toBe(true);
		const counterclockwise = draw(0.25, "counterclockwise");
		expect(pixel(counterclockwise, 15, 5)).toEqual([0, 0, 255, 255]);
		expect(pixel(counterclockwise, 65, 5)).toEqual([255, 0, 0, 255]);
		expect(pixel(counterclockwise, 1, 20).slice(0, 3).every((channel) => channel > 100)).toBe(true);
		for (const direction of ["clockwise", "counterclockwise"]) {
			expect(pixel(draw(0, direction), 40, 1)).toEqual([255, 0, 0, 255]);
			expect(pixel(draw(1, direction), 40, 1)).toEqual([0, 0, 255, 255]);
			const half = draw(0.5, direction);
			expect(pixel(half, 65, 5)).toEqual(direction === "clockwise" ? [0, 0, 255, 255] : [255, 0, 0, 255]);
			expect(pixel(half, 15, 5)).toEqual(direction === "clockwise" ? [255, 0, 0, 255] : [0, 0, 255, 255]);
			let previousCount = 0;
			for (const progress of [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1]) {
				const data = draw(progress, direction).getContext("2d").getImageData(0, 0, 80, 40).data;
				let blueCount = 0;
				for (let i = 0; i < data.length; i += 4) {
					if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 255) blueCount++;
				}
				expect(blueCount).toBeGreaterThan(previousCount);
				previousCount = blueCount;
			}
		}
		expect([...draw(0.25).getContext("2d").getImageData(0, 0, 80, 40).data]).toEqual([...clockwise.getContext("2d").getImageData(0, 0, 80, 40).data]);
	});

	test("scan replaces swept pixels with transparent and translucent incoming pixels", () => {
		const { run, tracks } = fixture([video("a"), video("b", 7000)]);
		run("transitions.apply_template", { templateId: "pointer-scan", trackId: "main", elementId: "a", duration: 1 });
		const render = runInNewContext(`${tracks.main.elements[0].params["transition.code"]}; render`);
		const a = createCanvas(80, 40);
		a.getContext("2d").fillStyle = "red";
		a.getContext("2d").fillRect(0, 0, 80, 40);
		const b = createCanvas(80, 40);
		b.getContext("2d").fillStyle = "rgba(0, 0, 255, 0.5)";
		b.getContext("2d").fillRect(10, 10, 60, 20);
		for (const direction of ["clockwise", "counterclockwise"]) {
			const x = direction === "clockwise" ? 65 : 15;
			for (const progress of [0.25, 0.5, 0.75, 0.999, 1]) {
				const canvas = createCanvas(80, 40);
				render(canvas.getContext("2d"), { inputs: [a, b], progress, width: 80, height: 40, params: { direction } });
				expect(pixel(canvas, x, 5)).toEqual([0, 0, 0, 0]);
				expect(pixel(canvas, x, 15)).toEqual(pixel(b, x, 15));
				if (progress === 0.25) expect(pixel(canvas, 80 - x, 5)).toEqual([255, 0, 0, 255]);
			}
		}
	});

	for (const retainSide of ["both", "left", "right"] as const) {
		test(`split ${retainSide} keeps transition only at the original end through undo/redo`, () => {
			const { editor, run } = fixture([
				{ ...video("a"), params: { opacity: 0.7 }, isSourceAudioEnabled: true },
				video("b", 7000),
			]);
			run("transitions.apply_template", { templateId: "pointer-scan", trackId: "main", elementId: "a", duration: 0.36 });
			const before = editor.scenes.getActiveScene().tracks;
			const originalParams = { ...before.main.elements[0].params };
			const command = new SplitElementsCommand({
				elements: [{ trackId: "main", elementId: "a" }], splitTime: 6000 as MediaTime, retainSide,
			});
			const checkSplit = () => {
				const elements = editor.scenes.getActiveScene().tracks.main.elements;
				expect(elements).toHaveLength(retainSide === "both" ? 3 : 2);
				expect(elements.at(-1)).toBe(before.main.elements[1]);
				for (const part of elements.slice(0, -1)) {
					const isLeft = part.startTime === 5000;
					expect(part.params).toEqual(isLeft ? { opacity: 0.7 } : originalParams);
					expect(part).toMatchObject({
						startTime: isLeft ? 5000 : 6000, duration: 1000,
						trimStart: isLeft ? 0 : 1000, trimEnd: isLeft ? 1000 : 0,
						isSourceAudioEnabled: true,
					});
				}
				expect(before.main.elements[0].params).toEqual(originalParams);
			};
			command.execute();
			checkSplit();
			command.undo();
			expect(editor.scenes.getActiveScene().tracks).toBe(before);
			command.redo();
			checkSplit();
		});
	}

	test("fixed rotate covers every pixel throughout both directions without black or transparent flashes", () => {
		const { run, tracks } = fixture([video("a"), video("b", 7000)]);
		run("transitions.apply_template", { templateId: "rotate", trackId: "main", elementId: "a", duration: 1 });
		const code = String(tracks.main.elements[0].params["transition.code"]);
		for (const [width, height] of [[80, 40], [40, 80], [80, 80]]) {
			const draw = templateRasterizer(code, width, height);
			for (const direction of ["clockwise", "counterclockwise"]) {
				for (const progress of [0, 0.001, 0.1, 0.25, 0.5, 0.75, 0.9, 0.999, 1]) {
					const data = draw(progress, direction).getContext("2d").getImageData(0, 0, width, height).data;
					for (let i = 0; i < data.length; i += 4) {
						expect(data[i + 3]).toBe(255);
						expect(data[i] + data[i + 2]).toBeGreaterThan(250);
					}
				}
				expect(pixel(draw(0, direction), 1, 1)).toEqual([255, 0, 0, 255]);
				expect(pixel(draw(1, direction), 1, 1)).toEqual([0, 0, 255, 255]);
			}
		}
		const draw = templateRasterizer(code, 80, 40, true);
		expect(pixel(draw(0.5), 40, 5)).toEqual(pixel(draw(0.5, "counterclockwise"), 40, 35));
		expect(pixel(draw(0.5), 40, 5)).not.toEqual(pixel(draw(0.5, "counterclockwise"), 40, 5));
	});

	test("real code_render handler centers a same-source cut without moving clips", () => {
		const { tracks, writes, run } = fixture([
			video("a"),
			video("b", 7000),
			video("c", 9000),
		]);
		const before = tracks.main.elements.map((e) => [
			e.startTime,
			e.duration,
			e.trimStart,
			e.trimEnd,
		]);
		const result = run("code_render.apply", {
			mode: "transition",
			trackId: "main",
			elementId: "a",
			duration: 1,
			code: "function render(ctx, frame) {}",
		}) as { layout: string; startTime: number; endTime: number };
		expect(result).toMatchObject({
			layout: "center",
			startTime: 6.5,
			endTime: 7.5,
		});
		expect(
			tracks.main.elements.map((e) => [
				e.startTime,
				e.duration,
				e.trimStart,
				e.trimEnd,
			]),
		).toEqual(before);
		expect(writes).toHaveBeenCalledTimes(1);
		expect(tracks.main.elements[0].params["transition.layout"]).toBe("center");
	});

	test("motion command persists centered sampling without changing timeline or audio", () => {
		const { tracks, writes, run } = fixture([
			{ ...video("a"), isSourceAudioEnabled: true },
			{ ...video("b", 7000), isSourceAudioEnabled: true },
			video("c", 9000),
		]);
		const before = tracks.main.elements.map(({ params: _params, ...element }) => element);
		const result = run("code_render.apply", {
			mode: "transition", trackId: "main", elementId: "a", duration: 1,
			code: "function render() {}", inputPlayback: "motion",
		});
		expect(result).toMatchObject({
			inputPlayback: "motion", layout: "center", startTime: 6.5, endTime: 7.5,
			sampling: {
				strategy: "window-relative", audioRetimed: false,
				outgoing: { startTime: 6.5, endTime: 7, endExclusive: true },
				incoming: { startTime: 7, endTime: 7.5, endExclusive: true },
			},
			adjustment: { timelineShortenedBy: 0, shiftedFollowingElements: 0 },
		});
		expect(tracks.main.elements[0].params["transition.inputPlayback"]).toBe("motion");
		expect(tracks.main.elements.map(({ params: _params, ...element }) => element)).toEqual(before);
		expect(writes).toHaveBeenCalledTimes(1);
	});

	test("default timeline overwrites stale motion but effects preserve its parameter", () => {
		const { tracks, run } = fixture([video("a"), video("b", 7000)]);
		const args = {
			mode: "transition", trackId: "main", elementId: "a", duration: 1,
			code: "function render() {}",
		};
		run("code_render.apply", { ...args, inputPlayback: "motion" });
		expect(run("code_render.apply", args)).toMatchObject({
			inputPlayback: "timeline", sampling: { strategy: "timeline-clamped" },
		});
		expect(tracks.main.elements[0].params["transition.inputPlayback"]).toBe("timeline");
		run("code_render.apply", { ...args, inputPlayback: "motion" });
		run("code_render.apply", { ...args, mode: "effect" });
		expect(tracks.main.elements[0].params["transition.inputPlayback"]).toBe("motion");
	});

	test("motion rejects invalid windows and frozen inputs before mutation", () => {
		for (const options of [
			{ args: { layout: "cut" } },
			{ incoming: { ...video("b", 7000), startTime: 7001 as MediaTime } },
			{ outgoing: { ...video("a"), freeze: true } },
			{ incoming: { ...video("b", 7000), freeze: true } },
			{ outgoing: { ...video("a"), sourceDuration: 1000 as MediaTime } },
			{ args: { duration: 0.05 } },
		]) {
			const { tracks, writes, run } = fixture([
				options.outgoing ?? video("a"), options.incoming ?? video("b", 7000),
			]);
			const before = structuredClone(tracks);
			expect(() => run("code_render.apply", {
				mode: "transition", trackId: "main", elementId: "a", duration: 1,
				code: "function render() {}", inputPlayback: "motion", ...options.args,
			})).toThrow(/motion/);
			expect(writes).not.toHaveBeenCalled();
			expect(tracks).toEqual(before);
		}
	});

	test("motion rejects unknown source footage and still images before mutation", () => {
		const { writes, run, editor } = fixture([video("a"), video("b", 7000)]);
		spyOn(editor.media, "getAssets").mockReturnValue([]);
		const args = {
			mode: "transition", trackId: "main", elementId: "a", duration: 1,
			code: "function render() {}", inputPlayback: "motion",
		};
		expect(() => run("code_render.apply", args)).toThrow(/source footage/);
		expect(writes).not.toHaveBeenCalled();
		const imageFixture = fixture([video("a"), video("b", 7000)]);
		imageFixture.tracks.main.elements[0] = { ...video("a"), type: "image" };
		expect(() => imageFixture.run("code_render.apply", args)).toThrow(/video inputs/);
		expect(imageFixture.writes).not.toHaveBeenCalled();
	});

	test("inputPlayback is rejected in other modes and invalid values never write", () => {
		const { writes, run, execute } = fixture([video("a"), video("b", 7000)]);
		for (const mode of ["generator", "effect"]) {
			expect(() => run("code_render.apply", {
				mode, trackId: "main", elementId: "a", duration: 1,
				code: "function render() {}", inputPlayback: "motion",
			})).toThrow(/transition mode/);
		}
		for (const inputPlayback of ["invalid", false, null]) {
			expect(() => run("code_render.apply", {
				mode: "transition", trackId: "main", elementId: "a", duration: 1,
				code: "function render() {}", inputPlayback,
			})).toThrow(/inputPlayback/);
		}
		expect(writes).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	test("motion command uses the current rational project frame rate", () => {
		const { run, editor } = fixture([video("a"), video("b", 7000)]);
		editor.project.getActive().settings.fps = { numerator: 60, denominator: 1 };
		expect(run("code_render.apply", {
			mode: "transition", trackId: "main", elementId: "a", duration: 0.05,
			code: "function render() {}", inputPlayback: "motion",
		})).toMatchObject({ inputPlayback: "motion" });
	});

	test("mask keyframes preserve stored fractions through the real command and resolver", () => {
		const { run, editor, upsert } = fixture([video("a")]);
		const { maskId } = run("masks.add", {
			trackId: "main",
			elementId: "a",
			maskType: "rectangle",
		}) as { maskId: string };
		const propertyPath = `masks.${maskId}.params.width`;
		run("keyframes.upsert", {
			keyframes: [
				{
					trackId: "main",
					elementId: "a",
					propertyPath,
					time: 5,
					value: 0.2,
					interpolation: "linear",
				},
				{
					trackId: "main",
					elementId: "a",
					propertyPath,
					time: 7,
					value: 0.8,
					interpolation: "linear",
				},
			],
		});
		expect(upsert).toHaveBeenCalledTimes(1);
		const element = editor.scenes.getActiveScene().tracks.main.elements[0];
		const mask = element.masks![0];
		if (mask.type !== "rectangle") throw new Error("Unexpected mask type");
		for (const [localTime, width] of [
			[0, 0.2],
			[1000, 0.5],
			[2000, 0.8],
		]) {
			expect(
				resolveMaskParamsAtTime({
					maskId,
					params: mask.params,
					animations: element.animations,
					localTime,
				}).width,
			).toBeCloseTo(width);
		}
	});

	test("percent ranges are storage-space and ordinary numeric params are unchanged", () => {
		const param = {
			key: "x",
			label: "X",
			type: "number" as const,
			default: 0,
			min: -100,
			max: 100,
			step: 1,
			displayMultiplier: 100,
		};
		expect(getParamNumericRange({ param })).toEqual({
			min: -1,
			max: 1,
			step: 0.01,
		});
		expect(coerceParamValue({ param, value: -0.495 })).toBeLessThan(-0.48);
		expect(coerceParamValue({ param, value: 0.8 })).toBeCloseTo(0.8);
		expect(
			coerceParamValue({ param: { ...param, displayMultiplier: 1 }, value: 8 }),
		).toBe(8);
		expect(coerceParamValue({ param, value: Infinity })).toBeNull();
	});

	test("invalid keyframe paths and values reject the whole batch before writes", () => {
		for (const invalid of [
			{ propertyPath: "masks.missing.params.width", value: 0.5 },
			{ propertyPath: "opacity", value: "bad" },
			{ propertyPath: "opacity", value: Infinity },
			{ propertyPath: "transform.positionX", value: null },
		]) {
			const { run, upsert, editor } = fixture([video("a")]);
			const before = editor.scenes.getActiveScene().tracks;
			const key = {
				trackId: "main",
				elementId: "a",
				time: 5,
				propertyPath: "opacity",
				value: 0.5,
			};
			expect(() =>
				run("keyframes.upsert", { keyframes: [key, { ...key, ...invalid }] }),
			).toThrow();
			expect(upsert).not.toHaveBeenCalled();
			expect(editor.scenes.getActiveScene().tracks).toBe(before);
		}
	});

	test("identity patches reject before mutation and sourceDuration is written in seconds", () => {
		const { run, writes, tracks } = fixture([video("a")]);
		for (const patch of [{ id: "new" }, { type: "image" }]) {
			expect(() =>
				run("timeline.update_elements", {
					updates: [{ trackId: "main", elementId: "a", patch }],
				}),
			).toThrow(/Unknown element patch/);
		}
		expect(writes).not.toHaveBeenCalled();
		run("timeline.update_elements", {
			updates: [
				{ trackId: "main", elementId: "a", patch: { sourceDuration: 10 } },
			],
		});
		expect(tracks.main.elements[0].sourceDuration).toBe(10000 as MediaTime);
	});

	test("replacement source duration never inherits the previous asset and undo restores it", () => {
		for (const sourceDuration of [1000 as MediaTime, undefined]) {
			const original = {
				...video("a"),
				sourceDuration: 100000 as MediaTime,
				trimEnd: 98000 as MediaTime,
			};
			const { editor } = fixture([original]);
			const before = editor.scenes.getActiveScene().tracks;
			const command = new ReplaceRangeCommand({
				trackId: "main",
				elementId: "a",
				rangeStart: 5500 as MediaTime,
				rangeEnd: 6500 as MediaTime,
				mediaId: "replacement",
				sourceDuration,
			});
			command.execute();
			const inserted = editor.scenes
				.getActiveScene()
				.tracks.main.elements.find(
					(e) => e.id === command.getInsertedElement()!.elementId,
				)!;
			expect(inserted).toMatchObject({
				sourceDuration,
				trimStart: 0,
				trimEnd: 0,
				duration: 1000,
			});
			command.undo();
			expect(editor.scenes.getActiveScene().tracks).toBe(before);
		}
	});

	test("spotlight inserts a muted same-time top layer with one undo", () => {
		const { run, editor, execute } = fixture([video("a")]);
		editor.playback.getCurrentTime = () => 6000 as MediaTime;
		const before = editor.scenes.getActiveScene().tracks;
		const result = run("attention.spotlight", {
			trackId: "main",
			elementId: "a",
			zoom: 2,
		}) as { spotlight: { trackId: string; elementId: string } };
		const top = editor.scenes.getActiveScene().tracks.overlay[0];
		expect(top.id).toBe(result.spotlight.trackId);
		expect(top.elements[0]).toMatchObject({
			id: result.spotlight.elementId,
			startTime: 5000,
			duration: 2000,
			params: { muted: true, "transform.scaleX": 2 },
		});
		const copy = top.elements[0];
		if (copy.type !== "video") throw new Error("Expected video spotlight");
		expect(copy.masks).toHaveLength(1);
		expect(execute).toHaveBeenCalledTimes(1);
		execute.mock.calls[0][0].command.undo();
		expect(editor.scenes.getActiveScene().tracks).toBe(before);
	});

	test("fractional-tick transition windows report the exact renderer times", () => {
		const { run } = fixture([video("a"), video("b", 7000)]);
		const result = run("code_render.apply", {
			mode: "transition",
			trackId: "main",
			elementId: "a",
			duration: 0.1234567,
			code: "function render() {}",
		}) as { startTime: number; endTime: number };
		expect(result.startTime).toBeCloseTo(7 - 0.1234567 / 2, 10);
		expect(result.endTime).toBeCloseTo(7 + 0.1234567 / 2, 10);
	});

	test("live HTML contract points Canvas2D to code_render", () => {
		expect(BRIDGE_COMMANDS["timeline.add_html"].description).toContain(
			"use code_render for live Canvas2D",
		);
	});
});

function fxFixture(elements = [video("a"), video("b", 7000)]) {
	const f = fixture(elements);
	let assets = f.editor.media.getAssets();
	f.editor.media.getAssets = () => assets;
	f.editor.media.setAssets = ({ assets: next }) => { assets = next; };
	const args = { url: "/api/agent/sessions/session/fx/f.webm", name: "fx.webm", startTime: 6, duration: 2, mode: "replace", elements: elements.map((element) => ({ trackId: "main", elementId: element.id })) };
	return { ...f, args };
}

describe("off-timeline HTML and atomic fx", () => {
	let fetchMock: ReturnType<typeof spyOn>;
	beforeEach(() => {
		loadHtml.mockClear();
		processAssets.mockReset();
		processAssets.mockImplementation(async () => [generatedAsset()]);
		saveAsset.mockReset();
		saveAsset.mockImplementation(async () => {});
		deleteAsset.mockReset();
		deleteAsset.mockImplementation(async () => {});
		indexAsset.mockReset();
		indexAsset.mockImplementation(async () => {});
		fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(new Response("video", { headers: { "Content-Type": "video/webm" } }));
	});
	afterEach(() => fetchMock.mockRestore());

	test("previews local timestamps as checkerboard JPEG without timeline writes", async () => {
		const { run, editor, execute } = fixture([]);
		const before = editor.scenes.getActiveScene().tracks;
		const fillRect = mock(() => {});
		const drawImage = mock(() => {});
		const oldDocument = globalThis.document;
		globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({ fillRect, drawImage }), toDataURL: (mime: string) => `data:${mime};base64,frame` }) } as unknown as Document;
		try {
			const result = await run("html.preview", { html: '<div data-width="128" data-height="72">Hi</div>', params: { title: "Hello" }, timestamps: [0, 1, 2, 3] }) as { frames: Array<{ time: number; dataUrl: string }>; meta: { background: string } };
			expect(result.frames.map((frame) => frame.time)).toEqual([0, 1, 2, 3]);
			expect(result.frames.every((frame) => frame.dataUrl.startsWith("data:image/jpeg"))).toBe(true);
			expect(result.meta.background).toBe("checkerboard");
			expect(loadHtml).toHaveBeenCalledTimes(4);
			expect(loadHtml.mock.calls[1]).toEqual([{ html: '<div data-width="128" data-height="72">Hi</div>', params: { title: "Hello" }, width: 128, height: 72, seconds: 1 }]);
			expect(fillRect).toHaveBeenCalled();
			expect(drawImage).toHaveBeenCalledTimes(4);
			expect(execute).not.toHaveBeenCalled();
			expect(editor.scenes.getActiveScene().tracks).toBe(before);
		} finally { globalThis.document = oldDocument; }
	});

	test("rejects invalid preview samples before loading HTML", async () => {
		const { run } = fixture([]);
		for (const timestamps of [[], [0, 1, 2, 3, 4], [-1], [NaN]]) {
			await expect(run("html.preview", { html: '<div data-width="128" data-height="72">Hi</div>', timestamps })).rejects.toThrow();
		}
		expect(loadHtml).not.toHaveBeenCalled();
	});

	test("replaces adjacent A/B footage on the same track; undo/redo preserve ids and bytes", async () => {
		const a = { ...video("a"), retime: { rate: 2 }, trimStart: 3000 as MediaTime };
		const b = video("b", 7000);
		b.animations = { opacity: { keys: [{ id: "k0", time: 0 as MediaTime, value: 0, segmentToNext: "linear", tangentMode: "auto" }, { id: "k1", time: 2000 as MediaTime, value: 1, segmentToNext: "linear", tangentMode: "auto" }] } };
		const { run, editor, args, execute } = fxFixture([a, b]);
		const before = editor.scenes.getActiveScene().tracks;
		const result = await run("fx.place", args) as { mediaId: string; elementId: string; trackId: string };
		const after = editor.scenes.getActiveScene().tracks;
		expect(after.overlay).toHaveLength(0);
		expect(after.main.id).toBe("main");
		expect(after.main.elements).toHaveLength(3);
		expect(after.main.elements[0]).toMatchObject({ id: "a", startTime: 5000, duration: 1000, trimStart: 3000, trimEnd: 2000, retime: { rate: 2 } });
		expect(after.main.elements[1]).toMatchObject({ id: result.elementId, mediaId: result.mediaId, startTime: 6000, duration: 2000, trimStart: 0, sourceDuration: 4000 });
		expect(after.main.elements[2]).toMatchObject({ startTime: 8000, duration: 1000, trimStart: 3000 });
		expect(after.main.elements[2].animations?.opacity).toBeDefined();
		expect(execute).toHaveBeenCalledTimes(1);
		const command = execute.mock.calls[0][0].command;
		expect(command.skipRipple).toBe(true);
		const file = editor.media.getAssets().find((asset) => asset.id === result.mediaId)!.file;
		command.undo();
		expect(editor.scenes.getActiveScene().tracks).toBe(before);
		expect(editor.media.getAssets().some((asset) => asset.id === result.mediaId)).toBe(false);
		command.redo();
		expect(editor.scenes.getActiveScene().tracks).toBe(after);
		expect(editor.media.getAssets().find((asset) => asset.id === result.mediaId)!.file).toBe(file);
		expect(saveAsset).toHaveBeenCalledTimes(1);
		expect(deleteAsset).not.toHaveBeenCalled();
		expect(fetchMock.mock.calls[0][0]).toBe("https://gateway.example/api/agent/sessions/session/fx/f.webm");
	});

	test("replace accepts exact clip edges and a complete contiguous A/B interval", async () => {
		for (const [startTime, duration] of [[5, 4], [5, 1], [8, 1]]) {
			const f = fxFixture();
			const elements = startTime === 5 && duration === 4 ? f.args.elements : [f.args.elements[startTime === 8 ? 1 : 0]];
			await f.run("fx.place", { ...f.args, startTime, duration, elements });
			const next = f.editor.scenes.getActiveScene().tracks;
			expect(next.overlay).toHaveLength(0);
			expect(next.main.elements.find((element) => element.name === "fx.webm")).toMatchObject({ startTime: startTime * 1000, duration: duration * 1000 });
		}
	});

	test("overlay creates one top video track and undoes with its asset", async () => {
		const f = fxFixture();
		const before = f.editor.scenes.getActiveScene().tracks;
		await f.run("fx.place", { ...f.args, mode: "overlay" });
		const next = f.editor.scenes.getActiveScene().tracks;
		expect(next.main).toBe(before.main);
		expect(next.overlay[0]).toMatchObject({ type: "video", elements: [{ startTime: 6000, duration: 2000 }] });
		f.execute.mock.calls[0][0].command.undo();
		expect(f.editor.scenes.getActiveScene().tracks).toBe(before);
		expect(f.editor.media.getAssets()).toHaveLength(1);
	});

	test("static PNG overlay uses requested duration without video source fields; undo/redo preserve bytes", async () => {
		const f = fxFixture();
		processAssets.mockImplementation(async () => [{ ...generatedAsset(), type: "image", duration: undefined, file: new File(["png"], "fx.png", { type: "image/png" }) }]);
		const before = f.editor.scenes.getActiveScene().tracks;
		const result = await f.run("fx.place", { ...f.args, name: "fx.png", mode: "overlay", duration: 10 }) as { mediaId: string; elementId: string };
		const after = f.editor.scenes.getActiveScene().tracks;
		const element = after.overlay[0].elements[0];
		expect(after.main).toBe(before.main);
		expect(element).toMatchObject({ type: "image", id: result.elementId, startTime: 6000, duration: 10000, trimStart: 0, trimEnd: 0 });
		expect("sourceDuration" in element).toBe(false);
		const asset = f.editor.media.getAssets().find((item) => item.id === result.mediaId)!;
		expect(asset.type).toBe("image");
		expect(f.execute).toHaveBeenCalledTimes(1);
		const command = f.execute.mock.calls[0][0].command;
		command.undo();
		expect(f.editor.scenes.getActiveScene().tracks).toBe(before);
		command.redo();
		expect(f.editor.scenes.getActiveScene().tracks).toBe(after);
		expect(f.editor.media.getAssets().find((item) => item.id === result.mediaId)!.file).toBe(asset.file);
	});

	test("image replace rejects before persistence and timeline mutation", async () => {
		const f = fxFixture();
		const before = f.editor.scenes.getActiveScene().tracks;
		processAssets.mockImplementation(async () => [{ ...generatedAsset(), type: "image", duration: undefined }]);
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/overlay only/);
		expect(saveAsset).not.toHaveBeenCalled();
		expect(f.execute).not.toHaveBeenCalled();
		expect(f.editor.scenes.getActiveScene().tracks).toBe(before);
	});

	test("invalid media dimensions reject before persistence", async () => {
		const f = fxFixture();
		for (const dimensions of [{ width: 0 }, { height: -1 }, { width: NaN }, { height: Infinity }, { width: undefined }]) {
			processAssets.mockImplementation(async () => [{ ...generatedAsset(), ...dimensions }]);
			await expect(f.run("fx.place", { ...f.args, mode: "overlay" })).rejects.toThrow();
		}
		expect(saveAsset).not.toHaveBeenCalled();
		expect(f.execute).not.toHaveBeenCalled();
	});

	test("undo excludes fx from reload and fast undo/redo index writes stay ordered without rewriting bytes", async () => {
		const f = fxFixture();
		const metadata = new Map<string, MediaAsset>();
		const files = new Map<string, File>();
		saveAsset.mockImplementation(async ({ mediaAsset }) => { metadata.set(mediaAsset.id, mediaAsset); files.set(mediaAsset.id, mediaAsset.file); });
		const operations: boolean[] = [];
		indexAsset.mockImplementation(async ({ mediaAsset, indexed }) => {
			await new Promise((resolve) => setTimeout(resolve, indexed ? 0 : 5));
			operations.push(indexed);
			if (indexed) metadata.set(mediaAsset.id, mediaAsset); else metadata.delete(mediaAsset.id);
		});
		const result = await f.run("fx.place", f.args) as { mediaId: string };
		const command = f.execute.mock.calls[0][0].command;
		await command.undo();
		expect([...metadata.keys()]).not.toContain(result.mediaId);
		expect(files.has(result.mediaId)).toBe(true);
		command.redo();
		const undoPending = command.undo();
		command.redo();
		await undoPending;
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(operations).toEqual([false, true, false, true]);
		expect(metadata.has(result.mediaId)).toBe(true);
		expect(files.get(result.mediaId)).toBe(f.editor.media.getAssets().find((asset) => asset.id === result.mediaId)!.file);
		expect(saveAsset).toHaveBeenCalledTimes(1);
		expect(deleteAsset).not.toHaveBeenCalled();
	});

	test("partially saved media failure defensively removes bytes and metadata", async () => {
		const f = fxFixture();
		const metadata = new Map<string, MediaAsset>();
		const files = new Map<string, File>();
		saveAsset.mockImplementation(async ({ mediaAsset }) => {
			metadata.set(mediaAsset.id, mediaAsset);
			files.set(mediaAsset.id, mediaAsset.file);
			throw new Error("partial save");
		});
		deleteAsset.mockImplementation(async ({ id }) => { metadata.delete(id); files.delete(id); });
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/partial save/);
		expect(metadata.size).toBe(0);
		expect(files.size).toBe(0);
		expect(deleteAsset).toHaveBeenCalledTimes(1);
		expect(f.execute).not.toHaveBeenCalled();
	});

	test("invalid replacements reject before download", async () => {
		const f = fxFixture();
		for (const elements of [[], [f.args.elements[0]], [{ ...f.args.elements[0], trackId: "unknown" }, f.args.elements[1]], [f.args.elements[0], f.args.elements[0]]]) {
			await expect(f.run("fx.place", { ...f.args, elements })).rejects.toThrow();
		}
		f.tracks.main.locked = true;
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/unlocked/);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(f.execute).not.toHaveBeenCalled();
	});

	test("rejects gateway credentials, redirects, off-origin and excessive media", async () => {
		const f = fxFixture();
		for (const url of ["https://other.example/f.webm", "https://user:pass@gateway.example/f.webm", "file:///tmp/f.webm"]) {
			await expect(f.run("fx.place", { ...f.args, url })).rejects.toThrow();
		}
		expect(fetchMock).not.toHaveBeenCalled();
		fetchMock.mockResolvedValue(new Response("video", { headers: { "Content-Length": String(257 * 1024 * 1024) } }));
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/limit/);
		fetchMock.mockResolvedValue({ ok: true, redirected: true, url: "https://gateway.example/f.webm" } as Response);
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/gateway/);
		expect(processAssets).not.toHaveBeenCalled();
		expect(f.execute).not.toHaveBeenCalled();
	});

	test("storage failure leaves tracks, assets and undo history unchanged", async () => {
		const f = fxFixture();
		const before = f.editor.scenes.getActiveScene().tracks;
		saveAsset.mockRejectedValue(new Error("storage failed"));
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/storage failed/);
		expect(f.editor.scenes.getActiveScene().tracks).toBe(before);
		expect(f.editor.media.getAssets()).toHaveLength(1);
		expect(f.execute).not.toHaveBeenCalled();
	});

	test("track edits during decode are rejected before saving", async () => {
		const f = fxFixture();
		processAssets.mockImplementation(async () => {
			f.tracks.main.locked = true;
			return [generatedAsset()];
		});
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/changed/);
		expect(saveAsset).not.toHaveBeenCalled();
		expect(f.execute).not.toHaveBeenCalled();
	});

	test("scene switch during persistence rolls back the saved asset, not the new scene", async () => {
		const f = fxFixture();
		const other = { ...f.editor.scenes.getActiveScene(), id: "other" };
		saveAsset.mockImplementation(async () => { f.editor.scenes.getActiveSceneOrNull = () => other; });
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/changed/);
		expect(deleteAsset).toHaveBeenCalledTimes(1);
		expect(f.execute).not.toHaveBeenCalled();
		expect(f.editor.scenes.getActiveSceneOrNull()).toBe(other);
	});

	test("synchronous placement failure rolls back assets/tracks and saved bytes", async () => {
		const f = fxFixture();
		const before = f.editor.scenes.getActiveScene().tracks;
		const update = f.editor.timeline.updateTracks.bind(f.editor.timeline);
		let writes = 0;
		f.editor.timeline.updateTracks = (tracks) => { if (writes++ === 0) throw new Error("placement failed"); update(tracks); };
		await expect(f.run("fx.place", f.args)).rejects.toThrow(/placement failed/);
		expect(f.editor.media.getAssets()).toHaveLength(1);
		expect(f.editor.scenes.getActiveScene().tracks).toBe(before);
		expect(deleteAsset).toHaveBeenCalledTimes(1);
	});
});
