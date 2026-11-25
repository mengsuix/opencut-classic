import { getSourceTimeAtClipTime, hasTimeRemap } from "@/retime/resolve";
import type { ImageElement, VideoElement } from "@/timeline/types";
import { getCustomTransitionWindow } from "@/timeline/transition";
import { TICKS_PER_SECOND } from "@/wasm";

export function isSameSourceCut({
	outgoing,
	incoming,
}: {
	outgoing: VideoElement;
	incoming: VideoElement;
}): boolean {
	if (outgoing.mediaId !== incoming.mediaId) return false;
	const outgoingSourceEnd =
		outgoing.trimStart +
		getSourceTimeAtClipTime({
			clipTime: outgoing.duration,
			retime: outgoing.retime,
			animations: outgoing.animations,
		});
	return (
		Math.abs(incoming.trimStart - outgoingSourceEnd) < TICKS_PER_SECOND / 30
	);
}

export function resolveCodeTransitionLayout({
	outgoing,
	incoming,
	duration,
	layout = "auto",
	inputPlayback = "timeline",
	frameDuration = TICKS_PER_SECOND / 30,
}: {
	outgoing: VideoElement | ImageElement;
	incoming: VideoElement | ImageElement;
	duration: number;
	layout?: string;
	inputPlayback?: string;
	frameDuration?: number;
}) {
	if (inputPlayback !== "timeline" && inputPlayback !== "motion") {
		throw new Error("inputPlayback must be 'timeline' or 'motion'");
	}
	if (!["auto", "cut", "center", "split-center"].includes(layout)) {
		throw new Error("layout must be 'auto', 'cut', 'center' or 'split-center'");
	}
	const sameSourceCut =
		outgoing.type === "video" &&
		incoming.type === "video" &&
		isSameSourceCut({ outgoing, incoming });
	const resolvedLayout =
		layout === "auto"
			? inputPlayback === "motion" || sameSourceCut
				? "center"
				: "cut"
			: layout === "center" || layout === "split-center"
				? "center"
				: "cut";
	const window = getCustomTransitionWindow({
		outgoingStartTime: outgoing.startTime,
		outgoingDuration: outgoing.duration,
		duration: duration * TICKS_PER_SECOND,
		layout: resolvedLayout,
	});
	if (inputPlayback === "motion") {
		const cutTime = outgoing.startTime + outgoing.duration;
		if (resolvedLayout !== "center" || incoming.startTime !== cutTime) {
			throw new Error("motion requires a centered window straddling an exact cut");
		}
		if (outgoing.type !== "video" || incoming.type !== "video") {
			throw new Error("motion only supports video inputs");
		}
		for (const element of [outgoing, incoming]) {
			if (element.freeze || hasTimeRemap({ animations: element.animations })) {
				throw new Error("motion does not support freeze or keyframed time remapping");
			}
			const startTime = Math.max(window.startTime, element.startTime);
			const endTime = Math.min(window.endTime, element.startTime + element.duration);
			if (endTime - startTime < frameDuration || frameDuration <= 0) {
				throw new Error("motion requires at least one project frame on each side of the cut");
			}
			const sourceStart = element.trimStart + getSourceTimeAtClipTime({
				clipTime: startTime - element.startTime,
				retime: element.retime,
			});
			const sourceEnd = element.trimStart + getSourceTimeAtClipTime({
				clipTime: endTime - element.startTime,
				retime: element.retime,
			});
			if (
				element.sourceDuration === undefined ||
				!Number.isFinite(element.sourceDuration) ||
				sourceStart < element.trimStart || sourceEnd <= sourceStart ||
				sourceEnd > element.sourceDuration - element.trimEnd + 1e-6
			) {
				throw new Error("motion requires sufficient source footage within each clip's trims");
			}
		}
	}
	return { layout: resolvedLayout, ...window };
}
