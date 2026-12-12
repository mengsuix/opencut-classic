"use client";

import { createContext, useContext } from "react";
import { useEditor } from "@/editor/use-editor";
import { buildEffectParamSummary, effectsRegistry } from "@/effects";
import { useAssetsPanelStore } from "@/components/editor/panels/assets/assets-panel-store";
import { AudioWaveform, WAVEFORM_GAIN_SAMPLE_COUNT } from "./audio-waveform";
import { AudioVolumeLine } from "./audio-volume-line";
import { useElementPreview } from "@/timeline/hooks/use-element-preview";
import {
	useKeyframeDrag,
	type KeyframeDragState,
} from "@/timeline/hooks/element/use-keyframe-drag";
import { useKeyframeSelection } from "@/timeline/hooks/element/use-keyframe-selection";
import { useKeyframeBoxSelect } from "@/timeline/hooks/element/use-keyframe-box-select";
import { SelectionBox } from "@/selection/selection-box";
import { getElementKeyframes } from "@/animation";
import {
	canElementHaveAudio,
	canElementBeHidden,
	canTrackBeHidden,
	hasMediaId,
	isVisualElement,
	timelineTimeToPixels,
	timelineTimeToSnappedPixels,
} from "@/timeline";
import {
	buildTransitionFromParams,
	isActiveTransition,
} from "@/timeline/transition";
import { getTrackHeight } from "./track-layout";
import { getTimelineElementClassName, TIMELINE_TRACK_THEME } from "./theme";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { SelectionBoxBounds } from "@/selection/types";
import type {
	TimelineElement as TimelineElementType,
	TimelineTrack,
	ElementDragView,
	ElementType,
	VideoElement,
	ImageElement,
	AudioElement,
} from "@/timeline";
import type { MediaAsset } from "@/media/types";
import { mediaSupportsAudio } from "@/media/media-utils";
import {
	canToggleSourceAudio,
	getSourceAudioActionLabel,
	isSourceAudioSeparated,
} from "@/timeline/audio-separation";
import { buildWaveformGainSamples, isElementMuted } from "@/timeline/audio-state";
import { getTimelinePixelsPerSecond } from "@/timeline";
import { buildWaveformSourceKey } from "@/media/waveform-summary";
import { addMediaTime, type MediaTime, TICKS_PER_SECOND } from "@/wasm";
import {
	getActionDefinition,
	type TAction,
	type TActionWithOptionalArgs,
	invokeAction,
} from "@/actions";
import { useElementSelection } from "@/timeline/hooks/element/use-element-selection";
import { graphicsRegistry, registerDefaultGraphics } from "@/graphics";
import { useWindowedFilmstrip } from "@/media/use-windowed-filmstrip";
import { useElementVisibleWindow } from "@/timeline/hooks/use-element-visible-window";
import { getSourceTimeAtClipTime } from "@/retime";
import {
	ScissorIcon,
	Delete02Icon,
	Copy01Icon,
	ViewIcon,
	ViewOffSlashIcon,
	VolumeHighIcon,
	VolumeOffIcon,
	VolumeMute02Icon,
	Search01Icon,
	LockIcon,
	KeyframeIcon,
	MagicWand05Icon,
	TransitionLeftIcon,
	HtmlFiveIcon,
	CodeIcon,
	TextIcon,
	Video01Icon,
	Image01Icon,
	MusicNote01Icon,
	SmileIcon,
	ShapesIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { uppercase } from "@/utils/string";
import { memo, useMemo, type ComponentProps, type ReactNode } from "react";
import type { SelectedKeyframeRef, ElementKeyframe } from "@/animation/types";
import { cn } from "@/utils/ui";
import { getTrackTypeForElementType } from "@/timeline/placement/compatibility";
import { useTimelineStore } from "@/timeline/timeline-store";
import { KEYFRAME_LANE_HEIGHT_PX } from "./layout";
import {
	getExpandedRows,
	getExpansionHeight,
	type ExpandedRow,
} from "./expanded-layout";
import { useT } from "@/i18n";

const KEYFRAME_INDICATOR_MIN_WIDTH_PX = 40;
const ELEMENT_RING_WIDTH_PX = 1.5;
/**
 * Selection outline: a solid white ring on a dark edge. Static on purpose —
 * marching dashes read as "pending" and a blue ring disappears on the blue
 * effect track.
 */
const SELECTED_RING_WIDTH_PX = 2;
const SELECTED_RING_EDGE_PX = 1;
/**
 * Horizontal inset of the element body. The ring is drawn outward from the
 * body, so the inset has to cover its full width — a clip starting at time 0
 * sits flush against the scroll container's left edge, which would otherwise
 * clip the outer half of its ring.
 */
const ELEMENT_RING_INSET_PX = SELECTED_RING_WIDTH_PX + SELECTED_RING_EDGE_PX;

const PixelsPerSecondContext = createContext<number | null>(null);
const THUMBNAIL_ASPECT_RATIO = 16 / 9;

interface KeyframeIndicator {
	time: MediaTime;
	offsetPx: number;
	keyframes: SelectedKeyframeRef[];
}

export function buildKeyframeIndicator({
	keyframe,
	trackId,
	elementId,
	displayedStartTime,
	zoomLevel,
	elementLeft,
}: {
	keyframe: ElementKeyframe;
	trackId: string;
	elementId: string;
	displayedStartTime: MediaTime;
	zoomLevel: number;
	elementLeft: number;
}): {
	time: MediaTime;
	offsetPx: number;
	keyframeRef: SelectedKeyframeRef;
} {
	const keyframeRef = {
		trackId,
		elementId,
		propertyPath: keyframe.propertyPath,
		keyframeId: keyframe.id,
	};
	const keyframeLeft = timelineTimeToSnappedPixels({
		time: displayedStartTime + keyframe.time,
		zoomLevel,
	});
	return {
		time: keyframe.time,
		offsetPx: keyframeLeft - elementLeft,
		keyframeRef,
	};
}

export function getKeyframeIndicators({
	keyframes,
	trackId,
	elementId,
	displayedStartTime,
	zoomLevel,
	elementLeft,
	elementWidth,
}: {
	keyframes: ElementKeyframe[];
	trackId: string;
	elementId: string;
	displayedStartTime: MediaTime;
	zoomLevel: number;
	elementLeft: number;
	elementWidth: number;
}): KeyframeIndicator[] {
	if (elementWidth < KEYFRAME_INDICATOR_MIN_WIDTH_PX) {
		return [];
	}

	const keyframesByTime = new Map<MediaTime, KeyframeIndicator>();
	for (const keyframe of keyframes) {
		const indicator = buildKeyframeIndicator({
			keyframe,
			trackId,
			elementId,
			displayedStartTime,
			zoomLevel,
			elementLeft,
		});
		const existingIndicator = keyframesByTime.get(indicator.time);
		if (!existingIndicator) {
			keyframesByTime.set(indicator.time, {
				time: indicator.time,
				offsetPx: indicator.offsetPx,
				keyframes: [indicator.keyframeRef],
			});
			continue;
		}

		existingIndicator.keyframes.push(indicator.keyframeRef);
	}

	return [...keyframesByTime.values()].sort((a, b) => a.time - b.time);
}

export function getDisplayShortcut({ action }: { action: TAction }) {
	const defaultShortcuts = getActionDefinition({ action }).defaultShortcuts;
	if (!defaultShortcuts?.length) {
		return "";
	}

	return uppercase({
		string: defaultShortcuts[0].replace("+", " "),
	});
}

interface TimelineElementProps {
	element: TimelineElementType;
	track: TimelineTrack;
	zoomLevel: number;
	isSelected: boolean;
	onResizeStart: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
		track: TimelineTrack;
		side: "left" | "right";
	}) => void;
	onElementMouseDown: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
	}) => void;
	onElementClick: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
	}) => void;
	dragView: ElementDragView;
	isDropTarget?: boolean;
}

