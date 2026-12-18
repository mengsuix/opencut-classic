import {
	createAudioContext,
	resolveAudioBufferForAsset,
} from "@/media/audio";
import type { MediaAsset } from "@/media/types";
import {
	DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	encodeMonoWavBlob,
} from "@/transcription/audio";
import {
	detectActiveAudioSegments,
	resolveAudioSampleWindows,
} from "@/media/audio-segments";

async function blobToDataUrl(blob: Blob): Promise<string> {
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return `data:${blob.type};base64,${btoa(binary)}`;
}

/** 首次只计算采样窗口；传 sampleIndex 时仅范围解码该窗口并导出有效部分。 */
export async function readAudioForUnderstanding({
	asset,
	start,
	end,
	count = 8,
	sampleIndex,
}: {
	asset: MediaAsset;
	start?: number;
	end?: number;
	count?: number;
	sampleIndex?: number;
}) {
	const duration = asset.duration ?? 0;
	if (!Number.isFinite(duration) || !(duration > 0)) {
		throw new Error("Media asset has no valid audio duration");
	}
	const rangeStart = start ?? 0;
	const rangeEnd = Math.min(duration, end ?? duration);
	if (rangeStart < 0 || !(rangeEnd > rangeStart)) {
		throw new Error("Invalid audio range");
	}
	const windows = resolveAudioSampleWindows({
		start: rangeStart,
		end: rangeEnd,
		count,
	});
	const sampledSeconds = windows.reduce((sum, window) => sum + window.end - window.start, 0);
	const base = {
		duration,
		range: { start: rangeStart, end: rangeEnd },
		coverage:
			Math.abs(sampledSeconds - (rangeEnd - rangeStart)) < 0.01
				? "full"
				: "sampled",
		windows,
	};
	if (sampleIndex === undefined) return base;
	if (!Number.isInteger(sampleIndex) || sampleIndex < 0 || sampleIndex >= windows.length) {
		throw new Error("Invalid audio sampleIndex");
	}
	const window = windows[sampleIndex];
	const audioContext = createAudioContext({
		sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	});
	let buffer: AudioBuffer | null;
	try {
		buffer = await resolveAudioBufferForAsset({
			asset,
			audioContext,
			start: window.start,
			end: window.end,
		});
	} finally {
		await audioContext.close();
	}
	if (!buffer) throw new Error("Could not decode the audio sample");

	const samples = new Float32Array(buffer.length);
	for (let index = 0; index < buffer.length; index++) {
		let sum = 0;
		for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
			sum += buffer.getChannelData(channel)[index];
		}
		samples[index] = sum / buffer.numberOfChannels;
	}
	const active = detectActiveAudioSegments({ samples, sampleRate: buffer.sampleRate });
	if (active.length === 0) {
		return { ...base, sampleIndex, window, status: "silent" };
	}
	const first = active[0];
	const last = active.at(-1)!;
	const segment = {
		start: Number((window.start + first.start).toFixed(3)),
		end: Number((window.start + last.end).toFixed(3)),
	};
	const startSample = Math.floor(first.start * buffer.sampleRate);
	const endSample = Math.min(samples.length, Math.ceil(last.end * buffer.sampleRate));
	const dataUrl = await blobToDataUrl(
		encodeMonoWavBlob({
			samples: samples.slice(startSample, endSample),
			sampleRate: buffer.sampleRate,
		}),
	);
	return { ...base, sampleIndex, window, segment, status: "ok", dataUrl };
}
