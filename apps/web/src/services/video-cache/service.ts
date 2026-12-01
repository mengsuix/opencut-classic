import {
	Input,
	ALL_FORMATS,
	BlobSource,
	CanvasSink,
	type WrappedCanvas,
} from "mediabunny";

interface VideoSinkData {
	input: Input;
	sink: CanvasSink;
	iterator: AsyncGenerator<WrappedCanvas, void, unknown> | null;
	currentFrame: WrappedCanvas | null;
	nextFrame: WrappedCanvas | null;
	lastTime: number;
	prefetching: boolean;
	prefetchPromise: Promise<void> | null;
	latestRequestId: symbol | null;
	activeRequestId: symbol | null;
	prefetchRequestId: symbol | null;
}

interface VideoCachePerfSpan {
	mediaId: string;
	targetTime: number;
	startedAt: number;
	totalMs?: number;
	queueMs?: number;
	resolveMs?: number;
	prefetchWaitMs?: number;
	iteratorCloseMs?: number;
	canvasesMs?: number;
	firstFrameMs?: number;
	iterateMs?: number;
	path?: "current" | "iterate" | "seek";
	aborted?: boolean;
}

declare global {
	interface Window {
		__videoCacheSpans?: VideoCachePerfSpan[];
	}
}

function createPerfSpan({
	mediaId,
	time,
}: {
	mediaId: string;
	time: number;
}): VideoCachePerfSpan | null {
	if (
		process.env.NODE_ENV === "production" ||
		typeof window === "undefined" ||
		!window.__videoCacheSpans
	) {
		return null;
	}
	return { mediaId, targetTime: time, startedAt: performance.now() };
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	throw signal.reason ?? new DOMException("Video seek aborted", "AbortError");
}

/**
 * Decoders are stateful (one forward iterator per sink), so two consumers
 * reading the same media at different times force a seek on every request.
 * The interactive preview gets its own decoder; everything else (export,
 * snapshots, thumbnails, agent captures) shares a background one, so an export
 * running alongside playback no longer thrashes the preview's decode position.
 */
export type VideoDecodeChannel = "preview" | "background";
const VIDEO_DECODE_CHANNELS: VideoDecodeChannel[] = ["preview", "background"];

function sinkKey({
	mediaId,
	channel,
}: {
	mediaId: string;
	channel: VideoDecodeChannel;
}): string {
	return channel === "preview" ? mediaId : `${mediaId}::${channel}`;
}

export class VideoCache {
	private sinks = new Map<string, VideoSinkData>();
	private initPromises = new Map<string, Promise<void>>();
	private frameChain = new Map<string, Promise<unknown>>();

	async getFrameAt({
		mediaId,
		file,
		time,
		signal,
		prefetch = true,
		requestId,
		channel = "preview",
	}: {
		mediaId: string;
		file: File;
		time: number;
		signal?: AbortSignal;
		prefetch?: boolean;
		requestId: symbol;
		/** Which decoder to use; see `VideoDecodeChannel`. */
		channel?: VideoDecodeChannel;
	}): Promise<WrappedCanvas | null> {
		const perf = createPerfSpan({ mediaId, time });
		const key = sinkKey({ mediaId, channel });
		await this.ensureSink({ mediaId: key, file });
		throwIfAborted(signal);

		const sinkData = this.sinks.get(key);
		if (!sinkData) return null;

		sinkData.latestRequestId = requestId;
		if (
			!prefetch &&
			((sinkData.activeRequestId && sinkData.activeRequestId !== requestId) ||
				(sinkData.prefetchRequestId &&
					sinkData.prefetchRequestId !== requestId))
		) {
			this.cancelPendingDecode({ sinkData });
		}

		const cancelPendingDecode = () => {
			if (sinkData.latestRequestId === requestId) {
				this.cancelPendingDecode({ sinkData });
			}
		};
		signal?.addEventListener("abort", cancelPendingDecode, { once: true });

		const previous = this.frameChain.get(key) ?? Promise.resolve();
		const current = previous.then(async () => {
			if (perf) perf.queueMs = performance.now() - perf.startedAt;
			throwIfAborted(signal);
			if (sinkData.latestRequestId !== requestId) {
				return sinkData.currentFrame ?? null;
			}
			sinkData.activeRequestId = requestId;
			const resolveStartedAt = performance.now();
			try {
				const frame = await this.resolveFrame({
					sinkData,
					time,
					signal,
					prefetch,
					requestId,
					perf,
				});
				return sinkData.latestRequestId === requestId ? frame : null;
			} finally {
				if (perf) perf.resolveMs = performance.now() - resolveStartedAt;
				if (sinkData.activeRequestId === requestId) {
					sinkData.activeRequestId = null;
				}
			}
		});
		this.frameChain.set(
			key,
			current.catch(() => {}),
		);

		try {
			return await current;
		} finally {
			signal?.removeEventListener("abort", cancelPendingDecode);
			if (perf && window.__videoCacheSpans) {
				perf.totalMs = performance.now() - perf.startedAt;
				perf.aborted = signal?.aborted;
				window.__videoCacheSpans.push(perf);
			}
		}
	}

