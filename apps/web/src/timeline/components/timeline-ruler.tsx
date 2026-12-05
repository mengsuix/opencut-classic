import { memo, type JSX } from "react";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { BASE_TIMELINE_PIXELS_PER_SECOND } from "@/timeline/scale";
import { mediaTimeToSeconds } from "opencut-wasm";
import { TICKS_PER_SECOND } from "@/wasm";
import { TIMELINE_RULER_HEIGHT_PX } from "./layout";
import { DEFAULT_FPS } from "@/fps/defaults";
import { useEditor } from "@/editor/use-editor";
import { useUserMarksStore } from "@/editor/user-marks-store";
import { useAiChatStore } from "@/editor/ai/ai-chat-store";
import { getRulerConfig, shouldShowLabel } from "@/timeline/ruler-utils";
import { useQuantizedTimelineViewport } from "@/timeline/hooks/use-timeline-viewport";
import { TimelineTick } from "./timeline-tick";
import { TIMELINE_LAYERS } from "./layers";
import { cn } from "@/utils/ui";
import { useT } from "@/i18n";

/**
 * Fixed overscan in pixels. This used to be a fraction of `scrollLeft`, which
 * meant the buffer — and therefore the number of rendered ticks — grew without
 * bound as you scrolled into a long timeline. A constant keeps tick count a
 * function of viewport width only.
 */
const RULER_OVERSCAN_PX = 400;

interface TimelineRulerProps {
	zoomLevel: number;
	dynamicTimelineWidth: number;
	rulerRef: React.Ref<HTMLDivElement>;
	handleTimelineContentClick: (e: React.MouseEvent) => void;
	handleRulerTrackingMouseDown: (e: React.MouseEvent) => void;
	handleRulerMouseDown: (e: React.MouseEvent) => void;
}

