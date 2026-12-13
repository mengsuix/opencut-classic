import type { ElementType } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
	ArrowRightDoubleIcon,
	ClosedCaptionIcon,
	Folder03Icon,
	HeadphonesIcon,
	MagicWand05Icon,
	TextIcon,
	Settings01Icon,
	SlidersHorizontalIcon,
	ColorsIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { t } from "@/i18n";

export const TAB_KEYS = [
	"media",
	"effects",
	"sounds",
	"text",
	"transitions",
	"captions",
	"adjustment",
	"settings",
] as const;

export const VISIBLE_TAB_KEYS = [
	"media",
	"effects",
	"sounds",
	"text",
	"transitions",
	"captions",
	"settings",
] as const satisfies readonly Tab[];

export type Tab = (typeof TAB_KEYS)[number];

const createHugeiconsIcon =
	({ icon }: { icon: IconSvgElement }) =>
	({ className }: { className?: string }) => (
		<HugeiconsIcon icon={icon} className={className} />
	);

export const tabs = {
	media: {
		icon: createHugeiconsIcon({ icon: Folder03Icon }),
		get label() {
			return t("assets.tabMedia");
		},
	},
	sounds: {
		icon: createHugeiconsIcon({ icon: HeadphonesIcon }),
		get label() {
			return t("assets.tabSounds");
		},
	},
	text: {
		icon: createHugeiconsIcon({ icon: TextIcon }),
		get label() {
			return t("assets.tabText");
		},
	},
	effects: {
		icon: createHugeiconsIcon({ icon: MagicWand05Icon }),
		get label() {
			return t("assets.tabEffects");
		},
	},
	transitions: {
		icon: createHugeiconsIcon({ icon: ArrowRightDoubleIcon }),
		get label() {
			return t("assets.tabTransitions");
		},
	},
	captions: {
		icon: createHugeiconsIcon({ icon: ClosedCaptionIcon }),
		get label() {
			return t("assets.tabCaptions");
		},
	},
	adjustment: {
		icon: createHugeiconsIcon({ icon: SlidersHorizontalIcon }),
		get label() {
			return t("assets.tabAdjustment");
		},
	},
	settings: {
		icon: createHugeiconsIcon({ icon: Settings01Icon }),
		get label() {
			return t("assets.tabSettings");
		},
	},
} satisfies Record<
	Tab,
	{ icon: ElementType<{ className?: string }>; label: string }
>;

export type MediaViewMode = "grid" | "list";
export type MediaSortKey = "importedAt" | "name" | "type" | "duration" | "size";
export type MediaSortOrder = "asc" | "desc";

interface AssetsPanelStore {
	isPanelOpen: boolean;
	setPanelOpen: (isOpen: boolean) => void;
	activeTab: Tab;
	setActiveTab: (tab: Tab) => void;
	highlightMediaId: string | null;
	requestRevealMedia: (mediaId: string) => void;
	clearHighlight: () => void;

	/* Media */
	mediaViewMode: MediaViewMode;
	setMediaViewMode: (mode: MediaViewMode) => void;
	mediaSortBy: MediaSortKey;
	mediaSortOrder: MediaSortOrder;
	setMediaSort: (args: { key: MediaSortKey; order: MediaSortOrder }) => void;
}

export const useAssetsPanelStore = create<AssetsPanelStore>()(
	persist(
		(set) => ({
			isPanelOpen: true,
			setPanelOpen: (isPanelOpen) => set({ isPanelOpen }),
			activeTab: "media",
			setActiveTab: (tab) => set({ activeTab: tab, isPanelOpen: true }),
			highlightMediaId: null,
			requestRevealMedia: (mediaId) =>
				set({ activeTab: "media", highlightMediaId: mediaId, isPanelOpen: true }),
			clearHighlight: () => set({ highlightMediaId: null }),
			mediaViewMode: "grid",
			setMediaViewMode: (mode) => set({ mediaViewMode: mode }),
			mediaSortBy: "importedAt",
			mediaSortOrder: "desc",
			setMediaSort: ({ key, order }) =>
				set({ mediaSortBy: key, mediaSortOrder: order }),
		}),
		{
			name: "assets-panel",
			version: 2,
			// v1 之前默认按名称升序；改为按导入时间倒序，存量偏好一并迁移
			migrate: (persistedState, version) => {
				if (version < 2 && persistedState && typeof persistedState === "object") {
					return {
						...persistedState,
						mediaSortBy: "importedAt" as const,
						mediaSortOrder: "desc" as const,
					};
				}
				return persistedState;
			},
			partialize: (state) => ({
				mediaViewMode: state.mediaViewMode,
				mediaSortBy: state.mediaSortBy,
				mediaSortOrder: state.mediaSortOrder,
			}),
		},
	),
);
