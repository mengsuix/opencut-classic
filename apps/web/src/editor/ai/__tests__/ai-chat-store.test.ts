import { beforeEach, describe, expect, test } from "bun:test";
import {
	buildReferencesBlock,
	parseUserMessageContent,
	useAiChatStore,
} from "@/editor/ai/ai-chat-store";

beforeEach(() => {
	useAiChatStore.getState().clearReferences({ resetNumbering: true });
});

describe("unified agent references", () => {
	test("assigns typed stable labels without reuse after removal or send-style clearing", () => {
		const store = useAiChatStore.getState();
		store.addReference({
			reference: { kind: "media", mediaId: "m1", name: "素材", type: "video" },
		});
		store.addReference({
			reference: { kind: "media", mediaId: "m2", name: "素材二", type: "image" },
		});
		store.addReference({
			reference: {
				kind: "track",
				trackId: "v1",
				name: "主轨道",
				type: "video",
				row: 0,
				elementCount: 2,
			},
		});
		store.addReference({
			reference: {
				kind: "element",
				trackId: "v1",
				elementId: "e1",
				trackType: "video",
				type: "video",
				name: "片段",
				startTime: 1,
				duration: 2,
			},
		});
		store.addReference({
			reference: {
				kind: "canvas",
				name: "画面区域",
				left: 0.1,
				top: 0.2,
				right: 0.3,
				bottom: 0.4,
				time: 5,
			},
		});
		store.addReference({
			reference: { kind: "time-range", name: "时间范围", startTime: 3, endTime: 8 },
		});

		expect(useAiChatStore.getState().references.map((ref) => ref.refId)).toEqual([
			"M1",
			"M2",
			"R1",
			"E1",
			"C1",
			"T1",
		]);

		store.removeReference({ refId: "M1" });
		store.addReference({
			reference: { kind: "media", mediaId: "m3", name: "素材三", type: "audio" },
		});
		expect(useAiChatStore.getState().references.at(-1)?.refId).toBe("M3");

		store.clearReferences();
		store.addReference({
			reference: { kind: "media", mediaId: "m4", name: "素材四", type: "video" },
		});
		expect(useAiChatStore.getState().references[0].refId).toBe("M4");

		store.clearReferences({ resetNumbering: true });
		store.addReference({
			reference: { kind: "media", mediaId: "m5", name: "素材五", type: "video" },
		});
		expect(useAiChatStore.getState().references[0].refId).toBe("M1");
	});

	test("refreshes an existing element snapshot while preserving its label", () => {
		const store = useAiChatStore.getState();
		const reference = {
			kind: "element" as const,
			trackId: "v1",
			elementId: "e1",
			trackType: "video",
			type: "video",
			name: "片段",
			startTime: 1,
			duration: 2,
		};
		store.addReference({ reference });
		useAiChatStore.getState().addReference({
			reference: { ...reference, startTime: 4 },
		});

		expect(useAiChatStore.getState().references).toHaveLength(1);
		expect(useAiChatStore.getState().references[0]).toMatchObject({
			refId: "E1",
			startTime: 4,
		});
	});

	test("refreshes an existing track snapshot while preserving its label", () => {
		const store = useAiChatStore.getState();
		const reference = {
			kind: "track" as const,
			trackId: "v1",
			name: "主轨道",
			type: "video",
			row: 0,
			elementCount: 2,
		};
		store.addReference({ reference });
		useAiChatStore.getState().addReference({
			reference: { ...reference, name: "重命名轨道", elementCount: 3 },
		});

		expect(useAiChatStore.getState().references).toHaveLength(1);
		expect(useAiChatStore.getState().references[0]).toMatchObject({
			refId: "R1",
			name: "重命名轨道",
			elementCount: 3,
		});
	});

	test("serializes complete M/R/E/C/T snapshots", () => {
		const store = useAiChatStore.getState();
		store.addReference({
			reference: { kind: "media", mediaId: "m1", name: "素材", type: "video", duration: 12 },
		});
		store.addReference({
			reference: {
				kind: "track",
				trackId: "v1",
				name: "主轨道",
				type: "video",
				row: 0,
				elementCount: 2,
			},
		});
		store.addReference({
			reference: {
				kind: "element",
				trackId: "v1",
				elementId: "e1",
				trackType: "video",
				type: "video",
				name: "片段",
				startTime: 1,
				duration: 2,
				mediaId: "m1",
			},
		});
		store.addReference({
			reference: {
				kind: "canvas",
				name: "画面区域",
				left: 0.1,
				top: 0.2,
				right: 0.3,
				bottom: 0.4,
				time: 5,
			},
		});
		store.addReference({
			reference: { kind: "time-range", name: "时间范围", startTime: 3, endTime: 8 },
		});

		const block = buildReferencesBlock(useAiChatStore.getState().references);
		expect(block).toBe([
			"引用：",
			"[M1] 素材「素材」 type=video duration=12s mediaId=m1",
			"[R1] 轨道「主轨道」 type=video trackId=v1 row=0 elements=2",
			"[E1] 元素「片段」 type=video trackId=v1 elementId=e1 range=1s~3s mediaId=m1",
			"[C1] 区域 time=5s rect=[0.1,0.2,0.3,0.4]",
			"[T1] 时间范围 start=3s end=8s",
		].join("\n"));
	});

	test("parses a sent message back into reference cards and instruction text", () => {
		const block = [
			"引用：",
			"[M1] 素材「素材」 type=video duration=12s mediaId=m1",
			"[R1] 轨道「主轨道」 type=video trackId=v1 row=0 elements=2",
			"[E1] 元素「片段」 type=video trackId=v1 elementId=e1 range=1s~3s mediaId=m1",
			"[C1] 区域 time=5s rect=[0.1,0.2,0.3,0.4]",
			"[T1] 时间范围 start=3s end=8s",
		].join("\n");

		expect(
			parseUserMessageContent(`${block}\n\n用户指令：\n把 E1 从 5 秒处剪开`),
		).toEqual({
			references: [
				{ refId: "M1", kind: "media", name: "素材", type: "video", detail: "12s" },
				{ refId: "R1", kind: "track", name: "主轨道", type: "video", detail: "第 1 行 · 2 个元素" },
				{ refId: "E1", kind: "element", name: "片段", type: "video", detail: "1s~3s" },
				{ refId: "C1", kind: "canvas", name: "画面区域", type: undefined, detail: "5s · [0.1,0.2,0.3,0.4]" },
				{ refId: "T1", kind: "time-range", name: "时间范围", type: undefined, detail: "3s ~ 8s" },
			],
			text: "把 E1 从 5 秒处剪开",
		});
	});

	test("leaves plain messages untouched", () => {
		expect(parseUserMessageContent("给视频加一个字幕轨道")).toEqual({
			references: [],
			text: "给视频加一个字幕轨道",
		});
	});

	test("rounds canvas rect coordinates for display", () => {
		expect(
			parseUserMessageContent(
				"引用：\n[C1] 区域 time=1.583s rect=[0.4196263363486842,0.21296095914127422,0.5753522117382271,0.43992382271468145]\n\n用户指令：\n这里内容是啥？",
			).references[0].detail,
		).toBe("1.583s · [0.42,0.213,0.575,0.44]");
	});
});
