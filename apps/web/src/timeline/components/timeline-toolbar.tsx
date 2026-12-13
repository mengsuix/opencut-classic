import { memo, useEffect } from "react";
import { useEditor } from "@/editor/use-editor";
import { registerCanceller } from "@/editor/cancel-interaction";
import { useElementSelection } from "@/timeline/hooks/element/use-element-selection";
import {
	TooltipProvider,
	Tooltip,
	TooltipTrigger,
	TooltipContent,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
	SplitButton,
	SplitButtonLeft,
	SplitButtonRight,
	SplitButtonSeparator,
} from "@/components/ui/split-button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Slider } from "@/components/ui/slider";
import { TIMELINE_ZOOM_BUTTON_FACTOR } from "./interaction";
import { TIMELINE_ZOOM_MAX } from "@/timeline/scale";
import { sliderToZoom, zoomToSlider } from "@/timeline/zoom-utils";
import { ScenesView } from "@/components/editor/scenes-view";
import { type TActionWithOptionalArgs, invokeAction } from "@/actions";
import {
	canToggleSourceAudio,
	getSourceAudioActionLabel,
	isSourceAudioSeparated,
} from "@/timeline/audio-separation";
import { hasMediaId } from "@/timeline";
import { cn } from "@/utils/ui";
import { useTimelineStore } from "@/timeline/timeline-store";
import { useUserMarksStore } from "@/editor/user-marks-store";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
	CursorAddSelection01Icon,
	Delete02Icon,
	SnowIcon,
	ScissorIcon,
	MagnetIcon,
	SearchAddIcon,
	SearchMinusIcon,
	Copy01Icon,
	AudioWave01Icon,
	AudioWave02Icon,
	Layers01Icon,
	Chart03Icon,
	PanelLeftIcon,
	PanelRightIcon,
	Undo02Icon,
	Redo02Icon,
	Clock01Icon,
	PlusSignIcon,
	PreviousIcon,
	FocusPointIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { OcRippleIcon } from "@/components/icons";
import { GraphEditorPopover } from "./graph-editor/popover";
import { PopoverTrigger } from "@/components/ui/popover";
import { useGraphEditorController } from "./graph-editor/use-controller";
import { HistoryPopover } from "./history-popover";
import { GenerateCaptionsButton } from "@/subtitles/components/generate-captions-button";
import { useT } from "@/i18n";

export const ADDABLE_TRACK_TYPES = [
	{ type: "video", labelKey: "timeline.videoTrack" },
	{ type: "text", labelKey: "timeline.textTrack" },
	{ type: "graphic", labelKey: "timeline.graphicTrack" },
	{ type: "audio", labelKey: "timeline.audioTrack" },
] as const;

export type AddableTrackType = (typeof ADDABLE_TRACK_TYPES)[number]["type"];

export const TimelineToolbar = memo(function TimelineToolbar({
	zoomLevel,
	minZoom,
	setZoomLevel,
	onAddTrack,
	onLocatePlayhead,
}: {
	zoomLevel: number;
	minZoom: number;
	setZoomLevel: ({ zoom }: { zoom: number }) => void;
	onAddTrack: (type: AddableTrackType) => void;
	onLocatePlayhead: () => void;
}) {
	const handleZoom = ({ direction }: { direction: "in" | "out" }) => {
		const newZoomLevel =
			direction === "in"
				? Math.min(TIMELINE_ZOOM_MAX, zoomLevel * TIMELINE_ZOOM_BUTTON_FACTOR)
				: Math.max(minZoom, zoomLevel / TIMELINE_ZOOM_BUTTON_FACTOR);
		setZoomLevel({ zoom: newZoomLevel });
	};

	return (
		<ScrollArea className="scrollbar-hidden">
			<div className="flex h-10 items-center justify-between border-b px-2 py-1">
				<ToolbarLeftSection
					onAddTrack={onAddTrack}
					onLocatePlayhead={onLocatePlayhead}
				/>

				<SceneSelector />

				<ToolbarRightSection
					zoomLevel={zoomLevel}
					minZoom={minZoom}
					onZoomChange={(zoom) => setZoomLevel({ zoom })}
					onZoom={handleZoom}
				/>
			</div>
		</ScrollArea>
	);
});

