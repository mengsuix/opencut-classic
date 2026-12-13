import { t } from "@/i18n";
import type { ParamValues } from "@/params";

export interface TextPreset {
	key: string;
	name: string;
	params: ParamValues;
}

export const TEXT_PRESETS: TextPreset[] = [
	{
		key: "subtitle-default",
		get name() {
			return t("assets.textPresetSubtitleDefault");
		},
		params: {
			fontFamily: "Arial",
			fontSize: 5,
			color: "#ffffff",
			textAlign: "center",
			fontWeight: "bold",
			fontStyle: "normal",
			textDecoration: "none",
			letterSpacing: 0,
			lineHeight: 1.2,
		},
	},
	{
		key: "subtitle-outline",
		get name() {
			return t("assets.textPresetSubtitleOutline");
		},
		params: {
			color: "#ffffff",
			"stroke.enabled": true,
			"stroke.color": "#000000",
			"stroke.width": 2,
		},
	},
	{
		key: "subtitle-box",
		get name() {
			return t("assets.textPresetSubtitleBox");
		},
		params: {
			color: "#ffffff",
			"background.enabled": true,
			"background.color": "#000000",
			"background.cornerRadius": 20,
		},
	},
];

export function getTextPreset({ key }: { key: string }): TextPreset | null {
	return TEXT_PRESETS.find((preset) => preset.key === key) ?? null;
}
