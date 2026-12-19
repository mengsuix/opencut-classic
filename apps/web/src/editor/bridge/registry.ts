import type { EditorCore } from "@/core";
import {
	mediaTime,
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	minMediaTime,
	addMediaTime,
	roundMediaTime,
	TICKS_PER_SECOND,
	type MediaTime,
} from "@/wasm";
import { DEFAULTS } from "@/timeline/defaults";
import { VOLUME_DB_MIN } from "@/timeline/audio-constants";
import {
	buildEffectElement,
	isRetimableElement,
	type CreateTimelineElement,
	type TrackType,
	type VideoElement,
	type ImageElement,
	type SceneTracks,
	type VideoTrack,
	type TimelineElement,
} from "@/timeline";
import type { MediaAsset } from "@/media/types";
import { buildEmptyTrack } from "@/timeline/placement";
import { PlaceFxCommand, sliceVideoElement } from "@/commands/timeline/element/replace-range";
import { getTimelineDurationForSourceSpan } from "@/retime";
import { InsertElementCommand, type InsertElementParams } from "@/commands/timeline/element/insert-element";
import { AddTrackCommand } from "@/commands/timeline/track/add-track";
import { BatchCommand } from "@/commands/batch-command";
import { cloneAnimations } from "@/animation";
import { floatToFrameRate, frameRateToFloat } from "@/fps/utils";
import { isMaskableElement } from "@/timeline/element-utils";
import {
	canToggleSourceAudio,
	isSourceAudioSeparated,
} from "@/timeline/audio-separation";
import { TRANSITION_TYPES, type TransitionType } from "@/timeline/transition";
import { downloadBlob } from "@/utils/browser";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { buildScene } from "@/services/renderer/scene-builder";
import type { AnyBaseNode } from "@/services/renderer/nodes/base-node";
import { videoCache } from "@/services/video-cache/service";
import { generateMusicToTimeline } from "@/services/music/service";
import { generateSfxToTimeline } from "@/services/sfx/service";
import {
	generateSpeechToTimeline,
	listSpeechVoices,
} from "@/services/speech/service";
import { getCachedFontAtlas, loadFontAtlas, whenFontsSettled } from "@/fonts/google-fonts";
import { SYSTEM_FONTS } from "@/fonts/system-fonts";
import {
	isAnimatedHtml,
	isScriptedHtml,
	loadHtmlSource,
	resolveHtmlSize,
} from "@/services/renderer/nodes/html-node";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/timeline/creation";
import {
	CODE_EFFECT_CODE_KEY,
	CODE_EFFECT_PARAMS_PREFIX,
	MAX_CODE_RENDER_CODE_LENGTH,
	MAX_CODE_RENDER_PARAMS,
	MAX_CODE_RENDER_PARAMS_JSON_LENGTH,
} from "@/code-render";
import { effectsRegistry } from "@/effects";
import { graphicsRegistry, registerDefaultGraphics } from "@/graphics";
import { buildDefaultMaskInstance, getMaskDefinitionsForMenu } from "@/masks";
import type { Mask, MaskType } from "@/masks/types";
import {
	getFreeformSegmentCount,
	type FreeformPathPoint,
} from "@/masks/freeform/path";
import { canvasRectToMaskParams } from "@/masks/canvas-rect";
import {
	getVisibleElementsWithBounds,
	type ElementBounds,
} from "@/preview/element-bounds";
import { generateUUID } from "@/utils/id";
import {
	buildFxFile,
	FX_FORMAT,
	FX_FORMAT_VERSION,
	withFxExtension,
	type FxPackage,
} from "@/media/fx";
import {
	ANIMATION_PROPERTY_PATHS,
	type AnimationChannel,
	type AnimationInterpolation,
	type ChannelData,
	type SelectedKeyframeRef,
} from "@/animation/types";
import type { SelectedMaskPointSelection } from "@/selection/editor-selection";
import {
	isCompositeChannelData,
	isLeafChannelData,
} from "@/animation/channel-data";
import type { RetimeConfig } from "@/timeline/types";
import { resolveCodeTransitionLayout } from "./code-render-layout";
import { extractTimelineAudio } from "@/media/mediabunny";
import {
	ALL_FORMATS,
	BlobSource,
	Conversion,
	Input,
	Output,
	StreamTarget,
	VideoSampleSink,
	WebMOutputFormat,
	canEncodeVideo,
	type AudioCodec,
	type VideoCodec,
} from "mediabunny";
import { decodeAudioToFloat32 } from "@/media/audio";
import { readAudioForUnderstanding } from "@/media/audio-understanding";
import { processMediaAssets } from "@/media/processing";
import { transcriptionService } from "@/services/transcription/service";
import { buildCaptionChunks } from "@/transcription/caption";
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from "@/transcription/audio";
import { insertCaptionChunksAsTextTrack } from "@/subtitles/insert";
import { planSubtitlePages } from "@/subtitles/plan";
import type { SubtitleCue } from "@/subtitles/types";
import { getTextMeasurementContext } from "@/text/measure-element";
import { resolveTextLayout, type TextLayoutParams } from "@/text/primitives";
import {
	EXPORT_FORMAT_VALUES,
	EXPORT_QUALITY_VALUES,
	type ExportOptions,
} from "@/export";
import { storageService } from "@/services/storage/service";
import { TEXT_PRESETS, getTextPreset } from "@/text/presets";
import { getParamNumericRange, type ParamDefinition, type ParamValues } from "@/params";
import { resolveAnimationTarget } from "@/timeline/animation-targets";
import { getBuiltInElementParams } from "@/params/registry";
import { GATEWAY_URL, getGatewayToken } from "@/editor/ai/agent-client";
import {
	coerceAutoPlacement,
	coerceExplicitPlacement,
	normalizeGraphicElementInput,
} from "./insert-validation";
import { htmlAnimationWarnings, validateHtmlEffectSource } from "./html-validation";
import { validateElementPatchRootKeys } from "./patch-validation";
import { useAiChatStore } from "@/editor/ai/ai-chat-store";
import { describeSelectedElements } from "@/editor/ai/reference-snapshot";

type BuiltinTransitionType = Exclude<TransitionType, "none" | "custom">;

/** Built-in transitions the transitions panel offers; custom A/B visuals go
 *  through transitions.apply_template / code_render.apply instead. */
const BUILTIN_TRANSITION_TYPES = TRANSITION_TYPES.filter(
	(type): type is BuiltinTransitionType => type !== "none" && type !== "custom",
);

const CODE_TRANSITION_TEMPLATES = [
	{
		id: "pointer-scan",
		name: "指针扫描",
		description: "Reveal B over A with a radial wedge starting at the top and an aligned white pointer. No dial, ticks or text.",
		defaultInputPlayback: "timeline",
		code: `function render(ctx, { inputs, progress, width, height, params }) {
	const p = Math.max(0, Math.min(1, progress));
	if (p === 0 || p === 1) {
		ctx.drawImage(inputs[p === 0 ? 0 : 1], 0, 0, width, height);
		return;
	}
	const sign = params.direction === "counterclockwise" ? -1 : 1;
	const cx = width / 2;
	const cy = height / 2;
	const start = -Math.PI / 2;
	const angle = start + sign * p * Math.PI * 2;
	ctx.drawImage(inputs[0], 0, 0, width, height);
	ctx.save();
	ctx.beginPath();
	ctx.moveTo(cx, cy);
	ctx.arc(cx, cy, Math.hypot(cx, cy) + 1, start, angle, sign < 0);
	ctx.closePath();
	ctx.clip();
	ctx.clearRect(0, 0, width, height);
	ctx.drawImage(inputs[1], 0, 0, width, height);
	ctx.restore();
	const dx = Math.cos(angle);
	const dy = Math.sin(angle);
	const length = Math.min(cx / Math.abs(dx), cy / Math.abs(dy));
	ctx.beginPath();
	ctx.moveTo(cx, cy);
	ctx.lineTo(cx + dx * length, cy + dy * length);
	ctx.strokeStyle = "#ffffff";
	ctx.lineWidth = Math.max(1, Math.min(width, height) / 240);
	ctx.stroke();
}`,
	},
	{
		id: "rotate",
		name: "旋转",
		description: "Rotate A out and B in around the frame center with angle-dependent cover scaling and a crossfade. No extra background or decorations.",
		defaultInputPlayback: "motion",
		code: `function render(ctx, { inputs, progress, width, height, params }) {
	const p = Math.max(0, Math.min(1, progress));
	if (p === 0 || p === 1) {
		ctx.drawImage(inputs[p === 0 ? 0 : 1], 0, 0, width, height);
		return;
	}
	const sign = params.direction === "counterclockwise" ? -1 : 1;
	for (let i = 0; i < 2; i++) {
		const angle = sign * (p - i) * Math.PI / 2;
		const c = Math.abs(Math.cos(angle));
		const s = Math.abs(Math.sin(angle));
		const scale = Math.max((width * c + height * s) / width, (width * s + height * c) / height);
		ctx.save();
		ctx.translate(width / 2, height / 2);
		ctx.rotate(angle);
		ctx.scale(scale, scale);
		ctx.globalAlpha = i === 0 ? 1 : p;
		ctx.drawImage(inputs[i], -width / 2, -height / 2, width, height);
		ctx.restore();
	}
}`,
	},
] as const;

export interface BridgeElementRef {
	trackId: string;
	elementId: string;
}

export interface BridgeCommandContext {
	editor: EditorCore;
	args: Record<string, unknown>;
}

export interface BridgeCommandDef {
	description: string;
	args?: Record<string, string>;
	run: (context: BridgeCommandContext) => unknown | Promise<unknown>;
}

const toTicks = (seconds: number): MediaTime =>
	mediaTimeFromSeconds({ seconds });

const toSeconds = (time: MediaTime): number => mediaTimeToSeconds({ time });

/**
 * Export enums are cast straight into the exporter, where an unknown value
 * yields an undefined bitrate instead of an error — reject it here so the
 * agent sees the legal values rather than a silently broken render.
 */
function requireExportValue<T extends string>({
	value,
	fallback,
	allowed,
	name,
}: {
	value: unknown;
	fallback: T;
	allowed: readonly T[];
	name: string;
}): T {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(
			`Unknown export ${name}: ${String(value)} (expected ${allowed.join(" | ")})`,
		);
	}
	return value as T;
}

const TIME_PATCH_KEYS = new Set([
	"startTime",
	"duration",
	"trimStart",
	"trimEnd",
	"sourceDuration",
]);

function serializeParamDefinitions({ params }: { params: readonly ParamDefinition[] }) {
	return sanitizeJson(params.map(param => {
		if (param.type !== "number") return param;
		const { displayMultiplier: _displayMultiplier, ...raw } = param;
		return { ...raw, ...getParamNumericRange({ param }) };
	}));
}

function convertTimePatch(
	patch: Record<string, unknown>,
): Record<string, unknown> {
	const converted: Record<string, unknown> = { ...patch };
	for (const key of TIME_PATCH_KEYS) {
		if (typeof converted[key] === "number") {
			converted[key] = toTicks(converted[key] as number);
		}
	}
	return converted;
}

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Missing or invalid argument: ${name}`);
	}
	return value;
}

/**
 * 从 agent gateway 下载媒体产物（如 fx_render 渲染的特效视频）。
 * 仅允许 gateway 同源地址，避免 agent 诱导浏览器请求任意地址。
 */
async function fetchGatewayMedia({
	url,
	name,
	mimeType,
}: {
	url: string;
	name: string;
	mimeType?: unknown;
}): Promise<File> {
	let parsed: URL;
	try {
		parsed = new URL(url, GATEWAY_URL ? new URL(GATEWAY_URL).origin : undefined);
	} catch {
		throw new Error("Invalid argument: url");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("url must be http(s)");
	}
	const gatewayOrigin = GATEWAY_URL ? new URL(GATEWAY_URL).origin : null;
	if (!gatewayOrigin || parsed.origin !== gatewayOrigin || parsed.username || parsed.password) {
		throw new Error("url must point to the agent gateway without credentials");
	}
	const token = await getGatewayToken();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 120_000);
	const maxBytes = 256 * 1024 * 1024;
	try {
		const res = await fetch(parsed.href, {
			headers: token ? { Authorization: `Bearer ${token}` } : {},
			redirect: "error",
			signal: controller.signal,
		});
		if (!res.ok) throw new Error(`Failed to download media (${res.status})`);
		if (res.redirected || (res.url && new URL(res.url).origin !== gatewayOrigin)) {
			throw new Error("Media response must stay on the agent gateway");
		}
		if (Number(res.headers.get("Content-Length")) > maxBytes) {
			throw new Error("Media exceeds 256 MiB download limit");
		}
		if (!res.body) throw new Error("Media response is empty");
		const reader = res.body.getReader();
		const parts: Uint8Array<ArrayBuffer>[] = [];
		let size = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > maxBytes) throw new Error("Media exceeds 256 MiB download limit");
				parts.push(value.slice());
			}
		} catch (error) {
			await reader.cancel().catch(() => {});
			throw error;
		} finally {
			reader.releaseLock();
		}
		const type = res.headers.get("Content-Type") || (typeof mimeType === "string" ? mimeType : "");
		return new File(parts, name, { type });
	} finally {
		clearTimeout(timeout);
	}
}

function requireNumber(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`Missing or invalid argument: ${name}`);
	}
	return value;
}

function requireElementRefs(value: unknown): BridgeElementRef[] {
	if (!Array.isArray(value)) {
		throw new Error("Missing or invalid argument: elements");
	}
	return value.map((item) => {
		const ref = item as Partial<BridgeElementRef>;
		if (typeof ref?.trackId !== "string" || typeof ref?.elementId !== "string") {
			throw new Error("Each element ref needs trackId and elementId");
		}
		return { trackId: ref.trackId, elementId: ref.elementId };
	});
}

function resolveElementRefs(
	editor: EditorCore,
	value: unknown,
): BridgeElementRef[] {
	if (value === "$selection") {
		const selected = editor.selection.getSelectedElements();
		if (selected.length === 0) {
			throw new Error(
				'No elements are selected in the editor. Ask the user to select elements on the timeline first, or pass explicit element refs. Use the "selection.describe" command to inspect the current selection.',
			);
		}
		return selected.map((ref) => ({
			trackId: ref.trackId,
			elementId: ref.elementId,
		}));
	}
	return requireElementRefs(value);
}

/**
 * 关键帧时间对外契约：bridge 对 agent 统一暴露「时间线绝对秒」。
 * 内部存储是元素局部 ticks（相对元素 startTime，TICKS_PER_SECOND 速率），
 * 读侧在这里转成绝对秒，写侧由 requireLocalKeyframeTicks 转回局部 ticks。
 */
function serializeAnimationsForBridge(
	animations: unknown,
	elementStartTime: MediaTime,
): unknown {
	if (typeof animations !== "object" || animations === null) {
		return animations;
	}
	const convertChannelData = (data: unknown): unknown => {
		if (isLeafChannelData(data as ChannelData | undefined)) {
			const channel = data as AnimationChannel;
			return {
				...channel,
				keys: channel.keys.map((key) => {
					const leftHandle = "leftHandle" in key ? key.leftHandle : undefined;
					const rightHandle = "rightHandle" in key ? key.rightHandle : undefined;
					return {
						...key,
						time: toSeconds((key.time + elementStartTime) as MediaTime),
						...(leftHandle ? { leftHandle: { ...leftHandle, dt: toSeconds(leftHandle.dt) } } : {}),
						...(rightHandle ? { rightHandle: { ...rightHandle, dt: toSeconds(rightHandle.dt) } } : {}),
					};
				}),
			};
		}
		if (isCompositeChannelData(data as ChannelData | undefined)) {
			return Object.fromEntries(
				Object.entries(data as Record<string, unknown>).map(
					([componentKey, channel]) => [
						componentKey,
						convertChannelData(channel),
					],
				),
			);
		}
		return data;
	};
	return Object.fromEntries(
		Object.entries(animations as Record<string, unknown>).map(
			([propertyPath, data]) => [propertyPath, convertChannelData(data)],
		),
	);
}

function serializeElement(element: Record<string, unknown>) {
	const startTime = element.startTime as MediaTime;
	return {
		...element,
		startTime: toSeconds(startTime),
		duration: toSeconds(element.duration as MediaTime),
		trimStart: toSeconds(element.trimStart as MediaTime),
		trimEnd: toSeconds(element.trimEnd as MediaTime),
		...(typeof element.sourceDuration === "number"
			? { sourceDuration: toSeconds(element.sourceDuration as MediaTime) }
			: {}),
		...(element.animations != null
			? { animations: serializeAnimationsForBridge(element.animations, startTime) }
			: {}),
	};
}

function serializeTrack(track: Record<string, unknown>) {
	const elements = (track.elements as Record<string, unknown>[]) ?? [];
	return { ...track, elements: elements.map(serializeElement) };
}

function findElement(
	editor: EditorCore,
	trackId: string,
	elementId: string,
): Record<string, unknown> {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) {
		throw new Error("No active scene");
	}
	const allTracks = [tracks.main, ...tracks.overlay, ...tracks.audio] as Array<{
		id: string;
		elements: Array<{ id: string }>;
	}>;
	const track = allTracks.find((item) => item.id === trackId);
	if (!track) {
		throw new Error(`Track not found: ${trackId}`);
	}
	const element = track.elements.find((item) => item.id === elementId);
	if (!element) {
		throw new Error(`Element not found: ${elementId} on track ${trackId}`);
	}
	return element as unknown as Record<string, unknown>;
}

function findTrackAndElement(
	editor: EditorCore,
	trackId: string,
	elementId: string,
): { trackType: string; element: Record<string, unknown> } | null {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) {
		return null;
	}
	const allTracks = [tracks.main, ...tracks.overlay, ...tracks.audio] as Array<{
		id: string;
		type: string;
		elements: Array<{ id: string }>;
	}>;
	const track = allTracks.find((item) => item.id === trackId);
	const element = track?.elements.find((item) => item.id === elementId);
	if (!track || !element) {
		return null;
	}
	return {
		trackType: track.type,
		element: element as unknown as Record<string, unknown>,
	};
}

function findElementById(
	editor: EditorCore,
	elementId: string,
): { trackId: string; element: Record<string, unknown> } {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) {
		throw new Error("No active scene");
	}
	const allTracks = [tracks.main, ...tracks.overlay, ...tracks.audio] as Array<{
		id: string;
		elements: Array<{ id: string }>;
	}>;
	for (const track of allTracks) {
		const element = track.elements.find((item) => item.id === elementId);
		if (element) {
			return {
				trackId: track.id,
				element: element as unknown as Record<string, unknown>,
			};
		}
	}
	throw new Error(`Element not found: ${elementId}`);
}

/**
 * 关键帧写入契约：agent 传时间线绝对秒，这里转成元素局部 ticks 交给
 * commands 层。越界直接报错（带合法区间）——绝不能再静默 clamp，
 * 否则多个超界 key 会被 upsert 同位覆盖语义叠合成一个（实测事故）。
 * ±1 tick 容差仅用于吸收秒↔ticks 往返的浮点取整误差。
 */
function requireLocalKeyframeTicks({
	editor,
	trackId,
	elementId,
	seconds,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
	seconds: number;
}): MediaTime {
	const element = findElement(editor, trackId, elementId);
	const startTicks = element.startTime as MediaTime;
	const durationTicks = element.duration as MediaTime;
	const localTicks = (toTicks(seconds) - startTicks) as MediaTime;
	if (localTicks < -1 || localTicks > durationTicks + 1) {
		throw new Error(
			`keyframe time ${seconds}s is outside the element's timeline range ` +
				`[${toSeconds(startTicks)}s, ${toSeconds((startTicks + durationTicks) as MediaTime)}s]. ` +
				"Times are absolute timeline seconds.",
		);
	}
	return Math.min(Math.max(localTicks, 0), durationTicks) as MediaTime;
}

// ---------------------------------------------------------------------------
// 关键帧影响报告：写命令可能改变关键帧集合（split 分段、duration 变化触发
// clamp 等），返回值必须让调用方看见副作用，而不是靠回读 state 猜。
// ---------------------------------------------------------------------------
function collectKeyframeIdsInto(animations: unknown, into: Set<string>): void {
	if (typeof animations !== "object" || animations === null) {
		return;
	}
	for (const data of Object.values(animations as Record<string, unknown>)) {
		if (isLeafChannelData(data as ChannelData | undefined)) {
			for (const key of (data as AnimationChannel).keys) {
				into.add(key.id);
			}
		} else if (isCompositeChannelData(data as ChannelData | undefined)) {
			for (const channel of Object.values(data as Record<string, unknown>)) {
				if (isLeafChannelData(channel as ChannelData | undefined)) {
					for (const key of (channel as AnimationChannel).keys) {
						into.add(key.id);
					}
				}
			}
		}
	}
}

function keyframeIdsOf(element: Record<string, unknown> | undefined): Set<string> {
	const ids = new Set<string>();
	if (element) {
		collectKeyframeIdsInto(element.animations, ids);
	}
	return ids;
}

function diffKeyframeReport(before: Set<string>, after: Set<string>) {
	let kept = 0;
	for (const id of before) {
		if (after.has(id)) {
			kept++;
		}
	}
	return { kept, dropped: before.size - kept, added: after.size - kept };
}

/**
 * Snapshot params into a package-safe ParamValues object: non-primitive values
 * are dropped, and opacity is pinned to 1 because it is transient timeline
 * state that must never be frozen into a reusable asset.
 */
function toPrimitiveParams(value: unknown): ParamValues {
	const params: ParamValues = {};
	if (typeof value === "object" && value !== null) {
		for (const [key, item] of Object.entries(value)) {
			if (
				typeof item === "number" ||
				typeof item === "string" ||
				typeof item === "boolean"
			) {
				params[key] = item;
			}
		}
	}
	return params;
}

function toFxParams(value: unknown): ParamValues {
	return { ...toPrimitiveParams(value), opacity: 1 };
}

/**
 * 登记 agent 生成的代码产物到素材库：写成 .ocfx 单文件包（可导出、跨项目导入）。
 * 落位仍由调用方负责，这里只入库，不影响时间线。
 */
async function saveFxAssetToLibrary({
	editor,
	pkg,
}: {
	editor: EditorCore;
	pkg: FxPackage;
}): Promise<{ id: string; name: string } | null> {
	const [processed] = await processMediaAssets({
		files: [buildFxFile({ pkg })],
	});
	if (!processed) {
		throw new Error("特效素材入库失败：.ocfx 包未通过校验");
	}
	const added = await editor.media.addMediaAsset({
		projectId: editor.project.getActive().metadata.id,
		asset: processed,
	});
	return added ? { id: added.id, name: added.name } : null;
}

function sanitizeJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value));
}

const KEYFRAME_INTERPOLATIONS: AnimationInterpolation[] = [
	"linear",
	"hold",
	"bezier",
];

function requireInterpolation(
	value: unknown,
	allowed: string[],
): AnimationInterpolation {
	if (value === undefined) {
		return "linear";
	}
	if (typeof value !== "string" || !allowed.includes(value)) {
		throw new Error(
			`Invalid interpolation: ${String(value)}. Allowed: ${allowed.join(", ")}`,
		);
	}
	return value as AnimationInterpolation;
}

function getElementMasks(
	editor: EditorCore,
	trackId: string,
	elementId: string,
): Mask[] {
	const element = findElement(editor, trackId, elementId);
	return (element.masks as Mask[] | undefined) ?? [];
}

function clampNumberArg({
	value,
	fallback,
	min,
	max,
}: {
	value: unknown;
	fallback: number;
	min: number;
	max: number;
}): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return fallback;
	}
	return Math.max(min, Math.min(max, value));
}

function readElementNumberParam({
	element,
	key,
	fallback,
}: {
	element: { params?: unknown };
	key: string;
	fallback: number;
}): number {
	const params = element.params as Record<string, unknown> | undefined;
	const value = params?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Canvas 分数矩形（0~1，左上原点），与 marks.get 的 canvasRects 同坐标系。
 */
function parseCanvasRectArg(
	value: unknown,
): { left: number; top: number; right: number; bottom: number } | null {
	if (value === undefined || value === null) {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(
			"rect must be an object {left, top, right, bottom} with canvas fractions 0~1",
		);
	}
	const record: Record<string, unknown> = {};
	for (const [key, fieldValue] of Object.entries(value)) {
		record[key] = fieldValue;
	}
	const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
	const rect = {
		left: clamp01(requireNumber(record.left, "rect.left")),
		top: clamp01(requireNumber(record.top, "rect.top")),
		right: clamp01(requireNumber(record.right, "rect.right")),
		bottom: clamp01(requireNumber(record.bottom, "rect.bottom")),
	};
	if (rect.right <= rect.left || rect.bottom <= rect.top) {
		throw new Error("rect is empty: need right > left and bottom > top");
	}
	return rect;
}

/**
 * 引用了媒体库中不存在的 mediaId 的元素会被场景构建静默跳过、完全不渲染。
 * 把这些引用显式列出来，让 agent 能区分"编辑没生效"和"元素本身是坏的"。
 */
function collectMissingMediaRefs(editor: EditorCore) {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) {
		return [];
	}
	const mediaIds = new Set(editor.media.getAssets().map((asset) => asset.id));
	const missing: Array<{
		trackId: string;
		elementId: string;
		name: string;
		mediaId: string;
	}> = [];
	for (const track of [tracks.main, ...tracks.overlay, ...tracks.audio]) {
		for (const element of track.elements) {
			const mediaId = "mediaId" in element ? element.mediaId : undefined;
			if (
				typeof mediaId === "string" &&
				mediaId.length > 0 &&
				!mediaIds.has(mediaId)
			) {
				missing.push({
					trackId: track.id,
					elementId: element.id,
					name: element.name,
					mediaId,
				});
			}
		}
	}
	return missing;
}

