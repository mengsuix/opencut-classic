import { create } from "zustand";

/** Transient visual-marking gestures. Committed C/T marks live in ai-chat-store. */
export interface TimeRangeInput {
	startTime: number;
	endTime: number;
}

interface UserMarksState {
	/** In-progress drag range while marking; shown as a draft band. */
	draftTimeRange: TimeRangeInput | null;
	/**
	 * Single marking mode toggled by the timeline toolbar button: dragging on
	 * the timeline marks a time range, dragging on the preview canvas marks a
	 * canvas region.
	 */
	isMarking: boolean;
	setDraftTimeRange: (range: TimeRangeInput | null) => void;
	setMarking: (active: boolean) => void;
}

export const useUserMarksStore = create<UserMarksState>()((set) => ({
	draftTimeRange: null,
	isMarking: false,
	setDraftTimeRange: (range) => set({ draftTimeRange: range }),
	// Turning the mode off (toolbar toggle, Escape, drag finished) also drops
	// any in-progress draft so a cancelled gesture never lingers on screen.
	setMarking: (active) =>
		set(active
			? { isMarking: true }
			: { isMarking: false, draftTimeRange: null }),
}));
