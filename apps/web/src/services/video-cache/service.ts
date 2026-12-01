import {
	Input,
	ALL_FORMATS,
	BlobSource,
	CanvasSink,
	EncodedPacketSink,
	type WrappedCanvas,
} from "mediabunny";
import { markCanvasUploadable } from "@/services/renderer/canvas-uploadable";

/**
 * A decoded frame. Frames served from the preview frame cache are stored
 * downscaled, so `sourceWidth/sourceHeight` carry the native size that layout
 * must use; undefined means the canvas itself is native size.
 */
export type VideoFrameResult = WrappedCanvas & {
	sourceWidth?: number;
	sourceHeight?: number;
};

/**
 * Preview-only: long edge (device px) at which a frame of the given native
 * size is shown. Enables the preview frame cache, sized to what is visible.
 */
export type PreviewFrameSize = (size: { width: number; height: number }) => number;

/**
 * Downscaled copy of a decoded preview frame. Decoders only move forward: any
 * step backward re-decodes from the previous key frame (a whole GOP — ~100ms
 * for two 1080p layers). Caching the frames walked through on a backward seek,
 * plus every frame shown, makes stepping/scrubbing back and revisits free.
 */
interface CachedFrame {
	sinkKey: string;
	timestamp: number;
	duration: number;
	canvas: OffscreenCanvas;
	longEdge: number;
	bytes: number;
}

/** Total preview frame cache, across all media (RGBA bytes). */
const PREVIEW_FRAME_CACHE_BYTES = 160 * 1024 * 1024;
const PREVIEW_FRAME_CANVAS_POOL = 8;
/** How far before a backward seek target frames are cached (seconds). */
const BACKWARD_CACHE_WINDOW_S = 1;

interface VideoSinkData {
	key: string;
	input: Input;
	sink: CanvasSink;
	packetSink: EncodedPacketSink;
	/** Native frame size, known after the first decoded frame (0 before). */
	sourceWidth: number;
	sourceHeight: number;
	/** Preview frame cache entries, sorted by timestamp. */
	frameCache: CachedFrame[];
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
	path?: "current" | "iterate" | "seek" | "cache";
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

function isCachedResult(frame: VideoFrameResult): boolean {
	return frame.sourceWidth !== undefined;
}

/** Index of the first entry with timestamp >= `timestamp`. */
function lowerBound({
	entries,
	timestamp,
}: {
	entries: CachedFrame[];
	timestamp: number;
}): number {
	let low = 0;
	let high = entries.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (entries[mid].timestamp < timestamp) low = mid + 1;
		else high = mid;
	}
	return low;
}

/** The cached frame on screen at `time` (start <= time < start + duration). */
function findCachedFrame({
	entries,
	time,
}: {
	entries: CachedFrame[];
	time: number;
}): CachedFrame | null {
	const index = lowerBound({ entries, timestamp: time });
	const exact = entries[index];
	if (exact && exact.timestamp === time) return exact;
	const previous = entries[index - 1];
	if (previous && time < previous.timestamp + previous.duration) {
		return previous;
	}
	return null;
}

export class VideoCache {
	private sinks = new Map<string, VideoSinkData>();
	private initPromises = new Map<string, Promise<void>>();
	private frameChain = new Map<string, Promise<unknown>>();
	private frameCacheLru = new Set<CachedFrame>();
	private frameCacheBytes = 0;
	private frameCanvasPool: OffscreenCanvas[] = [];