export const TimelineElement = memo(function TimelineElement({
	element,
	track,
	zoomLevel,
	isSelected,
	onResizeStart,
	onElementMouseDown,
	onElementClick,
	dragView,
	isDropTarget = false,
}: TimelineElementProps) {
	const t = useT();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const { selectedElements } = useElementSelection();
	const requestRevealMedia = useAssetsPanelStore((s) => s.requestRevealMedia);
	const { renderElement } = useElementPreview({
		trackId: track.id,
		elementId: element.id,
		fallback: element,
	});

	let mediaAsset: MediaAsset | null = null;

	if (hasMediaId(element)) {
		mediaAsset =
			mediaAssets.find((asset) => asset.id === element.mediaId) ?? null;
	}

	const hasAudio = mediaSupportsAudio({ media: mediaAsset });

	const isCurrentElementSelected = selectedElements.some(
		(selected) =>
			selected.elementId === element.id && selected.trackId === track.id,
	);

	const isDragging = dragView.kind === "dragging";
	const dragTimeOffset = isDragging
		? dragView.memberTimeOffsets.get(element.id)
		: undefined;
	const isBeingDragged = dragTimeOffset !== undefined;
	const dragOffsetY =
		isDragging && isBeingDragged
			? dragView.currentMouseY - dragView.startMouseY
			: 0;
	// Ripple push preview: followers render at their would-be position while
	// the drop is still being aimed.
	const previewTimeOffset =
		isDragging && !isBeingDragged
			? dragView.previewTimeOffsets.get(element.id)
			: undefined;
	const elementStartTime =
		isDragging && isBeingDragged
			? addMediaTime({ a: dragView.currentTime, b: dragTimeOffset })
			: previewTimeOffset !== undefined
				? addMediaTime({ a: renderElement.startTime, b: previewTimeOffset })
				: renderElement.startTime;
	const displayedStartTime = elementStartTime;
	const displayedDuration = renderElement.duration;
	const elementWidth = timelineTimeToPixels({
		time: displayedDuration,
		zoomLevel,
	});
	const timelinePixelsPerSecond = getTimelinePixelsPerSecond({ zoomLevel });
	const elementLeft = timelineTimeToSnappedPixels({
		time: displayedStartTime,
		zoomLevel,
	});
	const keyframeIndicators = isSelected
		? getKeyframeIndicators({
				keyframes: getElementKeyframes({ animations: element.animations }),
				trackId: track.id,
				elementId: element.id,
				displayedStartTime,
				zoomLevel,
				elementLeft,
				elementWidth,
			})
		: [];

	const {
		keyframeDragState,
		handleKeyframeMouseDown,
		handleKeyframeClick,
		getVisualOffsetPx,
	} = useKeyframeDrag({ zoomLevel, element, displayedStartTime });

	const elementKeyframes = getElementKeyframes({
		animations: element.animations,
	});

	const isExpanded = useTimelineStore((s) =>
		s.expandedElementIds.has(element.id),
	);
	const toggleElementExpanded = useTimelineStore(
		(s) => s.toggleElementExpanded,
	);
	const expandedRows = useMemo(
		() =>
			isExpanded ? getExpandedRows({ animations: element.animations }) : [],
		[isExpanded, element.animations],
	);

	const {
		containerRef: expandedLanesRef,
		selectionBox: keyframeSelectionBox,
		isBoxSelecting: isKeyframeBoxSelecting,
		handleExpandedAreaMouseDown,
		handleExpandedAreaClick,
	} = useKeyframeBoxSelect({
		trackId: track.id,
		elementId: element.id,
		rows: expandedRows,
		keyframes: elementKeyframes,
		displayedStartTime,
		zoomLevel,
		elementLeft,
	});

	const handleRevealInMedia = ({ event }: { event: React.MouseEvent }) => {
		event.stopPropagation();
		if (hasMediaId(element)) {
			requestRevealMedia(element.mediaId);
		}
	};

	const isMuted = canElementHaveAudio(element) && isElementMuted({ element });
	const canToggleCurrentSourceAudio =
		selectedElements.length === 1 &&
		isCurrentElementSelected &&
		canToggleSourceAudio(element, mediaAsset);
	const sourceAudioLabel =
		element.type === "video"
			? getSourceAudioActionLabel({ element })
			: t("timeline.extractAudio");
	const isElementSourceAudioSeparated =
		element.type === "video" && isSourceAudioSeparated({ element });
	const hasKeyframes = elementKeyframes.length > 0;
	const expansionHeight = getExpansionHeight({ rows: expandedRows });
	const baseTrackHeight = getTrackHeight({ type: track.type });

	const expandedContent =
		isExpanded && expandedRows.length > 0 ? (
			<ExpandedKeyframeLanes
				rows={expandedRows}
				keyframes={elementKeyframes}
				trackId={track.id}
				elementId={element.id}
				displayedStartTime={displayedStartTime}
				zoomLevel={zoomLevel}
				elementLeft={elementLeft}
				keyframeDragState={keyframeDragState}
				onKeyframeMouseDown={handleKeyframeMouseDown}
				onKeyframeClick={handleKeyframeClick}
				getVisualOffsetPx={getVisualOffsetPx}
				containerRef={expandedLanesRef}
				onLaneMouseDown={handleExpandedAreaMouseDown}
				onLaneClick={handleExpandedAreaClick}
				selectionBox={keyframeSelectionBox}
				isBoxSelecting={isKeyframeBoxSelecting}
			/>
		) : null;

	return (
		<PixelsPerSecondContext.Provider value={timelinePixelsPerSecond}>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						className="absolute top-0 select-none"
						style={{
							left: `${elementLeft}px`,
							width: `${elementWidth}px`,
							height:
								expandedRows.length > 0
									? `${baseTrackHeight + expansionHeight}px`
									: "100%",
							transform:
								isDragging && isBeingDragged
									? `translate3d(0, ${dragOffsetY}px, 0)`
									: undefined,
						}}
					>
						<ElementInner
							element={element}
							displayElement={renderElement}
							track={track}
							isSelected={isSelected}
							isExpanded={expandedRows.length > 0}
							baseTrackHeight={baseTrackHeight}
							expandedContent={expandedContent}
							onElementClick={onElementClick}
							onElementMouseDown={onElementMouseDown}
							onResizeStart={onResizeStart}
							isDropTarget={isDropTarget}
							elementWidthPx={elementWidth}
							elementLeftPx={elementLeft}
						/>
						{isSelected && (
							<div
								className="pointer-events-none absolute inset-x-0 top-0 overflow-hidden"
								style={{ height: `${baseTrackHeight}px` }}
							>
								<KeyframeIndicators
									indicators={keyframeIndicators}
									dragState={keyframeDragState}
									displayedStartTime={displayedStartTime}
									elementLeft={elementLeft}
									onKeyframeMouseDown={handleKeyframeMouseDown}
									onKeyframeClick={handleKeyframeClick}
									getVisualOffsetPx={getVisualOffsetPx}
								/>
							</div>
						)}
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-64">
					<ActionMenuItem
						action="split"
						icon={<HugeiconsIcon icon={ScissorIcon} />}
						disabled={track.locked ?? false}
					>
						{t("timeline.split")}
					</ActionMenuItem>
					<CopyMenuItem disabled={track.locked ?? false} />
					{selectedElements.length === 1 && (
						<ActionMenuItem
							action="duplicate-selected"
							icon={<HugeiconsIcon icon={Copy01Icon} />}
						>
							{t("timeline.duplicate")}
						</ActionMenuItem>
					)}
					{canElementHaveAudio(element) && hasAudio && (
						<MuteMenuItem
							isMultipleSelected={selectedElements.length > 1}
							isCurrentElementSelected={isCurrentElementSelected}
							isMuted={isMuted}
						/>
					)}
					{canToggleCurrentSourceAudio && (
						<ContextMenuItem
							icon={
								<HugeiconsIcon
									icon={
										isElementSourceAudioSeparated ? ScissorIcon : ScissorIcon
									}
								/>
							}
							onClick={(event: React.MouseEvent) => {
								event.stopPropagation();
								invokeAction("toggle-source-audio");
							}}
						>
							{sourceAudioLabel}
						</ContextMenuItem>
					)}
					{canElementBeHidden(element) && (
						<VisibilityMenuItem
							element={element}
							isMultipleSelected={selectedElements.length > 1}
							isCurrentElementSelected={isCurrentElementSelected}
						/>
					)}
					{hasKeyframes && (
						<ContextMenuItem
							icon={<HugeiconsIcon icon={KeyframeIcon} />}
							onClick={(event: React.MouseEvent) => {
								event.stopPropagation();
								toggleElementExpanded(element.id);
							}}
						>
							{isExpanded
							? t("timeline.collapseKeyframes")
							: t("timeline.expandKeyframes")}
						</ContextMenuItem>
					)}
					{selectedElements.length === 1 && hasMediaId(element) && (
						<>
							<ContextMenuItem
								icon={<HugeiconsIcon icon={Search01Icon} />}
								onClick={(event: React.MouseEvent) =>
									handleRevealInMedia({ event })
								}
							>
								{t("timeline.revealMedia")}
							</ContextMenuItem>
						</>
					)}
					<AttachmentMenuItems
						element={element}
						trackId={track.id}
						disabled={track.locked ?? false}
					/>
					<ContextMenuSeparator />
					<DeleteMenuItem
						isMultipleSelected={selectedElements.length > 1}
						isCurrentElementSelected={isCurrentElementSelected}
						elementType={element.type}
						selectedCount={selectedElements.length}
						disabled={track.locked ?? false}
					/>
					<RippleDeleteMenuItem
						trackId={track.id}
						elementId={element.id}
						isMultipleSelected={selectedElements.length > 1}
						isCurrentElementSelected={isCurrentElementSelected}
						selectedCount={selectedElements.length}
						disabled={track.locked ?? false}
					/>
				</ContextMenuContent>
			</ContextMenu>
		</PixelsPerSecondContext.Provider>
	);
});

