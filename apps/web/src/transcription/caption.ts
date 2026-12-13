import type { CaptionChunk, TranscriptWord } from "@/transcription/types";
import { DEFAULT_WORDS_PER_CAPTION } from "@/transcription/caption-defaults";

/**
 * 按词数把词级时间戳切成字幕条。
 * 时间直接取首词 start 与末词 end，不再按语速估算；spacing 条目只参与拼接文本，
 * 不计入词数，因此中英文都能还原原始间距。
 */
export function buildCaptionChunks({
	words,
	wordsPerChunk = DEFAULT_WORDS_PER_CAPTION,
}: {
	words: TranscriptWord[];
	wordsPerChunk?: number;
}): CaptionChunk[] {
	const captions: CaptionChunk[] = [];
	let text = "";
	let wordCount = 0;
	let startTime: number | null = null;
	let endTime = 0;

	const flush = () => {
		const trimmed = text.trim();
		if (trimmed && startTime !== null && endTime > startTime) {
			captions.push({
				text: trimmed,
				startTime,
				duration: endTime - startTime,
			});
		}
		text = "";
		wordCount = 0;
		startTime = null;
		endTime = 0;
	};

	for (const word of words) {
		if (word.type === "word") {
			if (wordCount >= wordsPerChunk) flush();
			if (startTime === null) startTime = word.start;
			wordCount++;
			endTime = word.end;
		}
		text += word.text;
	}
	flush();

	return captions;
}
