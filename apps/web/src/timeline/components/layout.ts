import type { TrackType } from "@/timeline";

export const TIMELINE_TRACK_HEIGHTS_PX: Record<TrackType, number> = {
	video: 65,
	text: 25,
	audio: 50,
	graphic: 25,
	effect: 25,
} as const;

export const KEYFRAME_LANE_HEIGHT_PX = 20;
export const KEYFRAME_DIAMOND_SIZE_PX = 14;
export const EXPANDED_GROUP_HEADER_HEIGHT_PX = 18;

export const TIMELINE_TRACK_GAP_PX = 6;
export const TIMELINE_TRACK_LABELS_COLUMN_WIDTH_PX = 116;
export const TIMELINE_RULER_HEIGHT_PX = 22;
export const TIMELINE_SCROLLBAR_SIZE_PX = 12;
/**
 * Space above the first track row. Must fit the selection ring, which is drawn
 * as an outer box-shadow (2px white + 1px dark edge) and therefore overflows
 * the row by 3px — with less room the scroll area clips the ring's top edge on
 * the first track.
 */
export const TIMELINE_CONTENT_TOP_PADDING_PX = 4;
