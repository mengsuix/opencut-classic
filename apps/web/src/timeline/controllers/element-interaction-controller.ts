import type { MouseEvent as ReactMouseEvent } from "react";
import {
	buildMoveGroup,
	resolveGroupMove,
	snapGroupEdges,
	type GroupMoveResult,
	type MoveGroup,
} from "@/timeline/group-move";
import { BASE_TIMELINE_PIXELS_PER_SECOND } from "@/timeline/scale";
import {
	maxMediaTime,
	type MediaTime,
	mediaTime,
	roundFrameTime,
	subMediaTime,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
} from "@/wasm";
import { TIMELINE_DRAG_THRESHOLD_PX } from "@/timeline/components/interaction";
import type { FrameRate } from "opencut-wasm";
import { computeDropTarget } from "@/timeline/components/drop-target";
import { getMouseTimeFromClientX } from "@/timeline/drag-utils";
import { generateUUID } from "@/utils/id";
import {
	planFollowerPush,
	planFollowerPushLeft,
	planRippleInsert,
} from "@/ripple";
import {
	getTimelineSnapThresholdInTicks,
	type SnapPoint,
} from "@/timeline/snapping";
import { toast } from "sonner";
import { t as i18nT } from "@/i18n";
import { BatchCommand } from "@/commands";
import type { Command } from "@/commands/base-command";
import {
	AddClipEffectCommand,
	DeleteElementsCommand,
	MoveElementCommand,
	RippleShiftElementsCommand,
	SplitElementsCommand,
} from "@/commands/timeline";
import type {
	DropTarget,
	ElementRef,
	ElementDragView,
	SceneTracks,
	TimelineElement,
	TimelineTrack,
} from "@/timeline";

const MOUSE_BUTTON_RIGHT = 2;

// --- Config ---

export interface ViewportAdapter {
	getZoomLevel: () => number;
	getTracksScrollEl: () => HTMLDivElement | null;
	getTracksContainerEl: () => HTMLDivElement | null;
	getHeaderEl: () => HTMLElement | null;
	getTrackLayout: () => { offsets: readonly number[]; totalHeight: number };
}

export interface InputAdapter {
	isShiftHeld: () => boolean;
}

export interface SceneReader {
	getTracks: () => SceneTracks;
	getActiveFps: () => FrameRate | null;
}

export interface ElementSelectionApi {
	getSelected: () => readonly ElementRef[];
	isSelected: (ref: ElementRef) => boolean;
	select: (ref: ElementRef) => void;
	handleClick: (args: ElementRef & { isMultiKey: boolean }) => void;
	clearKeyframeSelection: () => void;
}

export interface PlaybackReader {
	getCurrentTime: () => MediaTime;
}

export interface TimelineOps {
	moveElements: (args: Pick<GroupMoveResult, "moves" | "createTracks">) => void;
}

export interface SnapConfig {
	isEnabled: () => boolean;
	onChange?: (snapPoint: SnapPoint | null) => void;
}

export interface RippleConfig {
	isEnabled: () => boolean;
}

export interface CommandExecutor {
	execute: (command: Command) => void;
}

export interface ElementInteractionDeps {
	viewport: ViewportAdapter;
	input: InputAdapter;
	scene: SceneReader;
	selection: ElementSelectionApi;
	playback: PlaybackReader;
	timeline: TimelineOps;
	snap: SnapConfig;
	ripple: RippleConfig;
	command: CommandExecutor;
}

export interface ElementInteractionDepsRef {
	readonly current: ElementInteractionDeps;
}

// --- Session ---

type Point = { readonly x: number; readonly y: number };

interface MousedownSnapshot {
	readonly origin: Point;
	readonly elementId: string;
	readonly trackId: string;
	readonly startElementTime: MediaTime;
	readonly clickOffsetTime: MediaTime;
	readonly selectedElements: readonly ElementRef[];
}

interface DragProgress {
	moveGroup: MoveGroup;
	// Pre-minted per member so the identity of any "new track" created by
	// this drag stays stable across mousemove-driven drop-target recomputes.
	// `resolveGroupMoveForDrop` runs every mousemove and emits a
	// `createTracks[]` carrying these IDs; downstream consumers (snap
	// indicator, drop-line, commit path) see the same entity every frame
	// instead of a churning UUID.
	reservedNewTrackIds: readonly string[];
	currentTime: MediaTime;
	currentMouseX: number;
	currentMouseY: number;
	groupMoveResult: GroupMoveResult | null;
	dropTarget: DropTarget | null;
	// Ripple push preview: elementId → time delta the element would shift by
	// if the drop committed right now. Empty when no push applies.
	previewTimeOffsets: Map<string, MediaTime>;
}

