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
});

const errorResponseSchema = z.object({ detail: z.string().optional() });

export type SpeechVoice = z.infer<typeof voiceSchema>;
export type SpeechAudioFormat = "mp3" | "wav";

export interface SpeechTimestamp {
	text: string;
	start: number;
	end: number;
}

export interface GeneratedSpeech {
	blob: Blob;
	extension: SpeechAudioFormat;
	timestamps?: SpeechTimestamp[];
}

const timestampedSpeechResponseSchema = z.object({
	audioBase64: z.string(),
	contentType: z.string(),
	timestamps: z.array(z.object({
		text: z.string(),
		start: z.number(),
		end: z.number(),
	})),
});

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
}> {
	const response = await agentFetch({ path: "/api/agent/voices" });
	if (!response.ok) throw new Error(await errorDetail(response));
	return voicesResponseSchema.parse(await response.json());
}

async function audioToBase64({ audio }: { audio: File }): Promise<string> {
	const bytes = new Uint8Array(await audio.arrayBuffer());
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 32_768) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
	}
	return btoa(binary);
}

export async function generateSpeech({
	text,
	referenceId,
	referenceAudio,
	referenceText,
	voiceDescription,
	language,
	direction,
	format,
	speed = 1,
	includeTimestamps = false,
	signal,
}: {
	text: string;
	referenceId?: string;
	referenceAudio?: File;
	referenceText?: string;
	voiceDescription?: string;
	language?: string;
	direction: string;
	format: SpeechAudioFormat;
	speed?: number;
	includeTimestamps?: boolean;
	signal?: AbortSignal;
}): Promise<GeneratedSpeech> {
	const hasVoiceDescription = Boolean(voiceDescription?.trim());
	const voiceModeCount = [Boolean(referenceId), Boolean(referenceAudio), hasVoiceDescription].filter(Boolean).length;
	if (voiceModeCount !== 1) {
		throw new Error("官方音色、参考音频和音色描述必须三选一");
	}
	if (referenceAudio && !referenceText?.trim()) {
		throw new Error("参考音频逐字稿不能为空");
	}
	const useZeroShot = Boolean(referenceAudio) || hasVoiceDescription;
	const path = useZeroShot
		? includeTimestamps
			? "/api/agent/speech/zero-shot/with-timestamps"
			: "/api/agent/speech/zero-shot"
		: includeTimestamps
			? "/api/agent/speech/with-timestamps"
			: "/api/agent/speech";
	const body = referenceAudio
		? {
				text,
				referenceText: referenceText!.trim(),
				audioBase64: await audioToBase64({ audio: referenceAudio }),
				direction,
				format,
				speed,
			}
		: hasVoiceDescription
			? {
					text,
					voiceDescription: voiceDescription!.trim(),
					language: language ?? "zh",
					direction,
					format,
					speed,
				}
			: { text, referenceId, direction, format, speed };
	const response = await agentFetch({
		path,
		init: { method: "POST", body: JSON.stringify(body), signal },
	});
	if (!response.ok) throw new Error(await errorDetail(response));
	if (!includeTimestamps) {
		return { blob: await response.blob(), extension: format };
	}
	const result = timestampedSpeechResponseSchema.parse(await response.json());
	const binary = atob(result.audioBase64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return {
		blob: new Blob([bytes], { type: result.contentType }),
		extension: format,
		timestamps: result.timestamps,
	};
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

export async function generateSpeechToTimeline({
	text,
	referenceId,
	referenceAudio,
	referenceText,
	voiceDescription,
	language,
	direction,
	format,
	speed = 1,
	includeTimestamps = false,
	name,
	editor = EditorCore.getInstance(),
}: {
	text: string;
	referenceId?: string;
	referenceAudio?: File;
	referenceText?: string;
	voiceDescription?: string;
	language?: string;
	direction: string;
	format: SpeechAudioFormat;
	speed?: number;
	includeTimestamps?: boolean;
	name: string;
	editor?: EditorCore;
}): Promise<{
	assetId: string;
	name: string;
	duration: number | undefined;
	trackId: string | null;
	timestamps?: SpeechTimestamp[];
}> {
	const generated = await generateSpeech({
		text,
		referenceId,
		referenceAudio,
		referenceText,
		voiceDescription,
		language,
		direction,
		format,
		speed,
		includeTimestamps,
	});
	const asset = await saveSpeechAsset({
		blob: generated.blob,
		name,
		extension: generated.extension,
		editor,
	});
	const trackId = insertSpeechAsset({ asset, editor });
	return {
		assetId: asset.id,
		name: asset.name,
		duration: asset.duration,
		trackId,
		...(includeTimestamps ? { timestamps: generated.timestamps ?? [] } : {}),
	};
}