// Neither section depends on zoom; memoized so a zoom step (which re-renders
// the toolbar for the slider) doesn't re-render dozens of tooltip/popover roots.
const ToolbarLeftSection = memo(function ToolbarLeftSection({
	onAddTrack,
	onLocatePlayhead,
}: {
	onAddTrack: (type: AddableTrackType) => void;
	onLocatePlayhead: () => void;
}) {
	const t = useT();
	const editor = useEditor();
	const canUndo = useEditor((e) => e.command.canUndo());
	const canRedo = useEditor((e) => e.command.canRedo());
	const mediaAssets = useEditor((currentEditor) =>
		currentEditor.media.getAssets(),
	);
	const { selectedElements } = useElementSelection();
	const graphEditor = useGraphEditorController();
	const isRangeMarking = useUserMarksStore((s) => s.isRangeMarking);
	const setRangeMarking = useUserMarksStore((s) => s.setRangeMarking);

	// Each drag exits the mode on mouseup (marking another range requires
	// pressing the button again); Escape also exits — without clearing the
	// element selection — and discards any in-progress draft.
	useEffect(() => {
		if (!isRangeMarking) return;
		return registerCanceller({ fn: () => setRangeMarking(false) });
	}, [isRangeMarking, setRangeMarking]);

	const selectedElement =
		selectedElements.length === 1
			? (editor.timeline.getElementsWithTracks({
					elements: selectedElements,
				})[0] ?? null)
			: null;
	const selectedMediaAsset = (() => {
		if (!selectedElement) {
			return null;
		}

		const { element } = selectedElement;
		if (!hasMediaId(element)) {
			return null;
		}

		return mediaAssets.find((asset) => asset.id === element.mediaId) ?? null;
	})();
	const canToggleSelectedSourceAudio =
		!!selectedElement &&
		canToggleSourceAudio(selectedElement.element, selectedMediaAsset);
	const sourceAudioLabel =
		selectedElement?.element.type === "video"
			? getSourceAudioActionLabel({
					element: selectedElement.element,
				})
			: t("timeline.extractAudio");
	// Disabled buttons explain why instead of repeating the action name, so a
	// greyed-out button never looks broken.
	const sourceAudioTooltip = canToggleSelectedSourceAudio
		? sourceAudioLabel
		: selectedElement?.element.type === "video"
			? t("timeline.errSourceAudioNoTrack")
			: t("timeline.errSourceAudioSelectVideo");
	const isSelectedSourceAudioSeparated =
		selectedElement?.element.type === "video" &&
		isSourceAudioSeparated({
			element: selectedElement.element,
		});
	const hasSelectedElements = selectedElements.length > 0;

	const handleAction = ({
		action,
		event,
	}: {
		action: TActionWithOptionalArgs;
		event: React.MouseEvent;
	}) => {
		event.stopPropagation();
		invokeAction(action);
	};

	return (
		<div className="flex items-center gap-1">
			<TooltipProvider delayDuration={500}>
				<ToolbarButton
					icon={<HugeiconsIcon icon={PreviousIcon} />}
					tooltip={t("shell.actionGotoStart")}
					onClick={({ event }) => handleAction({ action: "goto-start", event })}
				/>

				<ToolbarButton
					icon={<HugeiconsIcon icon={FocusPointIcon} />}
					tooltip={t("timeline.locatePlayhead")}
					onClick={({ event }) => {
						event.stopPropagation();
						onLocatePlayhead();
					}}
				/>

				<div className="bg-border mx-1 h-6 w-px" />

				<ToolbarButton
					icon={<HugeiconsIcon icon={Undo02Icon} />}
					tooltip="撤销"
					disabled={!canUndo}
					onClick={() => editor.command.undo()}
				/>

				<ToolbarButton
					icon={<HugeiconsIcon icon={Redo02Icon} />}
					tooltip="重做"
					disabled={!canRedo}
					onClick={() => editor.command.redo()}
				/>

				<HistoryPopover>
					<ToolbarButton
						icon={<HugeiconsIcon icon={Clock01Icon} />}
						tooltip="编辑历史"
						buttonWrapper={(button) => (
							<PopoverTrigger asChild>{button}</PopoverTrigger>
						)}
					/>
				</HistoryPopover>

				<div className="bg-border mx-1 h-6 w-px" />

				<DropdownMenu>
					<ToolbarButton
						icon={<HugeiconsIcon icon={PlusSignIcon} />}
						tooltip={t("timeline.addTrack")}
						buttonWrapper={(button) => (
							<DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
						)}
					/>
					<DropdownMenuContent align="start">
						{ADDABLE_TRACK_TYPES.map(({ type, labelKey }) => (
							<DropdownMenuItem key={type} onClick={() => onAddTrack(type)}>
								{t(labelKey)}
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>

				<div className="bg-border mx-1 h-6 w-px" />

				<ToolbarButton
					icon={<HugeiconsIcon icon={ScissorIcon} />}
					tooltip={t("timeline.splitElement")}
					disabled={!hasSelectedElements}
					onClick={({ event }) => handleAction({ action: "split", event })}
				/>

				<ToolbarButton
					icon={<HugeiconsIcon icon={PanelLeftIcon} />}
					tooltip={t("timeline.splitLeft")}
					disabled={!hasSelectedElements}
					onClick={({ event }) => handleAction({ action: "split-left", event })}
				/>

				<ToolbarButton
					icon={<HugeiconsIcon icon={PanelRightIcon} />}
					tooltip={t("timeline.splitRight")}
					disabled={!hasSelectedElements}
					onClick={({ event }) =>
						handleAction({ action: "split-right", event })
					}
				/>

				<div className="bg-border mx-1 h-6 w-px" />

				<ToolbarButton
					icon={
						<HugeiconsIcon
							icon={
								isSelectedSourceAudioSeparated
									? AudioWave02Icon
									: AudioWave01Icon
							}
						/>
					}
					tooltip={sourceAudioTooltip}
					disabled={!canToggleSelectedSourceAudio}
					onClick={({ event }) =>
						handleAction({ action: "toggle-source-audio", event })
					}
				/>

				<GenerateCaptionsButton />

				<ToolbarButton
					icon={<HugeiconsIcon icon={Copy01Icon} />}
					tooltip={t("timeline.duplicateElement")}
					disabled={!hasSelectedElements}
					onClick={({ event }) =>
						handleAction({ action: "duplicate-selected", event })
					}
				/>

				<ToolbarButton
					icon={<HugeiconsIcon icon={SnowIcon} />}
					tooltip={t("timeline.freezeFrame")}
					disabled={selectedElement?.element.type !== "video"}
					onClick={({ event }) => handleAction({ action: "freeze-frame", event })}
				/>

				<ToolbarButton
					icon={<HugeiconsIcon icon={Delete02Icon} />}
					tooltip={t("timeline.deleteElement")}
					disabled={!hasSelectedElements}
					onClick={({ event }) =>
						handleAction({ action: "delete-selected", event })
					}
				/>

				<div className="bg-border mx-1 h-6 w-px" />

				<ToolbarButton
					icon={<HugeiconsIcon icon={CursorAddSelection01Icon} />}
					isActive={isRangeMarking}
					tooltip={t("timeline.rangeMark")}
					onClick={() => setRangeMarking(!isRangeMarking)}
				/>

				<div className="bg-border mx-1 h-6 w-px" />

				<GraphEditorPopover
					open={graphEditor.open}
					onOpenChange={graphEditor.onOpenChange}
					value={
						graphEditor.state.status === "ready"
							? graphEditor.state.cubicBezier
							: null
					}
					message={graphEditor.state.message}
					componentOptions={graphEditor.state.componentOptions}
					activeComponentKey={graphEditor.state.activeComponentKey}
					onActiveComponentKeyChange={graphEditor.onActiveComponentKeyChange}
					onPreviewValue={graphEditor.onPreviewValue}
					onCommitValue={graphEditor.onCommitValue}
					onCancelPreview={graphEditor.onCancelPreview}
				>
					<ToolbarButton
						icon={<HugeiconsIcon icon={Chart03Icon} />}
						tooltip={graphEditor.tooltip}
						disabled={!graphEditor.canOpen}
						buttonWrapper={(button) =>
							graphEditor.canOpen ? (
								<PopoverTrigger asChild>{button}</PopoverTrigger>
							) : (
								button
							)
						}
					/>
				</GraphEditorPopover>
			</TooltipProvider>
		</div>
	);
});

const SceneSelector = memo(function SceneSelector() {
	const t = useT();
	// Subscribed explicitly: this component is memoized, so it can no longer
	// rely on a parent re-render to pick up a scene switch or rename.
	const currentSceneName = useEditor((e) => {
		const scene = e.scenes.getActiveSceneOrNull();
		return scene?.isMain ? t("timeline.mainScene") : scene?.name;
	});

	return (
		<div>
			<ScenesView>
				<SplitButton className="border-foreground/10 border">
					<SplitButtonLeft
						aria-label={t("timeline.sceneList")}
						onClick={() => {}}
					>
						{currentSceneName || t("timeline.noScene")}
					</SplitButtonLeft>
					<SplitButtonSeparator />
					<SplitButtonRight
						aria-label={t("timeline.sceneList")}
						onClick={() => {}}
					>
						<HugeiconsIcon icon={Layers01Icon} className="size-4" />
					</SplitButtonRight>
				</SplitButton>
			</ScenesView>
		</div>
	);
});

function ToolbarRightSection({
	zoomLevel,
	minZoom,
	onZoomChange,
	onZoom,
}: {
	zoomLevel: number;
	minZoom: number;
	onZoomChange: (zoom: number) => void;
	onZoom: (options: { direction: "in" | "out" }) => void;
}) {
	const t = useT();
	const snappingEnabled = useTimelineStore((s) => s.snappingEnabled);
	const rippleEditingEnabled = useTimelineStore((s) => s.rippleEditingEnabled);
	const toggleSnapping = useTimelineStore((s) => s.toggleSnapping);
	const toggleRippleEditing = useTimelineStore((s) => s.toggleRippleEditing);

	return (
		<div className="flex items-center gap-1">
			<TooltipProvider delayDuration={500}>
				<ToolbarButton
					icon={<HugeiconsIcon icon={MagnetIcon} />}
					isActive={snappingEnabled}
					tooltip={t("timeline.autoSnapping")}
					onClick={() => toggleSnapping()}
				/>

				<ToolbarButton
					icon={<OcRippleIcon size={24} className="scale-110" />}
					isActive={rippleEditingEnabled}
					tooltip={t("timeline.rippleEditing")}
					onClick={() => toggleRippleEditing()}
				/>
			</TooltipProvider>

			<div className="bg-border mx-1 h-6 w-px" />

			<div className="flex items-center gap-1">
				<Button
					variant="text"
					size="icon"
					aria-label={t("timeline.zoomOut")}
					title={t("timeline.zoomOut")}
					onClick={() => onZoom({ direction: "out" })}
				>
					<HugeiconsIcon icon={SearchMinusIcon} />
				</Button>
				<Slider
					className="w-28"
					value={[zoomToSlider({ zoomLevel, minZoom })]}
					onValueChange={(values) =>
						onZoomChange(sliderToZoom({ sliderPosition: values[0], minZoom }))
					}
					min={0}
					max={1}
					step={0.005}
				/>
				<Button
					variant="text"
					size="icon"
					aria-label={t("timeline.zoomIn")}
					title={t("timeline.zoomIn")}
					onClick={() => onZoom({ direction: "in" })}
				>
					<HugeiconsIcon icon={SearchAddIcon} />
				</Button>
			</div>
		</div>
	);
}

function ToolbarButton({
	icon,
	tooltip,
	onClick,
	disabled,
	isActive,
	buttonWrapper,
	className,
}: {
	icon: React.ReactNode;
	tooltip: string;
	onClick?: ({ event }: { event: React.MouseEvent }) => void;
	disabled?: boolean;
	isActive?: boolean;
	buttonWrapper?: (button: React.ReactElement) => React.ReactElement;
	className?: string;
}) {
	const button = (
		<Button
			variant={isActive ? "secondary" : "text"}
			size="icon"
			disabled={disabled}
			aria-label={tooltip}
			aria-pressed={isActive}
			onClick={onClick ? (event) => onClick({ event }) : undefined}
			className={cn(
				"rounded-sm",
				// Button 基础样式自带 disabled:opacity-50，同特异性下会盖掉普通 opacity 类，
				// 这里用 disabled 变体 + ! 覆盖，否则禁用态还是 50% 看不出来
				disabled ? "cursor-not-allowed grayscale disabled:opacity-30!" : "",
				className,
			)}
		>
			{icon}
		</Button>
	);
	const trigger = disabled ? (
		<span className="inline-flex">{button}</span>
	) : buttonWrapper ? (
		buttonWrapper(button)
	) : (
		button
	);

	return (
		<Tooltip delayDuration={200}>
			<TooltipTrigger asChild>{trigger}</TooltipTrigger>
			<TooltipContent>{tooltip}</TooltipContent>
		</Tooltip>
	);
}