type Session =
	| { kind: "idle" }
	| { kind: "pending"; mousedown: MousedownSnapshot }
	| { kind: "dragging"; mousedown: MousedownSnapshot; drag: DragProgress };

const IDLE_VIEW: ElementDragView = { kind: "idle" };

/**
 * The drag view as seen by a subtree containing `elementIds`. The live view
 * changes on every pointer move; only dragged members and ripple-pushed
 * followers render differently mid-drag, so every other track/element gets the
 * stable idle view and its memoized render is skipped.
 */
export function scopeDragView({
	dragView,
	elementIds,
}: {
	dragView: ElementDragView;
	elementIds: Iterable<string>;
}): ElementDragView {
	if (dragView.kind !== "dragging") return dragView;
	for (const id of elementIds) {
		if (
			dragView.memberTimeOffsets.has(id) ||
			dragView.previewTimeOffsets.has(id)
		) {
			return dragView;
		}
	}
	return IDLE_VIEW;
}

// --- Pure helpers ---

function pixelToClickOffsetTime({
	clientX,
	elementRect,
	zoomLevel,
}: {
	clientX: number;
	elementRect: DOMRect;
	zoomLevel: number;
}): MediaTime {
	const clickOffsetX = clientX - elementRect.left;
	const seconds = clickOffsetX / (BASE_TIMELINE_PIXELS_PER_SECOND * zoomLevel);
	return mediaTime({ ticks: Math.round(seconds * TICKS_PER_SECOND) });
}

function verticalDirection({
	startMouseY,
	currentMouseY,
}: {
	startMouseY: number;
	currentMouseY: number;
}): "up" | "down" | null {
	if (currentMouseY < startMouseY) return "up";
	if (currentMouseY > startMouseY) return "down";
	return null;
}

function orderedTracks(sceneTracks: SceneTracks): TimelineTrack[] {
	return [...sceneTracks.overlay, sceneTracks.main, ...sceneTracks.audio];
}

function movedPastDragThreshold({
	current,
	origin,
}: {
	current: Point;
	origin: Point;
}): boolean {
	return (
		Math.abs(current.x - origin.x) > TIMELINE_DRAG_THRESHOLD_PX ||
		Math.abs(current.y - origin.y) > TIMELINE_DRAG_THRESHOLD_PX
	);
}

function frameSnappedMouseTime({
	clientX,
	scrollContainer,
	zoomLevel,
	clickOffsetTime,
	fps,
}: {
	clientX: number;
	scrollContainer: HTMLDivElement;
	zoomLevel: number;
	clickOffsetTime: MediaTime;
	fps: FrameRate;
}): MediaTime {
	const mouseTime = getMouseTimeFromClientX({
		clientX,
		containerRect: scrollContainer.getBoundingClientRect(),
		zoomLevel,
		scrollLeft: scrollContainer.scrollLeft,
	});
	const adjusted = maxMediaTime({
		a: ZERO_MEDIA_TIME,
		b: subMediaTime({ a: mouseTime, b: clickOffsetTime }),
	});
	return roundFrameTime({ time: adjusted, fps });
}

function resolveDropTarget({
	clientX,
	clientY,
	elementId,
	trackId,
	tracks,
	viewport,
	zoomLevel,
	snappedTime,
	verticalDragDirection,
	rippleInsertEnabled,
	allowOverlapClamp,
}: {
	clientX: number;
	clientY: number;
	elementId: string;
	trackId: string;
	tracks: SceneTracks;
	viewport: ViewportAdapter;
	zoomLevel: number;
	snappedTime: MediaTime;
	verticalDragDirection: "up" | "down" | null;
	rippleInsertEnabled: boolean;
	allowOverlapClamp: boolean;
}): DropTarget | null {
	const containerRect = viewport
		.getTracksContainerEl()
		?.getBoundingClientRect();
	const scrollContainer = viewport.getTracksScrollEl();
	if (!containerRect || !scrollContainer) return null;

	const sourceTrack = orderedTracks(tracks).find(({ id }) => id === trackId);
	const movingElement = sourceTrack?.elements.find(
		({ id }) => id === elementId,
	);
	if (!movingElement) return null;

	const scrollRect = scrollContainer.getBoundingClientRect();
	const headerHeight =
		viewport.getHeaderEl()?.getBoundingClientRect().height ?? 0;

	return computeDropTarget({
		elementType: movingElement.type,
		mouseX: clientX - scrollRect.left + scrollContainer.scrollLeft,
		mouseY: clientY - scrollRect.top + scrollContainer.scrollTop - headerHeight,
		tracks,
		playheadTime: snappedTime,
		isExternalDrop: false,
		elementDuration: movingElement.duration,
		pixelsPerSecond: BASE_TIMELINE_PIXELS_PER_SECOND,
		zoomLevel,
		startTimeOverride: snappedTime,
		excludeElementId: movingElement.id,
		verticalDragDirection,
		rippleInsertEnabled,
		allowOverlapClamp,
		trackLayout: viewport.getTrackLayout(),
	});
}

