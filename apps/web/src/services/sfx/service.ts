import { z } from "zod";
import { EditorCore } from "@/core";
import { agentFetch } from "@/editor/ai/agent-client";
import { processMediaAssets } from "@/media/processing";
import { toElementDurationTicks } from "@/timeline/creation";
import { buildElementFromMedia } from "@/timeline/element-utils";

const sfxResponseSchema = z.object({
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

export interface GenerateSfxInput {
	prompt: string;
	duration: number;
	loop: boolean;
	promptInfluence: number;
	name: string;
	editor?: EditorCore;
}

export interface GeneratedSfx {
	assetId: string;
	name: string;
	duration: number | undefined;
	trackId: string | null;
	/** gateway 调 WaveSpeed 生成的实际耗时（秒），供如实汇报，不要凭感觉估 */
	elapsedSeconds: number;
}

/** 在线音效生成：下载模型输出的 MP3，入素材库并插到音频轨的播放头位置。 */
export async function generateSfxToTimeline({
	prompt,
	duration,
	loop,
	promptInfluence,
	name,
	editor = EditorCore.getInstance(),
}: GenerateSfxInput): Promise<GeneratedSfx> {
	const response = await agentFetch({
		path: "/api/agent/sfx",
		init: {
			method: "POST",
			body: JSON.stringify({
				prompt,
				duration,
				loop,
				prompt_influence: promptInfluence,
			}),
		},
	});
	if (!response.ok) throw new Error(await errorDetail(response));
	const { url, elapsedSeconds } = sfxResponseSchema.parse(await response.json());

	const audioResponse = await fetch(url);
	if (!audioResponse.ok) {
		throw new Error(`下载音效失败 (${audioResponse.status})`);
	}
	const blob = await audioResponse.blob();
	const extension = EXTENSION_BY_MIME[blob.type] ?? "mp3";
	const file = new File([blob], `${name}.${extension}`, {
		type: blob.type || "audio/mpeg",
	});

	const [processed] = await processMediaAssets({ files: [file] });
	if (!processed) throw new Error("音效文件无法处理");

	const created = await editor.media.addMediaAsset({
		projectId: editor.project.getActive().metadata.id,
		asset: processed,
	});
	if (!created) throw new Error("音效入库失败");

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
