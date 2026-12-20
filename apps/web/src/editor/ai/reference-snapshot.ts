import type { EditorCore } from "@/core";
import type { TimelineElement, TimelineTrack } from "@/timeline/types";
import { mediaTimeToSeconds } from "@/wasm";

export function findTimelineTrack({
	editor,
	trackId,
}: {
	editor: EditorCore;
	trackId: string;
}): { track: TimelineTrack; row: number } | null {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) return null;
	const allTracks: TimelineTrack[] = [
		...tracks.overlay,
		tracks.main,
		...tracks.audio,
	];
	const row = allTracks.findIndex((item) => item.id === trackId);
	return row >= 0 ? { track: allTracks[row], row } : null;
}

export function findTimelineElement({
	editor,
	trackId,
	elementId,
}: {
	editor: EditorCore;
	trackId: string;
	elementId: string;
}): { trackType: TimelineTrack["type"]; element: TimelineElement } | null {
	const found = findTimelineTrack({ editor, trackId });
	const element = found?.track.elements.find((item) => item.id === elementId);
	return found && element ? { trackType: found.track.type, element } : null;
}

export function describeSelectedElements(editor: EditorCore) {
	return editor.selection.getSelectedElements().map((ref) => {
		const found = findTimelineElement({
			editor,
			trackId: ref.trackId,
			elementId: ref.elementId,
		});
		if (!found) {
			return { ...ref, error: "element not found" };
		}
		const { element } = found;
		const content = element.params.content;
		const effects = "effects" in element ? element.effects : null;
		const masks = "masks" in element ? element.masks : null;
		return {
			trackId: ref.trackId,
			elementId: ref.elementId,
			trackType: found.trackType,
			type: element.type,
			name: element.name,
			startTime: mediaTimeToSeconds({ time: element.startTime }),
			duration: mediaTimeToSeconds({ time: element.duration }),
			...(typeof content === "string" ? { text: content } : {}),
			...("mediaId" in element && typeof element.mediaId === "string"
				? { mediaId: element.mediaId }
				: {}),
			...("muted" in element && typeof element.muted === "boolean"
				? { muted: element.muted }
				: {}),
			...("hidden" in element && typeof element.hidden === "boolean"
				? { hidden: element.hidden }
				: {}),
			effectCount: Array.isArray(effects) ? effects.length : 0,
			maskCount: Array.isArray(masks) ? masks.length : 0,
		};
	});
}