	private async resolveFrame({
		sinkData,
		time,
		signal,
		prefetch,
		requestId,
		perf,
	}: {
		sinkData: VideoSinkData;
		time: number;
		signal?: AbortSignal;
		prefetch: boolean;
		requestId: symbol;
		perf: VideoCachePerfSpan | null;
	}): Promise<WrappedCanvas | null> {
		throwIfAborted(signal);
		if (sinkData.latestRequestId !== requestId) {
			return null;
		}
		if (sinkData.nextFrame && sinkData.nextFrame.timestamp <= time) {
			sinkData.currentFrame = sinkData.nextFrame;
			sinkData.nextFrame = null;
			if (prefetch) this.startPrefetch({ sinkData, requestId });
		}

		if (
			sinkData.currentFrame &&
			this.isFrameValid({ frame: sinkData.currentFrame, time })
		) {
			if (perf) perf.path = "current";
			if (prefetch && !sinkData.nextFrame && !sinkData.prefetching) {
				this.startPrefetch({ sinkData, requestId });
			}
			return sinkData.currentFrame;
		}

		if (
			sinkData.iterator &&
			sinkData.currentFrame &&
			time >= sinkData.lastTime &&
			time < sinkData.lastTime + 2.0
		) {
			if (perf) perf.path = "iterate";
			const iterateStartedAt = performance.now();
			const frame = await this.iterateToTime({
				sinkData,
				targetTime: time,
				signal,
				requestId,
			});
			if (perf) perf.iterateMs = performance.now() - iterateStartedAt;
			if (sinkData.latestRequestId !== requestId) {
				return null;
			}
			if (frame) {
				if (prefetch && !sinkData.nextFrame && !sinkData.prefetching) {
					this.startPrefetch({ sinkData, requestId });
				}
				return frame;
			}
		}

		return this.seekToTime({ sinkData, time, signal, requestId, perf });
	}

