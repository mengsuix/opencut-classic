"use client";

import { useCallback, useEffect, useRef } from "react";
import {
	Aperture,
	Droplets,
	Eraser,
	Film,
	Focus,
	Grid3x3,
	Palette,
	Plus,
	Sparkles,
	type LucideIcon,
} from "lucide-react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import {
	DraggableItem,
	RowActionButton,
} from "@/components/editor/panels/assets/draggable-item";
import { effectsRegistry, EFFECT_TARGET_ELEMENT_TYPES } from "@/effects";
import { effectPreviewService } from "@/services/renderer/effect-preview";
import { useEditor } from "@/editor/use-editor";
import { useT } from "@/i18n";
import { buildEffectElement } from "@/timeline/element-utils";
import type { EffectDefinition } from "@/effects/types";

export function EffectsView() {
	const t = useT();
	const effects = effectsRegistry.getAll();

	return (
		<PanelView title={t("properties.tabEffects")}>
			<p className="text-muted-foreground mb-2.5 text-xs leading-relaxed">
				{t("assets.effectsAiHint")}
			</p>
			<EffectsList effects={effects} />
		</PanelView>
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
			onAddToTimeline={handleAddToTimeline}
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
