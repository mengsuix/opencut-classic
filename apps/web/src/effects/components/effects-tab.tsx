"use client";

import { useState } from "react";
import type { ParamDefinition, ParamValue, ParamValues } from "@/params";
import type { Effect } from "@/effects/types";
import type { EffectElement, TimelineElement, VisualElement } from "@/timeline";
import { effectsRegistry } from "@/effects";
import { useEditor } from "@/editor/use-editor";
import { useT } from "@/i18n";
import { useElementPreview } from "@/timeline/hooks/use-element-preview";
import { useElementPlayhead } from "@/components/editor/panels/properties/hooks/use-element-playhead";
import { useKeyframedParamProperty } from "@/components/editor/panels/properties/hooks/use-keyframed-param-property";
import { buildEffectParamPath, resolveEffectParamsAtTime } from "@/animation";
import type { MediaTime } from "@/wasm";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
	SectionFields,
} from "@/components/section";
import { PropertyParamField } from "@/components/editor/panels/properties/components/property-param-field";
import { Button } from "@/components/ui/button";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Delete02Icon,
	ViewIcon,
	ViewOffSlashIcon,
	MagicWand05Icon,
} from "@hugeicons/core-free-icons";
import { cn } from "@/utils/ui";
import { Separator } from "@/components/ui/separator";
import { useAssetsPanelStore } from "@/components/editor/panels/assets/assets-panel-store";

export function StandaloneEffectTab({
	element,
	trackId,
}: {
	element: EffectElement;
	trackId: string;
}) {
	const t = useT();
	const { renderElement, previewUpdates, commit } = useElementPreview({
		trackId,
		elementId: element.id,
		fallback: element,
	});

	const effect: Effect = {
		id: element.id,
		type: element.effectType,
		params: element.params,
		enabled: true,
	};

	const previewParam = (key: string) => (value: number | string | boolean) => {
		previewUpdates({
			params: { ...(renderElement as EffectElement).params, [key]: value },
		});
	};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center justify-between gap-2">
				<SectionTitle>{t("properties.effect")}</SectionTitle>
				<span className="text-muted-foreground shrink-0 text-xs">
					{t("properties.effectScopeScene")}
				</span>
			</div>
			<EffectSection
				effect={effect}
				renderParams={(renderElement as EffectElement).params}
				previewParam={previewParam}
				onCommit={commit}
			/>
		</div>
	);
}

