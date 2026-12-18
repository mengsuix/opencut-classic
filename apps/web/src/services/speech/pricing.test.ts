import { describe, expect, test } from "bun:test";
import {
	buildDirectedSpeechText,
	estimateSpeechCost,
	formatSpeechCost,
} from "./pricing";

describe("speech pricing", () => {
	test("counts UTF-8 bytes rather than characters", () => {
		const result = estimateSpeechCost({ text: "你好" });
		expect(result.byteCount).toBe(6);
		expect(result.cost).toBeCloseTo(0.00009, 8);
	});

	test("includes direction bytes in the estimate", () => {
		const directed = buildDirectedSpeechText({
			text: "你好",
			direction: "warm",
		});
		expect(directed).toBe("[warm]\n你好");
		expect(estimateSpeechCost({ text: "你好", direction: "warm" }).byteCount).toBe(
			new TextEncoder().encode(directed).length,
		);
	});

	test("keeps small prices visible", () => {
		expect(formatSpeechCost({ cost: 0.00009 })).toBe("0.00009");
		expect(formatSpeechCost({ cost: 0 })).toBe("0.0");
	});
});
