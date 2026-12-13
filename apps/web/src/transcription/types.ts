import type { LanguageCode } from "./languages";

export type TranscriptionLanguage = LanguageCode | "auto";

/**
 * WaveSpeed scribe-v3 返回的词级条目（时间单位秒）。
 * type 为 "word" 或 "spacing"（英文词间空格），拼接 text 可还原原文。
 */
export interface TranscriptWord {
	text: string;
	start: number;
	end: number;
	type: string;
}

export interface TranscriptionResult {
	text: string;
	languageCode: string | null;
	audioDurationSecs: number | null;
	words: TranscriptWord[];
}

export type TranscriptionStatus = "uploading" | "transcribing";

export interface TranscriptionProgress {
	status: TranscriptionStatus;
}

export interface CaptionChunk {
	text: string;
	startTime: number;
	duration: number;
}