export function ClipEffectsTab({
	element,
	trackId,
}: {
	element: VisualElement;
	trackId: string;
}) {
	const t = useT();
	const [dragIndex, setDragIndex] = useState<number | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);
	const editor = useEditor();
	const { renderElement, previewUpdates, commit } = useElementPreview({
		trackId,
		elementId: element.id,
		fallback: element,
	});
	const { localTime, isPlayheadWithinElementRange } = useElementPlayhead({
		startTime: element.startTime,
		duration: element.duration,
	});

	const effects: Effect[] = element.effects ?? [];
	const liveElement = renderElement as VisualElement;

	const getRenderParams = ({ effectId }: { effectId: string }): ParamValues => {
		const params =
			liveElement.effects?.find((ef) => ef.id === effectId)?.params ??
			effects.find((ef) => ef.id === effectId)?.params ??
			{};
		return resolveEffectParamsAtTime({
			effectId,
			params,
			animations: liveElement.animations,
			localTime,
		});
	};

	const buildBaseUpdates = ({
		effectId,
		key,
		value,
	}: {
		effectId: string;
		key: string;
		value: number | string | boolean;
	}): Partial<TimelineElement> => ({
		effects: (liveElement.effects ?? []).map((existing) =>
			existing.id !== effectId
				? existing
				: { ...existing, params: { ...existing.params, [key]: value } },
		),
	});

	const buildPreviewParam =
		(effectId: string) =>
		(key: string) =>
		(value: number | string | boolean) => {
			previewUpdates(buildBaseUpdates({ effectId, key, value }));
		};

	const keyframeContext: ClipEffectKeyframeContext = {
		element: liveElement,
		trackId,
		localTime,
		isPlayheadWithinElementRange,
		buildBaseUpdates,
	};

	const handleDragStart = ({ index }: { index: number }) => setDragIndex(index);

	const handleDragOver = ({
		event,
		index,
	}: {
		event: React.DragEvent;
		index: number;
	}) => {
		event.preventDefault();
		if (index !== dropIndex) setDropIndex(index);
	};

	const handleDrop = ({ toIndex }: { toIndex: number }) => {
		if (dragIndex !== null && dragIndex !== toIndex) {
			editor.timeline.reorderClipEffects({
				trackId,
				elementId: element.id,
				fromIndex: dragIndex,
				toIndex,
			});
		}
		setDragIndex(null);
		setDropIndex(null);
	};

	const handleDragEnd = () => {
		setDragIndex(null);
		setDropIndex(null);
	};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center justify-between gap-2">
				<SectionTitle>{t("properties.tabEffects")}</SectionTitle>
				<span className="text-muted-foreground shrink-0 text-xs">
					{t("properties.effectScopeClip")}
				</span>
			</div>
			{effects.length === 0 ? (
				<EmptyView />
			) : (
				<ul className="flex flex-col">
					{effects.map((effect, index) => {
						const resolvedDragIndex = dragIndex ?? -1;
						const isDragging = dragIndex === index;
						const isDropTarget =
							dropIndex === index && dragIndex !== null && dragIndex !== index;
						const showTopDropIndicator =
							isDropTarget && index < resolvedDragIndex;
						const showBottomDropIndicator =
							isDropTarget && index > resolvedDragIndex;

						return (
							<li
								key={effect.id}
								draggable
								onDragStart={() => handleDragStart({ index })}
								onDragOver={(event) => handleDragOver({ event, index })}
								onDrop={() => handleDrop({ toIndex: index })}
								onDragEnd={handleDragEnd}
								className={cn(
									"group list-none",
									isDragging && "opacity-40",
									showTopDropIndicator && "border-t-2 border-primary",
									showBottomDropIndicator && "border-b-2 border-primary",
								)}
							>
								<EffectSection
									effect={effect}
									renderParams={getRenderParams({ effectId: effect.id })}
									previewParam={buildPreviewParam(effect.id)}
									onCommit={commit}
									keyframeContext={keyframeContext}
									onToggle={() =>
										editor.timeline.toggleClipEffect({
											trackId,
											elementId: element.id,
											effectId: effect.id,
										})
									}
									onRemove={() =>
										editor.timeline.removeClipEffect({
											trackId,
											elementId: element.id,
											effectId: effect.id,
										})
									}
								/>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

function EmptyView() {
	const t = useT();
	const setActiveTab = useAssetsPanelStore((s) => s.setActiveTab);

	return (
		<div className="flex flex-col h-full items-center justify-center gap-4 text-center">
			<HugeiconsIcon
				icon={MagicWand05Icon}
				className="size-10 text-muted-foreground"
				strokeWidth={1}
			/>
			<div className="flex flex-col gap-2">
				<h3 className="font-medium text-foreground">{t("properties.noEffects")}</h3>
				<p className="text-muted-foreground text-sm text-balance max-w-44">
					{t("properties.noEffectsHint")}
				</p>
			</div>
			<Button
				variant="default"
				size="sm"
				onClick={() => setActiveTab("effects")}
			>
				{t("properties.openEffects")}
				</Button>
		</div>
	);
}

type ClipEffectKeyframeContext = {
	element: VisualElement;
	trackId: string;
	localTime: MediaTime;
	isPlayheadWithinElementRange: boolean;
	buildBaseUpdates: (args: {
		effectId: string;
		key: string;
		value: number | string | boolean;
	}) => Partial<TimelineElement>;
};

function EffectParamField({
	param,
	effectId,
	value,
	previewParam,
	onCommit,
	keyframeContext,
}: {
	param: ParamDefinition;
	effectId: string;
	value: ParamValue;
	previewParam: (key: string) => (value: number | string | boolean) => void;
	onCommit: () => void;
	keyframeContext?: ClipEffectKeyframeContext;
}) {
	if (!keyframeContext) {
		return (
			<PropertyParamField
				param={param}
				value={value}
				onPreview={previewParam(param.key)}
				onCommit={onCommit}
			/>
		);
	}

	return (
		<KeyframedEffectParamField
			param={param}
			effectId={effectId}
			value={value}
			keyframeContext={keyframeContext}
		/>
	);
}

function KeyframedEffectParamField({
	param,
	effectId,
	value,
	keyframeContext,
}: {
	param: ParamDefinition;
	effectId: string;
	value: ParamValue;
	keyframeContext: ClipEffectKeyframeContext;
}) {
	const animatedParam = useKeyframedParamProperty({
		param,
		trackId: keyframeContext.trackId,
		elementId: keyframeContext.element.id,
		animations: keyframeContext.element.animations,
		propertyPath: buildEffectParamPath({ effectId, paramKey: param.key }),
		localTime: keyframeContext.localTime,
		isPlayheadWithinElementRange:
			keyframeContext.isPlayheadWithinElementRange,
		resolvedValue: value,
		buildBaseUpdates: ({ value: nextValue }) =>
			keyframeContext.buildBaseUpdates({
				effectId,
				key: param.key,
				value: nextValue,
			}),
	});

	return (
		<PropertyParamField
			param={param}
			value={value}
			onPreview={animatedParam.onPreview}
			onCommit={animatedParam.onCommit}
			keyframe={
				param.keyframable === false
					? undefined
					: {
							isActive: animatedParam.isKeyframedAtTime,
							isDisabled: !keyframeContext.isPlayheadWithinElementRange,
							onToggle: animatedParam.toggleKeyframe,
						}
			}
		/>
	);
}

function EffectSection({
	effect,
	renderParams,
	previewParam,
	onCommit,
	onToggle,
	onRemove,
	keyframeContext,
}: {
	effect: Effect;
	renderParams: ParamValues;
	previewParam: (key: string) => (value: number | string | boolean) => void;
	onCommit: () => void;
	onToggle?: () => void;
	onRemove?: () => void;
	keyframeContext?: ClipEffectKeyframeContext;
}) {
	const t = useT();
	// Legacy projects can carry effects whose definitions were removed — render
	// a placeholder (still removable) instead of crashing the whole panel.
	if (!effectsRegistry.has(effect.type)) {
		return (
			<Section
				sectionKey={onToggle ? `clip-effect:${effect.id}` : undefined}
				showTopBorder={false}
			>
				<SectionHeader
					trailing={
						onRemove && (
							<Button
								variant="ghost"
								size="icon"
								aria-label={t("properties.removeEffect", { name: effect.type })}
								onClick={onRemove}
							>
								<HugeiconsIcon icon={Delete02Icon} />
							</Button>
						)
					}
				>
					<SectionTitle className="text-muted-foreground">
						{effect.type}
					</SectionTitle>
				</SectionHeader>
				<SectionContent className="p-0">
					<p className="text-muted-foreground px-4 py-3 text-xs">
						{t("properties.effectUnavailable", { type: effect.type })}
					</p>
				</SectionContent>
			</Section>
		);
	}
	const definition = effectsRegistry.get(effect.type);

	return (
		<Section
			sectionKey={onToggle ? `clip-effect:${effect.id}` : undefined}
			showTopBorder={false}
		>
			<SectionHeader
				className={cn(onToggle && "cursor-move")}
				trailing={
					onToggle && (
						<div className="flex items-center gap-1">
							<Button
								variant={effect.enabled ? "secondary" : "ghost"}
								size="icon"
								aria-label={t("properties.toggleEffect", { name: definition.name })}
								onClick={onToggle}
							>
								<HugeiconsIcon
									icon={effect.enabled ? ViewIcon : ViewOffSlashIcon}
								/>
							</Button>
							<Button
								variant="ghost"
								size="icon"
								aria-label={t("properties.removeEffect", { name: definition.name })}
								onClick={onRemove}
							>
								<HugeiconsIcon icon={Delete02Icon} />
							</Button>
						</div>
					)
				}
			>
				<SectionTitle
					className={cn(onToggle && !effect.enabled && "text-muted-foreground")}
				>
					{definition.name}
				</SectionTitle>
			</SectionHeader>
			<SectionContent
				className={cn("p-0", onToggle && !effect.enabled && "opacity-50")}
			>
				<SectionFields>
					{definition.params.map((param) => (
						<div key={param.key} className="flex flex-col gap-3.5">
							<div className="px-4">
								<EffectParamField
									param={param}
									effectId={effect.id}
									value={renderParams[param.key] ?? param.default}
									previewParam={previewParam}
									onCommit={onCommit}
									keyframeContext={keyframeContext}
								/>
							</div>
							<Separator />
						</div>
					))}
				</SectionFields>
			</SectionContent>
		</Section>
	);
}
