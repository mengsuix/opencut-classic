import COS from "cos-js-sdk-v5";
import { z } from "zod";
import { agentFetch } from "@/editor/ai/agent-client";
import { encodeMonoWavBlob } from "@/transcription/audio";
import type {
	TranscriptionLanguage,
	TranscriptionProgress,
	TranscriptionResult,
} from "@/transcription/types";

type ProgressCallback = (progress: TranscriptionProgress) => void;

const cosCredentialSchema = z.object({
	credentials: z.object({
		tmpSecretId: z.string(),
		tmpSecretKey: z.string(),
		sessionToken: z.string(),
	}),
	startTime: z.number(),
	expiredTime: z.number(),
	bucket: z.string(),
	region: z.string(),
	prefix: z.string(),
});

const transcribeResponseSchema = z.object({
	text: z.string(),
	language_code: z.string().nullish(),
	audio_duration_secs: z.number().nullish(),
	words: z.array(
		z.object({
			text: z.string(),
			start: z.number(),
			end: z.number(),
			type: z.string(),
		}),
	),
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

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 64) || "default";
}

/**
 * 在线语音转写：音频先直传 COS（STS 临时密钥，字节不过 gateway），
 * 再把对象 key 交给 gateway 调用 WaveSpeed scribe-v3。
 */
class TranscriptionService {
	async transcribe({
		audio,
		projectId,
		language,
		onProgress,
	}: {
		audio: { samples: Float32Array; sampleRate: number };
		projectId: string;
		language?: TranscriptionLanguage;
		onProgress?: ProgressCallback;
	}): Promise<TranscriptionResult> {
		onProgress?.({ status: "uploading" });
		const audioKey = await this.uploadAudio({
			blob: encodeMonoWavBlob(audio),
			projectId,
		});

		onProgress?.({ status: "transcribing" });
		const response = await agentFetch({
			path: "/api/agent/transcribe",
			init: {
				method: "POST",
				body: JSON.stringify({
					audio_key: audioKey,
					...(language && language !== "auto" ? { language_code: language } : {}),
				}),
			},
		});
		if (!response.ok) throw new Error(await errorDetail(response));

		const parsed = transcribeResponseSchema.parse(await response.json());
		return {
			text: parsed.text,
			languageCode: parsed.language_code ?? null,
			audioDurationSecs: parsed.audio_duration_secs ?? null,
			words: parsed.words,
		};
	}

	private async uploadAudio({
		blob,
		projectId,
	}: {
		blob: Blob;
		projectId: string;
	}): Promise<string> {
		const credentialResponse = await agentFetch({
			path: "/api/agent/cos-credential",
		});
		if (!credentialResponse.ok) {
			throw new Error(await errorDetail(credentialResponse));
		}
		const credential = cosCredentialSchema.parse(
			await credentialResponse.json(),
		);

		// 凭证每次上传现取、不缓存，StartTime 用 STS 服务端时间：
		// 签名窗口固定为 [startTime, expiredTime]（30 分钟），同时规避客户端时钟偏差
		const cos = new COS({
			getAuthorization: (_options, callback) => {
				callback({
					TmpSecretId: credential.credentials.tmpSecretId,
					TmpSecretKey: credential.credentials.tmpSecretKey,
					SecurityToken: credential.credentials.sessionToken,
					StartTime: credential.startTime,
					ExpiredTime: credential.expiredTime,
				});
			},
		});

		const key = `${credential.prefix}/${sanitizeSegment(projectId)}/${crypto.randomUUID()}.wav`;
		await new Promise<void>((resolve, reject) => {
			cos.uploadFile(
				{
					Bucket: credential.bucket,
					Region: credential.region,
					Key: key,
					Body: blob,
					SliceSize: 1024 * 1024,
				},
				(error) => {
					if (error) {
						reject(new Error(`上传音频失败: ${error.message ?? String(error)}`));
						return;
					}
					resolve();
				},
			);
		});
		return key;
	}
}

export const transcriptionService = new TranscriptionService();