// Mirrors commitSameTrackRippleMove: which neighbors would shift, and by how
// much, if the same-track ripple drop committed right now.
function sameTrackRipplePreviewOffsets({
	track,
	anchorElementId,
	anchorNewStartTime,
	anchorOriginalStartTime,
	anchorDuration,
}: {
	track: TimelineTrack;
	anchorElementId: string;
	anchorNewStartTime: MediaTime;
	anchorOriginalStartTime: MediaTime;
	anchorDuration: MediaTime;
}): Map<string, MediaTime> {
	const offsets = new Map<string, MediaTime>();
	const pushParams = {
		track,
		anchorElementId,
		anchorNewStartTime,
		anchorOriginalStartTime,
		anchorDuration,
	};

	const rightPlan = planFollowerPush(pushParams);
	if (rightPlan) {
		for (const element of track.elements) {
			if (
				element.id !== anchorElementId &&
				element.startTime >= rightPlan.afterTime
			) {
				offsets.set(element.id, rightPlan.shiftAmount);
			}
		}
		return offsets;
	}

	const leftPlan = planFollowerPushLeft(pushParams);
	if (leftPlan) {
		const negativeShift = subMediaTime({
			a: ZERO_MEDIA_TIME,
			b: leftPlan.shiftAmount,
		});
		for (const element of track.elements) {
			if (
				element.id !== anchorElementId &&
				element.startTime < leftPlan.beforeTime
			) {
				offsets.set(element.id, negativeShift);
			}
		}
	}
	return offsets;
}

// Mirrors commitRippleMove: elements at/after the insert point shift right by
// the inserted duration.
function rippleInsertPreviewOffsets({
	track,
	insertTime,
	shiftAmount,
	excludeElementId,
}: {
	track: TimelineTrack;
	insertTime: MediaTime;
	shiftAmount: MediaTime;
	excludeElementId: string;
}): Map<string, MediaTime> {
	const offsets = new Map<string, MediaTime>();
	for (const element of track.elements) {
		if (element.id !== excludeElementId && element.startTime >= insertTime) {
			offsets.set(element.id, shiftAmount);
		}
	}
	return offsets;
}

function resolveGroupMoveForDrop({
	group,
	tracks,
	anchorStartTime,
	dropTarget,
	reservedNewTrackIds,
}: {
	group: MoveGroup;
	tracks: SceneTracks;
	anchorStartTime: MediaTime;
	dropTarget: DropTarget;
	reservedNewTrackIds: readonly string[];
}): GroupMoveResult | null {
	const newTracksFallback = () =>
		resolveGroupMove({
			group,
			tracks,
			anchorStartTime,
			target: {
				kind: "newTracks",
				anchorInsertIndex: dropTarget.trackIndex,
				newTrackIds: [...reservedNewTrackIds],
			},
		});

	if (dropTarget.isNewTrack) return newTracksFallback();

	const targetTrack = orderedTracks(tracks)[dropTarget.trackIndex];
	if (!targetTrack) return null;

	return (
		resolveGroupMove({
			group,
			tracks,
			anchorStartTime,
			target: { kind: "existingTrack", anchorTargetTrackId: targetTrack.id },
		}) ?? newTracksFallback()
	);
}

// --- Controller ---

export class ElementInteractionController {
	private session: Session = { kind: "idle" };
	// True once the active gesture crossed the drag threshold. Read by
	// onElementClick, which fires after mouseup — by which point the session
	// has already returned to idle, so the "was this a drag?" answer must
	// outlive the session. Reset on the next mousedown.
	private lastGestureWasDrag = false;
	// Throttles the locked-track toast so rapid clicks don't stack toasts.
	private lastLockedNoticeAt = 0;

	private readonly subscribers = new Set<() => void>();
	private readonly depsRef: ElementInteractionDepsRef;

	constructor(args: { depsRef: ElementInteractionDepsRef }) {
		this.depsRef = args.depsRef;
	}

	private get deps(): ElementInteractionDeps {
		return this.depsRef.current;
	}

	get view(): ElementDragView {
		if (this.session.kind !== "dragging") return IDLE_VIEW;
		const { mousedown, drag } = this.session;
		const memberTimeOffsets = new Map<string, MediaTime>();
		for (const member of drag.moveGroup.members) {
			memberTimeOffsets.set(member.elementId, member.timeOffset);
		}
		return {
			kind: "dragging",
			anchorElementId: mousedown.elementId,
			trackId: mousedown.trackId,
			memberTimeOffsets,
			startMouseX: mousedown.origin.x,
			startMouseY: mousedown.origin.y,
			startElementTime: mousedown.startElementTime,
			clickOffsetTime: mousedown.clickOffsetTime,
			currentTime: drag.currentTime,
			currentMouseX: drag.currentMouseX,
			currentMouseY: drag.currentMouseY,
			dropTarget: drag.dropTarget,
			previewTimeOffsets: drag.previewTimeOffsets,
		};
	}