	private isFrameValid({
		frame,
		time,
	}: {
		frame: WrappedCanvas;
		time: number;
	}): boolean {
		return time >= frame.timestamp && time < frame.timestamp + frame.duration;
	}
	private async iterateToTime({
		sinkData,
		targetTime,
		signal,
		requestId,
	}: {
		sinkData: VideoSinkData;
		targetTime: number;
		signal?: AbortSignal;
		requestId: symbol;
	}): Promise<WrappedCanvas | null> {
		if (!sinkData.iterator) return null;

		try {
			while (true) {
				throwIfAborted(signal);
				if (sinkData.latestRequestId !== requestId) return null;
				// Wait for any pending prefetch to finish before touching iterator
				if (sinkData.prefetching && sinkData.prefetchPromise) {
					await sinkData.prefetchPromise;
					throwIfAborted(signal);
					if (sinkData.latestRequestId !== requestId) return null;
				}

				// Check if the nextFrame (which might have just arrived) is what we need
				if (
					sinkData.nextFrame &&
					sinkData.nextFrame.timestamp <= targetTime + 0.05 // Tolerance
				) {
					sinkData.currentFrame = sinkData.nextFrame;
					sinkData.nextFrame = null;
				} else {
					const iterator = sinkData.iterator;
					if (!iterator) break;
					const { value: frame, done } = await iterator.next();
					throwIfAborted(signal);
					if (sinkData.latestRequestId !== requestId) return null;

					if (done || !frame) break;

					sinkData.currentFrame = frame;
				}

				const frame = sinkData.currentFrame;
				if (!frame) break;

				sinkData.lastTime = frame.timestamp;

				if (this.isFrameValid({ frame, time: targetTime })) {
					return frame;
				}

				if (frame.timestamp > targetTime + 1.0) break;
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			console.warn("Iterator failed, will restart:", error);
			sinkData.iterator = null;
		}

		return null;
	}
	private async seekToTime({
		sinkData,
		time,
		signal,
		requestId,
		perf,
	}: {
		sinkData: VideoSinkData;
		time: number;
		signal?: AbortSignal;
		requestId: symbol;
		perf: VideoCachePerfSpan | null;
	}): Promise<WrappedCanvas | null> {
		try {
			if (perf) perf.path = "seek";
			throwIfAborted(signal);
			if (sinkData.latestRequestId !== requestId) return null;
			if (sinkData.prefetching && sinkData.prefetchPromise) {
				const waitStartedAt = performance.now();
				await sinkData.prefetchPromise;
				if (perf) perf.prefetchWaitMs = performance.now() - waitStartedAt;
				throwIfAborted(signal);
				if (sinkData.latestRequestId !== requestId) return null;
			}

			if (sinkData.iterator) {
				const closeStartedAt = performance.now();
				await sinkData.iterator.return();
				if (perf) perf.iteratorCloseMs = performance.now() - closeStartedAt;
				throwIfAborted(signal);
				if (sinkData.latestRequestId !== requestId) return null;
				sinkData.iterator = null;
			}

			sinkData.nextFrame = null;
			const canvasesStartedAt = performance.now();
			sinkData.iterator = sinkData.sink.canvases(time);
			if (perf) perf.canvasesMs = performance.now() - canvasesStartedAt;
			sinkData.lastTime = time;
			sinkData.prefetchRequestId = null;

			// Fetch current frame
			const iterator = sinkData.iterator;
			if (!iterator) return null;
			const firstFrameStartedAt = performance.now();
			const { value: frame } = await iterator.next();
			if (perf) perf.firstFrameMs = performance.now() - firstFrameStartedAt;
			throwIfAborted(signal);
			if (sinkData.latestRequestId !== requestId) return null;

			if (frame) {
				sinkData.currentFrame = frame;
				return frame;
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			console.warn("Failed to seek video:", error);
		}

		return null;
	}

	private cancelPendingDecode({ sinkData }: { sinkData: VideoSinkData }): void {
		sinkData.nextFrame = null;
		sinkData.activeRequestId = null;
		sinkData.prefetchRequestId = null;
		sinkData.prefetching = false;
		sinkData.prefetchPromise = null;
		const iterator = sinkData.iterator;
		sinkData.iterator = null;
		if (iterator) {
			void iterator.return().catch(() => {});
		}
	}

	private startPrefetch({
		sinkData,
		requestId,
	}: {
		sinkData: VideoSinkData;
		requestId: symbol;
	}): void {
		if (sinkData.prefetching || !sinkData.iterator || sinkData.nextFrame) {
			return;
		}

		const iterator = sinkData.iterator;
		sinkData.prefetching = true;
		sinkData.prefetchRequestId = requestId;
		sinkData.prefetchPromise = this.prefetchNextFrame({
			sinkData,
			iterator,
			requestId,
		});
	}

	private async prefetchNextFrame({
		sinkData,
		iterator,
		requestId,
	}: {
		sinkData: VideoSinkData;
		iterator: AsyncGenerator<WrappedCanvas, void, unknown>;
		requestId: symbol;
	}): Promise<void> {
		try {
			const { value: frame, done } = await iterator.next();
			if (
				sinkData.iterator !== iterator ||
				sinkData.prefetchRequestId !== requestId
			) {
				return;
			}

			if (!done && frame) {
				sinkData.nextFrame = frame;
			}
		} catch (error) {
			if (
				sinkData.iterator === iterator &&
				sinkData.prefetchRequestId === requestId
			) {
				console.warn("Prefetch failed:", error);
				sinkData.iterator = null;
			}
		} finally {
			if (sinkData.prefetchRequestId === requestId) {
				sinkData.prefetching = false;
				sinkData.prefetchPromise = null;
				sinkData.prefetchRequestId = null;
			}
		}
	}
	private async ensureSink({
		mediaId,
		file,
	}: {
		mediaId: string;
		file: File;
	}): Promise<void> {
		if (this.sinks.has(mediaId)) return;

		if (this.initPromises.has(mediaId)) {
			await this.initPromises.get(mediaId);
			return;
		}

		const initPromise = this.initializeSink({ mediaId, file });
		this.initPromises.set(mediaId, initPromise);

		try {
			await initPromise;
		} finally {
			this.initPromises.delete(mediaId);
		}
	}
	private async initializeSink({
		mediaId,
		file,
	}: {
		mediaId: string;
		file: File;
	}): Promise<void> {
		const input = new Input({
			source: new BlobSource(file),
			formats: ALL_FORMATS,
		});

		try {
			const videoTrack = await input.getPrimaryVideoTrack();
			if (!videoTrack) {
				throw new Error("No video track found");
			}

			const canDecode = await videoTrack.canDecode();
			if (!canDecode) {
				throw new Error("Video codec not supported for decoding");
			}

			// Transparent tracks (e.g. VP9-alpha WebM from fx_render) must keep
			// alpha; otherwise CanvasSink flattens them onto black.
			const sink = new CanvasSink(videoTrack, {
				poolSize: 3,
				fit: "contain",
				alpha: await videoTrack.canBeTransparent(),
			});

			this.sinks.set(mediaId, {
				input,
				sink,
				iterator: null,
				currentFrame: null,
				nextFrame: null,
				lastTime: -1,
				prefetching: false,
				prefetchPromise: null,
				latestRequestId: null,
				activeRequestId: null,
				prefetchRequestId: null,
			});
		} catch (error) {
			input.dispose();
			console.error(`Failed to initialize video sink for ${mediaId}:`, error);
			throw error;
		}
	}

	clearVideo({ mediaId }: { mediaId: string }): void {
		for (const channel of VIDEO_DECODE_CHANNELS) {
			this.clearSink({ key: sinkKey({ mediaId, channel }) });
		}
	}

	private clearSink({ key }: { key: string }): void {
		const sinkData = this.sinks.get(key);
		if (sinkData) {
			if (sinkData.iterator) {
				void sinkData.iterator.return();
			}

			sinkData.input.dispose();
			this.sinks.delete(key);
		}

		this.initPromises.delete(key);
		this.frameChain.delete(key);
	}

	clearAll(): void {
		for (const key of [...this.sinks.keys()]) {
			this.clearSink({ key });
		}
	}

	/** 该素材在指定通道的解码 sink 是否已初始化（容器已解析、解码器已建立）。 */
	hasSink({
		mediaId,
		channel = "preview",
	}: {
		mediaId: string;
		channel?: VideoDecodeChannel;
	}): boolean {
		return this.sinks.has(sinkKey({ mediaId, channel }));
	}

	getStats() {
		return {
			totalSinks: this.sinks.size,
			activeSinks: Array.from(this.sinks.values()).filter((s) => s.iterator)
				.length,
			cachedFrames: Array.from(this.sinks.values()).filter(
				(s) => s.currentFrame,
			).length,
		};
	}
}

export const videoCache = new VideoCache();
