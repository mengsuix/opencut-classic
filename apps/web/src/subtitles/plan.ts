import { countTextChars } from "@/text/entrance";
import type { TextCanvasContext } from "@/text/layout";
import { measureTextLayout, type TextLayoutParams } from "@/text/primitives";

export function planSubtitlePages({
	content,
	startTime,
	duration,
	maxWidth,
	charsPerSecond,
	holdDuration,
	style,
	canvasHeight,
	ctx,
}: {
	content: string;
	startTime: number;
	duration: number;
	maxWidth: number;
	charsPerSecond: number;
	holdDuration: number;
	style: Omit<TextLayoutParams, "content">;
	canvasHeight: number;
	ctx: TextCanvasContext;
}) {
	if (!content.trim() || content.length > 10_000 || /[\r\n]/u.test(content)) {
		throw new Error("content must be non-empty single-line text (at most 10000 characters)");
	}
	if (!Number.isFinite(startTime) || startTime < 0 || !Number.isFinite(startTime + duration)) {
		throw new Error("startTime must be non-negative and the end time must be finite");
	}
	for (const [name, value] of Object.entries({
		duration, maxWidth, charsPerSecond, holdDuration,
		fontSize: style.fontSize, canvasHeight,
	})) {
		if (!Number.isFinite(value) || value <= 0) {
			throw new Error(`${name} must be a positive finite number`);
		}
	}

	const segments = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(content));
	const texts: string[] = [];
	let start = 0;
	while (start < segments.length) {
		const offset = segments[start].index;
		let end = start;
		let boundary = start;
		while (end < segments.length) {
			const nextOffset = segments[end].index + segments[end].segment.length;
			const candidate = content.slice(offset, nextOffset);
			const measured = measureTextLayout({
				text: { ...style, content: candidate }, canvasHeight, ctx,
			});
			if (measured.block.maxWidth > maxWidth) break;
			end++;
			if (candidate.trim() && /[，。！？；：、,.!?;:\s]$/u.test(candidate)) boundary = end;
		}
		if (end === start) {
			return {
				status: "width_conflict" as const,
				maxWidth,
				character: segments[start].segment,
				pages: [],
			};
		}
		if (end < segments.length && boundary > start) end = boundary;
		texts.push(content.slice(offset, segments[end - 1].index + segments[end - 1].segment.length));
		start = end;
	}

	const typingDurations = texts.map((text) => countTextChars({ content: text }) / charsPerSecond);
	const requiredDuration = typingDurations.reduce((total, time) => total + time + holdDuration, 0);
	if (requiredDuration > duration) {
		return {
			status: "time_conflict" as const,
			availableDuration: duration,
			requiredDuration,
			shortfall: requiredDuration - duration,
			pageCount: texts.length,
			pages: [],
		};
	}

	const extraHold = (duration - requiredDuration) / texts.length;
	let cursor = startTime;
	const pages = texts.map((text, index) => {
		const typingDuration = typingDurations[index];
		const pageDuration = index === texts.length - 1
			? startTime + duration - cursor
			: typingDuration + holdDuration + extraHold;
		const page = {
			content: text,
			startTime: cursor,
			duration: pageDuration,
			params: {
				...style,
				"animIn.type": "typewriter",
				"animIn.duration": typingDuration,
				"animOut.type": "none",
				"animLoop.type": "none",
			},
		};
		cursor += pageDuration;
		return page;
	});
	return { status: "ready" as const, requiredDuration, pages };
}