	get isActive(): boolean {
		return this.session.kind !== "idle";
	}

	subscribe(fn: () => void): () => void {
		this.subscribers.add(fn);
		return () => this.subscribers.delete(fn);
	}

	cancel = (): void => {
		this.lastGestureWasDrag = false;
		this.finishSession();
	};

	destroy(): void {
		this.cancel();
		this.subscribers.clear();
	}

	onElementMouseDown = ({
		event,
		element,
		track,
	}: {
		event: ReactMouseEvent;
		element: TimelineElement;
		track: TimelineTrack;
	}): void => {
		// Locked tracks reject element interaction entirely (no selection, no
		// drag) — say so, otherwise it reads as the app freezing.
		if (track.locked) {
			if (event.button !== MOUSE_BUTTON_RIGHT) {
				event.stopPropagation();
				const now = Date.now();
				if (now - this.lastLockedNoticeAt > 1500) {
					this.lastLockedNoticeAt = now;
					toast.info(i18nT("timeline.trackLockedNotice"));
				}
			}
			return;
		}

		// Right-click must not stopPropagation — ContextMenu needs the bubble.
		if (event.button === MOUSE_BUTTON_RIGHT) {
			const ref = { trackId: track.id, elementId: element.id };
			if (!this.deps.selection.isSelected(ref)) {
				this.deps.selection.handleClick({ ...ref, isMultiKey: false });
			}
			return;
		}

		event.stopPropagation();
		this.lastGestureWasDrag = false;

		const ref = { trackId: track.id, elementId: element.id };

		if (event.metaKey || event.ctrlKey || event.shiftKey) {
			this.deps.selection.handleClick({ ...ref, isMultiKey: true });
		}

		const selectedElements = this.deps.selection.isSelected(ref)
			? this.deps.selection.getSelected()
			: [ref];

		this.session = {
			kind: "pending",
			mousedown: {
				origin: { x: event.clientX, y: event.clientY },
				elementId: element.id,
				trackId: track.id,
				startElementTime: element.startTime,
				clickOffsetTime: pixelToClickOffsetTime({
					clientX: event.clientX,
					elementRect: event.currentTarget.getBoundingClientRect(),
					zoomLevel: this.deps.viewport.getZoomLevel(),
				}),
				selectedElements,
			},
		};
		this.activate();
		this.notify();
	};

	onElementClick = ({
		event,
		element,
		track,
	}: {
		event: ReactMouseEvent;
		element: TimelineElement;
		track: TimelineTrack;
	}): void => {
		event.stopPropagation();

		if (track.locked) return;

		if (this.lastGestureWasDrag) {
			this.lastGestureWasDrag = false;
			return;
		}

		if (event.metaKey || event.ctrlKey || event.shiftKey) return;

		const ref = { trackId: track.id, elementId: element.id };
		if (
			!this.deps.selection.isSelected(ref) ||
			this.deps.selection.getSelected().length > 1
		) {
			this.deps.selection.select(ref);
			return;
		}

		this.deps.selection.clearKeyframeSelection();
	};

	private activate(): void {
		document.addEventListener("mousemove", this.handleMouseMove);
		document.addEventListener("mouseup", this.handleMouseUp);
	}

	private deactivate(): void {
		document.removeEventListener("mousemove", this.handleMouseMove);
		document.removeEventListener("mouseup", this.handleMouseUp);
	}

	private notify(): void {
		for (const fn of this.subscribers) fn();
	}

	private applyDropCursor(dropTarget: DropTarget | null): void {
		document.body.style.cursor = dropTarget?.isInvalid ? "not-allowed" : "";
	}

	private finishSession(): void {
		this.session = { kind: "idle" };
		this.deactivate();
		this.applyDropCursor(null);
		this.deps.snap.onChange?.(null);
		this.notify();
	}

	private snapResult({
		frameSnappedTime,
		group,
	}: {
		frameSnappedTime: MediaTime;
		group: MoveGroup;
	}): { snappedTime: MediaTime; snapPoint: SnapPoint | null } {
		const { snap, input, scene, viewport, playback } = this.deps;

		if (!snap.isEnabled() || input.isShiftHeld()) {
			return { snappedTime: frameSnappedTime, snapPoint: null };
		}

		const result = snapGroupEdges({
			group,
			anchorStartTime: frameSnappedTime,
			tracks: scene.getTracks(),
			playheadTime: playback.getCurrentTime(),
			zoomLevel: viewport.getZoomLevel(),
		});

		return {
			snappedTime: result.snappedAnchorStartTime,
			snapPoint: result.snapPoint,
		};
	}

