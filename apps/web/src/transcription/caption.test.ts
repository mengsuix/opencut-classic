import { expect, test } from "bun:test";
import { buildCaptionChunks } from "./caption";

function word({ text, start, end }: { text: string; start: number; end: number }) {
	return { text, start, end, type: "word" };
}

const space = { text: " ", start: 0, end: 0, type: "spacing" };

test("keeps Chinese sentences together and attaches standalone punctuation", () => {
	const words = Array.from("小四班的小朋友，你们好呀！我是欢欢。", (text, i) =>
		word({ text, start: i / 4, end: /[！。]/.test(text) ? i / 4 : (i + 1) / 4 }),
	);

	expect(buildCaptionChunks({ words })).toEqual([
		{ text: "小四班的小朋友，你们好呀！", startTime: 0, duration: 3 },
		{ text: "我是欢欢。", startTime: 3.25, duration: 1 },
	]);
});

test("cuts on a clear pause without counting words or filling silence", () => {
	const words = [
		word({ text: "one", start: 1, end: 1.25 }),
		space,
		word({ text: "two", start: 1.5, end: 1.75 }),
		space,
		word({ text: "three", start: 1.75, end: 2 }),
		space,
		word({ text: "four", start: 2, end: 2.25 }),
		space,
		word({ text: "next", start: 2.75, end: 3 }),
	];

	expect(buildCaptionChunks({ words })).toEqual([
		{ text: "one two three four", startTime: 1, duration: 1.25 },
		{ text: "next", startTime: 2.75, duration: 0.25 },
	]);
});

test("does not create overlapping captions when model timestamps overlap", () => {
	const words = [
		word({ text: "Hello.", start: 1, end: 2 }),
		space,
		word({ text: "Again!", start: 1.75, end: 2.5 }),
	];

	expect(buildCaptionChunks({ words })).toEqual([
		{ text: "Hello. Again!", startTime: 1, duration: 1.5 },
	]);
});

test("does not emit a caption for spacing alone", () => {
	expect(buildCaptionChunks({ words: [space] })).toEqual([]);
});