function ElementInner({
	element,
	displayElement,
	track,
	isSelected,
	isExpanded,
	baseTrackHeight,
	expandedContent,
	onElementClick,
	onElementMouseDown,
	onResizeStart,
	isDropTarget = false,
	elementWidthPx,
	elementLeftPx,
}: {
	element: TimelineElementType;
	displayElement?: TimelineElementType;
	track: TimelineTrack;
	isSelected: boolean;
	isExpanded: boolean;
	baseTrackHeight: number;
	expandedContent: React.ReactNode;
	onElementClick: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
	}) => void;
	onElementMouseDown: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
	}) => void;
	onResizeStart: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
		track: TimelineTrack;
		side: "left" | "right";
	}) => void;
	isDropTarget?: boolean;
	elementWidthPx: number;
	elementLeftPx: number;
}) {
	const t = useT();
	const visibleElement = displayElement ?? element;
	const isReducedOpacity =
		canElementBeHidden(visibleElement) && visibleElement.hidden;
	return (
		<div
			className="absolute top-0 bottom-0"
			style={{
				left: `${ELEMENT_RING_INSET_PX}px`,
				right: `${ELEMENT_RING_INSET_PX}px`,
			}}
		>
			<div
				className="absolute inset-0 rounded-sm"
				style={
					isSelected
						? {
								boxShadow: `0 0 0 ${SELECTED_RING_WIDTH_PX}px #ffffff, 0 0 0 ${SELECTED_RING_WIDTH_PX + SELECTED_RING_EDGE_PX}px rgba(0, 0, 0, 0.65)`,
							}
						: isDropTarget
							? {
									boxShadow: `0 0 0 ${ELEMENT_RING_WIDTH_PX * 2}px var(--primary)`,
								}
							: undefined
				}
			>
				<div
					className={cn(
						"absolute inset-0 overflow-hidden rounded-sm",
						isExpanded && "bg-background",
					)}
				>
					<button
						type="button"
						tabIndex={-1}
						className="absolute inset-0 size-full flex flex-col"
						onClick={(event) => onElementClick({ event, element })}
						onMouseDown={(event) => onElementMouseDown({ event, element })}
					>
						<div
							className={cn(
								"flex shrink-0 items-center overflow-hidden",
								getTimelineElementClassName({
									type: getTrackTypeForElementType({
										elementType: element.type,
									}),
								}),
								isReducedOpacity && "opacity-50",
							)}
							style={{ height: `${baseTrackHeight}px` }}
						>
							<div className="flex flex-1 min-h-0 h-full items-center overflow-hidden">
								<ElementContent
									element={visibleElement}
									track={track}
									elementWidthPx={elementWidthPx}
									elementLeftPx={elementLeftPx}
								/>
							</div>
						</div>
						<ElementAttachmentHints
							element={visibleElement}
							elementHeightPx={baseTrackHeight}
						/>
						{expandedContent}
					</button>
					{(track.locked || (canTrackBeHidden(track) && track.hidden)) && (
						<div className="pointer-events-none absolute top-1 right-1 z-10 flex gap-1">
							{track.locked && (
								<span className="bg-background/85 text-foreground rounded-xs p-0.5">
									<HugeiconsIcon icon={LockIcon} className="size-3" />
								</span>
							)}
							{canTrackBeHidden(track) &&
								track.hidden &&
								elementWidthPx >= (track.locked ? 48 : 24) && (
									<span className="bg-background/85 text-foreground rounded-xs p-0.5">
										<HugeiconsIcon icon={ViewOffSlashIcon} className="size-3" />
									</span>
								)}
						</div>
					)}
				</div>
				{isDropTarget && (
					<div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center">
						<span className="bg-primary text-primary-foreground rounded-b-sm px-1.5 py-0.5 text-[10px] leading-none">
							{t("properties.effectScopeClip")}
						</span>
					</div>
				)}
			</div>

			{isSelected && (
				<>
					<ResizeHandle
						side="left"
						element={element}
						track={track}
						onResizeStart={onResizeStart}
					/>
					<ResizeHandle
						side="right"
						element={element}
						track={track}
						onResizeStart={onResizeStart}
					/>
				</>
			)}
		</div>
	);
}

