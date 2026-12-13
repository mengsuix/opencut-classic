import { Plus } from "lucide-react";
import {
	DraggableItem,
	RowActionButton,
} from "@/components/editor/panels/assets/draggable-item";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { useEditor } from "@/editor/use-editor";
import { useT } from "@/i18n";
import { DEFAULTS } from "@/timeline/defaults";
import { buildTextElement } from "@/timeline/element-utils";
import type { ParamValues } from "@/params";
import { TEXT_PRESETS, type TextPreset } from "@/text/presets";
import type { MediaTime } from "@/wasm";

const SAMPLE_TEXT = "Aa";

function buildPresetPreviewStyle({
	preset,
}: {
	preset: TextPreset;
}): React.CSSProperties {
	const params = preset.params;
	const style: React.CSSProperties = {};
	if (typeof params.color === "string") {
		style.color = params.color;
	}
	if (params["stroke.enabled"] === true && typeof params["stroke.color"] === "string") {
		const strokeColor = params["stroke.color"];
		style.textShadow = `-1px -1px 0 ${strokeColor}, 1px -1px 0 ${strokeColor}, -1px 1px 0 ${strokeColor}, 1px 1px 0 ${strokeColor}, 0 -1px 0 ${strokeColor}, 0 1px 0 ${strokeColor}, -1px 0 0 ${strokeColor}, 1px 0 0 ${strokeColor}`;
	}
	if (params["background.enabled"] === true && typeof params["background.color"] === "string") {
		style.backgroundColor = params["background.color"];
		style.borderRadius = 4;
		style.padding = "2px 6px";
	}
	return style;
}

function TextSample({ preset }: { preset?: TextPreset }) {
	return (
		<div className="bg-accent flex size-full items-center justify-center rounded">
			<span
				className="text-xs select-none"
				style={preset ? buildPresetPreviewStyle({ preset }) : undefined}
			>
				{SAMPLE_TEXT}
			</span>
		</div>
	);
}

export function TextView() {
	const t = useT();
	const editor = useEditor();

	const handleAddToTimeline = ({
		currentTime,
		params,
	}: {
		currentTime: MediaTime;
		params?: ParamValues;
	}) => {
		const activeScene = editor.scenes.getActiveScene();
		if (!activeScene) return;

		const element = buildTextElement({
			raw: {
				...DEFAULTS.text.element,
				params: { ...DEFAULTS.text.element.params, ...(params ?? {}) },
			},
			startTime: currentTime,
		});

		editor.timeline.insertElement({
			element,
			placement: { mode: "auto" },
		});
	};

	return (
		<PanelView title={t("assets.textPanelTitle")}>
			<p className="text-muted-foreground mb-2.5 text-xs leading-relaxed">
				{t("assets.textAiHint")}
			</p>
			<div className="flex flex-col gap-1">
				<DraggableItem
					name={t("assets.defaultText")}
					preview={<TextSample />}
					dragData={{
						id: "temp-text-id",
						type: DEFAULTS.text.element.type,
						name: DEFAULTS.text.element.name,
						content: t("assets.defaultText"),
					}}
					variant="row"
					onAddToTimeline={({ currentTime }) =>
						handleAddToTimeline({ currentTime })
					}
					actions={
						<RowActionButton
							title={t("assets.addToTimelineOrDrag")}
							onClick={() =>
								handleAddToTimeline({
									currentTime: editor.playback.getCurrentTime(),
								})
							}
						>
							<Plus />
						</RowActionButton>
					}
				/>
				{TEXT_PRESETS.map((preset) => (
					<DraggableItem
						key={preset.key}
						name={preset.name}
						preview={<TextSample preset={preset} />}
						dragData={{
							id: `temp-text-preset-${preset.key}`,
							type: DEFAULTS.text.element.type,
							name: preset.name,
							content: t("assets.defaultText"),
							params: preset.params,
						}}
						variant="row"
						onAddToTimeline={({ currentTime }) =>
							handleAddToTimeline({ currentTime, params: preset.params })
						}
						actions={
							<RowActionButton
								title={t("assets.addToTimelineOrDrag")}
								onClick={() =>
									handleAddToTimeline({
										currentTime: editor.playback.getCurrentTime(),
										params: preset.params,
									})
								}
							>
								<Plus />
							</RowActionButton>
						}
					/>
				))}
			</div>
		</PanelView>
	);
}