	private updateDropTarget({
		clientX,
		clientY,
		mousedown,
		drag,
		snappedTime,
	}: {
		clientX: number;
		clientY: number;
		mousedown: MousedownSnapshot;
		drag: DragProgress;
		snappedTime: MediaTime;
	}): void {
		const { scene, viewport } = this.deps;
		const tracks = scene.getTracks();
		const zoomLevel = viewport.getZoomLevel();

		const rippleSingle =
			this.deps.ripple.isEnabled() && drag.moveGroup.members.length === 1;

		const anchorDropTarget = resolveDropTarget({
			clientX,
			clientY,
			elementId: mousedown.elementId,
			trackId: mousedown.trackId,
			tracks,
			viewport,
			zoomLevel,
			snappedTime,
			verticalDragDirection: verticalDirection({
				startMouseY: mousedown.origin.y,
				currentMouseY: clientY,
			}),
			rippleInsertEnabled: rippleSingle,
			allowOverlapClamp: drag.moveGroup.members.length === 1,
			});

			// A clamped drop target carries the nearest free start time — let the
			// preview and the commit follow it.
			if (
			anchorDropTarget &&
			!anchorDropTarget.isNewTrack &&
			anchorDropTarget.xPosition !== snappedTime
			) {
			drag.currentTime = anchorDropTarget.xPosition;
			}

		// Invalid drop (incompatible or locked track): show the rejection and
		// snap back on mouseup instead of silently creating a new track.
		if (anchorDropTarget?.isInvalid) {
			drag.groupMoveResult = null;
			drag.dropTarget = anchorDropTarget;
			drag.previewTimeOffsets = new Map();
			this.applyDropCursor(anchorDropTarget);
			return;
		}

		// Effect elements convert to clip effects instead of moving when
		// dropped onto a visual element — keep that hit as the drop target.
		if (anchorDropTarget?.targetElement) {
			drag.groupMoveResult = null;
			drag.dropTarget = anchorDropTarget;
			drag.previewTimeOffsets = new Map();
			this.applyDropCursor(anchorDropTarget);
			return;
		}

		// Same-track ripple drag uses push semantics (followers keep their
		// gaps), decided at commit time. Skip the group-move resolver — it
		// would overflow overlaps to new tracks.
		if (anchorDropTarget && rippleSingle && !anchorDropTarget.isNewTrack) {
			const targetTrack = orderedTracks(tracks)[anchorDropTarget.trackIndex];
			if (targetTrack?.id === mousedown.trackId) {
				const anchorElement = targetTrack.elements.find(
					(element) => element.id === mousedown.elementId,
				);
				drag.groupMoveResult = null;
				drag.dropTarget = { ...anchorDropTarget, insertRipple: false };
				drag.previewTimeOffsets = anchorElement
					? sameTrackRipplePreviewOffsets({
							track: targetTrack,
							anchorElementId: anchorElement.id,
							anchorNewStartTime: drag.currentTime,
							anchorOriginalStartTime: mousedown.startElementTime,
							anchorDuration: anchorElement.duration,
						})
					: new Map();
				this.applyDropCursor(drag.dropTarget);
				return;
			}
		}

		// Cross-track ripple insert keeps its drop target as-is — the
		// group-move resolver can't model "push right side along".
		if (anchorDropTarget?.insertRipple) {
			const targetTrack = orderedTracks(tracks)[anchorDropTarget.trackIndex];
			const sourceTrack = orderedTracks(tracks).find(
				(track) => track.id === mousedown.trackId,
			);
			const anchorElement = sourceTrack?.elements.find(
				(element) => element.id === mousedown.elementId,
			);
			const snapTolerance =
				this.deps.snap.isEnabled() && !this.deps.input.isShiftHeld()
					? getTimelineSnapThresholdInTicks({
							zoomLevel: this.deps.viewport.getZoomLevel(),
						})
					: 0;
			const insertPlan =
				targetTrack && anchorElement
					? planRippleInsert({
							track: targetTrack,
							requestedInsertTime: anchorDropTarget.xPosition,
							elementDuration: anchorElement.duration,
							snapTolerance,
						})
					: null;
			drag.groupMoveResult = null;
			drag.dropTarget = anchorDropTarget;
			drag.previewTimeOffsets =
				targetTrack && insertPlan
					? rippleInsertPreviewOffsets({
							track: targetTrack,
							insertTime: insertPlan.insertTime,
							shiftAmount: insertPlan.shiftAmount,
							excludeElementId: mousedown.elementId,
						})
					: new Map();
			this.applyDropCursor(drag.dropTarget);
			return;
		}

		const nextGroupMoveResult = anchorDropTarget
			? resolveGroupMoveForDrop({
					group: drag.moveGroup,
					tracks,
					anchorStartTime: drag.currentTime,
					dropTarget: anchorDropTarget,
					reservedNewTrackIds: drag.reservedNewTrackIds,
				})
			: null;

		drag.groupMoveResult = nextGroupMoveResult;
		drag.dropTarget =
			anchorDropTarget && (anchorDropTarget.isNewTrack || !nextGroupMoveResult)
				? { ...anchorDropTarget, isNewTrack: true }
				: anchorDropTarget;
		drag.previewTimeOffsets = new Map();
		this.applyDropCursor(drag.dropTarget);
	}