function ResizeHandle({
	side,
	element,
	track,
	onResizeStart,
}: {
	side: "left" | "right";
	element: TimelineElementType;
	track: TimelineTrack;
	onResizeStart: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
		track: TimelineTrack;
		side: "left" | "right";
	}) => void;
}) {
	const t = useT();
	const isLeft = side === "left";
	return (
		<button
			type="button"
			className={cn(
				"absolute top-0 bottom-0 w-2.5 rounded-full transition-colors hover:bg-primary/60",
				isLeft ? "-left-1 cursor-w-resize" : "-right-1 cursor-e-resize",
			)}
			onMouseDown={(event) => onResizeStart({ event, element, track, side })}
			onClick={(event) => event.stopPropagation()}
			aria-label={
				isLeft
					? t("timeline.leftResizeHandle")
					: t("timeline.rightResizeHandle")
			}
		></button>
	);
}

function KeyframeIndicators({
	indicators,
	dragState,
	displayedStartTime,
	elementLeft,
	onKeyframeMouseDown,
	onKeyframeClick,
	getVisualOffsetPx,
}: {
	indicators: KeyframeIndicator[];
	dragState: KeyframeDragState;
	displayedStartTime: MediaTime;
	elementLeft: number;
	onKeyframeMouseDown: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
	}) => void;
	onKeyframeClick: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
		orderedKeyframes: SelectedKeyframeRef[];
		indicatorTime: MediaTime;
	}) => void;
	getVisualOffsetPx: (params: {
		indicatorTime: MediaTime;
		indicatorOffsetPx: number;
		isBeingDragged: boolean;
		displayedStartTime: MediaTime;
		elementLeft: number;
	}) => number;
}) {
	const t = useT();
	const { isKeyframeSelected } = useKeyframeSelection();
	const orderedKeyframes = indicators.flatMap(
		(indicator) => indicator.keyframes,
	);

	return indicators.map((indicator) => {
		const isIndicatorSelected = indicator.keyframes.some((keyframe) =>
			isKeyframeSelected({ keyframe }),
		);
		const isBeingDragged = indicator.keyframes.some((keyframe) =>
			dragState.draggingKeyframeIds.has(keyframe.keyframeId),
		);
		const visualOffsetPx = getVisualOffsetPx({
			indicatorTime: indicator.time,
			indicatorOffsetPx: indicator.offsetPx,
			isBeingDragged,
			displayedStartTime,
			elementLeft,
		});

		return (
			<button
				key={indicator.time}
				type="button"
				className="pointer-events-auto absolute top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-grab mr-0.5"
				style={{ left: visualOffsetPx }}
				onMouseDown={(event) =>
					onKeyframeMouseDown({ event, keyframes: indicator.keyframes })
				}
				onClick={(event) =>
					onKeyframeClick({
						event,
						keyframes: indicator.keyframes,
						orderedKeyframes,
						indicatorTime: indicator.time,
					})
				}
				aria-label={t("timeline.selectKeyframe")}
			>
				<HugeiconsIcon
					icon={KeyframeIcon}
					className={cn(
						"size-3.5 text-black",
						isIndicatorSelected ? "fill-primary" : "fill-white",
					)}
					strokeWidth={1.5}
				/>
			</button>
		);
	});
}

