export interface ActiveAudioSegment {
	start: number;
	end: number;
}

const WINDOW_SECONDS = 0.02;
const ACTIVE_RMS_THRESHOLD = 0.01;
const MERGE_GAP_SECONDS = 0.5;
const MIN_SEGMENT_SECONDS = 0.2;
const PADDING_SECONDS = 0.1;
const MAX_SEGMENT_SECONDS = 5;
export const AUDIO_SAMPLE_WINDOW_SECONDS = 5;
export const DEFAULT_AUDIO_SAMPLE_COUNT = 8;
export const MAX_AUDIO_SAMPLE_COUNT = 24;

/** 把音频窗口当作视频帧：短范围连续覆盖，长范围均匀放置 ≤5 秒的样本。 */
export function resolveAudioSampleWindows({
	start,
	end,
	count = DEFAULT_AUDIO_SAMPLE_COUNT,
}: {
	start: number;
	end: number;
	count?: number;
}): ActiveAudioSegment[] {
	if (!(end > start)) return [];
	if (!Number.isInteger(count) || count < 1 || count > MAX_AUDIO_SAMPLE_COUNT) {
		throw new Error(`Audio sample count must be an integer from 1 to ${MAX_AUDIO_SAMPLE_COUNT}`);
	}
	const duration = end - start;
	const sampleCount = Math.min(count, Math.ceil(duration / AUDIO_SAMPLE_WINDOW_SECONDS));
	const contiguous = duration <= count * AUDIO_SAMPLE_WINDOW_SECONDS;
	const slotDuration = duration / sampleCount;
	return Array.from({ length: sampleCount }, (_, index) => {
		const slotStart = start + index * slotDuration;
		const windowStart = contiguous
			? start + index * AUDIO_SAMPLE_WINDOW_SECONDS
			: slotStart + (slotDuration - AUDIO_SAMPLE_WINDOW_SECONDS) / 2;
		const windowEnd = contiguous
			? Math.min(end, windowStart + AUDIO_SAMPLE_WINDOW_SECONDS)
			: windowStart + AUDIO_SAMPLE_WINDOW_SECONDS;
		return {
			start: Number(windowStart.toFixed(3)),
			end: Number(windowEnd.toFixed(3)),
		};
	});
}

/** 按短窗 RMS 检测非静音段，合并短停顿并为模型调用切分过长段。 */
export function detectActiveAudioSegments({
	samples,
	sampleRate,
	start,
	end,
}: {
	samples: Float32Array;
	sampleRate: number;
	start?: number;
	end?: number;
}): ActiveAudioSegment[] {
	if (samples.length === 0 || sampleRate <= 0) return [];
	const duration = samples.length / sampleRate;
	const rangeStart = Math.max(0, start ?? 0);
	const rangeEnd = Math.min(duration, end ?? duration);
	if (!(rangeEnd > rangeStart)) return [];

	const firstSample = Math.floor(rangeStart * sampleRate);
	const lastSample = Math.min(samples.length, Math.ceil(rangeEnd * sampleRate));
	const windowSize = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS));
	const activeRuns: ActiveAudioSegment[] = [];
	let runStart = -1;

	for (let offset = firstSample; offset < lastSample; offset += windowSize) {
		const windowEnd = Math.min(lastSample, offset + windowSize);
		let sumSquares = 0;
		for (let index = offset; index < windowEnd; index++) {
			sumSquares += samples[index] * samples[index];
		}
		const rms = Math.sqrt(sumSquares / (windowEnd - offset));
		if (rms >= ACTIVE_RMS_THRESHOLD) {
			if (runStart < 0) runStart = offset;
		} else if (runStart >= 0) {
			activeRuns.push({ start: runStart / sampleRate, end: offset / sampleRate });
			runStart = -1;
		}
	}
	if (runStart >= 0) {
		activeRuns.push({ start: runStart / sampleRate, end: lastSample / sampleRate });
	}

	const merged: ActiveAudioSegment[] = [];
	for (const run of activeRuns) {
		const previous = merged.at(-1);
		if (previous && run.start - previous.end <= MERGE_GAP_SECONDS) {
			previous.end = run.end;
		} else {
			merged.push({ ...run });
		}
	}

	const segments: ActiveAudioSegment[] = [];
	for (const run of merged) {
		if (run.end - run.start < MIN_SEGMENT_SECONDS) continue;
		const paddedStart = Math.max(rangeStart, run.start - PADDING_SECONDS);
		const paddedEnd = Math.min(rangeEnd, run.end + PADDING_SECONDS);
		for (let chunkStart = paddedStart; chunkStart < paddedEnd; chunkStart += MAX_SEGMENT_SECONDS) {
			segments.push({
				start: Number(chunkStart.toFixed(3)),
				end: Number(Math.min(paddedEnd, chunkStart + MAX_SEGMENT_SECONDS).toFixed(3)),
			});
		}
	}
	return segments;
}