	private handleMouseMove = ({ clientX, clientY }: MouseEvent): void => {
		const scrollContainer = this.deps.viewport.getTracksScrollEl();
		if (!scrollContainer) return;

		if (this.session.kind === "pending") {
			this.beginDragFromPending({
				mousedown: this.session.mousedown,
				clientX,
				clientY,
				scrollContainer,
			});
			return;
		}

		if (this.session.kind === "dragging") {
			this.updateActiveDrag({
				mousedown: this.session.mousedown,
				drag: this.session.drag,
				clientX,
				clientY,
				scrollContainer,
			});
		}
	};

	private beginDragFromPending({
		mousedown,
		clientX,
		clientY,
		scrollContainer,
	}: {
		mousedown: MousedownSnapshot;
		clientX: number;
		clientY: number;
		scrollContainer: HTMLDivElement;
	}): void {
		if (
			!movedPastDragThreshold({
				current: { x: clientX, y: clientY },
				origin: mousedown.origin,
			})
		) {
			return;
		}

		const fps = this.deps.scene.getActiveFps();
		if (!fps) return;

		const moveGroup = buildMoveGroup({
			anchorRef: {
				trackId: mousedown.trackId,
				elementId: mousedown.elementId,
			},
			selectedElements: [...mousedown.selectedElements],
			tracks: this.deps.scene.getTracks(),
		});
		if (!moveGroup) return;

		const zoomLevel = this.deps.viewport.getZoomLevel();
		const frameSnappedTime = frameSnappedMouseTime({
			clientX,
			scrollContainer,
			zoomLevel,
			clickOffsetTime: mousedown.clickOffsetTime,
			fps,
		});
		const { snappedTime, snapPoint } = this.snapResult({
			frameSnappedTime,
			group: moveGroup,
		});

		// Ensure the anchor is selected before we render the drag — covers the
		// case where the selection store hasn't committed the mousedown-time
		// selection click yet.
		const anchorRef = {
			trackId: mousedown.trackId,
			elementId: mousedown.elementId,
		};
		if (!this.deps.selection.isSelected(anchorRef)) {
			this.deps.selection.select(anchorRef);
		}

		const drag: DragProgress = {
			moveGroup,
			reservedNewTrackIds: moveGroup.members.map(() => generateUUID()),
			currentTime: snappedTime,
			currentMouseX: clientX,
			currentMouseY: clientY,
			groupMoveResult: null,
			dropTarget: null,
			previewTimeOffsets: new Map(),
		};

		this.session = { kind: "dragging", mousedown, drag };
		this.lastGestureWasDrag = true;

		this.updateDropTarget({
			clientX,
			clientY,
			mousedown,
			drag,
			snappedTime,
		});

		this.deps.snap.onChange?.(snapPoint);
		this.notify();
	}

	private updateActiveDrag({
		mousedown,
		drag,
		clientX,
		clientY,
		scrollContainer,
	}: {
		mousedown: MousedownSnapshot;
		drag: DragProgress;
		clientX: number;
		clientY: number;
		scrollContainer: HTMLDivElement;
	}): void {
		const fps = this.deps.scene.getActiveFps();
		if (!fps) return;

		const frameSnappedTime = frameSnappedMouseTime({
			clientX,
			scrollContainer,
			zoomLevel: this.deps.viewport.getZoomLevel(),
			clickOffsetTime: mousedown.clickOffsetTime,
			fps,
		});
		const { snappedTime, snapPoint } = this.snapResult({
			frameSnappedTime,
			group: drag.moveGroup,
		});

		drag.currentTime = snappedTime;
		drag.currentMouseX = clientX;
		drag.currentMouseY = clientY;

		this.updateDropTarget({
			clientX,
			clientY,
			mousedown,
			drag,
			snappedTime,
		});

		this.deps.snap.onChange?.(snapPoint);
		this.notify();
	}