function ExpandedKeyframeLanes({
	rows,
	keyframes,
	trackId,
	elementId,
	displayedStartTime,
	zoomLevel,
	elementLeft,
	keyframeDragState,
	onKeyframeMouseDown,
	onKeyframeClick,
	getVisualOffsetPx,
	containerRef,
	onLaneMouseDown,
	onLaneClick,
	selectionBox,
	isBoxSelecting,
}: {
	rows: ExpandedRow[];
	keyframes: ElementKeyframe[];
	trackId: string;
	elementId: string;
	displayedStartTime: MediaTime;
	zoomLevel: number;
	elementLeft: number;
	keyframeDragState: KeyframeDragState;
	onKeyframeMouseDown: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
	}) => void;
	containerRef: React.RefObject<HTMLDivElement | null>;
	onLaneMouseDown: (event: React.MouseEvent) => void;
	onLaneClick: (event: React.MouseEvent) => void;
	selectionBox: {
		bounds: SelectionBoxBounds;
	} | null;
	isBoxSelecting: boolean;
	onKeyframeClick: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
		orderedKeyframes: SelectedKeyframeRef[];
		indicatorTime: MediaTime;
	}) => void;
	getVisualOffsetPx: (params: {
		indicatorTime: MediaTime;
		indicatorOffsetPx: number;
		isBeingDragged: boolean;
		displayedStartTime: MediaTime;
		elementLeft: number;
	}) => number;
}) {
	const t = useT();
	const { isKeyframeSelected } = useKeyframeSelection();

	const orderedKeyframes = useMemo(
		() =>
			[...keyframes]
				.sort(
					(a, b) =>
						a.time - b.time || a.propertyPath.localeCompare(b.propertyPath),
				)
				.map((kf) => ({
					trackId,
					elementId,
					propertyPath: kf.propertyPath,
					keyframeId: kf.id,
				})),
		[keyframes, trackId, elementId],
	);

	return (
		// eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- spatial gesture surface (keyframe lanes); keyboard control over keyframes is via global timeline shortcuts, not per-element focus.
		<div
			ref={containerRef}
			className="relative flex flex-col"
			onMouseDown={onLaneMouseDown}
			onClick={onLaneClick}
		>
			{rows.map((row) => {
				const laneKeyframes = keyframes.filter(
					(kf) => kf.propertyPath === row.propertyPath,
				);
				return (
					<div
						key={row.propertyPath}
						className={cn("relative flex items-center bg-muted/50")}
						style={{ height: `${KEYFRAME_LANE_HEIGHT_PX}px` }}
					>
						{laneKeyframes.map((kf) => {
							const keyframeRef: SelectedKeyframeRef = {
								trackId,
								elementId,
								propertyPath: row.propertyPath,
								keyframeId: kf.id,
							};
							const isBeingDragged = keyframeDragState.draggingKeyframeIds.has(
								kf.id,
							);
							const kfLeft = timelineTimeToSnappedPixels({
								time: displayedStartTime + kf.time,
								zoomLevel,
							});
							const offsetPx = kfLeft - elementLeft;
							const visualOffset = getVisualOffsetPx({
								indicatorTime: kf.time,
								indicatorOffsetPx: offsetPx,
								isBeingDragged,
								displayedStartTime,
								elementLeft,
							});
							const isSelected = isKeyframeSelected({
								keyframe: keyframeRef,
							});

							return (
								<button
									key={kf.id}
									type="button"
									className={cn(
										"pointer-events-auto absolute top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-grab",
										isBoxSelecting && "pointer-events-none",
									)}
									style={{ left: visualOffset }}
									onMouseDown={(event) => {
										event.stopPropagation();
										onKeyframeMouseDown({
											event,
											keyframes: [keyframeRef],
										});
									}}
									onClick={(event) => {
										event.stopPropagation();
										onKeyframeClick({
											event,
											keyframes: [keyframeRef],
											orderedKeyframes,
											indicatorTime: kf.time,
										});
									}}
									aria-label={t("timeline.selectKeyframe")}
								>
									<HugeiconsIcon
										icon={KeyframeIcon}
										className={cn(
											"size-3.5 text-black mr-1",
											isSelected ? "fill-primary" : "fill-white",
										)}
										strokeWidth={1.5}
									/>
								</button>
							);
						})}
					</div>
				);
			})}
			{selectionBox && <SelectionBox bounds={selectionBox.bounds} />}
		</div>
	);
}

interface ElementContentProps {
	element: TimelineElementType;
	track: TimelineTrack;
	elementWidthPx: number;
	elementLeftPx: number;
}

const ELEMENT_TYPE_ICONS: Record<ElementType, IconSvgElement> = {
	video: Video01Icon,
	image: Image01Icon,
	audio: MusicNote01Icon,
	text: TextIcon,
	sticker: SmileIcon,
	graphic: ShapesIcon,
	effect: MagicWand05Icon,
	html: HtmlFiveIcon,
	code: CodeIcon,
};

/**
 * The icon + name chip itself, on a dark backdrop so it stays readable over
 * white thumbnails and any track colour.
 */
function ElementNameBadge({
	type,
	name,
	trailing,
}: {
	type: ElementType;
	name: string;
	trailing?: ReactNode;
}) {
	return (
		<div className="flex min-w-0 items-center gap-1 rounded-sm bg-black/55 px-1.5 py-0.5">
			<HugeiconsIcon
				icon={ELEMENT_TYPE_ICONS[type]}
				className="size-4 shrink-0 text-white"
			/>
			<span className="truncate text-xs text-white">{name}</span>
			{trailing}
		</div>
	);
}

/**
 * Every element's leading header: type icon + name, so a clip can be matched
 * back to the panel it came from. Media elements and fx assets (html/code,
 * backed by a library .ocfx) pass their asset name; the rest pass the name the
 * system shows in its panel.
 */
function ElementHeader({
	type,
	name,
	trailing,
}: {
	type: ElementType;
	name: string;
	trailing?: ReactNode;
}) {
	return (
		<div className="flex size-full items-center justify-start pl-2">
			<ElementNameBadge type={type} name={name} trailing={trailing} />
		</div>
	);
}

function TextElementContent() {
	const t = useT();
	return <ElementHeader type="text" name={t("timeline.typeText")} />;
}

function EffectElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "effect" }>;
}) {
	const t = useT();
	const definition = effectsRegistry.has(element.effectType)
		? effectsRegistry.get(element.effectType)
		: null;
	const summary = definition
		? buildEffectParamSummary({ definition, params: element.params })
		: null;

	return (
		<ElementHeader
			type="effect"
			name={definition?.name ?? t("timeline.typeEffect")}
			trailing={
				summary !== null ? (
					<span className="shrink-0 text-xs text-white/70">{summary}</span>
				) : null
			}
		/>
	);
}

function HtmlElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "html" }>;
}) {
	const t = useT();
	return (
		<ElementHeader type="html" name={element.name || t("timeline.typeHtml")} />
	);
}

function CodeElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "code" }>;
}) {
	const t = useT();
	return (
		<ElementHeader type="code" name={element.name || t("timeline.typeCode")} />
	);
}

