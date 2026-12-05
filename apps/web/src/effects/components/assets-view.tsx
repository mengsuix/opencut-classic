"use client";

import { useEffect, useRef, useCallback, useState, type ReactNode } from "react";
import {
	Aperture,
	Code,
	Droplets,
	Eraser,
	Film,
	Focus,
	Grid3x3,
	Palette,
	Plus,
	Sparkles,
	X,
	type LucideIcon,
} from "lucide-react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { DraggableItem } from "@/components/editor/panels/assets/draggable-item";
import { MediaPreview } from "@/components/editor/panels/assets/views/assets";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { effectsRegistry, EFFECT_TARGET_ELEMENT_TYPES } from "@/effects";
import { effectPreviewService } from "@/services/renderer/effect-preview";
import { loadHtmlSource } from "@/services/renderer/nodes/html-node";
import { useEditor } from "@/editor/use-editor";
import { useT } from "@/i18n";
import { invokeAction } from "@/actions";
import { buildRemoveHtmlPresetCommand } from "@/commands";
import {
	collectHtmlPresetInstances,
	collectMediaInstances,
} from "@/timeline/element-utils";
import {
	buildEffectElement,
	buildElementFromMedia,
} from "@/timeline/element-utils";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/timeline/creation";
import { mediaTimeFromSeconds, type MediaTime } from "@/wasm";
import { MASKABLE_ELEMENT_TYPES } from "@/timeline";
import type { CreateTimelineElement } from "@/timeline";
import type { ParamValues } from "@/params";
import type { HtmlPreset } from "@/project/types";
import type { MediaAsset } from "@/media/types";
import type { EffectDefinition } from "@/effects/types";

export function EffectsView() {
	const t = useT();
	const effects = effectsRegistry.getAll();

	return (
		<PanelView title={t("properties.tabEffects")}>
			<GeneratedFxSection />
			<div className="mt-4 flex flex-col gap-2">
				<span className="text-muted-foreground text-xs">
					{t("assets.builtinEffects")}
				</span>
				<EffectsList effects={effects} />
			</div>
		</PanelView>
	);
}

/**
 * Agent output shelf: HTML presets (auto-saved by timeline.add_html) and
 * rendered fx media assets (media.import ephemeral=true, hidden from the
 * media panel). Click the plus button to drop a copy at the playhead.
 */
function GeneratedFxSection() {
	const t = useT();
	const presets = useEditor((e) => e.project.getHtmlPresets());
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const fxMedia = mediaAssets.filter((item) => item.ephemeral);

	return (
		<div className="flex flex-col gap-2">
			<span className="text-muted-foreground text-xs">
				{t("assets.generatedFx")}
			</span>
			{presets.length === 0 && fxMedia.length === 0 ? (
				<p className="text-muted-foreground text-xs">
					{t("assets.generatedFxEmpty")}
				</p>
			) : (
				<div className="flex flex-col gap-1">
					{presets.map((preset) => (
						<HtmlPresetItem key={preset.id} preset={preset} />
					))}
					{fxMedia.map((asset) => (
						<GeneratedMediaItem key={asset.id} asset={asset} />
					))}
				</div>
			)}
		</div>
	);
}

function RowActionButton({
	title,
	onClick,
	children,
}: {
	title: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Button
			size="icon"
			variant="ghost"
			className="size-5 opacity-0 group-hover:opacity-100"
			title={title}
			onClick={(e) => {
				e.preventDefault();
				e.stopPropagation();
				onClick();
			}}
		>
			{children}
		</Button>
	);
}