const MISSING_MEDIA_WARNING =
	"以下元素引用的 mediaId 不在媒体库中，不会渲染（画面上看不到它们）；如需它们显示，先用 media.import 重新导入素材并更新元素的 mediaId：";

function requireExistingMediaId({
	editor,
	mediaId,
}: {
	editor: EditorCore;
	mediaId: unknown;
}): void {
	if (typeof mediaId !== "string" || mediaId.length === 0) {
		return;
	}
	const assets = editor.media.getAssets();
	if (assets.some((asset) => asset.id === mediaId)) {
		return;
	}
	const available = assets
		.map((asset) => `${asset.id} (${asset.name})`)
		.join(", ");
	throw new Error(
		`mediaId "${mediaId}" 不在当前项目媒体库中（引用它的元素不会渲染）。可用素材: ${available || "（空）"}。请改用可用素材的 id，或先用 media.import 导入新素材。`,
	);
}

/**
 * Bounds of an element visible at the playhead. Layout and attention commands
 * need resolved geometry, which the renderer only produces for elements
 * present at the current time.
 */
function getVisibleElementBounds({
	editor,
	trackId,
	elementId,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
}): { canvasSize: { width: number; height: number }; bounds: ElementBounds } {
	const scene = editor.scenes.getActiveSceneOrNull();
	const project = editor.project.getActiveOrNull();
	if (!scene || !project) {
		throw new Error("No active scene or project");
	}
	const canvasSize = project.settings.canvasSize;
	const withBounds = getVisibleElementsWithBounds({
		tracks: scene.tracks,
		currentTime: editor.playback.getCurrentTime(),
		canvasSize,
		mediaAssets: editor.media.getAssets(),
	});
	const target = withBounds.find(
		(item) => item.trackId === trackId && item.elementId === elementId,
	);
	if (!target) {
		throw new Error(
			`Element ${elementId} is not visible at the playhead. Seek onto it first (playback.seek), then retry.`,
		);
	}
	return { canvasSize, bounds: target.bounds };
}

interface LayoutSlot {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

/**
 * Canvas-fraction rects for each layout preset, in assignment order.
 * Picture-in-picture slots keep the canvas aspect ratio (same fraction of
 * width and height); grid slots tile the canvas evenly.
 */
function buildLayoutSlots({
	preset,
	padding,
	pipScale,
	pipMargin,
}: {
	preset: string;
	padding: number;
	pipScale: number;
	pipMargin: number;
}): LayoutSlot[] | null {
	const inset = (slot: LayoutSlot): LayoutSlot => ({
		left: slot.left + padding,
		top: slot.top + padding,
		right: slot.right - padding,
		bottom: slot.bottom - padding,
	});

	const corners: Record<string, LayoutSlot> = {
		"pip-tl": {
			left: pipMargin,
			top: pipMargin,
			right: pipMargin + pipScale,
			bottom: pipMargin + pipScale,
		},
		"pip-tr": {
			left: 1 - pipMargin - pipScale,
			top: pipMargin,
			right: 1 - pipMargin,
			bottom: pipMargin + pipScale,
		},
		"pip-bl": {
			left: pipMargin,
			top: 1 - pipMargin - pipScale,
			right: pipMargin + pipScale,
			bottom: 1 - pipMargin,
		},
		"pip-br": {
			left: 1 - pipMargin - pipScale,
			top: 1 - pipMargin - pipScale,
			right: 1 - pipMargin,
			bottom: 1 - pipMargin,
		},
	};
	if (preset in corners) {
		return [inset(corners[preset])];
	}

	if (preset === "split-h") {
		return [
			inset({ left: 0, top: 0, right: 0.5, bottom: 1 }),
			inset({ left: 0.5, top: 0, right: 1, bottom: 1 }),
		];
	}
	if (preset === "split-v") {
		return [
			inset({ left: 0, top: 0, right: 1, bottom: 0.5 }),
			inset({ left: 0, top: 0.5, right: 1, bottom: 1 }),
		];
	}
	if (preset === "grid-2x2" || preset === "grid-3x3") {
		const columns = preset === "grid-2x2" ? 2 : 3;
		const slots: LayoutSlot[] = [];
		for (let row = 0; row < columns; row++) {
			for (let column = 0; column < columns; column++) {
				slots.push(
					inset({
						left: column / columns,
						top: row / columns,
						right: (column + 1) / columns,
						bottom: (row + 1) / columns,
					}),
				);
			}
		}
		return slots;
	}
	return null;
}

const SEQUENCE_SIGNATURE_SIZE = 16;
const SEQUENCE_DEDUPE_THRESHOLD = 2.0;
const MAX_SEQUENCE_FRAMES = 24;

// media.supply_window：窗口时长硬上限（秒）。SKILL 指导 ≤1.5s 控制烘焙内存，
// 硬上限只防误用（agent 误传整段素材）。
const MAX_SUPPLY_WINDOW_SECONDS = 5;

/**
 * 16×16 grayscale signature used to spot near-identical frames. Luma only
 * (not a structural hash) so small content changes — a new line of code, a
 * bullet appearing on a slide — stay visible, matching how the eye reads
 * screen recordings.
 */
function buildGraySignature({
	source,
}: {
	source: HTMLCanvasElement;
}): Uint8Array {
	const size = SEQUENCE_SIGNATURE_SIZE;
	const temp = document.createElement("canvas");
	temp.width = size;
	temp.height = size;
	const ctx = temp.getContext("2d");
	if (!ctx) {
		return new Uint8Array(size * size);
	}
	ctx.drawImage(source, 0, 0, source.width, source.height, 0, 0, size, size);
	const data = ctx.getImageData(0, 0, size, size).data;
	const gray = new Uint8Array(size * size);
	for (let index = 0; index < gray.length; index++) {
		const offset = index * 4;
		gray[index] =
			(data[offset] * 0.299 +
				data[offset + 1] * 0.587 +
				data[offset + 2] * 0.114) |
			0;
	}
	return gray;
}

/** Mean absolute per-pixel difference between two grayscale signatures. */
function frameDelta({ a, b }: { a: Uint8Array; b: Uint8Array }): number {
	if (a.length === 0 || a.length !== b.length) {
		return Number.POSITIVE_INFINITY;
	}
	let sum = 0;
	for (let index = 0; index < a.length; index++) {
		sum += Math.abs(a[index] - b[index]);
	}
	return sum / a.length;
}

function formatClock({ seconds }: { seconds: number }): string {
	const total = Math.max(0, seconds);
	// Split into whole seconds and tenths first: formatting the fractional part
	// with toFixed would render 59.95s as "0:60.0" instead of "1:00.0".
	const whole = Math.floor(total);
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole - hours * 3600) / 60);
	const secs = whole - hours * 3600 - minutes * 60;
	const tenths = Math.floor((total - whole) * 10);
	const time = `${minutes}:${String(secs).padStart(2, "0")}.${tenths}`;
	return hours > 0 ? `${hours}:${time.padStart(7, "0")}` : time;
}

const SEQUENCE_SHEET_BATCH_SIZE = 4;
const MAX_SEQUENCE_SHEET_EDGE = 2048;

export function resolveContactSheetLayout({
	frameCount,
	cellWidth,
	cellHeight,
}: {
	frameCount: number;
	cellWidth: number;
	cellHeight: number;
}) {
	const columns = Math.max(1, Math.min(2, frameCount));
	const rows = Math.ceil(frameCount / columns);
	const gap = 4;
	const labelHeight = 18;
	const scale = Math.min(
		1,
		(MAX_SEQUENCE_SHEET_EDGE - (columns - 1) * gap) / (columns * cellWidth),
		(MAX_SEQUENCE_SHEET_EDGE - rows * labelHeight - (rows - 1) * gap) /
			(rows * cellHeight),
	);
	const outputCellWidth = Math.max(1, Math.floor(cellWidth * scale));
	const outputCellHeight = Math.max(1, Math.floor(cellHeight * scale));
	return {
		columns,
		rows,
		cellWidth: outputCellWidth,
		cellHeight: outputCellHeight,
		width: columns * outputCellWidth + (columns - 1) * gap,
		height: rows * (outputCellHeight + labelHeight) + (rows - 1) * gap,
	};
}

/** Compose at most four sampled frames into one labelled 2×2 sheet. */
function buildContactSheet({
	frames,
	cellWidth,
	cellHeight,
}: {
	frames: Array<{ time: number; canvas: HTMLCanvasElement }>;
	cellWidth: number;
	cellHeight: number;
}): HTMLCanvasElement {
	const layout = resolveContactSheetLayout({
		frameCount: frames.length,
		cellWidth,
		cellHeight,
	});
	const gap = 4;
	const labelHeight = 18;
	const sheet = document.createElement("canvas");
	sheet.width = layout.width;
	sheet.height = layout.height;
	const ctx = sheet.getContext("2d");
	if (!ctx) {
		throw new Error("Failed to create contact sheet context");
	}
	ctx.fillStyle = "#111111";
	ctx.fillRect(0, 0, sheet.width, sheet.height);

	frames.forEach((frame, index) => {
		const column = index % layout.columns;
		const row = Math.floor(index / layout.columns);
		const x = column * (layout.cellWidth + gap);
		const y = row * (layout.cellHeight + labelHeight + gap);
		ctx.drawImage(
			frame.canvas,
			x,
			y,
			layout.cellWidth,
			layout.cellHeight,
		);
		ctx.fillStyle = "#000000";
		ctx.fillRect(x, y + layout.cellHeight, layout.cellWidth, labelHeight);
		ctx.fillStyle = "#ffffff";
		ctx.font = "12px monospace";
		ctx.textBaseline = "middle";
		ctx.fillText(
			formatClock({ seconds: frame.time }),
			x + 6,
			y + layout.cellHeight + labelHeight / 2,
		);
	});
	return sheet;
}

export function chunkSequenceFrames({
	frames,
}: {
	frames: SequenceSampledFrame[];
}): SequenceSampledFrame[][] {
	const chunks: SequenceSampledFrame[][] = [];
	for (let index = 0; index < frames.length; index += SEQUENCE_SHEET_BATCH_SIZE) {
		chunks.push(frames.slice(index, index + SEQUENCE_SHEET_BATCH_SIZE));
	}
	return chunks;
}

function buildSequenceSheets({
	frames,
	cellWidth,
	cellHeight,
}: {
	frames: SequenceSampledFrame[];
	cellWidth: number;
	cellHeight: number;
}) {
	return chunkSequenceFrames({ frames }).map((chunk) => ({
		canvas: buildContactSheet({ frames: chunk, cellWidth, cellHeight }),
		frames: chunk,
	}));
}

interface SequenceSampledFrame {
	time: number;
	canvas: HTMLCanvasElement;
	signature: Uint8Array;
}

/**
 * preview.capture_sequence 与 media.read 共用的采样点解析：
 * timestamps 显式指定优先；否则在 [start, end] 内取等分 slice 中点
 * （保持在 slice 内部，避免正好落在切点上）。
 */
export function resolveSequenceTimes({
	args,
	durationSeconds,
}: {
	args: Record<string, unknown>;
	durationSeconds: number;
}): number[] {
	const rawTimestamps = args.timestamps;
	let times: number[];
	if (Array.isArray(rawTimestamps) && rawTimestamps.length > 0) {
		times = rawTimestamps.map((value) =>
			requireNumber(value, "timestamps[]"),
		);
	} else {
		const start = clampNumberArg({
			value: args.start,
			fallback: 0,
			min: 0,
			max: durationSeconds,
		});
		const end = clampNumberArg({
			value: args.end,
			fallback: durationSeconds,
			min: 0,
			max: durationSeconds,
		});
		if (end <= start) {
			throw new Error("end must be greater than start");
		}
		const rawCount =
			typeof args.count === "number" && Number.isFinite(args.count)
				? args.count
				: 8;
		const count = Math.round(rawCount);
		// Reject instead of silently clamping: a caller that asked for 100
		// frames must not be told it got them when only 24 were sampled.
		if (count < 1 || count > MAX_SEQUENCE_FRAMES) {
			throw new Error(
				`count must be between 1 and ${MAX_SEQUENCE_FRAMES}, got ${rawCount}`,
			);
		}
		times = Array.from(
			{ length: count },
			(_, index) => start + ((end - start) * (index + 0.5)) / count,
		);
	}
	if (times.length > MAX_SEQUENCE_FRAMES) {
		throw new Error(
			`Too many timestamps: ${times.length} (max ${MAX_SEQUENCE_FRAMES})`,
		);
	}
	return [
		...new Set(
			times.map((time) => Math.max(0, Math.min(time, durationSeconds))),
		),
	].sort((a, b) => a - b);
}

/**
 * Compare against the last KEPT frame (not the previous one) so slow
 * fades collapse while gradual content changes survive.
 */
function dedupeSequenceFrames({
	sampled,
	dedupe,
}: {
	sampled: SequenceSampledFrame[];
	dedupe: boolean;
}): SequenceSampledFrame[] {
	if (!dedupe || sampled.length === 0) {
		return [...sampled];
	}
	const kept: SequenceSampledFrame[] = [sampled[0]];
	let lastSignature = sampled[0].signature;
	for (const frame of sampled.slice(1)) {
		if (
			frameDelta({ a: frame.signature, b: lastSignature }) <=
			SEQUENCE_DEDUPE_THRESHOLD
		) {
			continue;
		}
		kept.push(frame);
		lastSignature = frame.signature;
	}
	return kept;
}

export function buildSequenceResult({
	sheets,
	sampled,
	kept,
}: {
	sheets: Array<{ canvas: HTMLCanvasElement; frames: SequenceSampledFrame[] }>;
	sampled: SequenceSampledFrame[];
	kept: SequenceSampledFrame[];
}) {
	return {
		images: sheets.map(({ canvas, frames }) => ({
			dataUrl: canvas.toDataURL("image/jpeg", 0.85),
			width: canvas.width,
			height: canvas.height,
			frames: frames.map((frame) => Number(frame.time.toFixed(2))),
		})),
		sampled: sampled.length,
		kept: kept.length,
		dropped: sampled.length - kept.length,
		frames: kept.map((frame) => Number(frame.time.toFixed(2))),
	};
}

function buildSelectionState(editor: EditorCore) {
	return {
		kind: editor.selection.getActiveSelectionKind(),
		elements: editor.selection.getSelectedElements(),
		keyframes: editor.selection.getSelectedKeyframes(),
		maskPoints: editor.selection.getSelectedMaskPointSelection(),
	};
}

function describeSelection(editor: EditorCore) {
	return {
		...buildSelectionState(editor),
		elements: describeSelectedElements(editor),
	};
}

function buildEditorState(editor: EditorCore) {
	const project = editor.project.getActiveOrNull();
	const scenes = editor.scenes.getScenes();
	const activeScene = editor.scenes.getActiveSceneOrNull();
	const tracks = activeScene?.tracks ?? null;

	return {
		project: project
			? {
					id: project.metadata.id,
					name: project.metadata.name,
					settings: project.settings,
				}
			: null,
		scenes: scenes.map((scene) => ({ id: scene.id, name: scene.name })),
		activeSceneId: activeScene?.id ?? null,
		duration: toSeconds(editor.timeline.getTotalDuration()),
		playback: {
			time: toSeconds(editor.playback.getCurrentTime()),
			isPlaying: editor.playback.getIsPlaying(),
			volume: editor.playback.getVolume(),
			muted: editor.playback.isMuted(),
		},
		selection: describeSelection(editor),
		history: {
			canUndo: editor.command.canUndo(),
			canRedo: editor.command.canRedo(),
		},
		tracks: tracks
			? {
					main: serializeTrack(
						tracks.main as unknown as Record<string, unknown>,
					),
					overlay: tracks.overlay.map((track) =>
						serializeTrack(track as unknown as Record<string, unknown>),
					),
					audio: tracks.audio.map((track) =>
						serializeTrack(track as unknown as Record<string, unknown>),
					),
				}
			: null,
		trackOrder: tracks
			? [...tracks.overlay, tracks.main, ...tracks.audio].map((track, row) => ({
					row,
					id: track.id,
					type: track.type,
					name: track.name,
				}))
			: null,
		mediaAssets: editor.media.getAssets().map((asset) => ({
			id: asset.id,
			name: asset.name,
			type: asset.type,
			duration: asset.duration,
			width: asset.width,
			height: asset.height,
			fps: asset.fps,
			...(asset.fxKind ? { fxKind: asset.fxKind } : {}),
			...(typeof asset.hasAudio === "boolean"
				? { hasAudio: asset.hasAudio }
				: {}),
		})),
		missingMedia: collectMissingMediaRefs(editor),
	};
}

function insertAndSelect(
	editor: EditorCore,
	element: CreateTimelineElement,
	placement: InsertElementParams["placement"],
	preserveStartTime = false,
) {
	if (preserveStartTime && (!Number.isFinite(element.startTime) || element.startTime < 0)) {
		throw new Error("Explicit startTime must be finite and non-negative");
	}
	// agent 给的 explicit trackId 可能指向与元素类型不兼容的轨道（如 HTML 特效
	// 指向 text 轨道）。命令层会 console.error 后静默失败、用户看到控制台报错，
	// 这里降级为按元素类型自动选轨，插入照常成功。
	const targetTrackId = editor.timeline.insertElement({
		element,
		placement: coerceExplicitPlacement({
			tracks: editor.scenes.getActiveSceneOrNull()?.tracks,
			elementType: element.type,
			placement,
		}),
		preserveStartTime,
	});
	if (targetTrackId == null) {
		// 核心命令层对多种非法插入（类型与轨道不兼容、缺少 mediaId 等）
		// 只 console.error 并静默返回，bridge 层必须转成可见错误，
		// 否则 agent 会误以为插入成功。
		// 注意：不能用"当前选区是否非空"判断成败——插入失败时选区里
		// 可能残留着上一个元素，会误报成功并把旧元素引用返回给 agent。
		throw new Error(
			`元素插入失败：type=${String(element.type)} 未能落到时间线（通常是元素类型与目标轨道不兼容、缺少必要字段如 mediaId、或显式 trackId 不存在/类型不符）。请用 get_editor_state 查看轨道结构后修正 placement 或元素字段再重试。`,
		);
	}
	const selected = editor.selection.getSelectedElements() as BridgeElementRef[];
	return { selected, elements: getElementTimes(editor, selected) };
}

/** Element fields come back untyped from `findElement`; require a real time. */
function readMediaTime({ value }: { value: unknown }): MediaTime {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error("Element is missing a numeric media time");
	}
	return mediaTime({ ticks: Math.round(value) });
}

function getElementTimes(editor: EditorCore, refs: BridgeElementRef[]) {
	return refs.map(({ trackId, elementId }) => {
		const element = findElement(editor, trackId, elementId);
		return {
			trackId, elementId,
			startTime: toSeconds(readMediaTime({ value: element.startTime })),
			duration: toSeconds(readMediaTime({ value: element.duration })),
		};
	});
}

// Animated/scripted HTML is re-rasterized at full document cost on every
// preview frame; past this size playback measurably drops below 30fps
// (benchmarked ~20fps at 3000 elements / ~400KB). Static HTML is unaffected.
const LARGE_ANIMATED_HTML_BYTES = 200 * 1024;
const LARGE_ANIMATED_HTML_ELEMENTS = 1000;

/** Soft guardrail: warn the agent when an animated document is likely to
 * drop preview frame rate. Static HTML plays back for free, so no warning. */
function largeAnimatedHtmlWarnings({ html }: { html: string }): string[] {
	if (!isAnimatedHtml({ html }) && !isScriptedHtml({ html })) return [];
	const approxElements = (html.match(/<[a-zA-Z]/g) ?? []).length;
	if (
		html.length <= LARGE_ANIMATED_HTML_BYTES &&
		approxElements <= LARGE_ANIMATED_HTML_ELEMENTS
	) {
		return [];
	}
	return [
		`Large animated HTML (~${Math.round(html.length / 1024)}KB, ~${approxElements} elements): it is re-rasterized every preview frame at full document cost, and past ~1000 elements preview drops below 30fps (measured ~20fps at 3000 elements). Prefer fewer DOM nodes/CSS rules, split it into multiple smaller html elements, or drop the animation if a static visual suffices.`,
	];
}

/** 收集渲染树里所有视频源素材的 mediaId（video / blur-background 等带 mediaId 的节点）。 */
function collectVideoMediaIds(
	node: AnyBaseNode,
	out: Set<string> = new Set(),
): Set<string> {
	const mediaId = (node.params as { mediaId?: unknown } | undefined)?.mediaId;
	if (typeof mediaId === "string") {
		out.add(mediaId);
	}
	for (const child of node.children) {
		collectVideoMediaIds(child, out);
	}
	return out;
}

/**
 * 预热尚未初始化的视频 sink。首次访问某素材时 videoCache 要解析容器、建立
 * 解码器并解出首帧，这段窗口里的渲染请求可能拿不到帧（首次截图缺视频层、
 * 呈现黑底），或被更新的请求取代而返回旧帧。先渲染一次把这些 sink 拉起来
 * （结果丢弃），随后正式渲染即能命中帧。全部已初始化时不预热（零额外开销）。
 */
async function prewarmVideoSinks({
	renderer,
	node,
	time,
}: {
	renderer: CanvasRenderer;
	node: AnyBaseNode;
	time: number;
}): Promise<void> {
	for (const mediaId of collectVideoMediaIds(node)) {
		if (!videoCache.hasSink({ mediaId, channel: "background" })) {
			await renderer.render({ node, time });
			return;
		}
	}
}