	private handleMouseUp = ({ clientX, clientY }: MouseEvent): void => {
		if (this.session.kind === "pending") {
			this.finishSession();
			return;
		}

		if (this.session.kind !== "dragging") return;

		const { mousedown, drag } = this.session;

		// If the drag returned within the click threshold of its origin, treat
		// this as a cancel rather than a commit — the user dragged then put the
		// element back.
		if (
			!movedPastDragThreshold({
				current: { x: clientX, y: clientY },
				origin: mousedown.origin,
			})
		) {
			this.lastGestureWasDrag = false;
			this.finishSession();
			return;
		}

		// Invalid drop: snap back, commit nothing. The not-allowed cursor shown
		// during hover is easy to miss — tell the user why nothing happened.
		if (drag.dropTarget?.isInvalid) {
			toast.info(
				i18nT(
					drag.dropTarget.invalidReason === "locked"
						? "timeline.dropRejectedLocked"
						: "timeline.dropRejectedIncompatible",
				),
			);
			this.finishSession();
			return;
		}

		// Dropped onto a visual element: the effect element is consumed and
		// becomes a clip effect on that element (one undoable batch).
		if (drag.dropTarget?.targetElement) {
			this.commitEffectConversion({ mousedown, drag });
			this.finishSession();
			return;
		}

		// Single-element ripple gestures own their commit paths.
		if (
			this.deps.ripple.isEnabled() &&
			drag.moveGroup.members.length === 1
		) {
			if (drag.dropTarget?.insertRipple) {
				this.commitRippleMove({ mousedown, drag });
				this.finishSession();
				return;
			}
			if (this.commitSameTrackRippleMove({ mousedown, drag })) {
				this.finishSession();
				return;
			}
		}

		const { moveGroup, groupMoveResult } = drag;
		if (!groupMoveResult) {
			this.finishSession();
			return;
		}

		const didMove = groupMoveResult.moves.some((move) => {
			const member = moveGroup.members.find(
				(m) => m.elementId === move.elementId,
			);
			const originalStartTime =
				mousedown.startElementTime + (member?.timeOffset ?? 0);
			return (
				member?.trackId !== move.targetTrackId ||
				originalStartTime !== move.newStartTime
			);
		});

		if (didMove || groupMoveResult.createTracks.length > 0) {
			this.deps.timeline.moveElements({
				moves: groupMoveResult.moves,
				createTracks: groupMoveResult.createTracks,
			});
		}

		this.finishSession();
	};

	// Converts a standalone effect element into a clip effect: the block is
	// removed and an equivalent effect instance is attached to the target
	// element, as a single undoable batch.
	private commitEffectConversion({
		mousedown,
		drag,
	}: {
		mousedown: MousedownSnapshot;
		drag: DragProgress;
	}): void {
		const target = drag.dropTarget?.targetElement;
		if (!target) return;

		const tracks = this.deps.scene.getTracks();
		const sourceTrack = orderedTracks(tracks).find(
			(track) => track.id === mousedown.trackId,
		);
		const effectElement = sourceTrack?.elements.find(
			(element) => element.id === mousedown.elementId,
		);
		if (!effectElement || effectElement.type !== "effect") return;

		this.deps.command.execute(
			new BatchCommand([
				new DeleteElementsCommand({
					elements: [
						{ trackId: mousedown.trackId, elementId: mousedown.elementId },
					],
				}),
				new AddClipEffectCommand({
					trackId: target.trackId,
					elementId: target.elementId,
					effectType: effectElement.effectType,
				}),
			]),
		);
	}

	// Commits a ripple move: drop on an occupied span splits the element under
	// the insert point (unless it's the moved element itself), pushes the right
	// side along by the moved duration, and places the element at the insert
	// point — one undoable batch.
	private commitRippleMove({
		mousedown,
		drag,
	}: {
		mousedown: MousedownSnapshot;
		drag: DragProgress;
	}): void {
		const dropTarget = drag.dropTarget;
		if (!dropTarget) return;

		const tracks = this.deps.scene.getTracks();
		const ordered = orderedTracks(tracks);
		const targetTrack = ordered[dropTarget.trackIndex];
		const sourceTrack = ordered.find((track) => track.id === mousedown.trackId);
		const anchorElement = sourceTrack?.elements.find(
			(element) => element.id === mousedown.elementId,
		);
		if (!targetTrack || !anchorElement) return;

		const snapTolerance =
			this.deps.snap.isEnabled() && !this.deps.input.isShiftHeld()
				? getTimelineSnapThresholdInTicks({
						zoomLevel: this.deps.viewport.getZoomLevel(),
					})
				: 0;
		const plan = planRippleInsert({
			track: targetTrack,
			requestedInsertTime: dropTarget.xPosition,
			elementDuration: anchorElement.duration,
			snapTolerance,
		});
		if (!plan) return;

		const commands: Command[] = [];
		if (plan.splitElementId && plan.splitElementId !== anchorElement.id) {
			commands.push(
				new SplitElementsCommand({
					elements: [
						{ trackId: targetTrack.id, elementId: plan.splitElementId },
					],
					splitTime: plan.insertTime,
					retainSide: "both",
				}),
			);
		}
		commands.push(
			new RippleShiftElementsCommand({
				trackId: targetTrack.id,
				boundary: { direction: "right", afterTime: plan.insertTime },
				shiftAmount: plan.shiftAmount,
			}),
			new MoveElementCommand({
				moves: [
					{
						sourceTrackId: mousedown.trackId,
						targetTrackId: targetTrack.id,
						elementId: anchorElement.id,
						newStartTime: plan.insertTime,
					},
				],
			}),
		);
		this.deps.command.execute(new BatchCommand(commands));
	}