function StickerElementContent() {
	const t = useT();
	return <ElementHeader type="sticker" name={t("timeline.typeSticker")} />;
}

function GraphicElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "graphic" }>;
}) {
	const t = useT();
	registerDefaultGraphics();
	const definition = graphicsRegistry.has(element.definitionId)
		? graphicsRegistry.get(element.definitionId)
		: null;

	return (
		<ElementHeader
			type="graphic"
			name={definition?.name ?? t("timeline.typeGraphic")}
		/>
	);
}

function AudioElementContent({
	element,
	trackId,
	elementWidthPx,
	elementLeftPx,
}: {
	element: AudioElement;
	trackId: string;
	elementWidthPx: number;
	elementLeftPx: number;
}) {
	const pixelsPerSecond = useContext(PixelsPerSecondContext);
	if (pixelsPerSecond === null) {
		throw new Error(
			"AudioElementContent must be rendered inside PixelsPerSecondContext.Provider",
		);
	}
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const mediaAsset =
		element.sourceType === "upload"
			? (mediaAssets.find((asset) => asset.id === element.mediaId) ?? null)
			: null;

	const audioBuffer =
		element.sourceType === "library" ? element.buffer : undefined;
	const audioUrl =
		element.sourceType === "library" ? element.sourceUrl : mediaAsset?.url;
	const sourceFile =
		element.sourceType === "upload" ? mediaAsset?.file : undefined;
	const sourceKey =
		element.sourceType === "upload"
			? buildWaveformSourceKey({ kind: "media", id: element.mediaId })
			: buildWaveformSourceKey({ kind: "library", id: element.sourceUrl });
	const mediaLabel = mediaAsset?.name ?? element.name;
	const gainSamples = useMemo(
		() =>
			buildWaveformGainSamples({
				element,
				count: WAVEFORM_GAIN_SAMPLE_COUNT,
			}),
		[element],
	);
	if (audioBuffer || audioUrl || sourceFile) {
		return (
			<div className="group/audio relative size-full">
				<MediaElementHeader type="audio" name={mediaLabel} />
				<div className="absolute inset-x-0 top-5 bottom-0 overflow-hidden">
					<AudioWaveform
						sourceKey={sourceKey}
						sourceFile={sourceFile}
						audioBuffer={audioBuffer}
						audioUrl={audioUrl}
						gainSamples={gainSamples}
						pixelsPerSecond={pixelsPerSecond}
						clipDurationSec={element.duration / TICKS_PER_SECOND}
						retime={element.retime}
						sourceStartSec={element.trimStart / TICKS_PER_SECOND}
						elementLeftPx={elementLeftPx}
						elementWidthPx={elementWidthPx}
						color={TIMELINE_TRACK_THEME.audio.waveformColor}
					/>
					<AudioVolumeLine element={element} trackId={trackId} />
				</div>
			</div>
		);
	}

	return (
		<div className="group/audio relative size-full">
			<ElementHeader type="audio" name={element.name} />
			<AudioVolumeLine element={element} trackId={trackId} />
		</div>
	);
}

const TRANSITION_LABEL_KEYS = {
	none: "properties.transitionNone",
	fade: "properties.transitionFade",
	black: "properties.transitionBlack",
	zoom: "properties.transitionZoom",
	"slide-left": "properties.transitionSlideLeft",
	"slide-right": "properties.transitionSlideRight",
	custom: "properties.transitionType",
} as const;

function getEffectDisplayName({ effectType }: { effectType: string }): string {
	return effectsRegistry.has(effectType)
		? effectsRegistry.get(effectType).name
		: effectType;
}

/** Effects and transitions attached to an element, for display only. */
function getElementAttachments({
	element,
}: {
	element: TimelineElementType;
}): { effectName: string; effectId: string; enabled: boolean }[] {
	if (!isVisualElement(element)) {
		return [];
	}
	return (element.effects ?? []).map((effect) => ({
		effectId: effect.id,
		effectName: getEffectDisplayName({ effectType: effect.type }),
		enabled: effect.enabled,
	}));
}

function hasActiveTransition({ element }: { element: TimelineElementType }) {
	return isActiveTransition(
		buildTransitionFromParams({ params: element.params }),
	);
}

/** Height of the name badge row (`h-5`), reserved so chips never take row 1. */
const ATTACHMENT_NAME_ROW_PX = 20;
/** Chip row height: `text-xs` line height with no vertical padding. */
const ATTACHMENT_CHIP_ROW_PX = 16;
/** Gap between rows. */
const ATTACHMENT_ROW_GAP_PX = 4;

/**
 * Read-only chips naming what is attached to this element: clip effects and
 * the transition driven by its `transition.*` params. Removal lives in the
 * context menu, so these stay display-only.
 *
 * Rows are fixed height and content follows the row index: row 1 always
 * belongs to the name badge and is left empty, chips fill rows 2, 3, 4... in
 * order. How many rows a column gets is derived from the element's height, so
 * a taller track fits more chips per column and a shorter one fewer; whatever
 * does not fit starts a new column on the right. A column's rows line up with
 * every other column's, and a short last column simply leaves its lower rows
 * empty rather than drifting towards the middle.
 */
function ElementAttachmentHints({
	element,
	elementHeightPx,
}: {
	element: TimelineElementType;
	elementHeightPx: number;
}) {
	const t = useT();
	const attachments = getElementAttachments({ element });
	const transition = buildTransitionFromParams({ params: element.params });
	const showTransition = isActiveTransition(transition);

	if (attachments.length === 0 && !showTransition) {
		return null;
	}

	const chips: {
		key: string;
		icon: IconSvgElement;
		label: string;
		dimmed: boolean;
	}[] = attachments.map((attachment) => ({
		key: attachment.effectId,
		icon: MagicWand05Icon,
		label: attachment.effectName,
		dimmed: !attachment.enabled,
	}));
	if (showTransition) {
		chips.push({
			key: "transition",
			icon: TransitionLeftIcon,
			label: t(TRANSITION_LABEL_KEYS[transition.type]),
			dimmed: false,
		});
	}

	const availableHeight = elementHeightPx - ATTACHMENT_NAME_ROW_PX;
	const rowsPerColumn = Math.max(
		1,
		Math.floor(
			(availableHeight + ATTACHMENT_ROW_GAP_PX) /
				(ATTACHMENT_CHIP_ROW_PX + ATTACHMENT_ROW_GAP_PX),
		),
	);

	const columns: (typeof chips)[] = [];
	for (let i = 0; i < chips.length; i += rowsPerColumn) {
		columns.push(chips.slice(i, i + rowsPerColumn));
	}

	return (
		<div className="pointer-events-none absolute top-0 bottom-0 left-2 flex items-stretch gap-x-1.5">
			{columns.map((column) => (
				<div
					key={column[0].key}
					className="grid min-w-0 content-start"
					style={{
						gridTemplateRows: `${ATTACHMENT_NAME_ROW_PX}px repeat(${rowsPerColumn}, ${ATTACHMENT_CHIP_ROW_PX}px)`,
						rowGap: `${ATTACHMENT_ROW_GAP_PX}px`,
					}}
				>
					<span aria-hidden />
					{column.map((chip) => (
						<span
							key={chip.key}
							className={cn(
								"flex h-4 max-w-full min-w-0 items-center gap-1 self-start rounded-sm bg-black/55 px-1.5",
								chip.dimmed && "opacity-50",
							)}
						>
							<HugeiconsIcon
								icon={chip.icon}
								className="size-3 shrink-0 text-white"
							/>
							<span className="truncate text-xs text-white">
								{chip.label}
							</span>
						</span>
					))}
				</div>
			))}
		</div>
	);
}