function HtmlPresetItem({ preset }: { preset: HtmlPreset }) {
	const t = useT();
	const editor = useEditor();
	const [usedInstanceCount, setUsedInstanceCount] = useState<number | null>(
		null,
	);

	const insertPreset = () => {
		// opacity is transient timeline state, not part of the effect design
		// (see timeline.add_html).
		const params: ParamValues = { ...preset.params, opacity: 1 };
		editor.timeline.insertElement({
			placement: { mode: "auto", trackType: "graphic" },
			element: {
				type: "html",
				name: preset.name,
				html: preset.html,
				presetId: preset.id,
				params,
				intrinsicWidth: preset.intrinsicWidth,
				intrinsicHeight: preset.intrinsicHeight,
				startTime: editor.playback.getCurrentTime(),
				duration: DEFAULT_NEW_ELEMENT_DURATION,
			} as CreateTimelineElement,
		});
	};

	const removePresetWithInstances = () => {
		const { command } = buildRemoveHtmlPresetCommand({
			tracks: editor.scenes.getActiveScene().tracks,
			presetId: preset.id,
		});
		editor.command.execute({ command });
	};

	const handleRemoveClick = () => {
		const instances = collectHtmlPresetInstances({
			tracks: editor.scenes.getActiveScene().tracks,
			presetId: preset.id,
		});
		if (instances.length === 0) {
			removePresetWithInstances();
			return;
		}
		setUsedInstanceCount(instances.length);
	};

	return (
		<>
			<DraggableItem
				name={preset.name}
				preview={<HtmlPresetPreview preset={preset} />}
				variant="row"
				isDraggable={false}
				actions={
					<>
						<RowActionButton
							title={t("assets.addToTimelineOrDrag")}
							onClick={insertPreset}
						>
							<Plus />
						</RowActionButton>
						<RowActionButton
							title={t("common.delete")}
							onClick={handleRemoveClick}
						>
							<X />
						</RowActionButton>
					</>
				}
			/>
			<AlertDialog
				open={usedInstanceCount !== null}
				onOpenChange={(open) => {
					if (!open) setUsedInstanceCount(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{t("assets.removeFxUsedTitle")}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{t("assets.removeFxUsedDescription", {
								name: preset.name,
								count: usedInstanceCount ?? 0,
							})}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => {
								setUsedInstanceCount(null);
								removePresetWithInstances();
							}}
						>
							{t("common.delete")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

/** Rasterized first impression of an HTML preset, sharing the renderer cache. */
function HtmlPresetPreview({ preset }: { preset: HtmlPreset }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [failed, setFailed] = useState(false);

	// Presets are immutable snapshots (html.update never touches them), so the
	// effect runs once per mounted preset and `failed` needs no reset.
	useEffect(() => {
		let cancelled = false;
		loadHtmlSource({
			html: preset.html,
			params: preset.params ?? {},
			width: preset.intrinsicWidth,
			height: preset.intrinsicHeight,
			// Static HTML ignores `seconds`; animated/scripted HTML is shown past
			// the intro so the thumbnail is not a blank t=0 frame.
			seconds: 0.5,
		})
			.then(({ source, width, height }) => {
				if (cancelled || !canvasRef.current) return;
				const scale = Math.min(1, 320 / Math.max(width, height));
				const w = Math.max(1, Math.round(width * scale));
				const h = Math.max(1, Math.round(height * scale));
				const canvas = canvasRef.current;
				canvas.width = w;
				canvas.height = h;
				canvas.getContext("2d")?.drawImage(source, 0, 0, w, h);
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [preset]);

	if (failed) {
		return (
			<div className="text-muted-foreground flex size-full items-center justify-center">
				<Code className="size-6" />
			</div>
		);
	}
	return <canvas ref={canvasRef} className="size-full object-contain" />;
}

function GeneratedMediaItem({ asset }: { asset: MediaAsset }) {
	const t = useT();
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const [usedInstanceCount, setUsedInstanceCount] = useState<number | null>(
		null,
	);

	const addToTimeline = ({ currentTime }: { currentTime: MediaTime }) => {
		const duration =
			asset.duration != null
				? mediaTimeFromSeconds({ seconds: asset.duration })
				: DEFAULT_NEW_ELEMENT_DURATION;
		const element = buildElementFromMedia({
			mediaId: asset.id,
			mediaType: asset.type,
			name: asset.name,
			duration,
			startTime: currentTime,
		});
		editor.timeline.insertElement({
			element,
			placement: { mode: "auto" },
		});
	};

	const removeAsset = () => {
		invokeAction("remove-media-assets", {
			projectId: activeProject.metadata.id,
			assetIds: [asset.id],
		});
	};

	const handleRemoveClick = () => {
		const instances = collectMediaInstances({
			tracks: editor.scenes.getActiveScene().tracks,
			mediaId: asset.id,
		});
		if (instances.length === 0) {
			removeAsset();
			return;
		}
		setUsedInstanceCount(instances.length);
	};

	return (
		<>
			<DraggableItem
				name={asset.name}
				preview={<MediaPreview item={asset} variant="compact" />}
				dragData={{
					id: asset.id,
					type: "media",
					mediaType: asset.type,
					name: asset.name,
					...(asset.type !== "audio" && {
						targetElementTypes: [...MASKABLE_ELEMENT_TYPES],
					}),
				}}
				shouldShowPlusOnDrag={false}
				variant="row"
				actions={
					<>
						<RowActionButton
							title={t("assets.addToTimelineOrDrag")}
							onClick={() =>
								addToTimeline({ currentTime: editor.playback.getCurrentTime() })
							}
						>
							<Plus />
						</RowActionButton>
						<RowActionButton
							title={t("common.delete")}
							onClick={handleRemoveClick}
						>
							<X />
						</RowActionButton>
					</>
				}
			/>
			<AlertDialog
				open={usedInstanceCount !== null}
				onOpenChange={(open) => {
					if (!open) setUsedInstanceCount(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{t("assets.removeFxUsedTitle")}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{t("assets.removeFxUsedDescription", {
								name: asset.name,
								count: usedInstanceCount ?? 0,
							})}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => {
								setUsedInstanceCount(null);
								removeAsset();
							}}
						>
							{t("common.delete")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

function EffectsList({ effects }: { effects: EffectDefinition[] }) {
	return (
		<div className="flex flex-col gap-1">
			{effects.map((effect) => (
				<EffectItem key={effect.type} effect={effect} />
			))}
		</div>
	);
}

export function EffectPreviewCanvas({ effectType }: { effectType: string }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		const render = () => {
			if (canvasRef.current) {
				effectPreviewService.renderPreview({
					effectType,
					params: {},
					targetCanvas: canvasRef.current,
				});
			}
		};

		render();
		return effectPreviewService.onPreviewImageReady({ callback: render });
	}, [effectType]);

	return <canvas ref={canvasRef} className="size-full" />;
}

const EFFECT_ICONS: Record<string, LucideIcon> = {
	blur: Droplets,
	"color-adjust": Palette,
	"chroma-key": Eraser,
	sharpen: Focus,
	pixelate: Grid3x3,
	vignette: Aperture,
	filter: Film,
};

function EffectItem({ effect }: { effect: EffectDefinition }) {
	const t = useT();
	const editor = useEditor();

	const handleAddToTimeline = useCallback(() => {
		const currentTime = editor.playback.getCurrentTime();
		const element = buildEffectElement({
			effectType: effect.type,
			startTime: currentTime,
		});

		editor.timeline.insertElement({
			placement: { mode: "auto", trackType: "effect" },
			element,
		});
	}, [editor, effect.type]);

	const Icon = EFFECT_ICONS[effect.type] ?? Sparkles;
	const preview = (
		<div className="bg-muted flex size-full items-center justify-center">
			<Icon className="text-muted-foreground size-4" />
		</div>
	);

	return (
		<DraggableItem
			name={effect.name}
			preview={preview}
			dragData={{
				id: effect.type,
				name: effect.name,
				type: "effect",
				effectType: effect.type,
				targetElementTypes: EFFECT_TARGET_ELEMENT_TYPES,
			}}
			variant="row"
			actions={
				<RowActionButton
					title={t("assets.addToTimelineOrDrag")}
					onClick={handleAddToTimeline}
				>
					<Plus />
				</RowActionButton>
			}
		/>
	);
}
