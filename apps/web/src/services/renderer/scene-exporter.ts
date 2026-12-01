import EventEmitter from "eventemitter3";

import {
	Output,
	Mp4OutputFormat,
	WebMOutputFormat,
	BufferTarget,
	StreamTarget,
	type Target,
	CanvasSource,
	AudioBufferSource,
	QUALITY_LOW,
	QUALITY_MEDIUM,
	QUALITY_HIGH,
	QUALITY_VERY_HIGH,
} from "mediabunny";
import type { FrameRate } from "opencut-wasm";
import { mediaTimeToSeconds } from "opencut-wasm";
import { TICKS_PER_SECOND } from "@/wasm";
import { frameRateToFloat } from "@/fps/utils";
import type { RootNode } from "./nodes/root-node";
import {
	getExportMimeType,
	type ExportFormat,
	type ExportQuality,
} from "@/export";
import { CanvasRenderer } from "./canvas-renderer";

type ExportParams = {
	width: number;
	height: number;
	fps: FrameRate;
	format: ExportFormat;
	quality: ExportQuality;
	shouldIncludeAudio?: boolean;
	audioBuffer?: AudioBuffer;
};

const qualityMap = {
	low: QUALITY_LOW,
	medium: QUALITY_MEDIUM,
	high: QUALITY_HIGH,
	very_high: QUALITY_VERY_HIGH,
};

export type SceneExporterEvents = {
	progress: [progress: number];
	complete: [blob: Blob];
	error: [error: Error];
	cancelled: [];
};

/** OPFS directory holding the most recent export while it is downloaded. */
const EXPORT_DIRECTORY = "opencut-exports";

type ExportSink = {
	target: Target;
	/** Typed Blob of the finished file (disk-backed when streamed to OPFS). */
	finish: () => Promise<Blob | null>;
	discard: () => Promise<void>;
};

/**
 * Stream the encoded file to an OPFS file instead of accumulating it in
 * memory: with a BufferTarget the whole video (and, for MP4's default
 * in-memory fast start, every encoded sample) stays in RAM until finalize.
 * Browsers without OPFS writable streams fall back to the in-memory target.
 */
async function createExportSink({
	mimeType,
}: {
	mimeType: string;
}): Promise<ExportSink> {
	try {
		const root = await navigator.storage.getDirectory();
		// Only the latest export is kept; it was already handed to the download.
		await root
			.removeEntry(EXPORT_DIRECTORY, { recursive: true })
			.catch(() => {});
		const directory = await root.getDirectoryHandle(EXPORT_DIRECTORY, {
			create: true,
		});
		const handle = await directory.getFileHandle(`export-${Date.now()}`, {
			create: true,
		});
		const writable = await handle.createWritable();
		return {
			target: new StreamTarget(writable, { chunked: true }),
			finish: async () => {
				const file = await handle.getFile();
				return file.slice(0, file.size, mimeType);
			},
			discard: () =>
				directory.removeEntry(handle.name).catch(() => {}),
		};
	} catch {
		const target = new BufferTarget();
		return {
			target,
			finish: async () =>
				target.buffer ? new Blob([target.buffer], { type: mimeType }) : null,
			discard: async () => {},
		};
	}
}

export class SceneExporter extends EventEmitter<SceneExporterEvents> {
	private renderer: CanvasRenderer;
	private format: ExportFormat;
	private quality: ExportQuality;
	private shouldIncludeAudio: boolean;
	private audioBuffer?: AudioBuffer;

	private isCancelled = false;

	constructor({
		width,
		height,
		fps,
		format,
		quality,
		shouldIncludeAudio,
		audioBuffer,
	}: ExportParams) {
		super();
		this.renderer = new CanvasRenderer({
			width,
			height,
			fps,
		});

		this.format = format;
		this.quality = quality;
		this.shouldIncludeAudio = shouldIncludeAudio ?? false;
		this.audioBuffer = audioBuffer;
	}

	cancel(): void {
		this.isCancelled = true;
	}

	async export(params: { rootNode: RootNode }): Promise<Blob | null> {
		try {
			return await this.exportFrames(params);
		} finally {
			this.renderer.dispose();
		}
	}

	private async exportFrames({
		rootNode,
	}: {
		rootNode: RootNode;
	}): Promise<Blob | null> {
		const fps = this.renderer.fps;
		const fpsFloat = frameRateToFloat(fps);
		const ticksPerFrame = Math.round(
			(TICKS_PER_SECOND * fps.denominator) / fps.numerator,
		);
		const frameCount = Math.floor(rootNode.duration / ticksPerFrame);

		const outputFormat =
			this.format === "webm" ? new WebMOutputFormat() : new Mp4OutputFormat();

		const sink = await createExportSink({
			mimeType: getExportMimeType({ format: this.format }),
		});
		const output = new Output({
			format: outputFormat,
			target: sink.target,
		});
		try {
			return await this.encode({
				rootNode,
				output,
				sink,
				frameCount,
				ticksPerFrame,
				fpsFloat,
			});
		} catch (error) {
			// Close the stream so the OPFS file is not left locked.
			await output.cancel().catch(() => {});
			await sink.discard();
			throw error;
		}
	}

	private async encode({
		rootNode,
		output,
		sink,
		frameCount,
		ticksPerFrame,
		fpsFloat,
	}: {
		rootNode: RootNode;
		output: Output;
		sink: ExportSink;
		frameCount: number;
		ticksPerFrame: number;
		fpsFloat: number;
	}): Promise<Blob | null> {

		const videoSource = new CanvasSource(this.renderer.getOutputCanvas(), {
			codec: this.format === "webm" ? "vp9" : "avc",
			bitrate: qualityMap[this.quality],
		});

		output.addVideoTrack(videoSource, { frameRate: fpsFloat });

		let audioSource: AudioBufferSource | null = null;
		if (this.shouldIncludeAudio && this.audioBuffer) {
			let audioCodec: "aac" | "opus" = this.format === "webm" ? "opus" : "aac";

			if (audioCodec === "aac" && typeof AudioEncoder !== "undefined") {
				const { supported } = await AudioEncoder.isConfigSupported({
					codec: "mp4a.40.2",
					sampleRate: this.audioBuffer.sampleRate,
					numberOfChannels: this.audioBuffer.numberOfChannels,
					bitrate: 192000,
				});
				if (!supported) audioCodec = "opus";
			}

			audioSource = new AudioBufferSource({
				codec: audioCodec,
				bitrate: qualityMap[this.quality],
			});
			output.addAudioTrack(audioSource);
		}

		await output.start();

		if (audioSource && this.audioBuffer) {
			await audioSource.add(this.audioBuffer);
			audioSource.close();
		}

		for (let i = 0; i < frameCount; i++) {
			if (this.isCancelled) {
				await output.cancel();
				await sink.discard();
				this.emit("cancelled");
				return null;
			}

			const timeTicks = i * ticksPerFrame;
			const timeSeconds = mediaTimeToSeconds({ time: timeTicks });
			await this.renderer.render({ node: rootNode, time: timeTicks });
			await videoSource.add(timeSeconds, 1 / fpsFloat);

			this.emit("progress", i / frameCount);
		}

		if (this.isCancelled) {
			await output.cancel();
			await sink.discard();
			this.emit("cancelled");
			return null;
		}

		videoSource.close();
		await output.finalize();
		this.emit("progress", 1);

		const blob = await sink.finish();
		if (!blob) {
			this.emit("error", new Error("Failed to export video"));
			return null;
		}

		this.emit("complete", blob);
		return blob;
	}
}
