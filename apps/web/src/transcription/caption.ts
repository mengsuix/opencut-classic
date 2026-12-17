import type { CaptionChunk, TranscriptWord } from "@/transcription/types";
import { CAPTION_PAUSE_SECONDS } from "@/transcription/caption-defaults";

const SENTENCE_END = /[。！？.!?][”’」』）)"']*\s*$/u;
const TRAILING_PUNCTUATION = /^[。！？.!?…，、；：,;:”’」』）)"']+$/u;

export function buildCaptionChunks({
	words,
}: {
	words: TranscriptWord[];
}): CaptionChunk[] {
	const captions: CaptionChunk[] = [];
	const hasSentencePunctuation = words.some(({ text }) => SENTENCE_END.test(text));
	let text = "";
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
		startTime = null;
		endTime = 0;
	};

	for (const word of words) {
		if (word.type === "word") {
			if (
				startTime !== null &&
				word.start >= endTime &&
				!TRAILING_PUNCTUATION.test(word.text.trim()) &&
				(SENTENCE_END.test(text) ||
					(!hasSentencePunctuation && word.start - endTime >= CAPTION_PAUSE_SECONDS))
			) {
				flush();
			}
			if (startTime === null) {
				startTime = word.start;
				endTime = word.end;
			} else {
				endTime = Math.max(endTime, word.end);
			}
		}
		text += word.text;
	}
	flush();

	return captions;
}