function TiledMediaContent({
	element,
	track,
	elementWidthPx,
	elementLeftPx,
}: {
	element: VideoElement | ImageElement;
	track: TimelineTrack;
	elementWidthPx: number;
	elementLeftPx: number;
}) {
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const mediaAsset = mediaAssets.find((asset) => asset.id === element.mediaId);

	return (
		<>
			{element.type === "video" ? (
				<VideoFilmstrip
					mediaId={element.mediaId}
					file={mediaAsset?.file}
					fallbackUrl={mediaAsset?.thumbnailUrl}
					startTime={element.trimStart / TICKS_PER_SECOND}
					endTime={getVisibleSourceEndSeconds({ element })}
					tileWidth={getTrackHeight({ type: track.type }) * THUMBNAIL_ASPECT_RATIO}
					elementWidthPx={elementWidthPx}
					elementLeftPx={elementLeftPx}
				/>
			) : (
				<StaticMediaContent
					imageUrl={mediaAsset?.thumbnailUrl ?? mediaAsset?.url}
					track={track}
				/>
			)}
			<MediaElementHeader
				type={element.type}
				name={mediaAsset?.name ?? element.name}
			/>
		</>
	);
}

// `trimStart`/`trimEnd` are amounts trimmed off the source, not absolute
// timestamps: `trimStart + duration*rate + trimEnd == sourceDuration`, so the
// visible source range ends at `sourceDuration - trimEnd`.
function getVisibleSourceEndSeconds({
	element,
}: {
	element: VideoElement;
}): number {
	if (element.sourceDuration != null) {
		return (element.sourceDuration - element.trimEnd) / TICKS_PER_SECOND;
	}
	const visibleSourceSpan = getSourceTimeAtClipTime({
		clipTime: element.duration,
		retime: element.retime,
	});
	return (element.trimStart + visibleSourceSpan) / TICKS_PER_SECOND;
}

/**
 * Renders thumbnails for the visible slice of a clip only.
 *
 * Previously this laid out a fixed 32 tiles stretched with `flex-1` across the
 * element's full width. On a one-hour clip at high zoom each tile became tens of
 * thousands of pixels wide, which both blurred the image and forced the
 * compositor to rasterize enormous boxes — the main cause of deep-zoom stutter.
 * Now tiles are a constant physical size and only cover the on-screen window, so
 * cost is bounded by viewport width regardless of media duration or zoom.
 */
function VideoFilmstrip({
	mediaId,
	file,
	fallbackUrl,
	startTime,
	endTime,
	tileWidth,
	elementWidthPx,
	elementLeftPx,
}: {
	mediaId: string;
	file?: File;
	fallbackUrl?: string | null;
	startTime: number;
	endTime: number;
	tileWidth: number;
	elementWidthPx: number;
	elementLeftPx: number;
}) {
	const visibleWindow = useElementVisibleWindow({
		elementLeftPx,
		elementWidthPx,
	});

	const tiles = useWindowedFilmstrip({
		mediaId,
		file,
		sourceStartSec: startTime,
		sourceEndSec: endTime,
		elementWidthPx,
		windowLeftPx: visibleWindow.leftPx,
		windowRightPx: visibleWindow.rightPx,
		tileWidthPx: tileWidth,
	});

	if (!visibleWindow.isVisible) {
		return null;
	}

	if (tiles.length === 0) {
		return <StaticMediaContent imageUrl={fallbackUrl} />;
	}

	return (
		<div
			className="absolute inset-0 overflow-hidden"
			style={{ pointerEvents: "none", backgroundColor: "var(--muted)" }}
		>
			{tiles.map((tile) => (
				<div
					key={tile.leftPx}
					className="absolute top-0 bottom-0 bg-cover bg-center"
					style={{
						left: `${tile.leftPx}px`,
						width: `${tile.widthPx}px`,
						backgroundImage: tile.url ? `url(${tile.url})` : undefined,
					}}
				/>
			))}
		</div>
	);
}

function StaticMediaContent({
	imageUrl,
	track,
}: {
	imageUrl?: string | null;
	track?: TimelineTrack;
}) {
	if (!imageUrl) {
		return null;
	}

	const trackHeight = track ? getTrackHeight({ type: track.type }) : undefined;
	const tileWidth = trackHeight
		? trackHeight * THUMBNAIL_ASPECT_RATIO
		: undefined;

	return (
		<div
			className="absolute inset-0"
			style={{
				backgroundColor: "var(--muted)",
				backgroundImage: `url(${imageUrl})`,
				backgroundRepeat: "repeat-x",
				backgroundSize: tileWidth
					? `${tileWidth}px ${trackHeight}px`
					: "cover",
				backgroundPosition: "left center",
				pointerEvents: "none",
			}}
		/>
	);
}

function MediaElementHeader({
	type,
	name,
}: {
	type: ElementType;
	name?: string | null;
}) {
	if (!name) {
		return null;
	}

	return (
		<div className="absolute top-0 left-0 flex h-5 w-full items-center gap-1 pl-2">
			{name && <ElementNameBadge type={type} name={name} />}
		</div>
	);
}

