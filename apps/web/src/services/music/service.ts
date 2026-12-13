import { z } from "zod";
import { EditorCore } from "@/core";
import { agentFetch } from "@/editor/ai/agent-client";
import { processMediaAssets } from "@/media/processing";
import { toElementDurationTicks } from "@/timeline/creation";
import { buildElementFromMedia } from "@/timeline/element-utils";

const musicResponseSchema = z.object({
	url: z.string(),
	elapsedSeconds: z.number(),
});

const errorResponseSchema = z.object({ detail: z.string().optional() });

async function errorDetail(response: Response): Promise<string> {
	const parsed = errorResponseSchema.safeParse(
		await response.json().catch(() => ({})),
	);
	return parsed.success && parsed.data.detail
		? parsed.data.detail
		: `请求失败 (${response.status})`;
}

const EXTENSION_BY_MIME: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/ogg": "ogg",
	"audio/flac": "flac",
};

export interface GenerateMusicInput {
	prompt: string;
	duration: number;
	name: string;
	editor?: EditorCore;
}

export interface GeneratedMusic {
	assetId: string;
	name: string;
	duration: number | undefined;
	trackId: string | null;
	/** gateway 调 WaveSpeed 生成的实际耗时（秒），供如实汇报，不要凭感觉估 */
	elapsedSeconds: number;
}

/**
 * 在线配乐生成：gateway 调 WaveSpeed 拿音频地址，编辑器下载后入本地素材库，
 * 再作为音频元素插入时间轴。固定纯器乐，不传歌词。
 */
export async function generateMusicToTimeline({
	prompt,
	duration,
	name,
	editor = EditorCore.getInstance(),
}: GenerateMusicInput): Promise<GeneratedMusic> {
	const response = await agentFetch({
		path: "/api/agent/music",
		init: {
			method: "POST",
			body: JSON.stringify({ prompt, duration }),
		},
	});
	if (!response.ok) throw new Error(await errorDetail(response));
	const { url, elapsedSeconds } = musicResponseSchema.parse(await response.json());

	const audioResponse = await fetch(url);
	if (!audioResponse.ok) {
		throw new Error(`下载配乐失败 (${audioResponse.status})`);
	}
	const blob = await audioResponse.blob();
	const extension = EXTENSION_BY_MIME[blob.type] ?? "mp3";
	const file = new File([blob], `${name}.${extension}`, {
		type: blob.type || "audio/mpeg",
	});

	const [processed] = await processMediaAssets({ files: [file] });
	if (!processed) throw new Error("配乐文件无法处理");

	const created = await editor.media.addMediaAsset({
		projectId: editor.project.getActive().metadata.id,
		asset: processed,
	});
	if (!created) throw new Error("配乐入库失败");

	const trackId = editor.timeline.insertElement({
		placement: { mode: "auto", trackType: "audio" },
		element: buildElementFromMedia({
			mediaId: created.id,
			mediaType: created.type,
			name: created.name,
			duration: toElementDurationTicks({ seconds: created.duration }),
			startTime: editor.playback.getCurrentTime(),
		}),
	});

	return {
		assetId: created.id,
		name: created.name,
		duration: created.duration,
		trackId,
		elapsedSeconds,
	};
}