export const TimelineRuler = memo(function TimelineRuler({
	zoomLevel,
	dynamicTimelineWidth,
	rulerRef,
	handleTimelineContentClick,
	handleRulerTrackingMouseDown,
	handleRulerMouseDown,
}: TimelineRulerProps) {
	const t = useT();
	const durationTicks = useEditor((e) => e.timeline.getTotalDuration());
	const durationSeconds = mediaTimeToSeconds({ time: durationTicks });
	const pixelsPerSecond = BASE_TIMELINE_PIXELS_PER_SECOND * zoomLevel;
	const references = useAiChatStore((s) => s.references);
	// Point marks render through the same band path as ranges: a zero-width
	// band is just the two borders, i.e. a hairline at that moment.
	const marks = references.flatMap((reference) => {
		if (reference.kind === "time-range") {
			return [
				{
					refId: reference.refId,
					startTime: reference.startTime,
					endTime: reference.endTime,
				},
			];
		}
		if (reference.kind === "time-point") {
			return [
				{
					refId: reference.refId,
					startTime: reference.time,
					endTime: reference.time,
				},
			];
		}
		return [];
	});
	const draftTimeRange = useUserMarksStore((s) => s.draftTimeRange);
	const removeReference = useAiChatStore((s) => s.removeReference);
	const isRangeMarking = useUserMarksStore((s) => s.isRangeMarking);
	const visibleDurationSeconds = dynamicTimelineWidth / pixelsPerSecond;
	const effectiveDurationSeconds = Math.max(
		durationSeconds,
		visibleDurationSeconds,
	);
	const fps =
		useEditor((e) => e.project.getActiveOrNull()?.settings.fps) ?? DEFAULT_FPS;
	const { labelIntervalSeconds, tickIntervalSeconds } = getRulerConfig({
		zoomLevel,
		fps,
	});
	const tickCount =
		Math.ceil(effectiveDurationSeconds / tickIntervalSeconds) + 1;

	const { scrollLeft, viewportWidth } = useQuantizedTimelineViewport();

	const visibleStartTimeSeconds = Math.max(
		0,
		(scrollLeft - RULER_OVERSCAN_PX) / pixelsPerSecond,
	);
	const visibleEndTimeSeconds =
		(scrollLeft + viewportWidth + RULER_OVERSCAN_PX) / pixelsPerSecond;

	const startTickIndex = Math.max(
		0,
		Math.floor(visibleStartTimeSeconds / tickIntervalSeconds),
	);
	const endTickIndex = Math.min(
		tickCount - 1,
		Math.ceil(visibleEndTimeSeconds / tickIntervalSeconds),
	);

	const timelineTicks: Array<JSX.Element> = [];
	for (
		let tickIndex = startTickIndex;
		tickIndex <= endTickIndex;
		tickIndex += 1
	) {
		const timeSeconds = tickIndex * tickIntervalSeconds;
		if (timeSeconds > effectiveDurationSeconds) break;

		const timeTicks = Math.round(timeSeconds * TICKS_PER_SECOND);
		const showLabel = shouldShowLabel({
			time: timeSeconds,
			labelIntervalSeconds,
		});
		timelineTicks.push(
			<TimelineTick
				key={tickIndex}
				time={timeTicks}
				timeInSeconds={timeSeconds}
				zoomLevel={zoomLevel}
				fps={fps}
				showLabel={showLabel}
			/>,
		);
	}

	return (
		<div
			role="slider"
			tabIndex={0}
			aria-label={t("timeline.timelineRuler")}
			aria-valuemin={0}
			aria-valuemax={effectiveDurationSeconds}
			aria-valuenow={0}
			className="relative flex-1 overflow-x-visible"
			style={{ height: TIMELINE_RULER_HEIGHT_PX }}
			onClick={(event) => {
				// Ruler seek already happens on mousedown via playhead scrubbing.
				// Forwarding the follow-up click re-enters the selection-clearing path.
				if (event.target === event.currentTarget) {
					handleTimelineContentClick(event);
				}
			}}
			onMouseDown={handleRulerTrackingMouseDown}
			onKeyDown={() => {}}
		>
			<div
				role="none"
				ref={rulerRef}
				className={cn(
					"relative select-none",
					isRangeMarking ? "cursor-crosshair" : "cursor-default",
				)}
				style={{
					height: TIMELINE_RULER_HEIGHT_PX,
					width: `${dynamicTimelineWidth}px`,
				}}
				onMouseDown={handleRulerMouseDown}
			>
				{marks.map((mark) => {
					const width = (mark.endTime - mark.startTime) * pixelsPerSecond;
					const isPoint = mark.startTime === mark.endTime;
					return (
						<div
							key={mark.refId}
							className="bg-primary/25 pointer-events-none absolute inset-y-0 border-x border-primary/60"
							title={
								isPoint
									? `${mark.startTime.toFixed(2)}s`
									: `${mark.startTime.toFixed(2)}s – ${mark.endTime.toFixed(2)}s`
							}
							style={{
								left: `${mark.startTime * pixelsPerSecond}px`,
								width: `${width}px`,
							}}
						>
							{/* Always render the clear button — bands narrower than
								the button itself would otherwise be impossible to
								remove. Narrow bands push it just outside the band. */}
							<button
								type="button"
								data-user-mark-action
								aria-label={t("timeline.clearTimeRangeMark")}
								title={t("timeline.clearTimeRangeMark")}
								className={cn(
									"bg-background text-foreground pointer-events-auto absolute top-1/2 flex size-3.5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm border",
									width >= 36 ? "right-0.5" : "-right-4",
								)}
								style={{
									// The playhead's drag handle (z = playhead) sits at the
									// same spot when the band ends at the playhead — lift the
									// button above it so clicks reach it, not the handle.
									zIndex: TIMELINE_LAYERS.playhead + 1,
								}}
								onMouseDown={(event) => event.stopPropagation()}
								onClick={() => removeReference({ refId: mark.refId })}
							>
								<HugeiconsIcon icon={Cancel01Icon} className="size-2.5" />
							</button>
							{/* Narrow bands can't fit the label inside — push it out to
								the left of the band instead of hiding it. */}
							<span
								className={cn(
									"bg-background text-foreground pointer-events-none absolute top-1/2 flex h-3.5 min-w-3.5 -translate-y-1/2 items-center justify-center rounded-sm border px-0.5 text-[9px] leading-none font-medium",
									width >= 36 ? "left-0.5" : "-left-4",
								)}
							>
								{mark.refId}
							</span>
						</div>
					);
				})}
				{draftTimeRange && (
					<div
						className="bg-primary/25 pointer-events-none absolute inset-y-0 border-x border-primary/60"
						style={{
							left: `${draftTimeRange.startTime * pixelsPerSecond}px`,
							width: `${(draftTimeRange.endTime - draftTimeRange.startTime) * pixelsPerSecond}px`,
						}}
					/>
				)}
				{timelineTicks}
			</div>
		</div>
	);
});