function ElementContent({
	element,
	track,
	elementWidthPx,
	elementLeftPx,
}: ElementContentProps) {
	switch (element.type) {
		case "text":
			return <TextElementContent />;
		case "effect":
			return <EffectElementContent element={element} />;
		case "sticker":
			return <StickerElementContent />;
		case "graphic":
			return <GraphicElementContent element={element} />;
		case "html":
			return <HtmlElementContent element={element} />;
		case "code":
			return <CodeElementContent element={element} />;
		case "audio":
			return (
				<AudioElementContent
					element={element}
					trackId={track.id}
					elementWidthPx={elementWidthPx}
					elementLeftPx={elementLeftPx}
				/>
			);
		case "video":
		case "image":
			return (
				<TiledMediaContent
					element={element}
					track={track}
					elementWidthPx={elementWidthPx}
					elementLeftPx={elementLeftPx}
				/>
			);
	}
}

function CopyMenuItem({ disabled }: { disabled?: boolean }) {
	const t = useT();
	return (
		<ActionMenuItem
			action="copy-selected"
			icon={<HugeiconsIcon icon={Copy01Icon} />}
			disabled={disabled}
		>
			{t("common.copy")}
		</ActionMenuItem>
	);
}

function MuteMenuItem({
	isMultipleSelected,
	isCurrentElementSelected,
	isMuted,
}: {
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
	isMuted: boolean;
}) {
	const t = useT();
	const getIcon = () => {
		if (isMultipleSelected && isCurrentElementSelected) {
			return <HugeiconsIcon icon={VolumeMute02Icon} />;
		}
		return isMuted ? (
			<HugeiconsIcon icon={VolumeOffIcon} />
		) : (
			<HugeiconsIcon icon={VolumeHighIcon} />
		);
	};

	return (
		<ActionMenuItem action="toggle-elements-muted-selected" icon={getIcon()}>
			{isMuted ? t("timeline.unmute") : t("timeline.mute")}
		</ActionMenuItem>
	);
}

function VisibilityMenuItem({
	element,
	isMultipleSelected,
	isCurrentElementSelected,
}: {
	element: TimelineElementType;
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
}) {
	const t = useT();
	const isHidden = canElementBeHidden(element) && element.hidden;

	const getIcon = () => {
		if (isMultipleSelected && isCurrentElementSelected) {
			return <HugeiconsIcon icon={ViewOffSlashIcon} />;
		}
		return isHidden ? (
			<HugeiconsIcon icon={ViewIcon} />
		) : (
			<HugeiconsIcon icon={ViewOffSlashIcon} />
		);
	};

	return (
		<ActionMenuItem
			action="toggle-elements-visibility-selected"
			icon={getIcon()}
		>
			{isHidden ? t("timeline.show") : t("timeline.hide")}
		</ActionMenuItem>
	);
}

function DeleteMenuItem({
	isMultipleSelected,
	isCurrentElementSelected,
	elementType,
	selectedCount,
	disabled,
}: {
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
	elementType: TimelineElementType["type"];
	selectedCount: number;
	disabled?: boolean;
}) {
	const t = useT();
	return (
		<ActionMenuItem
			action="delete-selected"
			variant="destructive"
			icon={<HugeiconsIcon icon={Delete02Icon} />}
			disabled={disabled}
		>
			{isMultipleSelected && isCurrentElementSelected
				? t("timeline.deleteElements", { count: selectedCount })
				: t(
						elementType === "text"
							? "timeline.deleteText"
							: "timeline.deleteClip",
					)}
		</ActionMenuItem>
	);
}

function RippleDeleteMenuItem({
	trackId,
	elementId,
	isMultipleSelected,
	isCurrentElementSelected,
	selectedCount,
	disabled,
}: {
	trackId: string;
	elementId: string;
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
	selectedCount: number;
	disabled?: boolean;
}) {
	const t = useT();
	const editor = useEditor();
	const { selectedElements } = useElementSelection();
	return (
		<ContextMenuItem
			variant="destructive"
			icon={<HugeiconsIcon icon={Delete02Icon} />}
			disabled={disabled}
			onClick={(event: React.MouseEvent) => {
				event.stopPropagation();
				const elements =
					isMultipleSelected && isCurrentElementSelected
						? selectedElements
						: [{ trackId, elementId }];
				editor.timeline.deleteElements({ elements, forceRipple: true });
			}}
		>
			{isMultipleSelected && isCurrentElementSelected
				? `${t("timeline.rippleDelete")} (${selectedCount})`
				: t("timeline.rippleDelete")}
		</ContextMenuItem>
	);
}

/**
 * Removal entries for what is attached to this element: one per clip effect
 * plus the transition, mirroring the read-only hints on the element header.
 */
function AttachmentMenuItems({
	element,
	trackId,
	disabled,
}: {
	element: TimelineElementType;
	trackId: string;
	disabled?: boolean;
}) {
	const t = useT();
	const editor = useEditor();
	const attachments = getElementAttachments({ element });
	const showTransition = hasActiveTransition({ element });

	if (attachments.length === 0 && !showTransition) {
		return null;
	}

	return (
		<>
			{attachments.map((attachment) => (
				<ContextMenuItem
					key={attachment.effectId}
					icon={<HugeiconsIcon icon={MagicWand05Icon} />}
					disabled={disabled}
					onClick={(event: React.MouseEvent) => {
						event.stopPropagation();
						editor.timeline.removeClipEffect({
							trackId,
							elementId: element.id,
							effectId: attachment.effectId,
						});
					}}
				>
					{t("properties.removeEffect", { name: attachment.effectName })}
				</ContextMenuItem>
			))}
			{showTransition && (
				<ContextMenuItem
					icon={<HugeiconsIcon icon={TransitionLeftIcon} />}
					disabled={disabled}
					onClick={(event: React.MouseEvent) => {
						event.stopPropagation();
						editor.timeline.updateElements({
							updates: [
								{
									trackId,
									elementId: element.id,
									patch: { params: { "transition.type": "none" } },
								},
							],
						});
					}}
				>
					{t("timeline.removeTransition")}
				</ContextMenuItem>
			)}
		</>
	);
}

function ActionMenuItem({
	action,
	children,
	...props
}: Omit<ComponentProps<typeof ContextMenuItem>, "onClick" | "textRight"> & {
	action: TActionWithOptionalArgs;
	children: ReactNode;
}) {
	return (
		<ContextMenuItem
			onClick={(event: React.MouseEvent) => {
				event.stopPropagation();
				invokeAction(action);
			}}
			textRight={getDisplayShortcut({ action })}
			{...props}
		>
			{children}
		</ContextMenuItem>
	);
}