export const BRIDGE_COMMANDS: Record<string, BridgeCommandDef> = {
	"commands.list": {
		description: "List all available bridge commands with argument hints.",
		run: () =>
			Object.entries(BRIDGE_COMMANDS).map(([name, def]) => ({
				name,
				description: def.description,
				args: def.args ?? {},
			})),
	},

	"state.get": {
		description: "Get the full editor state (times in seconds).",
		run: ({ editor }) => buildEditorState(editor),
	},

	"timeline.add_track": {
		description: "Add a track. Returns the new track id.",
		args: { type: "TrackType (e.g. video, audio, text)", index: "number?" },
		run: ({ editor, args }) => ({
			trackId: editor.timeline.addTrack({
				type: requireString(args.type, "type") as TrackType,
				...(typeof args.index === "number" ? { index: args.index } : {}),
			}),
		}),
	},

	"timeline.remove_track": {
		description: "Remove a track and all its elements.",
		args: { trackId: "string" },
		run: ({ editor, args }) => {
			editor.timeline.removeTrack({
				trackId: requireString(args.trackId, "trackId"),
			});
			return { removed: true };
		},
	},

	"timeline.add_html": {
		description:
						"Add a live HTML effect element. The editor rasterizes the HTML into the compositor, so it behaves like any other effect element (move/scale/duration/blend) while its text stays editable. The same HTML is also saved into the project media library as a reusable .ocfx asset (returned as assetId), so it can be exported and imported into other projects. Requirements: a COMPLETE self-contained HTML document (no external stylesheets, images or fonts), root element carrying data-width=\"<px>\" and data-height=\"<px>\" (e.g. 1920/1080); transparent background unless a background is wanted. Declare editable text with data-param=\"key\" on the element whose text should be user-editable, e.g. <div data-param=\"title\">Default</div>; pass initial values via params. Static HTML is cropped to its painted content and placed at 1:1 pixel size, so build the content at the size you want it to appear — data-width/data-height only define the layout box, and blank margins are trimmed away. The effect tracks the element's own transform, so position it with transform.positionX/positionY. HTML containing CSS @keyframes is animated in the editor: animations are deterministically sought to source time (local clip time plus trimStart), so trimming or splitting continues rather than replays; honouring delay, easing, finite iterations and ::before/::after. Use finite duration/iteration-count and animation-fill-mode:both. Scripts ARE supported (inline or HTTPS CDN such as GSAP): they run in a sandboxed cross-origin iframe, and the editor drives animation time deterministically — register ONE paused GSAP timeline as window.__timelines[\"main\"] (preview_html uses this same editor engine) and it is sought to source time every frame; scripts may also build DOM at runtime (e.g. splitting text into characters). No timers/wall-clock for animation state, no hover/scroll triggers; images/fonts stay data:-only. Canvas/WebGL pixels never survive DOM serialization — use code_render for live Canvas2D drawing; add_media is only a fallback when live backends cannot express the result or fixed media delivery is required. Animated HTML is NOT cropped, so data-width/data-height IS the element's pixel size on the canvas: size the box to the effect itself — it must hold every frame of the motion (travel distance included) but stay no larger, and use the project canvas size only when the effect really fills the frame — then position it with transform.positionX/positionY. data-param slots stay editable, and media.save_fx saves source plus slots into the media library for reuse in both cases. Prefer this for editable text, CSS and GSAP/DOM animation; use code_render for live pixel effects and A/B transitions. Use add_media only for confirmed live-backend limitations or fixed media delivery. Keep the document small: animated HTML is re-rasterized every preview frame at full document cost — stay under ~1000 DOM elements / ~200KB (measured ~30fps at 1000 elements, ~20fps at 3000); prefer fewer nodes over large backgrounds, split complex visuals into multiple elements, and use static HTML when no animation is needed. Every insertion with new HTML is also saved into the project media library as a reusable .ocfx asset — pass a short readable name.",
		args: {
			html: "string (complete self-contained HTML document)",
			name: "string? (short readable label; also the media library asset name)",
			startTime: "seconds? (default 0)",
			duration: "seconds? (default editor default)",
			trackId: "string? (omit for auto placement)",
			params: "object? (initial values for data-param slots)",
		},
		run: async ({ editor, args }) => {
			const requestedTrackId =
				typeof args.trackId === "string" && args.trackId.length > 0
					? args.trackId
					: null;
			const html = requireString(args.html, "html");
			validateHtmlEffectSource({ html });
			const size = resolveHtmlSize({ html });
			const intrinsicWidth = size.width;
			const intrinsicHeight = size.height;
			const name =
				typeof args.name === "string" && args.name.length > 0
					? args.name
					: "HTML 特效";
			const params: Record<string, unknown> = {
				...((args.params as Record<string, unknown> | undefined) ?? {}),
			};
			const element = {
				type: "html",
				name,
				html,
				intrinsicWidth,
				intrinsicHeight,
				startTime: toTicks(
					args.startTime == null ? 0 : requireNumber(args.startTime, "startTime"),
				),
				duration:
					args.duration != null
						? toTicks(requireNumber(args.duration, "duration"))
						: DEFAULT_NEW_ELEMENT_DURATION,
				params,
			} as unknown as CreateTimelineElement;
			const placement: InsertElementParams["placement"] = requestedTrackId
				? { mode: "explicit", trackId: requestedTrackId }
				: { mode: "auto", trackType: "graphic" };
			const inserted = insertAndSelect(editor, element, placement);
			// 产物默认进素材库（.ocfx 单文件包），可导出、跨项目导入复用。
			const asset = await saveFxAssetToLibrary({
				editor,
				pkg: {
					format: FX_FORMAT,
					version: FX_FORMAT_VERSION,
					kind: "html",
					name,
					html,
					params: toFxParams(params),
					intrinsicWidth,
					intrinsicHeight,
				},
			});
			const warnings = [
				...largeAnimatedHtmlWarnings({ html }),
				...htmlAnimationWarnings({ html }),
			];
			return {
				...inserted,
				...(asset ? { assetId: asset.id } : {}),
				...(warnings.length > 0 ? { warnings } : {}),
			};
		},
	},

	"html.preview": {
		description: "Preview HTML off the timeline using the editor's HTML engine. Returns up to four JPEG frames over checkerboard transparency; timestamps are local source seconds. Does not insert elements, media or presets.",
		args: { html: "string", params: "object?", timestamps: "seconds[]? (1–4; default [0])" },
		run: async ({ args }) => {
			const html = requireString(args.html, "html");
			validateHtmlEffectSource({ html });
			const { width, height } = resolveHtmlSize({ html });
			if (html.length > 1024 * 1024 || width <= 0 || height <= 0 || width * height > 16_777_216) {
				throw new Error("HTML preview exceeds size limit (1 MiB source / 16M pixels)");
			}
			if (args.params != null && (typeof args.params !== "object" || Array.isArray(args.params))) {
				throw new Error("params must be an object");
			}
			const params = (args.params ?? {}) as ParamValues;
			const timestamps = args.timestamps ?? [0];
			if (!Array.isArray(timestamps) || timestamps.length < 1 || timestamps.length > 4) {
				throw new Error("timestamps must contain 1–4 local seconds");
			}
			const times = timestamps.map((value) => requireNumber(value, "timestamps[]"));
			if (times.some((value) => value < 0)) throw new Error("timestamps must be nonnegative");
			const frames = [];
			for (const time of times) {
				const rendered = await loadHtmlSource({ html, params, width, height, seconds: time });
				const scale = Math.min(1, 1280 / Math.max(rendered.width, rendered.height));
				const canvas = document.createElement("canvas");
				canvas.width = Math.max(1, Math.round(rendered.width * scale));
				canvas.height = Math.max(1, Math.round(rendered.height * scale));
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("Canvas 2d context unavailable");
				for (let y = 0; y < canvas.height; y += 16) {
					for (let x = 0; x < canvas.width; x += 16) {
						ctx.fillStyle = ((x + y) / 16) % 2 ? "#b8b8b8" : "#e0e0e0";
						ctx.fillRect(x, y, 16, 16);
					}
				}
				ctx.drawImage(rendered.source, 0, 0, rendered.width, rendered.height, 0, 0, canvas.width, canvas.height);
				frames.push({ time, dataUrl: canvas.toDataURL("image/jpeg", 0.85), width: canvas.width, height: canvas.height });
			}
			return { frames, meta: { intrinsicWidth: width, intrinsicHeight: height, background: "checkerboard", timestamps: times } };
		},
	},

	"fx.place": {
		description: "Atomically import and place a gateway-rendered video or image in one undo step. overlay creates a top video track containing a video/image element for the requested duration; replace accepts video only and removes the exact contiguous window from referenced clips on one unlocked video track, preserving all outside footage without ripple.",
		args: {
			url: "string (gateway artifact path or same-origin URL)", name: "string",
			startTime: "seconds", duration: "seconds", mode: "'overlay' | 'replace'",
			elements: "{trackId,elementId}[]? (required for replace)",
		},
		run: async ({ editor, args }) => {
			const url = requireString(args.url, "url");
			const name = requireString(args.name, "name");
			const startTime = toTicks(requireNumber(args.startTime, "startTime"));
			const duration = toTicks(requireNumber(args.duration, "duration"));
			if (startTime < 0 || duration <= 0) throw new Error("startTime must be nonnegative and duration positive");
			const endTime = (startTime + duration) as MediaTime;
			if (args.mode !== "overlay" && args.mode !== "replace") throw new Error("mode must be overlay or replace");
			const project = editor.project.getActive();
			const scene = editor.scenes.getActiveScene();
			const before = scene.tracks;
			let target: VideoTrack | undefined;
			let originals: VideoElement[] = [];
			if (args.mode === "replace") {
				const refs = requireElementRefs(args.elements);
				if (!refs.length || new Set(refs.map((ref) => ref.elementId)).size !== refs.length || refs.some((ref) => ref.trackId !== refs[0].trackId)) {
					throw new Error("replace needs unique elements on the same video track");
				}
				const track = [before.main, ...before.overlay].find((item) => item.id === refs[0].trackId);
				if (!track || track.type !== "video" || track.locked) throw new Error("replace needs an unlocked video track");
				target = track;
				originals = refs.map((ref) => {
					const element = track.elements.find((item) => item.id === ref.elementId);
					if (!element || element.type !== "video") throw new Error("replace needs existing video elements");
					return element;
				}).sort((a, b) => a.startTime - b.startTime);
				let cursor = startTime;
				for (const element of originals) {
					const from = Math.max(startTime, element.startTime);
					const to = minMediaTime({ a: endTime, b: addMediaTime({ a: element.startTime, b: element.duration }) });
					if (from !== cursor || to <= from) throw new Error("replace elements must cover the exact contiguous window without gaps or overlaps");
					cursor = to;
				}
				if (cursor !== endTime || track.elements.some((element) => !originals.includes(element as VideoElement) && element.startTime < endTime && element.startTime + element.duration > startTime)) {
					throw new Error("replace window must be covered only by the referenced clips");
				}
			}
			const projectId = project.metadata.id;
			const targetSnapshot = target ? JSON.stringify(target) : null;
			const validateContext = () => {
				if (editor.project.getActiveOrNull() !== project || editor.scenes.getActiveSceneOrNull() !== scene || scene.tracks !== before || (target && JSON.stringify(target) !== targetSnapshot)) {
					throw new Error("Editor project, scene or tracks changed while preparing fx; retry placement");
				}
			};
			const processed = await processMediaAssets({ files: [await fetchGatewayMedia({ url, name })] });
			let asset: MediaAsset | undefined;
			try {
				validateContext();
				if (processed.length !== 1 || (processed[0].type !== "video" && processed[0].type !== "image")) throw new Error("fx.place requires one video or image asset");
				if (processed[0].type === "image" && args.mode === "replace") throw new Error("Image fx supports overlay only; replace requires video");
				const width = requireNumber(processed[0].width, "media width");
				const height = requireNumber(processed[0].height, "media height");
				if (width <= 0 || height <= 0) throw new Error("Media dimensions must be positive");
				const sourceDuration = processed[0].type === "video" ? toTicks(requireNumber(processed[0].duration, "video duration")) : undefined;
				if (sourceDuration != null && sourceDuration < duration) throw new Error("Rendered video is shorter than the requested window");
				asset = { ...processed[0], id: generateUUID(), importedAt: Date.now() };
				await storageService.saveMediaAsset({ projectId, mediaAsset: asset });
				validateContext();
				const base = { id: generateUUID(), name, mediaId: asset.id, startTime, duration, trimStart: toTicks(0), trimEnd: toTicks(0), params: {} };
				const element: VideoElement | ImageElement = sourceDuration != null
					? { ...base, type: "video", sourceDuration, trimEnd: (sourceDuration - duration) as MediaTime }
					: { ...base, type: "image" };
				let trackId: string;
				let after: SceneTracks;
				if (target) {
					const retained = target.elements.flatMap((item) => {
						if (!originals.includes(item as VideoElement)) return [item];
						const original = item as VideoElement;
						const parts: VideoElement[] = [];
						if (original.startTime < startTime) parts.push(sliceVideoElement({ element: original, start: original.startTime, end: startTime }));
						const end = (original.startTime + original.duration) as MediaTime;
						if (end > endTime) parts.push(sliceVideoElement({ element: original, start: endTime, end }));
						return parts;
					});
					const updated = { ...target, elements: [...retained, element].sort((a, b) => a.startTime - b.startTime) };
					trackId = target.id;
					after = { ...before, main: target === before.main ? updated : before.main, overlay: before.overlay.map((track) => track === target ? updated : track) };
				} else {
					trackId = generateUUID();
					after = { ...before, overlay: [{ ...buildEmptyTrack({ id: trackId, type: "video" }), elements: [element] }, ...before.overlay] };
				}
				const elementRef = { trackId, elementId: element.id };
				editor.command.execute({ command: new PlaceFxCommand({ editor, projectId, tracks: after, asset, elementRef }) });
				return { ...elementRef, mediaId: asset.id, startTime: toSeconds(startTime), duration: toSeconds(duration), mode: args.mode };
			} catch (error) {
				if (asset) await storageService.deleteMediaAsset({ projectId, id: asset.id }).catch((cleanupError) => console.error("Failed to clean up fx media:", cleanupError));
				for (const item of processed) {
					if (item.url) URL.revokeObjectURL(item.url);
					if (item.thumbnailUrl?.startsWith("blob:")) URL.revokeObjectURL(item.thumbnailUrl);
				}
				throw error;
			}
		},
	},

	"media.save_fx": {
		description:
			"Snapshot an existing live HTML or code element into the project media library as a reusable .ocfx asset (exportable from the media panel and importable into other projects). Use it after editing an element so the library copy matches the current source; timeline.add_html and code_render generator mode already save their own output.",
		args: {
			trackId: "string",
			elementId: "string",
			name: "string? (defaults to the element name)",
		},
		run: async ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const element = findElement(editor, trackId, elementId);
			const name =
				typeof args.name === "string" && args.name.length > 0
					? args.name
					: ((element.name as string | undefined) ?? "特效");
			const duration =
				typeof element.duration === "number"
					? element.duration / TICKS_PER_SECOND
					: undefined;
			if (element.type === "html") {
				const html = requireString(element.html, "element.html");
				const size = resolveHtmlSize({ html });
				const asset = await saveFxAssetToLibrary({
					editor,
					pkg: {
						format: FX_FORMAT,
						version: FX_FORMAT_VERSION,
						kind: "html",
						name,
						html,
						params: toFxParams(element.params),
						intrinsicWidth:
							typeof element.intrinsicWidth === "number"
								? element.intrinsicWidth
								: size.width,
						intrinsicHeight:
							typeof element.intrinsicHeight === "number"
								? element.intrinsicHeight
								: size.height,
						duration,
					},
				});
				return { assetId: asset?.id ?? null, name };
			}
			if (element.type === "code") {
				const code = requireString(element.code, "element.code");
				const asset = await saveFxAssetToLibrary({
					editor,
					pkg: {
						format: FX_FORMAT,
						version: FX_FORMAT_VERSION,
						kind: "code",
						name,
						code,
						codeParams: toPrimitiveParams(element.codeParams),
						...(typeof element.intrinsicWidth === "number"
							? { intrinsicWidth: element.intrinsicWidth }
							: {}),
						...(typeof element.intrinsicHeight === "number"
							? { intrinsicHeight: element.intrinsicHeight }
							: {}),
						duration,
					},
				});
				return { assetId: asset?.id ?? null, name };
			}
			throw new Error(`Element ${elementId} is not an html or code element`);
		},
	},

	"html.update": {
		description:
			"Update a live HTML effect element: replace its HTML source (html) and/or set values for its data-param slots (params). Omit html to only change variable values. The element is an independent snapshot — call media.save_fx to refresh the reusable .ocfx copy in the media library.",
		args: {
			trackId: "string",
			elementId: "string",
			html: "string? (replacement complete HTML document)",
			params: "object? (values for data-param slots)",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const patch: Record<string, unknown> = {};
			let warnings: string[] = [];
			if (typeof args.html === "string") {
				validateHtmlEffectSource({ html: args.html });
				warnings = htmlAnimationWarnings({ html: args.html });
				const size = resolveHtmlSize({ html: args.html });
				patch.html = args.html;
				patch.intrinsicWidth = size.width;
				patch.intrinsicHeight = size.height;
			}
			if (args.params && typeof args.params === "object") {
				patch.params = args.params;
			}
			if (Object.keys(patch).length === 0) {
				throw new Error("Nothing to update: provide html and/or params");
			}
			editor.timeline.updateElements({
				updates: [{ trackId, elementId, patch }],
			});
			return {
				updated: true,
				...(warnings.length > 0 ? { warnings } : {}),
			};
		},
	},

	"timeline.add_text": {
		description:
			"Add a text element with sensible defaults. Returns the inserted element ref. For paged typewriter subtitles, call subtitles.plan first and use its ready pages with the same position/style; ordinary titles do not need planning. Text style params include stroke.enabled/stroke.color/stroke.width, shadow.enabled/shadow.color/shadow.blur/shadow.offsetX/shadow.offsetY, gradient.enabled/gradient.color/gradient.angle, and entrance animation animIn.type (none|fade|pop|typewriter|fade-chars|pop-chars) + animIn.duration (seconds); animOut.type takes the same values, animLoop.type is none|pulse|blink|shake.",
		args: {
			content: "string",
			startTime: "seconds?",
			duration: "seconds?",
			trackId: "string? (omit for auto placement)",
			preset: "string? (text style preset key, see text.list_presets)",
			params: "object? (override any text params, e.g. fontSize, color; applied after preset)",
		},
		run: ({ editor, args }) => {
			const requestedTrackId =
				typeof args.trackId === "string" && args.trackId.length > 0
					? args.trackId
					: null;
			if (requestedTrackId) {
				const scene = editor.scenes.getActiveSceneOrNull();
				const allTracks = scene
					? [
							...scene.tracks.overlay,
							scene.tracks.main,
							...scene.tracks.audio,
						]
					: [];
				const target = allTracks.find(
					(track) => track.id === requestedTrackId,
				);
				if (!target) {
					throw new Error(`Track not found: ${requestedTrackId}`);
				}
				if (target.type !== "text") {
					const textTrackIds = scene
						? scene.tracks.overlay
								.filter((track) => track.type === "text")
								.map((track) => track.id)
						: [];
					throw new Error(
						`文本元素不能放置在 ${target.type} 轨道上（trackId 指向了 ${target.type} 轨道）。` +
							(textTrackIds.length > 0
								? `可用的 text 轨道: ${textTrackIds.join(", ")}`
								: "当前没有 text 轨道——省略 trackId 参数即可自动创建 text 轨道放置"),
					);
				}
			}
			const base = structuredClone(DEFAULTS.text.element);
			const preset =
				typeof args.preset === "string"
					? getTextPreset({ key: args.preset })
					: null;
			if (args.preset != null && !preset) {
				throw new Error(
					`Unknown text preset: ${String(args.preset)}. Use text.list_presets to discover valid keys.`,
				);
			}
			const element = {
				...base,
				startTime: toTicks(Number(args.startTime ?? 0)),
				duration:
					args.duration != null ? toTicks(Number(args.duration)) : base.duration,
				params: {
					...base.params,
					...(preset?.params ?? {}),
					...((args.params as Record<string, unknown> | undefined) ?? {}),
					content: String(args.content ?? base.params.content),
				},
			} as unknown as CreateTimelineElement;
			const placement: InsertElementParams["placement"] = requestedTrackId
				? { mode: "explicit", trackId: requestedTrackId }
				: { mode: "auto", trackType: "text" };
			return insertAndSelect(editor, element, placement, args.startTime != null);
		},
	},

	"text.list_presets": {
		description:
			"List text style presets (花字模板) with their param bundles. Apply when adding via timeline.add_text preset arg, or to an existing element via text.apply_preset.",
		run: () => ({
			presets: TEXT_PRESETS.map((preset) => ({
				key: preset.key,
				name: preset.name,
				params: sanitizeJson(preset.params),
			})),
		}),
	},

	"text.apply_preset": {
		description:
			"Apply a text style preset to an existing text element (see text.list_presets).",
		args: {
			trackId: "string",
			elementId: "string",
			preset: "string",
			pushHistory: "boolean? (default true)",
		},
		run: ({ editor, args }) => {
			const preset = getTextPreset({
				key: requireString(args.preset, "preset"),
			});
			if (!preset) {
				throw new Error(
					`Unknown text preset: ${String(args.preset)}. Use text.list_presets to discover valid keys.`,
				);
			}
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
			let elementType: string | null = null;
			if (tracks) {
				for (const track of [...tracks.overlay, tracks.main, ...tracks.audio]) {
					for (const candidate of track.elements) {
						if (candidate.id === elementId) {
							elementType = candidate.type;
						}
					}
				}
			}
			if (elementType !== "text") {
				throw new Error(`Element ${elementId} is not a text element`);
			}
			editor.timeline.updateElements({
				updates: [
					{
						trackId,
						elementId,
						patch: { params: { ...preset.params } },
					},
				],
				...(typeof args.pushHistory === "boolean"
					? { pushHistory: args.pushHistory }
					: {}),
			});
			return { applied: preset.key };
		},
	},

	"graphics.list": {
		description:
			"List all registered graphic definitions and their parameters. Use a returned id as element.definitionId when inserting a graphic.",
		run: () => {
			registerDefaultGraphics();
			return {
				graphics: graphicsRegistry.getAll().map((definition) => ({
					id: definition.id,
					name: definition.name,
					keywords: definition.keywords,
					params: serializeParamDefinitions({ params: definition.params }),
				})),
			};
		},
	},

	"timeline.insert_element": {
		description:
			"Insert a raw timeline element (times in seconds). For media elements pass mediaId from mediaAssets. Graphic elements require element.definitionId from graphics.list. Returns the inserted element ref.",
		args: {
			element:
				"CreateTimelineElement with seconds for startTime/duration/trimStart/trimEnd. For type:'graphic', include definitionId from graphics.list; params are optional.",
			placement:
				"{ mode: 'explicit', trackId } | { mode: 'auto', trackType? } (default auto)",
		},
		run: ({ editor, args }) => {
			const raw = args.element as Record<string, unknown> | undefined;
			if (!raw || typeof raw.type !== "string") {
				throw new Error("Missing or invalid argument: element");
			}
			if (raw.animations != null) {
				throw new Error(
					"insert_element does not accept animations — insert the element first, then add keyframes via keyframes.upsert (absolute timeline seconds).",
				);
			}
			const converted = convertTimePatch(raw);
			const element = normalizeGraphicElementInput(
				converted,
			) as unknown as CreateTimelineElement;
			// 裸写的 audio 元素常漏掉 sourceType —— 带 mediaId 即按 upload 归一化，
			// 否则导出混音会把它当 library 元素走 sourceUrl 分支静默丢弃（导出无声）
			if (
				element.type === "audio" &&
				"mediaId" in element &&
				typeof element.mediaId === "string" &&
				!("sourceType" in element)
			) {
				(element as { sourceType?: string }).sourceType = "upload";
			}
			requireExistingMediaId({
				editor,
				mediaId: (element as { mediaId?: unknown }).mediaId,
			});
			const rawPlacement = (args.placement ??
				({ mode: "auto" } as const)) as InsertElementParams["placement"];
			const placement = coerceAutoPlacement({
				elementType: element.type,
				placement: rawPlacement,
			});
			return insertAndSelect(editor, element, placement, raw.startTime != null);
		},
	},

	"transitions.list_templates": {
		description:
			"List fixed, validated A/B transition templates. Prefer transitions.apply_template for pointer-scan or rotate rather than rewriting JavaScript; use code_render.apply for unsupported custom visuals.",
		run: () => ({
			templates: CODE_TRANSITION_TEMPLATES.map((template) => ({
				id: template.id,
				name: template.name,
				description: template.description,
				defaultInputPlayback: template.defaultInputPlayback,
				params: {
					direction: { type: "string", values: ["clockwise", "counterclockwise"], default: "clockwise" },
				},
			})),
		}),
	},

	"transitions.apply_template": {
		description:
			"Apply a fixed pointer-scan or rotate A/B transition to an outgoing visual element and its adjacent successor. The template command uses a fixed implementation and does not accept code; choose templateId and params instead of supplying JavaScript. Free code edits remain available through code_render.apply. Uses code_render.apply sampling/layout validation and preserves all timeline geometry and source audio. pointer-scan defaults to timeline playback; rotate defaults to motion (requires two moving video inputs and a centered exact cut). For images or held-frame behavior choose inputPlayback='timeline'. No dial, ticks, text or background is added.",
		args: {
			templateId: "'pointer-scan' | 'rotate' (use transitions.list_templates)",
			trackId: "string (video track)",
			elementId: "string (outgoing video/image)",
			duration: "seconds (0.05~10, no longer than either element)",
			params: "{ direction?: 'clockwise' | 'counterclockwise' }? (default clockwise; all other keys rejected)",
			layout: "'auto' | 'center' | 'cut' | 'split-center'? (same contract as code_render.apply; motion requires centered)",
			inputPlayback: "'timeline' | 'motion'? (pointer-scan default timeline; rotate default motion)",
		},
		run: ({ editor, args }) => {
			for (const key of Object.keys(args)) {
				if (!["templateId", "trackId", "elementId", "duration", "params", "layout", "inputPlayback"].includes(key)) {
					throw new Error(`Unknown template argument: ${key}`);
				}
			}
			const templateId = requireString(args.templateId, "templateId");
			const template = CODE_TRANSITION_TEMPLATES.find((item) => item.id === templateId);
			if (!template) throw new Error(`Unknown transition template: ${templateId}`);
			const params = args.params === undefined ? {} : args.params;
			if (!params || typeof params !== "object" || Array.isArray(params)) {
				throw new Error("params must be an object");
			}
			let direction = "clockwise";
			for (const [key, value] of Object.entries(params)) {
				if (key !== "direction") throw new Error(`Unknown template param: ${key}`);
				if (value !== "clockwise" && value !== "counterclockwise") {
					throw new Error("direction must be 'clockwise' or 'counterclockwise'");
				}
				direction = value;
			}
			if (args.layout !== undefined && !["auto", "center", "cut", "split-center"].includes(requireString(args.layout, "layout"))) {
				throw new Error("Unknown transition layout");
			}
			return BRIDGE_COMMANDS["code_render.apply"].run({
				editor,
				args: {
					mode: "transition",
					trackId: requireString(args.trackId, "trackId"),
					elementId: requireString(args.elementId, "elementId"),
					duration: requireNumber(args.duration, "duration"),
					layout: args.layout,
					inputPlayback: args.inputPlayback === undefined ? template.defaultInputPlayback : args.inputPlayback,
					code: template.code,
					params: { direction },
				},
			});
		},
	},

	"code_render.apply": {
		description:
			"Prefer transitions.apply_template for pointer-scan/rotate; use transitions.list_templates to discover fixed templates. Apply live Canvas2D code as a generator, single-source effect, or adjacent A/B transition. code must define synchronous render(ctx, { inputs, time, duration, progress, width, height, params }). inputs is [] for generator, [source] for effect, [a,b] for transition; time/duration are local seconds. Code runs in a sandbox without DOM/network and must be deterministic. generator creates a code element on a graphic track; effect patches one visual element; transition patches the outgoing element. No video is generated and source audio is unchanged.",
		args: {
			mode: "'generator' | 'effect' | 'transition'",
			trackId: "string? (required for effect/transition; optional graphic track for generator)",
			elementId: "string? (target element for effect, outgoing element for transition)",
			code: "JavaScript defining render(ctx, frame), max 50000 chars",
			startTime: "seconds? (generator only, default 0)",
			duration: "seconds? (required for generator; 0.05~10 for transition and no longer than either element)",
			layout:
				"transition only: 'auto' (default; motion or same-source continuous cuts use center, other cuts use cut) | 'center' (duration/2 on either side of the cut) | 'cut' (duration before the cut; incompatible with motion) | 'split-center' (alias of center). All layouts preserve clip times, trims, source audio and following-element positions. The result reports startTime/endTime in timeline seconds.",
			inputPlayback:
				"transition only: 'timeline' (default; A holds its last frame after the cut, B holds its first before the cut) | 'motion' (choose when BOTH pictures must keep moving throughout the transition). motion remaps A's visible tail [windowStart,cut) and B's visible head [cut,windowEnd) over the whole window, approximately slow playback. Requires an exact cut, centered window, video inputs without freeze/keyframed sourceTime, sufficient footage within trims and >=1 project frame per side. No trim-external handles or cross-hardcut sampling. Static source content can still look static; original sound stays unretimed.",
			name: "string? (generator element name)",
			params:
				"optional flat object of up to 64 non-empty string/finite number/boolean values",
		},
		run: ({ editor, args }) => {
			const mode = requireString(args.mode, "mode");
			if (mode !== "transition" && args.inputPlayback !== undefined) {
				throw new Error("inputPlayback is only supported in transition mode");
			}
			const inputPlayback =
				args.inputPlayback === undefined ? "timeline" : args.inputPlayback;
			if (inputPlayback !== "timeline" && inputPlayback !== "motion") {
				throw new Error("inputPlayback must be 'timeline' or 'motion'");
			}
			const code = requireString(args.code, "code");
			if (!code.trim()) throw new Error("code must not be empty");
			if (code.length > MAX_CODE_RENDER_CODE_LENGTH) {
				throw new Error("code exceeds 50000 characters");
			}
			const trackId =
				typeof args.trackId === "string" ? args.trackId : undefined;
			const elementId =
				typeof args.elementId === "string" ? args.elementId : undefined;
			const duration =
				args.duration === undefined
					? undefined
					: requireNumber(args.duration, "duration");
			const rawParamsValue = args.params ?? {};
			if (
				!rawParamsValue ||
				typeof rawParamsValue !== "object" ||
				Array.isArray(rawParamsValue)
			) {
				throw new Error("params must be a flat object");
			}
			const entries = Object.entries(rawParamsValue);
			if (entries.length > MAX_CODE_RENDER_PARAMS) {
				throw new Error("params exceeds 64 entries");
			}
			if (
				JSON.stringify(rawParamsValue).length >
				MAX_CODE_RENDER_PARAMS_JSON_LENGTH
			) {
				throw new Error("params exceeds 16384 characters");
			}
			const codeParams: ParamValues = {};
			for (const [key, value] of entries) {
				if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)) {
					throw new Error(`Invalid params key: ${key}`);
				}
				const validValue =
					(typeof value === "string" && value.length > 0) ||
					(typeof value === "number" && Number.isFinite(value)) ||
					typeof value === "boolean";
				if (!validValue) {
					throw new Error(`Invalid params value for ${key}`);
				}
				if (
					typeof value === "string" ||
					typeof value === "number" ||
					typeof value === "boolean"
				) {
					codeParams[key] = value;
				}
			}

			if (mode === "generator") {
				if (duration === undefined || duration <= 0) {
					throw new Error("generator duration must be greater than 0");
				}
				const startTime =
					args.startTime === undefined
						? 0
						: requireNumber(args.startTime, "startTime");
				const name =
					typeof args.name === "string" && args.name.trim()
						? args.name
						: "代码生成器";
				const element: CreateTimelineElement = {
					type: "code",
					name,
					startTime: mediaTimeFromSeconds({ seconds: startTime }),
					duration: mediaTimeFromSeconds({ seconds: duration }),
					trimStart: mediaTimeFromSeconds({ seconds: 0 }),
					trimEnd: mediaTimeFromSeconds({ seconds: 0 }),
					params: {},
					code,
					codeParams,
				};
				const placement: InsertElementParams["placement"] = trackId
					? { mode: "explicit", trackId }
					: { mode: "auto", trackType: "graphic" };
				const inserted = insertAndSelect(editor, element, placement);
				// 产物默认进素材库（.ocfx 单文件包），可导出、跨项目导入复用。
				// 本命令保持同步契约，素材入库在后台完成，失败只记日志不影响落位。
				void saveFxAssetToLibrary({
					editor,
					pkg: {
						format: FX_FORMAT,
						version: FX_FORMAT_VERSION,
						kind: "code",
						name,
						code,
						codeParams: toPrimitiveParams(codeParams),
						duration,
					},
				}).catch((error) => {
					console.error("Failed to save generator code as fx asset:", error);
				});
				return { mode, ...inserted };
			}

			if (mode === "effect") {
				if (!trackId || !elementId) {
					throw new Error("effect requires trackId and elementId");
				}
				const scene = editor.scenes.getActiveSceneOrNull();
				const track = scene
					? [scene.tracks.main, ...scene.tracks.overlay].find(
							(item) => item.id === trackId,
						)
					: undefined;
				const element = track?.elements.find((item) => item.id === elementId);
				if (!element) throw new Error(`Element not found: ${elementId}`);
				if (element.type === "effect") {
					throw new Error("effect requires a visual element");
				}
				const effectParams: ParamValues = {
					[CODE_EFFECT_CODE_KEY]: code,
				};
				for (const key of Object.keys(element.params)) {
					if (key.startsWith(CODE_EFFECT_PARAMS_PREFIX)) effectParams[key] = "";
				}
				for (const [key, value] of Object.entries(codeParams)) {
					effectParams[`${CODE_EFFECT_PARAMS_PREFIX}${key}`] = value;
				}
				editor.timeline.updateElements({
					updates: [{ trackId, elementId, patch: { params: effectParams } }],
				});
				return { mode, trackId, elementId };
			}

			if (mode !== "transition") {
				throw new Error(`Unsupported code_render mode: ${mode}`);
			}
			if (!trackId || !elementId || duration === undefined) {
				throw new Error("transition requires trackId, elementId and duration");
			}
			if (duration < 0.05 || duration > 10) {
				throw new Error("duration must be between 0.05 and 10 seconds");
			}

			const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
			if (!tracks) throw new Error("No active scene");
			const track = [tracks.main, ...tracks.overlay].find(
				(item) => item.id === trackId,
			);
			if (!track || track.type !== "video") {
				throw new Error(`Video track not found: ${trackId}`);
			}
			const elements = track.elements
				.slice()
				.sort((a, b) => a.startTime - b.startTime);
			const index = elements.findIndex((element) => element.id === elementId);
			const outgoing = elements[index];
			const incoming = elements[index + 1];
			if (!outgoing || !incoming) {
				throw new Error(
					"Custom transition requires a following element on the same track",
				);
			}
			if (
				!["video", "image"].includes(outgoing.type) ||
				!["video", "image"].includes(incoming.type)
			) {
				throw new Error("Custom transition only supports video/image elements");
			}
			const gap = incoming.startTime - (outgoing.startTime + outgoing.duration);
			if (gap < 0 || gap > toTicks(1 / 30)) {
				throw new Error("Elements must be adjacent to apply a transition");
			}
			if (
				duration > toSeconds(outgoing.duration) ||
				duration > toSeconds(incoming.duration)
			) {
				throw new Error("duration cannot be longer than either element");
			}

			const template = CODE_TRANSITION_TEMPLATES.find((item) => item.code === code);
			const transitionParams: ParamValues = {
				"transition.type": "custom",
				"transition.duration": duration,
				"transition.code": code,
				"transition.templateId": template?.id ?? "",
			};
			for (const key of Object.keys(outgoing.params)) {
				if (key.startsWith("transition.param.")) transitionParams[key] = "";
			}
			for (const [key, value] of entries) {
				if (
					typeof value === "string" ||
					typeof value === "number" ||
					typeof value === "boolean"
				) {
					transitionParams[`transition.param.${key}`] = value;
				}
			}

			const fps = inputPlayback === "motion" ? editor.project.getActive().settings.fps : 30;
			const frameDuration = TICKS_PER_SECOND /
				(typeof fps === "number" ? fps : frameRateToFloat(fps));
			const assets = inputPlayback === "motion" ? editor.media.getAssets() : [];
			const inputs = [outgoing, incoming].map((element) => {
				const assetDuration = assets.find((asset) => asset.id === element.mediaId)?.duration;
				return {
					...element,
					sourceDuration: element.sourceDuration ?? (
						assetDuration === undefined ? undefined : toTicks(assetDuration)
					),
				};
			});
			const { layout, startTime, endTime } = resolveCodeTransitionLayout({
				outgoing: inputs[0],
				incoming: inputs[1],
				duration,
				layout: typeof args.layout === "string" ? args.layout : "auto",
				inputPlayback,
				frameDuration,
			});
			transitionParams["transition.layout"] = layout;
			transitionParams["transition.inputPlayback"] = inputPlayback;
			editor.timeline.updateElements({
				updates: [{ trackId, elementId, patch: { params: transitionParams } }],
			});
			return {
				mode,
				trackId,
				elementId,
				incomingElementId: incoming.id,
				type: "custom",
				duration,
				layout,
				inputPlayback,
				...(template ? { templateId: template.id } : {}),
				startTime: startTime / TICKS_PER_SECOND,
				endTime: endTime / TICKS_PER_SECOND,
				sampling: {
					strategy: inputPlayback === "motion" ? "window-relative" : "timeline-clamped",
					...(inputPlayback === "motion" ? {
						outgoing: { startTime: startTime / TICKS_PER_SECOND, endTime: toSeconds(incoming.startTime), endExclusive: true },
						incoming: { startTime: toSeconds(incoming.startTime), endTime: endTime / TICKS_PER_SECOND, endExclusive: true },
					} : {}),
					audioRetimed: false,
					note: inputPlayback === "motion"
						? "Both inputs advance via visible tail/head time remapping; static source content may still look static. Original sound is unretimed."
						: "Original timeline playback; A holds after the cut and B holds before it. Original sound is unretimed.",
				},
				adjustment: { timelineShortenedBy: 0, shiftedFollowingElements: 0 },
			};
		},
	},

	"timeline.update_elements": {
		description:
			'Patch elements. Visual props go in patch.params as flat keys, e.g. { params: { "transform.positionX": 120, "transform.positionY": 680, "opacity": 0.5, "muted": true } }; time fields (startTime/duration/trimStart/trimEnd, seconds) and state flags (hidden, isSourceAudioEnabled) at patch root. Unknown root fields are rejected. Audio params volume/fadeIn/fadeOut: volume is in dB (-60..20, 0 = unchanged level, negative attenuates, e.g. -6 ≈ half loudness) — never treat it as a 0-1 ratio; fadeIn/fadeOut are seconds. Note: patching duration drops keyframes beyond the new duration — the response reports keyframe impact when that happens. Entrance/exit animation also lives in params: animIn.type + animIn.duration and animOut.type + animOut.duration (seconds) play over the first/last N seconds of the element itself, so they work on a standalone element — unlike transition.type, which needs an adjacent element on the same track. Visual elements (video/image/sticker/graphic/html/code) accept none|fade|pop|zoom|slide-up|slide-down|slide-left|slide-right; text accepts none|fade|pop|typewriter|fade-chars|pop-chars and additionally animLoop.type (none|pulse|blink|shake) + animLoop.duration. audio and effect elements have no animation params. Call params.list for the exact definitions.',
		args: {
			updates: "[{ trackId, elementId, patch }]",
			pushHistory: "boolean? (default true)",
		},
		run: ({ editor, args }) => {
			const updates = (
				args.updates as Array<Record<string, unknown>> | undefined
			)?.map((update) => {
				const rawPatch = (update.patch ?? {}) as Record<string, unknown>;
				validateElementPatchRootKeys(rawPatch);
				const patch = convertTimePatch(rawPatch);
				const params = patch.params;
				if (params && typeof params === "object" && !Array.isArray(params)) {
					if ("transition.code" in params || "transition.type" in params) {
						patch.params = { ...params, "transition.templateId": "" };
					}
				}
				return {
					trackId: requireString(update.trackId, "updates[].trackId"),
					elementId: requireString(update.elementId, "updates[].elementId"),
					patch,
				};
			});
			if (!updates || updates.length === 0) {
				throw new Error("Missing or invalid argument: updates");
			}
			const beforeIdsByElement = new Map<string, Set<string>>();
			for (const update of updates) {
				const element = findElement(editor, update.trackId, update.elementId);
				beforeIdsByElement.set(update.elementId, keyframeIdsOf(element));
				requireExistingMediaId({
					editor,
					mediaId: (update.patch as Record<string, unknown>).mediaId,
				});
			}
			editor.timeline.updateElements({
				updates: updates as never,
				preserveStartTime: updates.some((update) => "startTime" in update.patch),
				...(typeof args.pushHistory === "boolean"
					? { pushHistory: args.pushHistory }
					: {}),
			});
			const keyframeImpact = updates
				.map((update) => {
					const before = beforeIdsByElement.get(update.elementId) ?? new Set();
					const after = keyframeIdsOf(
						findElement(editor, update.trackId, update.elementId),
					);
					const report = diffKeyframeReport(before, after);
					return report.dropped > 0 || report.added > 0
						? { elementId: update.elementId, ...report }
						: null;
				})
				.filter((entry) => entry !== null);
			const touchedMissing = collectMissingMediaRefs(editor).filter((ref) =>
				updates.some((update) => update.elementId === ref.elementId),
			);
			return {
				updated: updates.length,
				elements: getElementTimes(editor, updates),
				...(keyframeImpact.length > 0 ? { keyframeImpact } : {}),
				...(touchedMissing.length > 0
					? { warning: MISSING_MEDIA_WARNING, missingMedia: touchedMissing }
					: {}),
			};
		},
	},

	"timeline.split_elements": {
		description:
			"Split elements at a time (seconds, absolute on the timeline). Animations are divided between the two halves (boundary keyframes are inserted at the cut). Returns the right-side element refs plus keyframe impact (kept/dropped/added).",
		args: {
			elements: '[{ trackId, elementId }] | "$selection" (current selection)',
			splitTime: "seconds",
			retainSide: "'both' | 'left' | 'right'? (default both)",
		},
		run: ({ editor, args }) => {
			const targets = resolveElementRefs(editor, args.elements);
			const beforeIds = new Set<string>();
			for (const ref of targets) {
				for (const id of keyframeIdsOf(
					findElement(editor, ref.trackId, ref.elementId),
				)) {
					beforeIds.add(id);
				}
			}
			const rightSide = editor.timeline.splitElements({
				elements: targets,
				splitTime: toTicks(requireNumber(args.splitTime, "splitTime")),
				...(typeof args.retainSide === "string"
					? { retainSide: args.retainSide as "both" | "left" | "right" }
					: {}),
			});
			const afterIds = new Set<string>();
			const collectAfter = (ref: BridgeElementRef) => {
				const found = findTrackAndElement(editor, ref.trackId, ref.elementId);
				if (found) {
					for (const id of keyframeIdsOf(found.element)) {
						afterIds.add(id);
					}
				}
			};
			for (const ref of targets) {
				collectAfter(ref);
			}
			for (const ref of rightSide) {
				collectAfter(ref);
			}
			return {
				rightSide,
				keyframes: diffKeyframeReport(beforeIds, afterIds),
			};
		},
	},

	"timeline.replace_range": {
		description:
			"Atomically replace a range inside one element with a new media clip (e.g. drop a baked transition over a cut): splits at both bounds, removes the middle, inserts the new media in the gap — ONE undo step, and animations on the kept halves are preserved automatically (keyframes inside the replaced window are discarded and reported). Prefer this over hand-orchestrating split_elements + delete_elements + insert_element. startTime/endTime in seconds, absolute on the timeline; both must lie strictly inside the element. The inserted clip is bare (no inherited animations/effects/masks), spans the whole range, and starts at the media's own beginning.",
		args: {
			trackId: "string",
			elementId: "string",
			startTime: "seconds (timeline, range start)",
			endTime: "seconds (timeline, range end)",
			mediaId: "string (asset id from mediaAssets)",
			name: "string? (inserted clip name)",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const element = findElement(editor, trackId, elementId);
			const rangeStart = requireNumber(args.startTime, "startTime");
			const rangeEnd = requireNumber(args.endTime, "endTime");
			const elementStart = toSeconds(element.startTime as MediaTime);
			const elementEnd = elementStart + toSeconds(element.duration as MediaTime);
			if (!(rangeStart > elementStart && rangeEnd < elementEnd && rangeStart < rangeEnd)) {
				throw new Error(
					`Range [${rangeStart}s, ${rangeEnd}s] must lie strictly inside the element's timeline range (${elementStart}s, ${elementEnd}s).`,
				);
			}
			const mediaId = requireString(args.mediaId, "mediaId");
			requireExistingMediaId({ editor, mediaId });
			const asset = editor.media
				.getAssets()
				.find((item) => item.id === mediaId);
			if (!asset || !["video", "audio", "image"].includes(asset.type) || asset.type !== element.type) {
				throw new Error("replace_range requires an asset of the same media type as the original element");
			}
			if (typeof asset.duration === "number" && asset.duration + 1e-6 < rangeEnd - rangeStart) {
				throw new Error("Replacement media is shorter than the requested range");
			}
			const beforeIds = keyframeIdsOf(element);
			const { inserted, right } = editor.timeline.replaceRange({
				trackId,
				elementId,
				rangeStart: toTicks(rangeStart),
				rangeEnd: toTicks(rangeEnd),
				mediaId,
				...(typeof args.name === "string" ? { name: args.name } : {}),
				...(typeof asset?.duration === "number"
					? { sourceDuration: toTicks(asset.duration) }
					: {}),
			});
			if (!inserted) {
				throw new Error("replace_range failed: element not found on track");
			}
			const afterIds = new Set<string>();
			for (const ref of [
				{ trackId, elementId },
				...(right ? [right] : []),
			]) {
				const found = findTrackAndElement(editor, ref.trackId, ref.elementId);
				if (found) {
					for (const id of keyframeIdsOf(found.element)) {
						afterIds.add(id);
					}
				}
			}
			return {
				inserted,
				right,
				keyframes: diffKeyframeReport(beforeIds, afterIds),
			};
		},
	},

	"timeline.trim_element": {
		description:
			"Trim an element's source range and/or move/resize it. trimStart/trimEnd are on the SOURCE axis (seconds into the asset); startTime/duration are on the timeline (seconds). All four optional (omitted = keep current). For media elements, when trimStart/trimEnd change and duration is omitted, duration is recomputed from the source window automatically; an explicit duration contradicting the source window is rejected with the expected value. Returns keyframe impact (kept/dropped/added) — keyframes outside the new duration are dropped by the editor.",
		args: {
			elementId: "string",
			trimStart: "seconds? (source axis)",
			trimEnd: "seconds? (source axis)",
			startTime: "seconds? (timeline)",
			duration: "seconds? (timeline)",
			pushHistory: "boolean?",
		},
		run: ({ editor, args }) => {
			const elementId = requireString(args.elementId, "elementId");
			const { element } = findElementById(editor, elementId);
			const hasTrimStart = typeof args.trimStart === "number";
			const hasTrimEnd = typeof args.trimEnd === "number";
			const hasStartTime = typeof args.startTime === "number";
			const hasDuration = typeof args.duration === "number";
			if (!hasTrimStart && !hasTrimEnd && !hasStartTime && !hasDuration) {
				throw new Error(
					"Nothing to update: pass at least one of trimStart/trimEnd/startTime/duration",
				);
			}
			const trimStart = hasTrimStart
				? toTicks(args.trimStart as number)
				: (element.trimStart as MediaTime);
			const trimEnd = hasTrimEnd
				? toTicks(args.trimEnd as number)
				: (element.trimEnd as MediaTime);
			let duration = hasDuration
				? toTicks(args.duration as number)
				: undefined;

			// source 窗口 ↔ 时间线时长不变量（仅可变速媒体元素；图片等无 source 轴）
			const mediaElement = element as unknown as {
				sourceDuration?: MediaTime;
				retime?: RetimeConfig;
			};
			if (
				isRetimableElement(element as never) &&
				typeof mediaElement.sourceDuration === "number" &&
				(hasTrimStart || hasTrimEnd || hasDuration)
			) {
				const sourceSpan = Math.max(
					0,
					mediaElement.sourceDuration - trimStart - trimEnd,
				);
				const expectedDuration = roundMediaTime({
					time: getTimelineDurationForSourceSpan({
						sourceSpan,
						retime: mediaElement.retime,
					}),
				});
				if (duration === undefined) {
					duration = expectedDuration;
				} else if (Math.abs(duration - expectedDuration) > 2) {
					throw new Error(
						`duration ${toSeconds(duration)}s contradicts the trim window: ` +
							`source span ${toSeconds(sourceSpan as MediaTime)}s maps to ` +
							`${toSeconds(expectedDuration)}s on the timeline. ` +
							`Pass duration ${toSeconds(expectedDuration)} or omit it.`,
					);
				}
			}

			const beforeIds = keyframeIdsOf(element);
			editor.timeline.updateElementTrim({
				elementId,
				trimStart,
				trimEnd,
				...(hasStartTime ? { startTime: toTicks(args.startTime as number) } : {}),
				...(duration !== undefined ? { duration } : {}),
				...(typeof args.pushHistory === "boolean"
					? { pushHistory: args.pushHistory }
					: {}),
			});
			const afterIds = keyframeIdsOf(findElementById(editor, elementId).element);
			return {
				trimmed: true,
				keyframes: diffKeyframeReport(beforeIds, afterIds),
			};
		},
	},

	"timeline.move_elements": {
		description:
			"Move elements between tracks and/or to a new start time (seconds).",
		args: {
			moves: "[{ sourceTrackId, targetTrackId, elementId, newStartTime }]",
			createTracks: "[{ id, type, index }]?",
		},
		run: ({ editor, args }) => {
			const rawMoves = args.moves as Array<Record<string, unknown>> | undefined;
			if (!rawMoves || rawMoves.length === 0) {
				throw new Error("Missing or invalid argument: moves");
			}
			editor.timeline.moveElements({
				moves: rawMoves.map((move) => ({
					sourceTrackId: requireString(move.sourceTrackId, "sourceTrackId"),
					targetTrackId: requireString(move.targetTrackId, "targetTrackId"),
					elementId: requireString(move.elementId, "elementId"),
					newStartTime: toTicks(requireNumber(move.newStartTime, "newStartTime")),
				})),
				...(Array.isArray(args.createTracks)
					? { createTracks: args.createTracks as never }
					: {}),
			});
			return {
				moved: rawMoves.length,
				elements: getElementTimes(editor, rawMoves.map((move) => ({
					trackId: String(move.targetTrackId), elementId: String(move.elementId),
				}))),
			};
		},
	},

	"timeline.delete_elements": {
		description:
			"Delete elements from the timeline. Neighboring elements keep their positions by default (bridge commands never ripple-shift followers); pass forceRipple to close the vacated gaps by shifting later elements on the same tracks left. Undoing and then redoing a forceRipple delete does not re-apply the shift.",
		args: {
			elements: '[{ trackId, elementId }] | "$selection" (current selection)',
			forceRipple:
				"boolean? (default false) — true shifts later elements on the same tracks left to close the gaps left by the deleted elements",
		},
		run: ({ editor, args }) => {
			editor.timeline.deleteElements({
				elements: resolveElementRefs(editor, args.elements),
				...(args.forceRipple === true ? { forceRipple: true } : {}),
			});
			return { deleted: true, ...(args.forceRipple === true ? { rippled: true } : {}) };
		},
	},

	"timeline.duplicate_elements": {
		description: "Duplicate elements. Returns the new element refs.",
		args: {
			elements: '[{ trackId, elementId }] | "$selection" (current selection)',
		},
		run: ({ editor, args }) => ({
			duplicated: editor.timeline.duplicateElements({
				elements: resolveElementRefs(editor, args.elements),
			}),
		}),
	},

	"timeline.freeze_frame": {
		description:
			"Freeze a video at a point in time: splits the element, inserts a frozen still segment of `duration` seconds (default 3) holding the frame at `time` (seconds, default: current playhead), and ripples the remainder right. Frozen segments are muted and can be extended by trimming.",
		args: {
			trackId: "string",
			elementId: "string",
			time: "seconds? (default: playhead)",
			duration: "seconds? (default: 3)",
		},
		run: ({ editor, args }) => {
			editor.timeline.freezeFrame({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				time:
					typeof args.time === "number"
						? toTicks(args.time)
						: editor.playback.getCurrentTime(),
				...(typeof args.duration === "number"
					? { duration: toTicks(args.duration) }
					: {}),
			});
			return { frozen: true };
		},
	},

	"timeline.update_track": {
		description:
			"Set track properties (set semantics — idempotent, no need to read current state first). muted: whole-track audio (video/audio tracks); hidden: whole-track visibility (non-audio tracks); linkedStyle: text tracks only — while linked, text style edits (font, size, color, background) and transform edits on one element apply to every element on the track; locked: rejects element selection/dragging and drops on the track; name: renames the track.",
		args: {
			trackId: "string",
			muted: "boolean?",
			hidden: "boolean?",
			linkedStyle: "boolean?",
			locked: "boolean?",
			name: "string?",
		},
		run: ({ editor, args }) => {
			const patch: {
				muted?: boolean;
				hidden?: boolean;
				linkedStyle?: boolean;
				locked?: boolean;
				name?: string;
			} = {};
			for (const key of ["muted", "hidden", "linkedStyle", "locked"] as const) {
				if (typeof args[key] === "boolean") {
					patch[key] = args[key];
				}
			}
			if (typeof args.name === "string") {
				patch.name = args.name;
			}
			if (Object.keys(patch).length === 0) {
				throw new Error(
					"Nothing to update: pass at least one of muted/hidden/linkedStyle/locked/name",
				);
			}
			editor.timeline.updateTrack({
				trackId: requireString(args.trackId, "trackId"),
				patch,
			});
			return { updated: true };
		},
	},

	"timeline.retime_element": {
		description:
			"Set playback speed on a media element. Omit retime (or pass null) to reset to normal speed.",
		args: {
			trackId: "string",
			elementId: "string",
			retime: "{ rate: number (1 = normal, 2 = 2x, 0.5 = half, allowed 0.01~5), maintainPitch?: boolean } | null",
			pushHistory: "boolean? (default true)",
		},
		run: ({ editor, args }) => {
			editor.timeline.updateElementRetime({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				...(args.retime != null
					? { retime: args.retime as RetimeConfig }
					: {}),
				...(typeof args.pushHistory === "boolean"
					? { pushHistory: args.pushHistory }
					: {}),
			});
			return { updated: true };
		},
	},

	"subtitles.plan": {
		description:
			"Read-only: plan single-line typewriter subtitles that replace each other at the same position. Measure with the editor font, split at punctuation/word boundaries before grapheme boundaries, and preserve all original text. charsPerSecond counts characters including punctuation/spaces; holdDuration is the minimum fully visible time per page. Return ready pages (content/startTime/duration/params) for timeline.add_text or timeline.update_elements; merge your chosen color/position into params and disable unrelated animations. On width/time conflict return no pages; do not shrink fonts, speed up typing or extend the video without approval. Does not insert subtitles, generate speech or change ordinary text titles.",
		args: {
			content: "string (single-line original text, at most 10000 characters)",
			startTime: "seconds (non-negative)",
			duration: "seconds (positive available window)",
			maxWidth: "positive canvas pixels at text scale 1 (not greater than canvas width)",
			fontSize: "positive app units, NOT pixels (px = fontSize * canvasHeight / 90)",
			fontFamily: "string (use the existing subtitle font)",
			fontWeight: "'normal' | 'bold'? (default normal)",
			fontStyle: "'normal' | 'italic'? (default normal)",
			letterSpacing: "pixels? (default editor text spacing)",
			charsPerSecond: "positive target typewriter speed (choose to match existing subtitles)",
			holdDuration: "positive minimum full-text hold in seconds",
		},
		run: async ({ editor, args }) => {
			const content = requireString(args.content, "content");
			const fontWeight = args.fontWeight ?? "normal";
			const fontStyle = args.fontStyle ?? "normal";
			if (fontWeight !== "normal" && fontWeight !== "bold") {
				throw new Error("fontWeight must be normal or bold");
			}
			if (fontStyle !== "normal" && fontStyle !== "italic") {
				throw new Error("fontStyle must be normal or italic");
			}
			const style: Omit<TextLayoutParams, "content"> = {
				fontSize: requireNumber(args.fontSize, "fontSize"),
				fontFamily: requireString(args.fontFamily, "fontFamily"),
				fontWeight,
				fontStyle,
				textAlign: "center",
				letterSpacing: args.letterSpacing === undefined
					? DEFAULTS.text.letterSpacing
					: requireNumber(args.letterSpacing, "letterSpacing"),
			};
			const canvasSize = editor.project.getActive().settings.canvasSize;
			const maxWidth = requireNumber(args.maxWidth, "maxWidth");
			if (maxWidth > canvasSize.width) {
				throw new Error("maxWidth must not exceed the canvas width");
			}
			const { fontString } = resolveTextLayout({ text: { ...style, content }, canvasHeight: canvasSize.height });
			if (!document.fonts.check(fontString, content)) {
				throw new Error("Subtitle font is not ready; load the chosen font before planning");
			}
			return planSubtitlePages({
				content,
				startTime: requireNumber(args.startTime, "startTime"),
				duration: requireNumber(args.duration, "duration"),
				maxWidth,
				charsPerSecond: requireNumber(args.charsPerSecond, "charsPerSecond"),
				holdDuration: requireNumber(args.holdDuration, "holdDuration"),
				style,
				canvasHeight: canvasSize.height,
				ctx: getTextMeasurementContext(),
			});
		},
	},

	"subtitles.transcribe": {
		description:
			"Transcribe the timeline audio with the online WaveSpeed Scribe v3 model, generate captions and insert them as a new text track. The timeline audio is uploaded to COS first. Captions come out in the spoken language (no translation). Returns the new track id and caption count.",
		args: {},
		run: async ({ editor }) => {
			const audioBlob = await extractTimelineAudio({
				tracks: editor.scenes.getActiveScene().tracks,
				mediaAssets: editor.media.getAssets(),
				totalDuration: editor.timeline.getTotalDuration(),
			});
			const { samples, sampleRate } = await decodeAudioToFloat32({
				audioBlob,
				sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
			});
			const result = await transcriptionService.transcribe({
				audio: { samples, sampleRate },
				projectId: editor.project.getActive().metadata.id,
			});
			const captions = buildCaptionChunks({ words: result.words });
			const trackId = insertCaptionChunksAsTextTrack({ editor, captions });
			if (!trackId) {
				throw new Error("No captions were generated from the transcription");
			}
			return { trackId, captionCount: captions.length };
		},
	},

	"subtitles.insert": {
		description:
			"Insert caption cues as a new subtitle text track (times in seconds).",
		args: {
			captions: "[{ text, startTime, duration, style? }]",
		},
		run: ({ editor, args }) => {
			const captions = args.captions as SubtitleCue[] | undefined;
			if (!Array.isArray(captions) || captions.length === 0) {
				throw new Error("Missing or invalid argument: captions");
			}
			const trackId = insertCaptionChunksAsTextTrack({ editor, captions });
			if (!trackId) {
				throw new Error("Failed to insert captions");
			}
			return { trackId, captionCount: captions.length };
		},
	},

	"media.remove": {
		description:
			"Remove media assets from the project. Undoable; timeline elements referencing removed assets may fail to render.",
		args: { assetIds: "string[]" },
		run: ({ editor, args }) => {
			const ids = args.assetIds;
			if (!Array.isArray(ids) || ids.length === 0) {
				throw new Error("Missing or invalid argument: assetIds");
			}
			editor.media.removeMediaAssets({
				projectId: editor.project.getActive().metadata.id,
				ids: ids.map((id) => requireString(id, "assetIds[]")),
			});
			return { removed: ids.length };
		},
	},

	"media.import": {
		description:
			"Import a media file into the project: either inline base64 or downloaded from the agent gateway (url, e.g. as returned by add_media). Returns the imported asset ids. Imported assets show up in the media panel and can be exported from there.",
		args: {
			name: "string (file name)",
			dataBase64: "string?",
			url: "string? (gateway artifact URL, e.g. from add_media)",
			mimeType: "string?",
		},
		run: async ({ editor, args }) => {
			const name = requireString(args.name, "name");
			let file: File;
			if (typeof args.url === "string" && args.url) {
				file = await fetchGatewayMedia({
					url: args.url,
					name,
					mimeType: args.mimeType,
				});
			} else {
				const dataBase64 = requireString(args.dataBase64, "dataBase64");
				const binary = atob(dataBase64);
				const bytes = new Uint8Array(binary.length);
				for (let index = 0; index < binary.length; index++) {
					bytes[index] = binary.charCodeAt(index);
				}
				file = new File(
					[bytes],
					name,
					typeof args.mimeType === "string" ? { type: args.mimeType } : {},
				);
			}
			const processed = await processMediaAssets({ files: [file] });
			const projectId = editor.project.getActive().metadata.id;
			const imported: Array<{ id: string; name: string; type: string }> = [];
			for (const asset of processed) {
				const added = await editor.media.addMediaAsset({
					projectId,
					asset,
				});
				if (added) {
					imported.push({ id: added.id, name: added.name, type: added.type });
				}
			}
			if (imported.length === 0) {
				throw new Error("Media import produced no assets");
			}
			return { assets: imported };
		},
	},

	"speech.list_voices": {
		description:
			"List Fish Audio official voices. Use a returned voice id as speech.generate referenceId, or use referenceAssetId + referenceText for one-shot voice matching without creating a cloud voice.",
		run: () => listSpeechVoices(),
	},

	"speech.generate": {
		description:
			"Generate narration with the paid online Fish Audio s3-pro model, import it into the media library and insert it on an audio track at the playhead. Read speech_skill first. Choose exactly one voice mode: official referenceId, referenceAssetId + referenceText, or voiceDescription via stateless voice-design-1. No persistent cloud voice is created. Returns assetId, name, duration and trackId. When includeTimestamps is true, also returns word-level timestamps relative to the generated audio start.",
		args: {
			text: "string (narration text, max 20000 chars)",
			referenceId: "string? (official voice id from speech.list_voices; mutually exclusive with other voice modes)",
			referenceAssetId: "string? (audio asset id for one-shot voice matching; requires referenceText)",
			referenceText: "string? (exact transcript of the reference audio, required with referenceAssetId)",
			voiceDescription: "string? (voice design prompt such as 'soft gentle female narrator', max 2000 chars; mutually exclusive with other voice modes)",
			language: "string? (BCP-47 hint for voiceDescription preview, default 'zh'; e.g. 'zh' or 'en')",
			direction: "string? (tone/delivery direction, max 200 chars, default '')",
			format: "'mp3' | 'wav'? (default mp3)",
			speed: "number? (0.5-2.0 speaking rate, default 1)",
			includeTimestamps: "boolean? (return word-level start/end/text timestamps, default false)",
			name: "string? (asset name, default '配音 HHMMSS')",
		},
		run: async ({ editor, args }) => {
			const text = requireString(args.text, "text").trim();
			if (!text) throw new Error("text must not be blank");
			const format =
				args.format === undefined
					? "mp3"
					: requireString(args.format, "format");
			if (format !== "mp3" && format !== "wav") {
				throw new Error("format must be 'mp3' or 'wav'");
			}
			const speed = args.speed === undefined ? 1 : requireNumber(args.speed, "speed");
			if (speed < 0.5 || speed > 2) {
				throw new Error("speed must be between 0.5 and 2");
			}
			const referenceId =
				typeof args.referenceId === "string" ? args.referenceId.trim() : "";
			const referenceAssetId =
				typeof args.referenceAssetId === "string" ? args.referenceAssetId.trim() : "";
			const voiceDescription =
				typeof args.voiceDescription === "string" ? args.voiceDescription.trim() : "";
			const voiceModeCount = [referenceId, referenceAssetId, voiceDescription].filter(Boolean).length;
			if (voiceModeCount !== 1) {
				throw new Error("referenceId, referenceAssetId and voiceDescription require exactly one");
			}
			const options = {
				text,
				direction: typeof args.direction === "string" ? args.direction : "",
				format,
				speed,
				includeTimestamps: args.includeTimestamps === true,
				name:
					typeof args.name === "string" && args.name
						? args.name
						: `配音 ${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`,
				editor,
			};
			if (voiceDescription) {
				return generateSpeechToTimeline({
					...options,
					voiceDescription,
					language:
						typeof args.language === "string" && args.language.trim()
							? args.language.trim()
							: "zh",
				});
			}
			if (referenceAssetId) {
				const referenceText =
					typeof args.referenceText === "string" ? args.referenceText.trim() : "";
				if (!referenceText) throw new Error("referenceText is required");
				const asset = editor.media
					.getAssets()
					.find((item) => item.id === referenceAssetId);
				if (!asset || asset.type !== "audio") {
					throw new Error(`Audio asset not found: ${referenceAssetId}`);
				}
				return generateSpeechToTimeline({
					...options,
					referenceAudio: asset.file,
					referenceText,
				});
			}
			return generateSpeechToTimeline({ ...options, referenceId });
		},
	},

	"music.generate": {
		description:
			"Generate an instrumental background music track from a text brief with the online WaveSpeed ACE Music v1 Flash model, import it into the media library and insert it on an audio track at the playhead. Always instrumental (no lyrics, no vocals). Costs about $0.05 per started minute and takes about 5-10 minutes (measured 8.5 minutes for a 30-second track). Returns elapsedSeconds — report that measured value, never guess the duration. Read the music_skill tool before writing the brief.",
		args: {
			prompt:
				"string (music brief, max 1000 chars, Chinese or English; see music_skill)",
			duration: "number? (seconds, 10-600, default 60)",
			name: "string? (asset name, default '配乐 HHMMSS')",
		},
		run: async ({ editor, args }) => {
			const prompt = requireString(args.prompt, "prompt").trim();
			if (!prompt) throw new Error("prompt must not be blank");
			if (prompt.length > 1000) {
				throw new Error("prompt must be at most 1000 characters");
			}
			const duration =
				args.duration === undefined ? 60 : requireNumber(args.duration, "duration");
			if (!Number.isInteger(duration) || duration < 10 || duration > 600) {
				throw new Error("duration must be an integer between 10 and 600");
			}
			return generateMusicToTimeline({
				prompt,
				duration,
				name:
					typeof args.name === "string" && args.name
						? args.name
						: `配乐 ${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`,
				editor,
			});
		},
	},

	"sfx.generate": {
		description:
			"Generate a sound effect or ambience with the paid online WaveSpeed elevenlabs/sound-effects-v3 model, import the MP3 into the media library and insert it on an audio track at the playhead. Costs $0.002 per billed second, with duration rounded up to the next whole second. Returns elapsedSeconds — report that measured value, never guess it. Read the sfx_skill tool before writing the prompt.",
		args: {
			prompt: "string (sound description, max 450 chars; see sfx_skill)",
			duration: "number? (seconds, 0.5-30, decimals allowed, default 5)",
			loop: "boolean? (generate a smoothly looping sound, default false)",
			promptInfluence: "number? (prompt adherence, 0-1, default 0.3)",
			name: "string? (asset name, default '音效 HHMMSS')",
		},
		run: async ({ editor, args }) => {
			const prompt = requireString(args.prompt, "prompt").trim();
			if (!prompt) throw new Error("prompt must not be blank");
			if (prompt.length > 450) {
				throw new Error("prompt must be at most 450 characters");
			}
			const duration =
				args.duration === undefined ? 5 : requireNumber(args.duration, "duration");
			if (duration < 0.5 || duration > 30) {
				throw new Error("duration must be between 0.5 and 30");
			}
			const loop = args.loop === undefined ? false : args.loop;
			if (typeof loop !== "boolean") {
				throw new Error("loop must be a boolean");
			}
			const promptInfluence =
				args.promptInfluence === undefined
					? 0.3
					: requireNumber(args.promptInfluence, "promptInfluence");
			if (promptInfluence < 0 || promptInfluence > 1) {
				throw new Error("promptInfluence must be between 0 and 1");
			}
			return generateSfxToTimeline({
				prompt,
				duration,
				loop,
				promptInfluence,
				name:
					typeof args.name === "string" && args.name
						? args.name
						: `音效 ${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`,
				editor,
			});
		},
	},

	"export.start": {
		description:
			"Render and export the active project. The rendered file downloads in the browser when finished. Long-running for long timelines.",
		args: {
			format: "'mp4' | 'webm' (default mp4)",
			quality: "'low' | 'medium' | 'high' | 'very_high'? (default high)",
			fps: "number?",
			includeAudio: "boolean? (default true)",
		},
		run: async ({ editor, args }) => {
			const options: ExportOptions = {
				format: requireExportValue({ value: args.format, fallback: "mp4", allowed: EXPORT_FORMAT_VALUES, name: "format" }),
				quality: requireExportValue({ value: args.quality, fallback: "high", allowed: EXPORT_QUALITY_VALUES, name: "quality" }),
				...(typeof args.fps === "number"
				? { fps: floatToFrameRate(args.fps) }
				: {}),
				includeAudio: args.includeAudio !== false,
			};
			// 走 project.export（而非直接 renderer.exportProject），
			// 让 export.status / export.cancel 能看到这次导出
			const result = await editor.project.export({ options });
			if (!result.success || !result.blob) {
				throw new Error(result.error ?? "Export failed");
			}
			const project = editor.project.getActive();
			const safeName =
				project.metadata.name.replace(/[<>:"/\\|?*]/g, "-").trim() ||
				"export";
			const objectUrl = URL.createObjectURL(result.blob);
			const anchor = document.createElement("a");
			anchor.href = objectUrl;
			anchor.download = `${safeName}.${options.format}`;
			anchor.click();
			setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
			return { success: true, filename: anchor.download };
		},
	},

	"export.status": {
		description:
			"Get the current export state: whether an export is running and its progress (0-1).",
		run: ({ editor }) => {
			const state = editor.project.getExportState();
			return {
				isExporting: state.isExporting,
				progress: state.progress,
				result: sanitizeJson(state.result),
			};
		},
	},

	"export.cancel": {
		description: "Cancel the running export.",
		run: ({ editor }) => {
			editor.project.cancelExport();
			return { cancelled: true };
		},
	},

	"selection.get": {
		description:
			"Get the current selection (ids only): elements, keyframes and mask points. Use selection.describe for full details.",
		run: ({ editor }) => buildSelectionState(editor),
	},

	"selection.describe": {
		description:
			'Describe the current selection in detail: selected elements with track type, element type, name, timing (seconds) and text content, plus selected keyframes and mask points. Use this to understand what "the selected part" refers to.',
		run: ({ editor }) => describeSelection(editor),
	},

	"selection.set": {
		description:
			"Replace the current selection with elements, keyframes, or freeform mask points — exactly one kind per call. Keyframe selection is what clipboard.copy uses for keyframe copies.",
		args: {
			elements: "[{ trackId, elementId }]?",
			keyframes: "[{ trackId, elementId, propertyPath, keyframeId }]?",
			maskPoints: "{ trackId, elementId, maskId, pointIds: string[] }?",
		},
		run: ({ editor, args }) => {
			const kinds = (["elements", "keyframes", "maskPoints"] as const).filter(
				(key) => args[key] !== undefined,
			);
			if (kinds.length !== 1) {
				throw new Error("Pass exactly one of elements / keyframes / maskPoints.");
			}
			if (args.elements !== undefined) {
				editor.selection.setSelectedElements({
					elements: requireElementRefs(args.elements),
				});
			} else if (args.keyframes !== undefined) {
				const raw = args.keyframes;
				if (!Array.isArray(raw) || raw.length === 0) {
					throw new Error("keyframes must be a non-empty array");
				}
				const keyframes: SelectedKeyframeRef[] = raw.map((item) => {
					const ref = item as Partial<SelectedKeyframeRef>;
					if (
						typeof ref?.trackId !== "string" ||
						typeof ref?.elementId !== "string" ||
						typeof ref?.propertyPath !== "string" ||
						typeof ref?.keyframeId !== "string"
					) {
						throw new Error(
							"Each keyframe ref needs trackId, elementId, propertyPath and keyframeId",
						);
					}
					const element = findElement(editor, ref.trackId, ref.elementId);
					if (!keyframeIdsOf(element).has(ref.keyframeId)) {
						throw new Error(
							`Keyframe ${ref.keyframeId} not found on element ${ref.elementId}.`,
						);
					}
					return {
						trackId: ref.trackId,
						elementId: ref.elementId,
						propertyPath: ref.propertyPath as SelectedKeyframeRef["propertyPath"],
						keyframeId: ref.keyframeId,
					};
				});
				editor.selection.setSelectedKeyframes({ keyframes });
			} else {
				const raw = args.maskPoints as Partial<SelectedMaskPointSelection> | undefined;
				if (
					typeof raw?.trackId !== "string" ||
					typeof raw?.elementId !== "string" ||
					typeof raw?.maskId !== "string" ||
					!Array.isArray(raw.pointIds) ||
					raw.pointIds.length === 0
				) {
					throw new Error(
						"maskPoints needs trackId, elementId, maskId and a non-empty pointIds array",
					);
				}
				const mask = getElementMasks(editor, raw.trackId, raw.elementId).find(
					(candidate) => candidate.id === raw.maskId,
				);
				if (!mask || mask.type !== "freeform") {
					throw new Error(`Freeform mask not found: ${raw.maskId}`);
				}
				const known = new Set(mask.params.path.map((point) => point.id));
				for (const pointId of raw.pointIds) {
					if (typeof pointId !== "string" || !known.has(pointId)) {
						throw new Error(`Mask point not found: ${String(pointId)}`);
					}
				}
				editor.selection.setSelectedMaskPoints({
					selection: {
						trackId: raw.trackId,
						elementId: raw.elementId,
						maskId: raw.maskId,
						pointIds: raw.pointIds as string[],
					},
				});
			}
			return buildSelectionState(editor);
		},
	},

	"selection.clear": {
		description: "Clear the selection.",
		run: ({ editor }) => {
			editor.selection.clearSelection();
			return { selected: [] };
		},
	},

	"marks.get": {
		description:
			"Get the user's visual marks for pointing at regions: canvasRects = rects the user drew on the preview (each with a label id like \"C1\", \"C2\", … shown on the rect, plus canvas fractions 0~1, top-left origin — the same coordinate system as masks.set_canvas_rect, usable directly as its rect; includes the playhead time in seconds it was drawn at), timeRanges = time ranges the user marked on the timeline (each with a label id like \"T1\", \"T2\", … shown on the band; seconds), timePoints = single moments the user marked on the timeline without dragging (each with a label id like \"P1\", \"P2\", … shown next to the hairline; seconds). The user can mark several of each and points at one by its label (e.g. \"C1\"); all are empty arrays when nothing is marked. These are unsent draft references, not the snapshots in sent messages. Sent references need no cleanup; marks.clear requires explicit consumed refIds.",
		run: () => {
			const { references } = useAiChatStore.getState();
			const canvasRects = references.flatMap((reference) =>
				reference.kind === "canvas"
					? [{
							id: reference.refId,
							left: reference.left,
							top: reference.top,
							right: reference.right,
							bottom: reference.bottom,
							time: reference.time,
						}]
					: [],
			);
			const timeRanges = references.flatMap((reference) =>
				reference.kind === "time-range"
					? [{
							id: reference.refId,
							startTime: reference.startTime,
							endTime: reference.endTime,
						}]
					: [],
			);
			const timePoints = references.flatMap((reference) =>
				reference.kind === "time-point"
					? [{ id: reference.refId, time: reference.time }]
					: [],
			);
			return { canvasRects, timeRanges, timePoints };
		},
	},

	"marks.clear": {
		description:
			"Clear only explicitly named draft marks. Sent references are already removed from the draft; do not clear marks added for the next message. Unknown or already removed IDs are ignored.",
		args: {
			refIds: "Required string[] of consumed C/T/P reference IDs; never clears unnamed marks",
			target: "'canvasRects' | 'timeRanges' | 'timePoints' | 'all' (default 'all'); filters refIds",
		},
		run: ({ args }) => {
			const target = args.target === undefined ? "all" : args.target;
			if (typeof target !== "string" || !["all", "canvasRects", "timeRanges", "timePoints"].includes(target)) {
				throw new Error(
					`Invalid target: ${target}. Use 'canvasRects', 'timeRanges', 'timePoints' or 'all'.`,
				);
			}
			if (
				!Array.isArray(args.refIds) ||
				!args.refIds.every((id) => typeof id === "string" && id.trim().length > 0)
			) {
				throw new Error("refIds must be an explicit array of non-empty reference IDs. Sent references need no cleanup.");
			}
			const refIds = new Set(args.refIds);
			const store = useAiChatStore.getState();
			const kind =
				target === "canvasRects"
					? "canvas"
					: target === "timeRanges"
						? "time-range"
						: "time-point";
			const clearedRefIds: string[] = [];
			for (const reference of store.references) {
				if (
					refIds.has(reference.refId) &&
					((target === "all" &&
						(reference.kind === "canvas" ||
							reference.kind === "time-range" ||
							reference.kind === "time-point")) ||
						reference.kind === kind)
				) {
					store.removeReference({ refId: reference.refId });
					clearedRefIds.push(reference.refId);
				}
			}
			return { cleared: target, clearedRefIds };
		},
	},

	"playback.play": {
		description: "Start playback.",
		run: ({ editor }) => {
			editor.playback.play();
			return { isPlaying: true };
		},
	},

	"playback.pause": {
		description: "Pause playback.",
		run: ({ editor }) => {
			editor.playback.pause();
			return { isPlaying: false };
		},
	},

	"playback.seek": {
		description: "Seek the playhead to a time (seconds).",
		args: { time: "seconds" },
		run: ({ editor, args }) => {
			editor.playback.seek({
				time: toTicks(requireNumber(args.time, "time")),
			});
			return { time: toSeconds(editor.playback.getCurrentTime()) };
		},
	},

	"playback.set_volume": {
		description: "Set preview volume (0-1).",
		args: { volume: "number 0-1" },
		run: ({ editor, args }) => {
			editor.playback.setVolume({
				volume: requireNumber(args.volume, "volume"),
			});
			return { volume: editor.playback.getVolume() };
		},
	},

	"playback.toggle_mute": {
		description: "Toggle preview mute.",
		run: ({ editor }) => {
			editor.playback.toggleMute();
			return { muted: editor.playback.isMuted() };
		},
	},

	"history.undo": {
		description:
			"Undo the last command. Returns the label of the undone command.",
		run: ({ editor }) => {
			const entry = editor.command.undo();
			return {
				undone: entry?.label ?? null,
				canUndo: editor.command.canUndo(),
			};
		},
	},

	"history.redo": {
		description:
			"Redo the last undone command. Returns the label of the redone command.",
		run: ({ editor }) => {
			const entry = editor.command.redo();
			return {
				redone: entry?.label ?? null,
				canRedo: editor.command.canRedo(),
			};
		},
	},

	"history.list": {
		description:
			"List the undo history (oldest first) with command labels, affected element names (targets), sources (user/agent) and timestamps, plus the number of redoable commands.",
		run: ({ editor }) => ({
			history: editor.command.getHistory().map((entry, index) => ({
				index,
				label: entry.label,
				targets: entry.targets ?? [],
				source: entry.source,
				timestamp: entry.timestamp,
			})),
			redoCount: editor.command.getRedoStack().length,
		}),
	},

	"history.jumpTo": {
		description:
			"Jump to a specific history position by undoing/redoing as needed. targetLength = number of commands that remain applied: 0 undoes everything, history.length keeps all applied. To undo the entry at index i from history.list, jump to targetLength = i. Always call history.list first to choose the position.",
		args: { targetLength: "number" },
		run: ({ editor, args }) => {
			editor.command.jumpTo({
				targetLength: requireNumber(args.targetLength, "targetLength"),
			});
			return {
				appliedCount: editor.command.getHistory().length,
				redoCount: editor.command.getRedoStack().length,
			};
		},
	},

	"scenes.list": {
		description: "List scenes and the active scene id.",
		run: ({ editor }) => ({
			scenes: editor.scenes
				.getScenes()
				.map((scene) => ({ id: scene.id, name: scene.name })),
			activeSceneId: editor.scenes.getActiveSceneOrNull()?.id ?? null,
		}),
	},

	"scenes.create": {
		description: "Create a scene. Returns the new scene id.",
		args: { name: "string" },
		run: async ({ editor, args }) => ({
			sceneId: await editor.scenes.createScene({
				name: requireString(args.name, "name"),
				isMain: false,
			}),
		}),
	},

	"scenes.switch": {
		description: "Switch the active scene.",
		args: { sceneId: "string" },
		run: async ({ editor, args }) => {
			await editor.scenes.switchToScene({
				sceneId: requireString(args.sceneId, "sceneId"),
			});
			return { activeSceneId: editor.scenes.getActiveSceneOrNull()?.id };
		},
	},

	"scenes.rename": {
		description: "Rename a scene.",
		args: { sceneId: "string", name: "string" },
		run: async ({ editor, args }) => {
			await editor.scenes.renameScene({
				sceneId: requireString(args.sceneId, "sceneId"),
				name: requireString(args.name, "name"),
			});
			return { renamed: true };
		},
	},

	"scenes.delete": {
		description: "Delete a scene (main scene cannot be deleted).",
		args: { sceneId: "string" },
		run: async ({ editor, args }) => {
			await editor.scenes.deleteScene({
				sceneId: requireString(args.sceneId, "sceneId"),
			});
			return { deleted: true };
		},
	},

	"project.rename": {
		description: "Rename the active project.",
		args: { name: "string" },
		run: async ({ editor, args }) => {
			const project = editor.project.getActive();
			await editor.project.renameProject({
				id: project.metadata.id,
				name: requireString(args.name, "name"),
			});
			return { renamed: true };
		},
	},

	"project.list": {
		description: "List all saved projects (id, name, updatedAt).",
		run: async () => {
			const metadata = await storageService.loadAllProjectsMetadata();
			return {
				projects: metadata.map((project) => ({
					id: project.id,
					name: project.name,
					updatedAt: project.updatedAt,
				})),
			};
		},
	},

	"project.open": {
		description:
			"Open a saved project by id. Opening the already loaded project is a no-op, not a reload/recovery operation. Cloud AI sessions are bound to one project: open a new AI session in the target editor to switch projects. Local MCP can open another project; use project.list to discover ids.",
		args: { projectId: "string" },
		run: async ({ editor, args }) => {
			await editor.project.loadProject({
				id: requireString(args.projectId, "projectId"),
			});
			const project = editor.project.getActive();
			return {
				projectId: project.metadata.id,
				projectName: project.metadata.name,
			};
		},
	},

	"project.update_settings": {
		description:
			"Update project settings (e.g. canvasSize, fps, background). fps accepts a number (e.g. 24) or a FrameRate object.",
		args: { settings: "Partial<ProjectSettings>" },
		run: ({ editor, args }) => {
			if (!args.settings || typeof args.settings !== "object") {
				throw new Error("Missing or invalid argument: settings");
			}
			const settings = { ...(args.settings as Record<string, unknown>) };
			if ("fps" in settings) {
				const fps = settings.fps;
				if (typeof fps === "number") {
					if (!Number.isFinite(fps) || fps <= 0) {
						throw new Error(
							`Invalid fps: ${fps}. Must be a positive number or a {numerator, denominator} object.`,
						);
					}
					settings.fps = floatToFrameRate(fps);
				} else if (
					typeof fps !== "object" ||
					fps === null ||
					!Number.isFinite((fps as { numerator?: unknown }).numerator) ||
					!Number.isFinite((fps as { denominator?: unknown }).denominator) ||
					(fps as { numerator: number }).numerator <= 0 ||
					(fps as { denominator: number }).denominator <= 0
				) {
					throw new Error(
						"Invalid fps: must be a positive number or a {numerator, denominator} object.",
					);
				}
			}
			editor.project.updateSettings({
				settings: settings as never,
			});
			return { updated: true };
		},
	},

	"media.list": {
		description:
			"List imported media assets, including agent-generated fx assets (type fx: reusable .ocfx code packages for live HTML / Canvas2D code). To get render-machine-accessible footage of a video for clip-window baking (transitions), use media.supply_window instead.",
		run: ({ editor }) => ({
			assets: editor.media.getAssets().map((asset) => ({
				id: asset.id,
				name: asset.name,
				type: asset.type,
				duration: asset.duration,
				width: asset.width,
				height: asset.height,
				fps: asset.fps,
				...(asset.fxKind ? { fxKind: asset.fxKind } : {}),
				...(typeof asset.hasAudio === "boolean"
					? { hasAudio: asset.hasAudio }
					: {}),
			})),
		}),
	},

	"media.read": {
		description:
			"Read the VISUAL content of an imported media asset WITHOUT adding it to the timeline. Images are downscaled to long edge 1280. Videos return timestamped frames sampled across a time range (default the whole clip), batched after dedupe into 2×2 sheets of at most 4 frames; default 8 frames / 2 sheets, cell width 480, sheet long edge ≤2048. Narrow start/end or use timestamps for detail. fullResolution=true with exactly one timestamp returns one native-resolution video frame without a contact sheet. Audio returns metadata only; fx returns its thumbnail when available.",
		args: {
			id: "string (asset id from media.list / get_editor_state mediaAssets)",
			start: "seconds? (video only: range start, default 0)",
			end: "seconds? (video only: range end, default asset duration)",
			count: "number? (video only: frames to sample before dedupe, default 8, max 24)",
			timestamps:
				"number[]? (video only: explicit sample times in seconds; overrides start/end/count)",
			dedupe: "boolean? (video only: default true)",
			cellWidth:
				"number? (video only: px width of each cell, default 480, min 120, max 640 — clamped)",
			fullResolution:
				"boolean? (video only: requires timestamps:[t], returns one native-resolution frame)",
		},
		run: async ({ editor, args }) => {
			const id = requireString(args.id, "id");
			const asset = editor.media.getAssets().find((item) => item.id === id);
			if (!asset) {
				throw new Error(`Media asset not found: ${id}`);
			}
			const base = {
				id: asset.id,
				name: asset.name,
				type: asset.type,
				duration: asset.duration ?? null,
				...(typeof asset.hasAudio === "boolean"
					? { hasAudio: asset.hasAudio }
					: {}),
			};

			if (asset.type === "audio") {
				return { ...base, note: "Audio asset: no visual content." };
			}

			if (asset.type === "fx") {
				return {
					...base,
					...(asset.fxKind ? { fxKind: asset.fxKind } : {}),
					...(asset.thumbnailUrl
						? {
								dataUrl: asset.thumbnailUrl,
								width: asset.width,
								height: asset.height,
							}
						: { note: "Fx asset: no preview thumbnail available." }),
				};
			}

			if (asset.type === "image") {
				const objectUrl = URL.createObjectURL(asset.file);
				try {
					const image = await new Promise<HTMLImageElement>(
						(resolve, reject) => {
							const element = new window.Image();
							element.addEventListener("load", () => resolve(element));
							element.addEventListener("error", () =>
								reject(new Error("Could not load image")),
							);
							element.src = objectUrl;
						},
					);
					const MAX_EDGE = 1280;
					const scale = Math.min(
						1,
						MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight),
					);
					const outWidth = Math.max(1, Math.round(image.naturalWidth * scale));
					const outHeight = Math.max(
						1,
						Math.round(image.naturalHeight * scale),
					);
					const canvas = document.createElement("canvas");
					canvas.width = outWidth;
					canvas.height = outHeight;
					const ctx = canvas.getContext("2d");
					if (!ctx) {
						throw new Error("Failed to create canvas context");
					}
					ctx.fillStyle = "#ffffff";
					ctx.fillRect(0, 0, outWidth, outHeight);
					ctx.drawImage(image, 0, 0, outWidth, outHeight);
					return {
						...base,
						dataUrl: canvas.toDataURL("image/jpeg", 0.85),
						width: outWidth,
						height: outHeight,
					};
				} finally {
					URL.revokeObjectURL(objectUrl);
				}
			}

		// video：离线抽帧，采样点/去重与 preview.capture_sequence 同一套
		const duration = asset.duration ?? 0;
		if (!Number.isFinite(duration) || duration <= 0) {
			throw new Error(`Video asset ${id} has no duration metadata`);
		}
		const fullResolution = args.fullResolution === true;
		if (
			fullResolution &&
			(!Array.isArray(args.timestamps) || args.timestamps.length !== 1)
		) {
			throw new Error("fullResolution requires exactly one timestamp");
		}
		const times = resolveSequenceTimes({ args, durationSeconds: duration });
		const dedupe = args.dedupe !== false;
		const cellWidth = Math.round(
			clampNumberArg({
				value: args.cellWidth,
				fallback: 480,
				min: 120,
				max: 640,
			}),
		);

		const input = new Input({
			source: new BlobSource(asset.file),
			formats: ALL_FORMATS,
		});
		try {
			const videoTrack = await input.getPrimaryVideoTrack();
			if (!videoTrack) {
				throw new Error("No video track found in the file");
			}
			if (!(await videoTrack.canDecode())) {
				throw new Error(
					`Video codec ${videoTrack.codec ?? "unknown"} cannot be decoded in this browser`,
				);
			}
			const sink = new VideoSampleSink(videoTrack);
			if (fullResolution) {
				const time = times[0];
				const frame = await sink.getSample(
					Math.min(time, Math.max(0, duration - 0.05)),
				);
				if (!frame) throw new Error("Could not decode video frame");
				const canvas = document.createElement("canvas");
				canvas.width = Math.max(1, videoTrack.displayWidth);
				canvas.height = Math.max(1, videoTrack.displayHeight);
				const context = canvas.getContext("2d");
				if (!context) {
					frame.close();
					throw new Error("Failed to create full-resolution canvas context");
				}
				try {
					frame.draw(context, 0, 0, canvas.width, canvas.height);
				} finally {
					frame.close();
				}
				return {
					...base,
					images: [{
						dataUrl: canvas.toDataURL("image/jpeg", 0.85),
						width: canvas.width,
						height: canvas.height,
						frames: [Number(time.toFixed(2))],
					}],
					sampled: 1,
					kept: 1,
					dropped: 0,
					frames: [Number(time.toFixed(2))],
				};
			}
			const cellHeight = Math.max(
				1,
				Math.round(
					(cellWidth * videoTrack.displayHeight) / videoTrack.displayWidth,
				),
			);
			const sampled: SequenceSampledFrame[] = [];
			for (const time of times) {
				const frame = await sink.getSample(
					Math.min(time, Math.max(0, duration - 0.05)),
				);
				if (!frame) continue;
				const cell = document.createElement("canvas");
				cell.width = cellWidth;
				cell.height = cellHeight;
				const cellContext = cell.getContext("2d");
				if (!cellContext) {
					frame.close();
					throw new Error("Failed to create cell canvas context");
				}
				try {
					frame.draw(cellContext, 0, 0, cellWidth, cellHeight);
				} finally {
					frame.close();
				}
				sampled.push({
					time,
					canvas: cell,
					signature: buildGraySignature({ source: cell }),
				});
			}

			const kept = dedupeSequenceFrames({ sampled, dedupe });
			const sheets = buildSequenceSheets({ frames: kept, cellWidth, cellHeight });
			return { ...base, ...buildSequenceResult({ sheets, sampled, kept }) };
		} finally {
			input.dispose();
		}
	},
	},

	"media.read_audio": {
		description:
			"Sample an audio asset or video audio track like video frames without changing the timeline. Each sample window is at most 5 seconds: short ranges are covered contiguously and long ranges are sampled uniformly (default 8, max 24). With no sampleIndex, only plans windows without decoding. With sampleIndex, range-decodes just that window, skips it when silent, or returns its active part as a mono 16 kHz WAV data URL.",
		args: {
			id: "string (audio/video asset id)",
			start: "seconds? (range start, default 0)",
			end: "seconds? (range end, default asset duration)",
			count: "number? (sample windows, default 8, max 24)",
			sampleIndex: "number? (zero-based sample window to decode)",
		},
		run: async ({ editor, args }) => {
			const id = requireString(args.id, "id");
			const asset = editor.media.getAssets().find((item) => item.id === id);
			if (!asset) throw new Error(`Media asset not found: ${id}`);
			if (asset.type !== "audio" && asset.type !== "video") {
				throw new Error(`Media asset ${id} has no readable audio`);
			}
			if (asset.type === "video" && asset.hasAudio === false) {
				throw new Error(`Video asset ${id} has no audio track`);
			}
			const start =
				args.start === undefined ? undefined : requireNumber(args.start, "start");
			const end = args.end === undefined ? undefined : requireNumber(args.end, "end");
			const count =
				args.count === undefined ? undefined : requireNumber(args.count, "count");
			const sampleIndex =
				args.sampleIndex === undefined
					? undefined
					: requireNumber(args.sampleIndex, "sampleIndex");
			const result = await readAudioForUnderstanding({
				asset,
				start,
				end,
				count,
				sampleIndex,
			});
			return {
				id: asset.id,
				name: asset.name,
				type: asset.type,
				...result,
			};
		},
	},

	"media.supply_window": {
		description:
			"Transcode a time window of a VIDEO asset into a small WebM and upload it to the agent gateway, returning a session-local mediaHandle for add_media HTML <video src>. This is the ONLY way the render machine can get real footage of the original video for clip-window baking (e.g. transitions) — the media.list url fields are browser-local blob URLs the render machine cannot access. The window is pre-cut on the browser side, so the returned mediaHandle needs no #t= fragment. Audio is conditional: when the source asset itself has an audio track, the window keeps it (Opus) and the response's hasAudio is true — only then should a baked clip replacing a timeline segment carry the window's audio (in add_media HTML: mute the <video> and add a separate <audio> element with the same src). When hasAudio is false the source is silent; do NOT add an <audio> element (the render machine rejects audio elements whose file has no audio stream).",
		args: {
			id: "string (asset id from media.list / get_editor_state mediaAssets)",
			sessionId: "string (gateway session id)",
			start: "seconds (window start in the ASSET's own timeline)",
			end: "seconds (window end; keep the window ≤1.5s for baking memory)",
			maxWidth: "number? (px, clamp output width; default 1280, allowed 320~1920)",
		},
		run: async ({ editor, args }) => {
			const id = requireString(args.id, "id");
			const sessionId = requireString(args.sessionId, "sessionId");
			if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error("Invalid sessionId");
			const start = requireNumber(args.start, "start");
			const end = requireNumber(args.end, "end");
			if (!(end > start)) {
				throw new Error("end must be greater than start");
			}
			const maxWidth = Math.round(
				clampNumberArg({
					value: args.maxWidth,
					fallback: 1280,
					min: 320,
					max: 1920,
				}),
			);
			const asset = editor.media.getAssets().find((item) => item.id === id);
			if (!asset) {
				throw new Error(`Media asset not found: ${id}`);
			}
			if (asset.type !== "video") {
				throw new Error(`Media asset ${id} is not a video`);
			}
			const duration = asset.duration ?? 0;
			if (!Number.isFinite(duration) || duration <= 0) {
				throw new Error(`Video asset ${id} has no duration metadata`);
			}
			if (start < 0 || end > duration) {
				throw new Error(
					`Window [${start}, ${end}] is outside the asset duration ${duration}`,
				);
			}
			if (end - start > MAX_SUPPLY_WINDOW_SECONDS) {
				throw new Error(
					`Window too long: ${end - start}s (max ${MAX_SUPPLY_WINDOW_SECONDS}s)`,
				);
			}

			const input = new Input({
				source: new BlobSource(asset.file),
				formats: ALL_FORMATS,
			});
			let blob: Blob;
			let hasAudioTrack = false;
			try {
				const codec: VideoCodec = (await canEncodeVideo("vp9"))
					? "vp9"
					: "vp8";
				// StreamTarget 的块带文件内偏移（position），muxer 会乱序/回填写入
				// （如回填 EBML 头）。必须按 position 组装，不能按到达顺序拼接，
				// 否则头部块被追加到文件尾，产物对解码器就是损坏的。
				let totalBytes = 0;
				const parts: Array<{ position: number; data: Uint8Array<ArrayBuffer> }> =
					[];
				const output = new Output({
					format: new WebMOutputFormat(),
					target: new StreamTarget(
						new WritableStream({
							write(chunk) {
								// 拷贝：mediabunny 可能复用底层 ArrayBuffer
								const data = chunk.data.slice();
								parts.push({ position: chunk.position, data });
								totalBytes = Math.max(
									totalBytes,
									chunk.position + data.byteLength,
								);
							},
						}),
					),
				});
				// 直接探测输入文件有没有音轨（不依赖 asset.hasAudio：存量素材元数据
				// 里没有该字段）。有音轨就保留（Opus）——烘焙片段替换时间线片段时
				// 必须自带窗口音频，结构改成"剪掉中段插入"后不再有底下原片段替它出声
				hasAudioTrack = (await input.getPrimaryAudioTrack()) !== null;
				const conversion = await Conversion.init({
					input,
					output,
					trim: { start, end },
					video: {
						codec,
						width: Math.min(maxWidth, asset.width ?? maxWidth),
						keyFrameInterval: 0.5,
					},
					...(hasAudioTrack ? { audio: { codec: "opus" as AudioCodec } } : {}),
					showWarnings: false,
				});
				if (!conversion.isValid) {
					const reasons = conversion.discardedTracks
						.map((t) => `${t.track.type}: ${t.reason}`)
						.join("; ");
					throw new Error(`Conversion invalid: ${reasons || "unknown"}`);
				}
				await conversion.execute();
				const file = new Uint8Array(totalBytes);
				for (const part of parts) {
					file.set(part.data, part.position);
				}
				blob = new Blob([file], { type: "video/webm" });
			} finally {
				input.dispose();
			}

			const gatewayOrigin = GATEWAY_URL ? new URL(GATEWAY_URL).origin : null;
			if (!gatewayOrigin) {
				throw new Error("Agent gateway not configured");
			}
			const token = await getGatewayToken();
			const res = await fetch(`${gatewayOrigin}/api/agent/sessions/${sessionId}/media`, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(120_000),
				headers: {
					"Content-Type": "video/webm",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				body: blob,
			});
			if (!res.ok) {
				throw new Error(`Upload failed (${res.status})`);
			}
			const data = (await res.json()) as { mediaHandle: string; fileName: string };
			if (!/^media\/m-\d+-[a-f0-9]{32}\.webm$/.test(data.mediaHandle)) throw new Error("Invalid media handle returned by gateway");
			return {
				id,
				mediaHandle: data.mediaHandle,
				fileName: data.fileName,
				duration: end - start,
				width: Math.min(maxWidth, asset.width ?? maxWidth),
				uploadedBytes: blob.size,
				hasAudio: hasAudioTrack,
			};
		},
	},

	"preview.capture": {
		description:
			"Capture a preview frame as a downscaled JPEG data URL. Renders at the given time (seconds) or the current playhead. Pass rect ({left, top, right, bottom} as canvas fractions 0~1 — e.g. a canvasRect from marks.get) to crop the output to that region at native resolution for inspecting fine details (small icons, text) that a full-frame downscale would blur.",
		args: {
			time: "seconds?",
			rect: "{left, top, right, bottom}? (canvas fractions 0~1; crop to that region at native resolution)",
		},
		run: async ({ editor, args }) => {
			const project = editor.project.getActiveOrNull();
			const tracks = editor.timeline.getPreviewTracks();
			if (!project || !tracks) {
				throw new Error(
					"Preview is not ready. Make sure the editor page with the preview panel is open.",
				);
			}
			const duration = editor.timeline.getTotalDuration();
			if (duration === 0) {
				throw new Error("Project is empty");
			}

			const renderTime = Math.min(
				typeof args.time === "number"
					? toTicks(args.time)
					: editor.playback.getCurrentTime(),
				editor.timeline.getLastFrameTime(),
			);

			const { canvasSize, fps } = project.settings;
			const renderTree = buildScene({
				tracks,
				mediaAssets: editor.media.getAssets(),
				duration,
				canvasSize,
				background: project.settings.background,
				isPreview: true,
			});
			const renderer = new CanvasRenderer({
				width: canvasSize.width,
				height: canvasSize.height,
				fps,
			});
			const canvas = document.createElement("canvas");
			canvas.width = canvasSize.width;
			canvas.height = canvasSize.height;
			await whenFontsSettled();
			await prewarmVideoSinks({ renderer, node: renderTree, time: renderTime });
			await renderer.renderToCanvas({
				node: renderTree,
				time: renderTime,
				targetCanvas: canvas,
			});
			renderer.dispose();

			// 框选区域裁切：保留原生像素，让模型看清整帧降采样后会糊掉的细节
			const rect = parseCanvasRectArg(args.rect);
			let source: HTMLCanvasElement = canvas;
			if (rect) {
				const left = Math.floor(rect.left * canvas.width);
				const top = Math.floor(rect.top * canvas.height);
				const cropWidth = Math.ceil(rect.right * canvas.width) - left;
				const cropHeight = Math.ceil(rect.bottom * canvas.height) - top;
				const cropped = document.createElement("canvas");
				cropped.width = Math.max(1, cropWidth);
				cropped.height = Math.max(1, cropHeight);
				const cropCtx = cropped.getContext("2d");
				if (!cropCtx) {
					throw new Error("Failed to create crop canvas context");
				}
				cropCtx.drawImage(
					canvas,
					left,
					top,
					cropped.width,
					cropped.height,
					0,
					0,
					cropped.width,
					cropped.height,
				);
				source = cropped;
			}

			// 降采样到长边 1280 并输出 JPEG：全尺寸 PNG base64 后会超过
			// agent SDK 1MB 消息缓冲上限，且视觉模型本身会再缩放
			const MAX_EDGE = 1280;
			const scale = Math.min(
				1,
				MAX_EDGE / Math.max(source.width, source.height),
			);
			const outWidth = Math.round(source.width * scale);
			const outHeight = Math.round(source.height * scale);
			if (scale < 1) {
				const small = document.createElement("canvas");
				small.width = outWidth;
				small.height = outHeight;
				const ctx = small.getContext("2d");
				if (!ctx) {
					throw new Error("Failed to create downscale canvas context");
				}
				ctx.drawImage(source, 0, 0, outWidth, outHeight);
				source = small;
			}

			const missingMedia = collectMissingMediaRefs(editor);
			return {
				dataUrl: source.toDataURL("image/jpeg", 0.85),
				width: outWidth,
				height: outHeight,
				time: toSeconds(renderTime as MediaTime),
				...(rect ? { rect } : {}),
				...(missingMedia.length > 0
					? { warning: MISSING_MEDIA_WARNING, missingMedia }
					: {}),
			};
		},
	},

	"preview.capture_sequence": {
		description:
			"Sample frames across a time range in ONE call, drop near-identical consecutive frames, then return timestamped 2×2 contact sheets with at most 4 frames each. Defaults: 8 frames / 2 sheets, cell width 480, sheet long edge ≤2048. Use overview for structure, 12/24 frames for denser batches, and preview.capture for a single full-detail moment.",
		args: {
			start: "seconds? (default 0)",
			end: "seconds? (default project duration)",
			count: "number? (frames to sample before dedupe, default 8, max 24)",
			timestamps:
				"number[]? (explicit sample times in seconds; overrides start/end/count)",
			dedupe: "boolean? (default true)",
			cellWidth:
				"number? (px width of each cell, default 480, min 120, max 640 — clamped; for pixel-level detail use preview.capture with rect instead)",
		},
		run: async ({ editor, args }) => {
			const project = editor.project.getActiveOrNull();
			const tracks = editor.timeline.getPreviewTracks();
			if (!project || !tracks) {
				throw new Error(
					"Preview is not ready. Make sure the editor page with the preview panel is open.",
				);
			}
			const durationTicks = editor.timeline.getTotalDuration();
			if (durationTicks === 0) {
				throw new Error("Project is empty");
			}
			const durationSeconds = toSeconds(durationTicks as MediaTime);
			const lastFrameTime = editor.timeline.getLastFrameTime();

			const times = resolveSequenceTimes({ args, durationSeconds });
			const dedupe = args.dedupe !== false;
		const cellWidth = Math.round(
			clampNumberArg({
				value: args.cellWidth,
				fallback: 480,
				min: 120,
				max: 640,
			}),
		);

		const { canvasSize, fps } = project.settings;
			const renderTree = buildScene({
				tracks,
				mediaAssets: editor.media.getAssets(),
				duration: durationTicks,
				canvasSize,
				background: project.settings.background,
				isPreview: true,
			});
			const renderer = new CanvasRenderer({
				width: canvasSize.width,
				height: canvasSize.height,
				fps,
			});
			const canvas = document.createElement("canvas");
			canvas.width = canvasSize.width;
			canvas.height = canvasSize.height;
			const cellHeight = Math.max(
				1,
				Math.round((cellWidth * canvasSize.height) / canvasSize.width),
			);

			await whenFontsSettled();
			if (times.length > 0) {
				await prewarmVideoSinks({
					renderer,
					node: renderTree,
					time: Math.min(toTicks(times[0]), lastFrameTime),
				});
			}

			const sampled: SequenceSampledFrame[] = [];
			for (const time of times) {
				const renderTime = Math.min(toTicks(time), lastFrameTime);
				await renderer.renderToCanvas({
					node: renderTree,
					time: renderTime,
					targetCanvas: canvas,
				});
				const cell = document.createElement("canvas");
				cell.width = cellWidth;
				cell.height = cellHeight;
				const cellContext = cell.getContext("2d");
				if (!cellContext) {
					throw new Error("Failed to create cell canvas context");
				}
				cellContext.drawImage(canvas, 0, 0, cellWidth, cellHeight);
				sampled.push({
					time,
					canvas: cell,
					signature: buildGraySignature({ source: cell }),
				});
			}
			renderer.dispose();

		const kept = dedupeSequenceFrames({ sampled, dedupe });
		const sheets = buildSequenceSheets({ frames: kept, cellWidth, cellHeight });
		const missingMedia = collectMissingMediaRefs(editor);
		return {
			...buildSequenceResult({ sheets, sampled, kept }),
				...(missingMedia.length > 0
					? { warning: MISSING_MEDIA_WARNING, missingMedia }
					: {}),
			};
		},
	},

	"keyframes.upsert": {
		description:
			"Create or update element animation keyframes. Times in seconds, absolute on the timeline (same coordinates as state.get element startTime + animations keys). A time outside the element's timeline range is rejected with an error. Legal propertyPath values: see params.list (transform.positionX/Y, scaleX/Y, rotate, opacity, retime.sourceTime, background.*, effects.<effectId>.params.<key> for clip effects, masks.<maskId>.params.<key> for masks).",
		args: {
			keyframes:
				"[{ trackId, elementId, propertyPath, time, value, interpolation?, keyframeId? }] (interpolation: linear|hold|bezier; pass keyframeId to update an existing keyframe)",
		},
		run: ({ editor, args }) => {
			const raw = args.keyframes as Array<Record<string, unknown>> | undefined;
			if (!raw || raw.length === 0) {
				throw new Error("Missing or invalid argument: keyframes");
			}
			editor.timeline.upsertKeyframes({
				keyframes: raw.map((keyframe) => {
					const trackId = requireString(keyframe.trackId, "keyframes[].trackId");
					const elementId = requireString(
						keyframe.elementId,
						"keyframes[].elementId",
					);
					const propertyPath = requireString(keyframe.propertyPath, "keyframes[].propertyPath");
					const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
					const element = tracks && [tracks.main, ...tracks.overlay, ...tracks.audio]
						.find(track => track.id === trackId)?.elements.find(item => item.id === elementId);
					if (!element) throw new Error(`Element not found: ${elementId} on track ${trackId}`);
					const target = resolveAnimationTarget({ element, path: propertyPath });
					if (!target) throw new Error(`Unknown or non-keyframable property: ${propertyPath}`);
					const rawValue = keyframe.value;
					if (typeof rawValue !== "number" && typeof rawValue !== "string" && typeof rawValue !== "boolean") {
						throw new Error(`Invalid keyframe value for ${propertyPath}`);
					}
					const value = target.coerceValue({ value: rawValue });
					if (value === null) throw new Error(`Invalid keyframe value for ${propertyPath}`);
					return {
						trackId,
						elementId,
						propertyPath,
						time: requireLocalKeyframeTicks({
							editor,
							trackId,
							elementId,
							seconds: requireNumber(keyframe.time, "keyframes[].time"),
						}),
						value,
						interpolation: requireInterpolation(
							keyframe.interpolation,
							KEYFRAME_INTERPOLATIONS,
						),
						...(typeof keyframe.keyframeId === "string"
							? { keyframeId: keyframe.keyframeId }
							: {}),
					};
				}),
			});
			return { upserted: raw.length };
		},
	},

	"keyframes.remove": {
		description:
			"Remove keyframes. The element's value at the current playhead is preserved as a static value.",
		args: {
			keyframes: "[{ trackId, elementId, propertyPath, keyframeId }]",
		},
		run: ({ editor, args }) => {
			const raw = args.keyframes as Array<Record<string, unknown>> | undefined;
			if (!raw || raw.length === 0) {
				throw new Error("Missing or invalid argument: keyframes");
			}
			editor.timeline.removeKeyframes({
				keyframes: raw.map((keyframe) => ({
					trackId: requireString(keyframe.trackId, "keyframes[].trackId"),
					elementId: requireString(keyframe.elementId, "keyframes[].elementId"),
					propertyPath: requireString(
						keyframe.propertyPath,
						"keyframes[].propertyPath",
					),
					keyframeId: requireString(
						keyframe.keyframeId,
						"keyframes[].keyframeId",
					),
				})),
			});
			return { removed: raw.length };
		},
	},

	"keyframes.retime": {
		description:
			"Move a keyframe to a new time (seconds, absolute on the timeline). A time outside the element's timeline range is rejected with an error.",
		args: {
			trackId: "string",
			elementId: "string",
			propertyPath: "string",
			keyframeId: "string",
			time: "seconds",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			editor.timeline.retimeKeyframe({
				trackId,
				elementId,
				propertyPath: requireString(args.propertyPath, "propertyPath"),
				keyframeId: requireString(args.keyframeId, "keyframeId"),
				time: requireLocalKeyframeTicks({
					editor,
					trackId,
					elementId,
					seconds: requireNumber(args.time, "time"),
				}),
			});
			return { retimed: true };
		},
	},

	"keyframes.update_curves": {
		description:
			"Update keyframe bezier curve handles. Handle dt values are in seconds.",
		args: {
			keyframes:
				"[{ trackId, elementId, propertyPath, componentKey, keyframeId, patch }]",
		},
		run: ({ editor, args }) => {
			const raw = args.keyframes as Array<Record<string, unknown>> | undefined;
			if (!raw || raw.length === 0) {
				throw new Error("Missing or invalid argument: keyframes");
			}
			editor.timeline.updateKeyframeCurves({
				keyframes: raw.map((keyframe) => {
					const patch = { ...(keyframe.patch as Record<string, unknown>) };
					for (const handleKey of ["leftHandle", "rightHandle"] as const) {
						const handle = patch[handleKey] as
							| { dt?: number; dv?: number }
							| null
							| undefined;
						if (handle && typeof handle.dt === "number") {
							patch[handleKey] = { ...handle, dt: toTicks(handle.dt) };
						}
					}
					return {
						trackId: requireString(keyframe.trackId, "keyframes[].trackId"),
						elementId: requireString(
							keyframe.elementId,
							"keyframes[].elementId",
						),
						propertyPath: requireString(
							keyframe.propertyPath,
							"keyframes[].propertyPath",
						),
						componentKey: requireString(
							keyframe.componentKey,
							"keyframes[].componentKey",
						),
						keyframeId: requireString(
							keyframe.keyframeId,
							"keyframes[].keyframeId",
						),
						patch: patch as never,
					};
				}),
			});
			return { updated: raw.length };
		},
	},

	"keyframes.set_loop": {
		description:
			"Enable or disable looping on an element's scalar animation channel. When looping, the keyframed cycle repeats for the element's whole lifetime; make the first and last keyframe values equal for a seamless loop.",
		args: {
			trackId: "string",
			elementId: "string",
			propertyPath: "string",
			loop: "boolean",
		},
		run: ({ editor, args }) => {
			if (typeof args.loop !== "boolean") {
				throw new Error("Missing or invalid argument: loop");
			}
			editor.timeline.setKeyframeLoop({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				propertyPath: requireString(args.propertyPath, "propertyPath"),
				loop: args.loop,
			});
			return { updated: true };
		},
	},

	"effects.list": {
		description:
			"List all registered effect types with their parameter definitions (key, type, default, min, max, options).",
		run: () => ({
			effects: effectsRegistry.getAll().map((definition) => ({
				type: definition.type,
				name: definition.name,
				keywords: definition.keywords,
				params: serializeParamDefinitions({ params: definition.params }),
			})),
		}),
	},

	"params.list": {
		description:
			"List built-in element params per element type (video/image/text/sticker/graphic/html/code/audio) with full definitions (key, label, type, default, min, max, step, options), plus legal keyframe propertyPaths (element params; effects.<effectId>.params.<key> for clip effects; masks.<maskId>.params.<key> for masks). Use this to discover legal param keys and enum values before calling timeline.update_elements, timeline.add_text or keyframes.upsert.",
		run: () => ({
			elementParams: (
				[
					"video",
					"image",
					"text",
					"sticker",
					"graphic",
					"html",
					"code",
					"audio",
				] as const
			).map((elementType) => ({
				elementType,
				params: serializeParamDefinitions({ params: getBuiltInElementParams({ type: elementType }) }),
			})),
			keyframePaths: [
				...ANIMATION_PROPERTY_PATHS,
				"effects.<effectId>.params.<key>",
				"masks.<maskId>.params.<key>",
			],
		}),
	},

	"effects.add": {
		description:
			"Add an effect to a visual element with default params. Returns the new effectId. Use effects.list to discover effectType values. The effect follows its clip; for a full-screen look covering a span of the timeline use effects.add_layer instead.",
		args: { trackId: "string", elementId: "string", effectType: "string" },
		run: ({ editor, args }) => ({
			effectId: editor.timeline.addClipEffect({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				effectType: requireString(args.effectType, "effectType"),
			}),
		}),
	},

	"effects.add_layer": {
		description:
			"Add a standalone scene-effect layer: a full-screen look applied to the composited picture (all layers below it) during its time window, instead of following a single clip. Use this for atmosphere covering a span of the timeline (blur, color adjustment, vignette, filters). For per-clip effects that move with one element, use effects.add. Returns the selected element ref.",
		args: {
			effectType: "string",
			startTime: "number (seconds)",
			duration: "number? (seconds, default 30)",
		},
		run: ({ editor, args }) => {
			const effectType = requireString(args.effectType, "effectType");
			if (!effectsRegistry.has(effectType)) {
				throw new Error(`Unknown effectType: ${effectType}`);
			}
			const element = buildEffectElement({
				effectType,
				startTime: toTicks(requireNumber(args.startTime, "startTime")),
				...(typeof args.duration === "number"
					? { duration: toTicks(args.duration) }
					: {}),
			});
			return insertAndSelect(editor, element, {
				mode: "auto",
				trackType: "effect",
			});
		},
	},

	"effects.remove": {
		description: "Remove an effect from an element.",
		args: { trackId: "string", elementId: "string", effectId: "string" },
		run: ({ editor, args }) => {
			editor.timeline.removeClipEffect({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				effectId: requireString(args.effectId, "effectId"),
			});
			return { removed: true };
		},
	},

	"effects.update_params": {
		description: "Patch an effect's params on an element.",
		args: {
			trackId: "string",
			elementId: "string",
			effectId: "string",
			params: "Partial param values",
			pushHistory: "boolean? (default true)",
		},
		run: ({ editor, args }) => {
			if (!args.params || typeof args.params !== "object") {
				throw new Error("Missing or invalid argument: params");
			}
			editor.timeline.updateClipEffectParams({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				effectId: requireString(args.effectId, "effectId"),
				params: args.params as never,
				...(typeof args.pushHistory === "boolean"
					? { pushHistory: args.pushHistory }
					: {}),
			});
			return { updated: true };
		},
	},

	"effects.toggle": {
		description: "Enable or disable an effect on an element.",
		args: { trackId: "string", elementId: "string", effectId: "string" },
		run: ({ editor, args }) => {
			editor.timeline.toggleClipEffect({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				effectId: requireString(args.effectId, "effectId"),
			});
			return { toggled: true };
		},
	},

	"effects.reorder": {
		description: "Reorder the effect stack on an element.",
		args: {
			trackId: "string",
			elementId: "string",
			fromIndex: "number",
			toIndex: "number",
		},
		run: ({ editor, args }) => {
			editor.timeline.reorderClipEffects({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				fromIndex: requireNumber(args.fromIndex, "fromIndex"),
				toIndex: requireNumber(args.toIndex, "toIndex"),
			});
			return { reordered: true };
		},
	},

	"effects.upsert_keyframe": {
		description:
			"Animate a clip-attached effect param over time. Works only for effects added via effects.add (per-clip); effect-layer params (effects.add_layer) cannot be keyframed. Time in seconds, absolute on the timeline; a time outside the element's range is rejected with an error. Interpolation: linear|hold.",
		args: {
			trackId: "string",
			elementId: "string",
			effectId: "string",
			paramKey: "string",
			time: "seconds",
			value: "number",
			interpolation: "'linear' | 'hold'?",
			keyframeId: "string? (update existing)",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			editor.timeline.upsertEffectParamKeyframe({
				trackId,
				elementId,
				effectId: requireString(args.effectId, "effectId"),
				paramKey: requireString(args.paramKey, "paramKey"),
				time: requireLocalKeyframeTicks({
					editor,
					trackId,
					elementId,
					seconds: requireNumber(args.time, "time"),
				}),
				value: requireNumber(args.value, "value"),
				interpolation: requireInterpolation(args.interpolation, [
					"linear",
					"hold",
				]) as "linear" | "hold",
				...(typeof args.keyframeId === "string"
					? { keyframeId: args.keyframeId }
					: {}),
			});
			return { upserted: true };
		},
	},

	"effects.remove_keyframe": {
		description: "Remove an effect param keyframe.",
		args: {
			trackId: "string",
			elementId: "string",
			effectId: "string",
			paramKey: "string",
			keyframeId: "string",
		},
		run: ({ editor, args }) => {
			editor.timeline.removeEffectParamKeyframe({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				effectId: requireString(args.effectId, "effectId"),
				paramKey: requireString(args.paramKey, "paramKey"),
				keyframeId: requireString(args.keyframeId, "keyframeId"),
			});
			return { removed: true };
		},
	},

	"masks.list": {
		description:
			"List all mask types (rectangle, ellipse, star, freeform, ...) with their parameter definitions. Box-like masks use element-center-origin coords: centerX/centerY are offsets from the element center in element-size units (0=center, +0.5=right/bottom edge, -0.5=left/top edge); width/height are fractions of element size (1=full).",
		run: () => ({
			masks: getMaskDefinitionsForMenu().map((definition) => ({
				type: definition.type,
				name: definition.name,
				params: serializeParamDefinitions({ params: definition.params }),
			})),
		}),
	},

	"masks.add": {
		description:
			"Add a mask with default params to an element. Shape masks start as a centered box covering ~60% of the element's short side when the element is visible at the playhead; otherwise they fall back to 60% of its width and height. Returns the new maskId. Use masks.list to discover maskType values, then masks.set_canvas_rect to place the mask over a canvas region.",
		args: { trackId: "string", elementId: "string", maskType: "string" },
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			// UI 按元素短边 60% 建方形遮罩；元素不在播放头可见时拿不到边界，
			// 退回"宽高各 60%"的盒式默认。
			let elementSize: { width: number; height: number } | undefined;
			try {
				const { bounds } = getVisibleElementBounds({ editor, trackId, elementId });
				elementSize = { width: bounds.width, height: bounds.height };
			} catch {
				elementSize = undefined;
			}
			const mask = buildDefaultMaskInstance({
				maskType: requireString(args.maskType, "maskType") as MaskType,
				elementSize,
			});
			const existing = getElementMasks(editor, trackId, elementId);
			if (existing.length > 0) {
				throw new Error("Only one mask per element is supported; update or remove the existing mask first");
			}
			editor.timeline.updateElements({
				updates: [
					{
						trackId,
						elementId,
						patch: { masks: [mask] } as never,
					},
				],
			});
			return { maskId: mask.id, defaultSized: elementSize ? "short-side" : "box" };
		},
	},

	"masks.remove": {
		description: "Remove a mask from an element.",
		args: { trackId: "string", elementId: "string", maskId: "string" },
		run: ({ editor, args }) => {
			editor.timeline.removeMask({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				maskId: requireString(args.maskId, "maskId"),
			});
			return { removed: true };
		},
	},

	"masks.toggle_inverted": {
		description: "Invert a mask (show outside instead of inside).",
		args: { trackId: "string", elementId: "string", maskId: "string" },
		run: ({ editor, args }) => {
			editor.timeline.toggleMaskInverted({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				maskId: requireString(args.maskId, "maskId"),
			});
			return { toggled: true };
		},
	},

	"masks.update_params": {
		description:
			"Patch a mask's params. Box-like masks (rectangle/ellipse/...): centerX/centerY are offsets from the element CENTER in element-size units (0=center, +0.5=right/bottom edge, -0.5=left/top edge), width/height are fractions of element size (1=full). To position a mask from a preview screenshot, prefer masks.set_canvas_rect (takes a canvas-fraction rect with top-left origin) instead of raw params.",
		args: {
			trackId: "string",
			elementId: "string",
			maskId: "string",
			params: "Partial mask params",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const maskId = requireString(args.maskId, "maskId");
			if (!args.params || typeof args.params !== "object") {
				throw new Error("Missing or invalid argument: params");
			}
			const masks = getElementMasks(editor, trackId, elementId);
			if (!masks.some((mask) => mask.id === maskId)) {
				throw new Error(`Mask not found: ${maskId}`);
			}
			const nextMasks = masks.map((mask) =>
				mask.id === maskId
					? {
							...mask,
							params: {
								...mask.params,
								...(args.params as Record<string, unknown>),
							},
						}
					: mask,
			);
			editor.timeline.updateElements({
				updates: [
					{
						trackId,
						elementId,
						patch: { masks: nextMasks } as never,
					},
				],
			});
			return { updated: true };
		},
	},

	"masks.set_canvas_rect": {
		description:
			"Position a box-like mask (rectangle/ellipse/heart/diamond/star/cinematic-bars) over a canvas region. rect = { left, top, right, bottom } as canvas fractions (0~1) with top-left origin — the same mental model as estimating a region from a preview screenshot. Converts to the mask's center-origin params internally (handles element scale/offset/rotation). The element must be visible at the playhead — seek onto it first (playback.seek).",
		args: {
			trackId: "string",
			elementId: "string",
			maskId: "string",
			rect: "{ left, top, right, bottom } — canvas fractions, top-left origin",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const maskId = requireString(args.maskId, "maskId");
			const rect = args.rect as Record<string, unknown> | undefined;
			if (!rect || typeof rect !== "object") {
				throw new Error("Missing or invalid argument: rect");
			}
			const left = requireNumber(rect.left, "rect.left");
			const top = requireNumber(rect.top, "rect.top");
			const right = requireNumber(rect.right, "rect.right");
			const bottom = requireNumber(rect.bottom, "rect.bottom");
			if (right <= left || bottom <= top) {
				throw new Error("rect must satisfy right > left and bottom > top");
			}

			const masks = getElementMasks(editor, trackId, elementId);
			const mask = masks.find((item) => item.id === maskId);
			if (!mask) {
				throw new Error(`Mask not found: ${maskId}`);
			}
			const maskParams = mask.params as unknown as Record<string, unknown>;
			if (
				typeof maskParams.centerX !== "number" ||
				typeof maskParams.width !== "number"
			) {
				throw new Error(
					`Mask type "${mask.type}" has no box params (centerX/centerY/width/height). Use masks.update_params or masks.freeform_set_path instead.`,
				);
			}

			const scene = editor.scenes.getActiveSceneOrNull();
			const project = editor.project.getActiveOrNull();
			if (!scene || !project) {
				throw new Error("No active scene or project");
			}
			const canvasSize = project.settings.canvasSize;
			const withBounds = getVisibleElementsWithBounds({
				tracks: scene.tracks,
				currentTime: editor.playback.getCurrentTime(),
				canvasSize,
				mediaAssets: editor.media.getAssets(),
			});
			const target = withBounds.find(
				(item) => item.trackId === trackId && item.elementId === elementId,
			);
			if (!target) {
				throw new Error(
					`Element ${elementId} is not visible at the playhead. Seek onto the element first (playback.seek), then retry.`,
				);
			}
			const nextParams = canvasRectToMaskParams({
				rect: { left, top, right, bottom },
				bounds: target.bounds,
				canvasSize,
			});

			const nextMasks = masks.map((item) =>
				item.id === maskId
					? { ...item, params: { ...item.params, ...nextParams } }
					: item,
			);
			editor.timeline.updateElements({
				updates: [
					{
						trackId,
						elementId,
						patch: { masks: nextMasks } as never,
					},
				],
			});
			return { updated: true, params: nextParams };
		},
	},

	"masks.freeform_set_path": {
		description:
			"Replace a freeform mask's bezier point path. Each point: { x, y, inX?, inY?, outX?, outY? } — x/y is the anchor, in/out are the bezier handles (default to the anchor for sharp corners). Coordinates are relative to the element, in canvas pixels. Existing points keep their id if provided; new ids are generated otherwise. Closed state is corrected automatically.",
		args: {
			trackId: "string",
			elementId: "string",
			maskId: "string",
			points: "[{ id?, x, y, inX?, inY?, outX?, outY? }]",
			closed: "boolean?",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const maskId = requireString(args.maskId, "maskId");
			const rawPoints = args.points;
			if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
				throw new Error("Missing or invalid argument: points");
			}
			const points: FreeformPathPoint[] = rawPoints.map((raw) => {
				const point = raw as Partial<FreeformPathPoint>;
				if (typeof point?.x !== "number" || typeof point?.y !== "number") {
					throw new Error("Each point needs numeric x and y");
				}
				return {
					id: typeof point.id === "string" ? point.id : generateUUID(),
					x: point.x,
					y: point.y,
					inX: typeof point.inX === "number" ? point.inX : point.x,
					inY: typeof point.inY === "number" ? point.inY : point.y,
					outX: typeof point.outX === "number" ? point.outX : point.x,
					outY: typeof point.outY === "number" ? point.outY : point.y,
				};
			});

			const masks = getElementMasks(editor, trackId, elementId);
			const target = masks.find((mask) => mask.id === maskId);
			if (!target) {
				throw new Error(`Mask not found: ${maskId}`);
			}
			if (target.type !== "freeform") {
				throw new Error(`Mask ${maskId} is not a freeform mask`);
			}
			const closed =
				typeof args.closed === "boolean"
					? args.closed
					: target.params.closed && points.length >= 3;

			const nextMasks = masks.map((mask) =>
				mask.id === maskId && mask.type === "freeform"
					? { ...mask, params: { ...mask.params, path: points, closed } }
					: mask,
			);
			editor.timeline.updateElements({
				updates: [
					{
						trackId,
						elementId,
						patch: { masks: nextMasks } as never,
					},
				],
			});
			return { pointCount: points.length, closed };
		},
	},

	"masks.freeform_delete_points": {
		description:
			"Delete specific points from a freeform mask by point id. The mask's closed state is corrected automatically.",
		args: {
			trackId: "string",
			elementId: "string",
			maskId: "string",
			pointIds: "string[]",
		},
		run: ({ editor, args }) => {
			const pointIds = args.pointIds;
			if (!Array.isArray(pointIds) || pointIds.length === 0) {
				throw new Error("Missing or invalid argument: pointIds");
			}
			editor.timeline.deleteFreeformPathMaskPoints({
				trackId: requireString(args.trackId, "trackId"),
				elementId: requireString(args.elementId, "elementId"),
				maskId: requireString(args.maskId, "maskId"),
				pointIds: pointIds.map((pointId) =>
					requireString(pointId, "pointIds[]"),
				),
			});
			return { deleted: pointIds.length };
		},
	},

	"attention.spotlight": {
		description:
			"Magnify a detail for attention: duplicates the element onto a new top track, scales it by `zoom`, and clips it with a mask around the focus point so only the enlarged detail shows through while the rest of the frame keeps its original size. The element must be visible at the playhead (seek onto it first). Returns the duplicated element ref — edit or delete that element to change or remove the spotlight.",
		args: {
			trackId: "string",
			elementId: "string",
			centerX: "number 0~1? (focus point as a canvas fraction, default 0.5)",
			centerY: "number 0~1? (default 0.5)",
			zoom: "number 1.1~5? (default 1.8)",
			size: "number 0.05~1? (spotlight region size, fraction of the canvas short side, default 0.35)",
			shape: "'ellipse' | 'rectangle'? (default ellipse)",
			feather: "number 0~200? (mask feather in canvas px, default 0)",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const centerX = clampNumberArg({
				value: args.centerX,
				fallback: 0.5,
				min: 0,
				max: 1,
			});
			const centerY = clampNumberArg({
				value: args.centerY,
				fallback: 0.5,
				min: 0,
				max: 1,
			});
			const zoom = clampNumberArg({
				value: args.zoom,
				fallback: 1.8,
				min: 1.1,
				max: 5,
			});
			const size = clampNumberArg({
				value: args.size,
				fallback: 0.35,
				min: 0.05,
				max: 1,
			});
			const shape: MaskType =
				args.shape === "rectangle" ? "rectangle" : "ellipse";
			const feather = clampNumberArg({
				value: args.feather,
				fallback: 0,
				min: 0,
				max: 200,
			});

			const { canvasSize, bounds } = getVisibleElementBounds({
				editor,
				trackId,
				elementId,
			});
			const tracks = editor.scenes.getActiveSceneOrNull()!.tracks;
			const sourceTrack = [tracks.main, ...tracks.overlay].find(track => track.id === trackId);
			const source = sourceTrack?.elements.find(element => element.id === elementId);
			if (!source || !sourceTrack || !isMaskableElement(source)) throw new Error("Spotlight requires a maskable visual element");

			const focusX = centerX * canvasSize.width;
			const focusY = centerY * canvasSize.height;
			// Pin the focus point in place: the enlarged copy's centre must
			// shift by (focus - centre) * (1 - zoom).
			const deltaX = (focusX - bounds.cx) * (1 - zoom);
			const deltaY = (focusY - bounds.cy) * (1 - zoom);

			const baseScaleX = readElementNumberParam({
				element: source,
				key: "transform.scaleX",
				fallback: 1,
			});
			const baseScaleY = readElementNumberParam({
				element: source,
				key: "transform.scaleY",
				fallback: 1,
			});
			const basePositionX = readElementNumberParam({
				element: source,
				key: "transform.positionX",
				fallback: 0,
			});
			const basePositionY = readElementNumberParam({
				element: source,
				key: "transform.positionY",
				fallback: 0,
			});

			const halfExtent =
				(size * Math.min(canvasSize.width, canvasSize.height)) / 2;
			const maskParams = canvasRectToMaskParams({
				rect: {
					left: (focusX - halfExtent) / canvasSize.width,
					top: (focusY - halfExtent) / canvasSize.height,
					right: (focusX + halfExtent) / canvasSize.width,
					bottom: (focusY + halfExtent) / canvasSize.height,
				},
				bounds: {
					cx: bounds.cx + deltaX,
					cy: bounds.cy + deltaY,
					width: bounds.width * zoom,
					height: bounds.height * zoom,
					rotation: bounds.rotation,
				},
				canvasSize,
			});

			const newMask = buildDefaultMaskInstance({ maskType: shape });
			const nextMask = {
				...newMask,
				params: {
					...newMask.params,
					...maskParams,
					...(feather > 0 ? { feather } : {}),
				},
			} as Mask;
			const addTrack = new AddTrackCommand({ type: sourceTrack.type, index: 0 });
			const insert = new InsertElementCommand({
				element: {
					...source,
					name: `${source.name} (spotlight)`,
					animations: cloneAnimations({ animations: source.animations, shouldRegenerateKeyframeIds: true }),
					params: {
						...source.params,
						"transform.scaleX": baseScaleX * zoom,
						"transform.scaleY": baseScaleY * zoom,
						"transform.positionX": basePositionX + deltaX,
						"transform.positionY": basePositionY + deltaY,
						"transition.type": "none",
						muted: true,
					},
					masks: [nextMask],
				},
				placement: { mode: "explicit", trackId: addTrack.getTrackId() },
			});
			editor.command.execute({ command: new BatchCommand([addTrack, insert]) });
			if (!insert.getTrackId()) throw new Error("Failed to insert the spotlight");

			return {
				spotlight: { trackId: insert.getTrackId(), elementId: insert.getElementId() },
				zoom,
				focus: { centerX, centerY },
				region: { size, shape },
			};
		},
	},

	"layout.apply": {
		description:
			"Arrange visual elements into a layout preset: picture-in-picture corners (pip-tl/tr/bl/br), split screen (split-h/split-v) or grids (grid-2x2/grid-3x3). Each element is scaled to cover its slot and clipped with a rectangle mask so it cannot spill into neighbouring slots. Elements must be visible at the playhead (seek onto them first); the element count must match the preset. Returns the slot assigned to each element.",
		args: {
			preset:
				"'pip-tl'|'pip-tr'|'pip-bl'|'pip-br'|'split-h'|'split-v'|'grid-2x2'|'grid-3x3'",
			elements: '[{ trackId, elementId }] | "$selection"',
			padding: "number 0~0.2? (gap fraction inside each slot, default 0.02)",
			pipScale:
				"number 0.15~0.6? (pip slot size as a fraction of the canvas, default 0.35)",
			pipMargin: "number 0~0.3? (pip distance from the canvas edge, default 0.05)",
		},
		run: ({ editor, args }) => {
			const preset = requireString(args.preset, "preset");
			const padding = clampNumberArg({
				value: args.padding,
				fallback: 0.02,
				min: 0,
				max: 0.2,
			});
			const pipScale = clampNumberArg({
				value: args.pipScale,
				fallback: 0.35,
				min: 0.15,
				max: 0.6,
			});
			const pipMargin = clampNumberArg({
				value: args.pipMargin,
				fallback: 0.05,
				min: 0,
				max: 0.3,
			});
			const refs = resolveElementRefs(editor, args.elements);

			const slots = buildLayoutSlots({
				preset,
				padding,
				pipScale,
				pipMargin,
			});
			if (!slots) {
				throw new Error(`Unknown layout preset: ${preset}`);
			}
			if (refs.length !== slots.length) {
				throw new Error(
					`Preset "${preset}" needs exactly ${slots.length} element(s), got ${refs.length}`,
				);
			}

			const updates = refs.map((ref, index) => {
				const { canvasSize, bounds } = getVisibleElementBounds({
					editor,
					trackId: ref.trackId,
					elementId: ref.elementId,
				});
				const slot = slots[index];
				const slotWidth = (slot.right - slot.left) * canvasSize.width;
				const slotHeight = (slot.bottom - slot.top) * canvasSize.height;
				const slotCenterX =
					((slot.left + slot.right) / 2) * canvasSize.width;
				const slotCenterY =
					((slot.top + slot.bottom) / 2) * canvasSize.height;

				// Cover the slot (crop the overflow with the mask below).
				const cover = Math.max(
					slotWidth / bounds.width,
					slotHeight / bounds.height,
				);
				const element = findElement(editor, ref.trackId, ref.elementId);
				const baseScaleX = readElementNumberParam({
					element,
					key: "transform.scaleX",
					fallback: 1,
				});
				const baseScaleY = readElementNumberParam({
					element,
					key: "transform.scaleY",
					fallback: 1,
				});
				const basePositionX = readElementNumberParam({
					element,
					key: "transform.positionX",
					fallback: 0,
				});
				const basePositionY = readElementNumberParam({
					element,
					key: "transform.positionY",
					fallback: 0,
				});

				const maskParams = canvasRectToMaskParams({
					rect: slot,
					bounds: {
						cx: slotCenterX,
						cy: slotCenterY,
						width: bounds.width * cover,
						height: bounds.height * cover,
						rotation: bounds.rotation,
					},
					canvasSize,
				});

				const existingMasks = (element.masks as Mask[] | undefined) ?? [];
				const existingRect = existingMasks.find(
					(mask) => mask.type === "rectangle",
				);
				// Reuse an existing rectangle mask so re-applying a layout does
				// not stack clips on top of each other.
				const nextMasks = existingRect
					? existingMasks.map((mask) =>
							mask.id === existingRect.id
								? {
										...mask,
										params: { ...mask.params, ...maskParams },
									}
								: mask,
						)
					: [
							...existingMasks,
							(() => {
								const newMask = buildDefaultMaskInstance({
									maskType: "rectangle",
								});
								return {
									...newMask,
									params: { ...newMask.params, ...maskParams },
								} as Mask;
							})(),
						];

				return {
					trackId: ref.trackId,
					elementId: ref.elementId,
					patch: {
						params: {
							"transform.scaleX": baseScaleX * cover,
							"transform.scaleY": baseScaleY * cover,
							"transform.positionX": basePositionX + (slotCenterX - bounds.cx),
							"transform.positionY": basePositionY + (slotCenterY - bounds.cy),
						},
						masks: nextMasks,
					} as never,
				};
			});

			editor.timeline.updateElements({ updates });

			return {
				preset,
				assigned: refs.map((ref, index) => ({
					element: ref,
					slot: slots[index],
				})),
			};
		},
	},

	"audio.duck": {
		description:
			"Duck an audio element (typically background music) under spoken segments: writes volume keyframes that drop by `amountDb` inside each range and return to the original level outside, with `fade` seconds of attack/release. Ranges are timeline seconds — derive them from the narration element's span or from subtitles.transcribe output.",
		args: {
			trackId: "string",
			elementId: "string",
			ranges: "[{ start, end }] (seconds, timeline time)",
			amountDb: "number 3~40? (how much to duck, default 12)",
			fade: "number 0.05~2? (attack/release seconds, default 0.3)",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const rawRanges = args.ranges;
			if (!Array.isArray(rawRanges) || rawRanges.length === 0) {
				throw new Error("Missing or invalid argument: ranges");
			}
			const amountDb = clampNumberArg({
				value: args.amountDb,
				fallback: 12,
				min: 3,
				max: 40,
			});
			const fade = clampNumberArg({
				value: args.fade,
				fallback: 0.3,
				min: 0.05,
				max: 2,
			});

			const element = findElement(editor, trackId, elementId);
			const baseVolume = readElementNumberParam({
				element,
				key: "volume",
				fallback: 0,
			});
			const duckedVolume = Math.max(VOLUME_DB_MIN, baseVolume - amountDb);

			const keyframes: Array<{
				trackId: string;
				elementId: string;
				propertyPath: "volume";
				time: MediaTime;
				value: number;
				interpolation: AnimationInterpolation;
			}> = [];
			for (const raw of rawRanges) {
				const range = raw as { start?: unknown; end?: unknown };
				const start = requireNumber(range?.start, "ranges[].start");
				const end = requireNumber(range?.end, "ranges[].end");
				if (end <= start) {
					throw new Error("Each range must satisfy end > start");
				}
				keyframes.push(
					{
						trackId,
						elementId,
						propertyPath: "volume",
						time: toTicks(Math.max(0, start - fade)),
						value: baseVolume,
						interpolation: "linear",
					},
					{
						trackId,
						elementId,
						propertyPath: "volume",
						time: toTicks(start),
						value: duckedVolume,
						interpolation: "linear",
					},
					{
						trackId,
						elementId,
						propertyPath: "volume",
						time: toTicks(end),
						value: duckedVolume,
						interpolation: "linear",
					},
					{
						trackId,
						elementId,
						propertyPath: "volume",
						time: toTicks(end + fade),
						value: baseVolume,
						interpolation: "linear",
					},
				);
			}

			editor.timeline.upsertKeyframes({ keyframes });
			return {
				keyframes: keyframes.length,
				baseVolumeDb: baseVolume,
				duckedVolumeDb: duckedVolume,
			};
		},
	},

	"timeline.reorder_track": {
		description:
			"Move a track one step up or down within its own section: overlay tracks reorder among overlay tracks (above the main track), audio tracks among audio tracks (below it). The main track cannot be reordered, and a track already at the edge of its section cannot move further in that direction.",
		args: { trackId: "string", direction: "'up' | 'down'" },
		run: ({ editor, args }) => {
			const direction = requireString(args.direction, "direction");
			if (direction !== "up" && direction !== "down") {
				throw new Error("direction must be 'up' or 'down'");
			}
			const trackId = requireString(args.trackId, "trackId");
			const before = editor.scenes.getActiveScene().tracks;
			editor.timeline.moveTrack({ trackId, direction });
			if (editor.scenes.getActiveScene().tracks === before) {
				throw new Error(
					`Track ${trackId} did not move ${direction}: the main track cannot be reordered, the track id does not exist, or the track is already at the edge of its section.`,
				);
			}
			return { reordered: true, direction };
		},
	},

	"timeline.toggle_source_audio_separation": {
		description:
			"Separate a video element's source audio onto its own audio track (the video then plays silent), or merge it back into the video when it is already separated. Only video elements whose media asset has audio can be toggled.",
		args: { trackId: "string", elementId: "string" },
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const element = findElement(editor, trackId, elementId) as unknown as TimelineElement;
			const mediaId = (element as { mediaId?: unknown }).mediaId;
			const mediaAsset =
				typeof mediaId === "string"
					? (editor.media.getAssets().find((asset) => asset.id === mediaId) ?? null)
					: null;
			if (!canToggleSourceAudio(element, mediaAsset)) {
				throw new Error(
					`Element ${elementId} cannot toggle source audio: it must be a video element whose media asset has an audio track.`,
				);
			}
			const wasSeparated = isSourceAudioSeparated({ element });
			editor.timeline.toggleSourceAudioSeparation({ trackId, elementId });
			// 命令层可能静默失败（元素时长为 0、音频轨放置失败）；状态没变就不能报成功。
			const updated = findElement(editor, trackId, elementId) as unknown as TimelineElement;
			const nowSeparated =
				updated.type === "video"
					? isSourceAudioSeparated({ element: updated })
					: wasSeparated;
			if (nowSeparated === wasSeparated) {
				throw new Error(
					`Source audio state did not change for ${elementId}: the command failed silently (zero-length element or no free audio track placement).`,
				);
			}
			return { separated: !wasSeparated };
		},
	},

	"clipboard.copy": {
		description:
			"Copy the current selection into the editor clipboard: keyframes when keyframes are selected, otherwise elements. Select first with selection.set, then place the copy with clipboard.paste.",
		run: ({ editor }) => {
			const copied = editor.clipboard.copy();
			if (!copied) {
				throw new Error(
					"Nothing to copy: select elements or keyframes first (selection.set).",
				);
			}
			return { copied: true, type: editor.clipboard.getEntry()?.type };
		},
	},

	"clipboard.paste": {
		description:
			"Paste the editor clipboard (from clipboard.copy) at a time (default: playhead), optionally onto a specific track. Pasted elements keep their relative spacing; pasted keyframes keep their offsets and curves.",
		args: {
			time: "seconds? (default: playhead)",
			trackId: "string? (target track for pasted elements)",
		},
		run: ({ editor, args }) => {
			if (!editor.clipboard.hasEntry()) {
				throw new Error("The editor clipboard is empty: call clipboard.copy first.");
			}
			const pasted = editor.clipboard.paste({
				...(typeof args.time === "number" ? { time: toTicks(args.time) } : {}),
				...(typeof args.trackId === "string"
					? { targetTrackId: args.trackId }
					: {}),
			});
			if (!pasted) {
				throw new Error(
					"Nothing was pasted: the clipboard entry could not be placed at that time/track.",
				);
			}
			return { pasted: true, selection: buildSelectionState(editor) };
		},
	},

	"masks.freeform_insert_point": {
		description:
			"Insert one anchor point onto a freeform mask's segment without rewriting the whole path. The point lands at the closest position on that segment to canvasPoint and the path is recentered automatically. Requires the element to be visible at the playhead (same as masks.set_canvas_rect).",
		args: {
			trackId: "string",
			elementId: "string",
			maskId: "string",
			segmentIndex:
				"number (0-based segment between point i and point i+1; closed paths have one segment per point)",
			canvasPoint: "{ x, y } canvas pixels",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const maskId = requireString(args.maskId, "maskId");
			const segmentIndex = requireNumber(args.segmentIndex, "segmentIndex");
			const rawPoint = args.canvasPoint as { x?: unknown; y?: unknown } | undefined;
			if (typeof rawPoint?.x !== "number" || typeof rawPoint?.y !== "number") {
				throw new Error("canvasPoint needs numeric x and y (canvas pixels)");
			}
			const target = getElementMasks(editor, trackId, elementId).find(
				(mask) => mask.id === maskId,
			);
			if (!target) {
				throw new Error(`Mask not found: ${maskId}`);
			}
			if (target.type !== "freeform") {
				throw new Error(`Mask ${maskId} is not a freeform mask`);
			}
			const segmentCount = getFreeformSegmentCount({
				points: target.params.path,
				closed: target.params.closed,
			});
			if (
				!Number.isInteger(segmentIndex) ||
				segmentIndex < 0 ||
				segmentIndex >= segmentCount
			) {
				throw new Error(
					`segmentIndex ${segmentIndex} is out of range: the mask has ${segmentCount} segment(s), indexed from 0.`,
				);
			}
			const before = target.params.path.length;
			const { bounds } = getVisibleElementBounds({ editor, trackId, elementId });
			editor.timeline.insertFreeformPathMaskPoint({
				trackId,
				elementId,
				maskId,
				segmentIndex,
				canvasPoint: { x: rawPoint.x, y: rawPoint.y },
				bounds,
			});
			const updated = getElementMasks(editor, trackId, elementId).find(
				(mask) => mask.id === maskId,
			);
			if (
				!updated ||
				updated.type !== "freeform" ||
				updated.params.path.length === before
			) {
				throw new Error(
					`No point was inserted on segment ${segmentIndex} of mask ${maskId}.`,
				);
			}
			return {
				inserted: true,
				segmentIndex,
				pointCount: updated.params.path.length,
			};
		},
	},

	"fonts.list": {
		description:
			"List font families usable for text params.fontFamily: system fonts plus the bundled font atlas (~1900 families). Pass query to filter (case-insensitive substring) — unfiltered results are capped.",
		args: {
			query: "string? (case-insensitive substring filter on the family name)",
			limit: "number? (default 200)",
		},
		run: async ({ args }) => {
			const atlas = (await loadFontAtlas()) ?? getCachedFontAtlas();
			const names = [
				...new Set([
					...(atlas ? Object.keys(atlas.fonts) : []),
					...SYSTEM_FONTS,
				]),
			].sort();
			const query =
				typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
			const matched = query
				? names.filter((name) => name.toLowerCase().includes(query))
				: names;
			const limit =
				typeof args.limit === "number" && args.limit > 0
					? Math.floor(args.limit)
					: 200;
			return {
				fonts: matched.slice(0, limit),
				total: matched.length,
				...(matched.length > limit ? { truncated: true } : {}),
				...(atlas
					? {}
					: { warning: "Font atlas unavailable; only system fonts are listed." }),
			};
		},
	},

	"transitions.list_builtin": {
		description:
			"List the built-in transitions between two adjacent elements on the same track. Apply with transitions.apply_builtin; for custom A/B visuals use transitions.apply_template or code_render.apply.",
		run: () => ({
			transitions: BUILTIN_TRANSITION_TYPES.map((type) => ({
				type,
				defaultDuration: 0.5,
				minDuration: 0.1,
				maxDuration: 5,
			})),
		}),
	},

	"transitions.apply_builtin": {
		description:
			"Apply a built-in transition to an outgoing video/image element and its adjacent successor on the same track. Set semantics: re-applying the same type changes nothing; pass type 'none' to remove the transition. The transition plays over the last `duration` seconds of the outgoing element, so the two elements must be adjacent.",
		args: {
			trackId: "string",
			elementId: "string (outgoing video/image)",
			type: "'fade' | 'black' | 'zoom' | 'slide-left' | 'slide-right' | 'none'",
			duration: "seconds? (default 0.5, 0.1~5)",
		},
		run: ({ editor, args }) => {
			const trackId = requireString(args.trackId, "trackId");
			const elementId = requireString(args.elementId, "elementId");
			const type = requireString(args.type, "type");
			if (
				type !== "none" &&
				!BUILTIN_TRANSITION_TYPES.includes(type as BuiltinTransitionType)
			) {
				throw new Error(
					`Unknown built-in transition: ${type} (expected ${BUILTIN_TRANSITION_TYPES.join(" | ")} | none)`,
				);
			}
			const element = findElement(editor, trackId, elementId);
			if (element.type !== "video" && element.type !== "image") {
				throw new Error(
					`Element ${elementId} is not a video/image element; built-in transitions only apply to those.`,
				);
			}
			const params: ParamValues = { "transition.type": type };
			if (args.duration !== undefined) {
				const duration = requireNumber(args.duration, "duration");
				if (duration < 0.1 || duration > 5) {
					throw new Error("duration must be between 0.1 and 5 seconds");
				}
				params["transition.duration"] = duration;
			}
			editor.timeline.updateElements({
				updates: [{ trackId, elementId, patch: { params } }],
			});
			return {
				applied: true,
				type,
				...(args.duration !== undefined
					? { duration: params["transition.duration"] }
					: {}),
			};
		},
	},

	"media.download": {
		description:
			"Download an imported media asset's file in the user's browser (fx assets download as a reusable .ocfx package). The file lands in the browser's downloads — the agent cannot read it back.",
		args: { assetId: "string (from media.list)" },
		run: ({ editor, args }) => {
			const assetId = requireString(args.assetId, "assetId");
			const asset = editor.media
				.getAssets()
				.find((candidate) => candidate.id === assetId);
			if (!asset) {
				throw new Error(`Media asset not found: ${assetId} (use media.list)`);
			}
			const filename =
				asset.type === "fx"
					? withFxExtension({ name: asset.name })
					: asset.name;
			downloadBlob({ blob: asset.file, filename });
			return { filename, size: asset.file.size, mimeType: asset.file.type };
		},
	},
};