	async getFrameAt({
		mediaId,
		file,
		time,
		signal,
		prefetch = true,
		requestId,
		channel = "preview",
		previewSize,
	}: {
		mediaId: string;
		file: File;
		time: number;
		signal?: AbortSignal;
		prefetch?: boolean;
		requestId: symbol;
		/** Which decoder to use; see `VideoDecodeChannel`. */
		channel?: VideoDecodeChannel;
		/** Enables the preview frame cache; see `PreviewFrameSize`. */
		previewSize?: PreviewFrameSize;
	}): Promise<VideoFrameResult | null> {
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
					previewSize,
				});
				if (sinkData.latestRequestId !== requestId) return null;
				if (frame && previewSize && !isCachedResult(frame)) {
					this.rememberFrame({ sinkData, frame, previewSize });
				}
				return frame;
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
		previewSize,
	}: {
		sinkData: VideoSinkData;
		time: number;
		signal?: AbortSignal;
		prefetch: boolean;
		requestId: symbol;
		perf: VideoCachePerfSpan | null;
		previewSize?: PreviewFrameSize;
	}): Promise<VideoFrameResult | null> {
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
			(time < sinkData.lastTime + 2.0 ||
				// Farther ahead but still in the GOP the decoder is in: decoding
				// forward from here is strictly less work than restarting at the
				// key frame.
				((await this.keyTimestampAt({ sinkData, time })) ?? Infinity) <=
					sinkData.lastTime)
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

		const cached = this.lookupCachedFrame({ sinkData, time, previewSize });
		if (cached) {
			if (perf) perf.path = "cache";
			return cached;
		}

		return this.seekToTime({
			sinkData,
			time,
			signal,
			requestId,
			perf,
			// Backward seeks decode the whole GOP up to `time` anyway; walk it
			// visibly so the frames can be cached for the next steps back.
			walkFromKeyFrame: Boolean(previewSize) && time < sinkData.lastTime,
			previewSize,
		});
	}

	private async keyTimestampAt({
		sinkData,
		time,
	}: {
		sinkData: VideoSinkData;
		time: number;
	}): Promise<number | null> {
		try {
			const packet = await sinkData.packetSink.getKeyPacket(time, {
				metadataOnly: true,
			});
			return packet ? packet.timestamp : null;
		} catch {
			return null;
		}
	}

	private lookupCachedFrame({
		sinkData,
		time,
		previewSize,
	}: {
		sinkData: VideoSinkData;
		time: number;
		previewSize?: PreviewFrameSize;
	}): VideoFrameResult | null {
		if (!previewSize || sinkData.sourceWidth === 0) return null;
		const entry = findCachedFrame({ entries: sinkData.frameCache, time });
		if (!entry) return null;
		const needed = this.cachedLongEdge({ sinkData, previewSize });
		if (entry.longEdge < needed) return null;
		this.frameCacheLru.delete(entry);
		this.frameCacheLru.add(entry);
		return {
			canvas: entry.canvas,
			timestamp: entry.timestamp,
			duration: entry.duration,
			sourceWidth: sinkData.sourceWidth,
			sourceHeight: sinkData.sourceHeight,
		};
	}

	private cachedLongEdge({
		sinkData,
		previewSize,
	}: {
		sinkData: VideoSinkData;
		previewSize: PreviewFrameSize;
	}): number {
		const native = Math.max(sinkData.sourceWidth, sinkData.sourceHeight);
		return Math.min(
			native,
			Math.ceil(
				previewSize({
					width: sinkData.sourceWidth,
					height: sinkData.sourceHeight,
				}),
			),
		);
	}

	private rememberFrame({
		sinkData,
		frame,
		previewSize,
	}: {
		sinkData: VideoSinkData;
		frame: WrappedCanvas;
		previewSize: PreviewFrameSize;
	}): void {
		if (sinkData.sourceWidth === 0) {
			sinkData.sourceWidth = frame.canvas.width;
			sinkData.sourceHeight = frame.canvas.height;
		}
		const longEdge = this.cachedLongEdge({ sinkData, previewSize });
		if (longEdge <= 0) return;
		const entries = sinkData.frameCache;
		const index = lowerBound({ entries, timestamp: frame.timestamp });
		const existing = entries[index];
		if (existing && existing.timestamp === frame.timestamp) {
			if (existing.longEdge >= longEdge) {
				this.frameCacheLru.delete(existing);
				this.frameCacheLru.add(existing);
				return;
			}
			this.dropCachedFrame({ entry: existing });
		}

		const native = Math.max(sinkData.sourceWidth, sinkData.sourceHeight);
		const scale = longEdge / native;
		const width = Math.max(1, Math.round(sinkData.sourceWidth * scale));
		const height = Math.max(1, Math.round(sinkData.sourceHeight * scale));
		const canvas = this.takePooledCanvas({ width, height });
		const context = canvas.getContext("2d");
		if (!context) return;
		context.globalCompositeOperation = "copy";
		context.drawImage(frame.canvas, 0, 0, width, height);
		// Decoded frames are same-origin pixels; skip the upload taint probe.
		markCanvasUploadable(canvas);

		const entry: CachedFrame = {
			sinkKey: sinkData.key,
			timestamp: frame.timestamp,
			duration: frame.duration,
			canvas,
			longEdge,
			bytes: width * height * 4,
		};
		entries.splice(lowerBound({ entries, timestamp: entry.timestamp }), 0, entry);
		this.frameCacheLru.add(entry);
		this.frameCacheBytes += entry.bytes;
		for (const oldest of this.frameCacheLru) {
			if (this.frameCacheBytes <= PREVIEW_FRAME_CACHE_BYTES) break;
			if (oldest === entry) break;
			this.dropCachedFrame({ entry: oldest });
		}
	}

	private dropCachedFrame({ entry }: { entry: CachedFrame }): void {
		if (!this.frameCacheLru.delete(entry)) return;
		this.frameCacheBytes -= entry.bytes;
		const entries = this.sinks.get(entry.sinkKey)?.frameCache;
		if (entries) {
			const index = entries.indexOf(entry);
			if (index !== -1) entries.splice(index, 1);
		}
		if (this.frameCanvasPool.length < PREVIEW_FRAME_CANVAS_POOL) {
			this.frameCanvasPool.push(entry.canvas);
		}
	}

	private takePooledCanvas({
		width,
		height,
	}: {
		width: number;
		height: number;
	}): OffscreenCanvas {
		const index = this.frameCanvasPool.findIndex(
			(canvas) => canvas.width === width && canvas.height === height,
		);
		if (index !== -1) {
			return this.frameCanvasPool.splice(index, 1)[0];
		}
		return new OffscreenCanvas(width, height);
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
		walkFromKeyFrame = false,
		previewSize,
	}: {
		sinkData: VideoSinkData;
		time: number;
		signal?: AbortSignal;
		requestId: symbol;
		perf: VideoCachePerfSpan | null;
		walkFromKeyFrame?: boolean;
		previewSize?: PreviewFrameSize;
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
			// The decoder always restarts at the key frame, but converting and
			// caching the whole GOP up front costs ~1ms of main thread per frame
			// (a 5s GOP of two layers measured 390ms). Only the last
			// BACKWARD_CACHE_WINDOW_S before the target is walked visibly.
			const keyTime =
				walkFromKeyFrame && previewSize
					? await this.keyTimestampAt({ sinkData, time })
					: null;
			const startTime =
				keyTime === null
					? time
					: Math.max(keyTime, time - BACKWARD_CACHE_WINDOW_S);
			throwIfAborted(signal);
			if (sinkData.latestRequestId !== requestId) return null;
			const canvasesStartedAt = performance.now();
			sinkData.iterator = sinkData.sink.canvases(startTime);
			if (perf) perf.canvasesMs = performance.now() - canvasesStartedAt;
			sinkData.lastTime = startTime;
			sinkData.prefetchRequestId = null;

			// Fetch current frame
			const iterator = sinkData.iterator;
			if (!iterator) return null;
			const firstFrameStartedAt = performance.now();
			let { value: frame } = await iterator.next();
			if (perf) perf.firstFrameMs = performance.now() - firstFrameStartedAt;
			throwIfAborted(signal);
			if (sinkData.latestRequestId !== requestId) return null;

			// Walking from the key frame: cache every frame before the target.
			while (
				frame &&
				previewSize &&
				startTime < time &&
				!this.isFrameValid({ frame, time }) &&
				frame.timestamp < time
			) {
				this.rememberFrame({ sinkData, frame, previewSize });
				({ value: frame } = await iterator.next());
				throwIfAborted(signal);
				if (sinkData.latestRequestId !== requestId) return null;
			}

			if (frame) {
				sinkData.currentFrame = frame;
				sinkData.lastTime = frame.timestamp;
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
				key: mediaId,
				input,
				sink,
				packetSink: new EncodedPacketSink(videoTrack),
				sourceWidth: 0,
				sourceHeight: 0,
				frameCache: [],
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
			for (const entry of [...sinkData.frameCache]) {
				this.dropCachedFrame({ entry });
			}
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
