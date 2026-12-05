"use client";

import { useState } from "react";
import { useEditor } from "@/editor/use-editor";
import { useT } from "@/i18n";
import {
	Section,
	SectionContent,
	SectionFields,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import {
	extractHtmlParams,
	resolveHtmlSize,
} from "@/services/renderer/nodes/html-node";
import { processMediaAssets } from "@/media/processing";
import {
	buildFxFile,
	FX_FORMAT,
	FX_FORMAT_VERSION,
} from "@/media/fx";
import type { HtmlElement } from "@/timeline";

function HtmlParamField({
	element,
	trackId,
	paramKey,
}: {
	element: HtmlElement;
	trackId: string;
	paramKey: string;
}) {
	const editor = useEditor();
	const current = element.params[paramKey];
	const sourceValue = typeof current === "string" ? current : "";
	const [draft, setDraft] = useState<string | null>(null);
	const value = draft ?? sourceValue;

	const commit = () => {
		const next = draft;
		setDraft(null);
		if (next === null || next === sourceValue) return;
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: { params: { [paramKey]: next } },
				},
			],
		});
	};

	return (
		<Input
			value={value}
			onChange={(event) => setDraft(event.target.value)}
			onBlur={commit}
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.currentTarget.blur();
				}
			}}
		/>
	);
}

export function HtmlParamsTab({
	element,
	trackId,
}: {
	element: HtmlElement;
	trackId: string;
}) {
	const t = useT();
	const editor = useEditor();
	const keys = extractHtmlParams({ html: element.html });

	const handleSaveToLibrary = async () => {
		const declared = resolveHtmlSize({ html: element.html });
		const name = window.prompt(t("properties.htmlSaveToLibrary"), element.name);
		if (!name) return;
		const [processed] = await processMediaAssets({
			files: [
				buildFxFile({
					pkg: {
						format: FX_FORMAT,
						version: FX_FORMAT_VERSION,
						kind: "html",
						name,
						html: element.html,
						// opacity 是时间线瞬时状态，不能随包冻结。
						params: { ...element.params, opacity: 1 },
						intrinsicWidth: element.intrinsicWidth ?? declared.width,
						intrinsicHeight: element.intrinsicHeight ?? declared.height,
					},
				}),
			],
		});
		if (!processed) return;
		const added = await editor.media.addMediaAsset({
			projectId: editor.project.getActive().metadata.id,
			asset: processed,
		});
		if (added) {
			toast.success(t("properties.htmlSavedToLibrary"));
		}
	};

	return (
		<div className="flex flex-col">
			<Section collapsible sectionKey={`${element.id}:html`}>
				<SectionHeader>
					<SectionTitle>{t("properties.tabHtml")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					{keys.length === 0 ? (
						<p className="text-muted-foreground text-sm">
							{t("properties.htmlNoParams")}
						</p>
					) : (
						<SectionFields>
							{keys.map((paramKey) => (
								<div key={paramKey} className="flex flex-col gap-1">
									<span className="text-muted-foreground text-xs">
										{paramKey}
									</span>
									<HtmlParamField
										element={element}
										trackId={trackId}
										paramKey={paramKey}
									/>
								</div>
							))}
						</SectionFields>
					)}
					<button
						type="button"
						onClick={handleSaveToLibrary}
						className="bg-secondary text-secondary-foreground hover:bg-secondary/80 mt-2 w-full rounded-sm px-2 py-1.5 text-xs"
					>
						{t("properties.htmlSaveToLibrary")}
					</button>
				</SectionContent>
			</Section>
		</div>
	);
}