	// Same-track ripple drag commit: rightward overlap pushes the follower
	// chain right, leftward overlap pushes the left chain left — gaps are
	// preserved. Non-overlapping drops resolve as a plain same-track move.
	// Returns false when the drop targets a different track (caller falls
	// through to the regular group-move path).
	private commitSameTrackRippleMove({
		mousedown,
		drag,
	}: {
		mousedown: MousedownSnapshot;
		drag: DragProgress;
	}): boolean {
		const dropTarget = drag.dropTarget;
		if (!dropTarget || dropTarget.isNewTrack || dropTarget.insertRipple) {
			return false;
		}

		const tracks = this.deps.scene.getTracks();
		const targetTrack = orderedTracks(tracks)[dropTarget.trackIndex];
		if (!targetTrack || targetTrack.id !== mousedown.trackId) {
			return false;
		}
		const anchorElement = targetTrack.elements.find(
			(element) => element.id === mousedown.elementId,
		);
		if (!anchorElement) return false;

		const anchorNewStartTime = drag.currentTime;
		const pushParams = {
			track: targetTrack,
			anchorElementId: anchorElement.id,
			anchorNewStartTime,
			anchorOriginalStartTime: mousedown.startElementTime,
			anchorDuration: anchorElement.duration,
		};
		const placeAnchor = () =>
			new MoveElementCommand({
				moves: [
					{
						sourceTrackId: mousedown.trackId,
						targetTrackId: targetTrack.id,
						elementId: anchorElement.id,
						newStartTime: anchorNewStartTime,
					},
				],
			});

		const rightPlan = planFollowerPush(pushParams);
		if (rightPlan) {
			this.deps.command.execute(
				new BatchCommand([
					new RippleShiftElementsCommand({
						trackId: targetTrack.id,
						boundary: {
							direction: "right",
							afterTime: rightPlan.afterTime,
						},
						shiftAmount: rightPlan.shiftAmount,
					}),
					placeAnchor(),
				]),
			);
			return true;
		}

		const leftPlan = planFollowerPushLeft(pushParams);
		if (leftPlan) {
			this.deps.command.execute(
				new BatchCommand([
					new RippleShiftElementsCommand({
						trackId: targetTrack.id,
						boundary: {
							direction: "left",
							beforeTime: leftPlan.beforeTime,
						},
						shiftAmount: leftPlan.shiftAmount,
					}),
					placeAnchor(),
				]),
			);
			return true;
		}

		// No push applies — resolve as a plain same-track move; overflowing an
		// overlap to a new track preserves the pre-ripple behavior.
		const plainResult =
			resolveGroupMove({
				group: drag.moveGroup,
				tracks,
				anchorStartTime: anchorNewStartTime,
				target: {
					kind: "existingTrack",
					anchorTargetTrackId: targetTrack.id,
				},
			}) ??
			resolveGroupMove({
				group: drag.moveGroup,
				tracks,
				anchorStartTime: anchorNewStartTime,
				target: {
					kind: "newTracks",
					anchorInsertIndex: dropTarget.trackIndex,
					newTrackIds: [...drag.reservedNewTrackIds],
				},
			});
		if (!plainResult) return true;

		const didMove = plainResult.moves.some((move) => {
			const member = drag.moveGroup.members.find(
				(candidate) => candidate.elementId === move.elementId,
			);
			const originalStartTime =
				mousedown.startElementTime + (member?.timeOffset ?? 0);
			return (
				member?.trackId !== move.targetTrackId ||
				originalStartTime !== move.newStartTime
			);
		});
		if (didMove || plainResult.createTracks.length > 0) {
			this.deps.timeline.moveElements({
				moves: plainResult.moves,
				createTracks: plainResult.createTracks,
			});
		}
		return true;
	}
}
