import { z } from "zod";
import { EditorCore } from "@/core";
import { agentFetch } from "@/editor/ai/agent-client";
import type { MediaAsset } from "@/media/types";
import { processMediaAssets } from "@/media/processing";
import { toElementDurationTicks } from "@/timeline/creation";
import { buildElementFromMedia } from "@/timeline/element-utils";

const voiceSchema = z.object({
	id: z.string(),
	title: z.string(),
	description: z.string(),
	languages: z.array(z.string()),
	sampleUrl: z.string().nullable(),
	state: z.string(),
	cloned: z.boolean(),
});

const voicesResponseSchema = z.object({
	official: z.array(voiceSchema),
	cloned: z.array(voiceSchema),
});

const errorResponseSchema = z.object({ detail: z.string().optional() });

export type SpeechVoice = z.infer<typeof voiceSchema>;
export type SpeechAudioFormat = "mp3" | "wav";

export interface GeneratedSpeech {
	blob: Blob;
	extension: SpeechAudioFormat;
}

async function errorDetail(response: Response): Promise<string> {
	const parsed = errorResponseSchema.safeParse(
		await response.json().catch(() => ({})),
	);
	return parsed.success && parsed.data.detail
		? parsed.data.detail
		: `请求失败 (${response.status})`;
}

export async function listSpeechVoices(): Promise<{
	official: SpeechVoice[];
	cloned: SpeechVoice[];
}> {
	const response = await agentFetch({ path: "/api/agent/voices" });
	if (!response.ok) throw new Error(await errorDetail(response));
	return voicesResponseSchema.parse(await response.json());
}

export async function cloneSpeechVoice({
	title,
	audio,
	signal,
}: {
	title: string;
	audio: File;
	signal?: AbortSignal;
}): Promise<SpeechVoice> {
	const query = new URLSearchParams({
		title,
		filename: audio.name,
		consent: "true",
	});
	const response = await agentFetch({
		path: `/api/agent/voices?${query}`,
		init: {
			method: "POST",
			body: audio,
			headers: { "Content-Type": audio.type || "application/octet-stream" },
			signal,
		},
	});
	if (!response.ok) throw new Error(await errorDetail(response));
	return voiceSchema.parse(await response.json());
}

export async function renameSpeechVoice({
	voiceId,
	title,
}: {
	voiceId: string;
	title: string;
}): Promise<SpeechVoice> {
	const response = await agentFetch({
		path: `/api/agent/voices/${voiceId}`,
		init: { method: "PATCH", body: JSON.stringify({ title }) },
	});
	if (!response.ok) throw new Error(await errorDetail(response));
	return voiceSchema.parse(await response.json());
}

export async function deleteSpeechVoice({
	voiceId,
}: {
	voiceId: string;
}): Promise<void> {
	const response = await agentFetch({
		path: `/api/agent/voices/${voiceId}`,
		init: { method: "DELETE" },
	});
	if (!response.ok) throw new Error(await errorDetail(response));
}

export async function generateSpeech({
	text,
	referenceId,
	direction,
	format,
	signal,
}: {
	text: string;
	referenceId: string;
	direction: string;
	format: SpeechAudioFormat;
	signal?: AbortSignal;
}): Promise<GeneratedSpeech> {
	const response = await agentFetch({
		path: "/api/agent/speech",
		init: {
			method: "POST",
			body: JSON.stringify({ text, referenceId, direction, format }),
			signal,
		},
	});
	if (!response.ok) throw new Error(await errorDetail(response));
	return { blob: await response.blob(), extension: format };
}

export async function saveSpeechAsset({
	blob,
	name,
	extension,
	editor = EditorCore.getInstance(),
}: {
	blob: Blob;
	name: string;
	extension: SpeechAudioFormat;
	editor?: EditorCore;
}): Promise<MediaAsset> {
	const file = new File([blob], `${name}.${extension}`, {
		type: blob.type || (extension === "mp3" ? "audio/mpeg" : "audio/wav"),
	});
	const [processed] = await processMediaAssets({ files: [file] });
	if (!processed) throw new Error("配音文件无法处理");
	const created = await editor.media.addMediaAsset({
		projectId: editor.project.getActive().metadata.id,
		asset: processed,
	});
	if (!created) throw new Error("配音入库失败");
	return created;
}

export function insertSpeechAsset({
	asset,
	editor = EditorCore.getInstance(),
}: {
	asset: MediaAsset;
	editor?: EditorCore;
}): string | null {
	return editor.timeline.insertElement({
		placement: { mode: "auto", trackType: "audio" },
		element: buildElementFromMedia({
			mediaId: asset.id,
			mediaType: asset.type,
			name: asset.name,
			duration: toElementDurationTicks({ seconds: asset.duration }),
			startTime: editor.playback.getCurrentTime(),
		}),
	});
}
