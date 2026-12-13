import { t } from "@/i18n";
import { parseAss } from "./ass";
import { parseSrt } from "./srt";
import type { ParseSubtitleResult } from "./types";
export type { ParseSubtitleResult, SubtitleCue } from "./types";

const SUBTITLE_EXTENSIONS = new Set(["srt", "ass"]);

export function isSubtitleFile({ fileName }: { fileName: string }): boolean {
	return SUBTITLE_EXTENSIONS.has(getFileExtension({ fileName }));
}

export function parseSubtitleFile({
	fileName,
	input,
}: {
	fileName: string;
	input: string;
}): ParseSubtitleResult {
	const extension = getFileExtension({ fileName });

	switch (extension) {
		case "srt":
			return parseSrt({ input });
		case "ass":
			return parseAss({ input });
		default:
			throw new Error(t("assets.unsupportedSubtitleFormat"));
	}
}

function getFileExtension({ fileName }: { fileName: string }): string {
	const extension = fileName.split(".").pop();
	return extension?.toLowerCase() ?? "";
}
