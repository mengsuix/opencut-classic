export const SPEECH_PRICE_PER_MILLION_BYTES = 15;

export function buildDirectedSpeechText({
	text,
	direction,
}: {
	text: string;
	direction: string;
}): string {
	const trimmedDirection = direction.trim();
	return trimmedDirection ? `[${trimmedDirection}]\n${text}` : text;
}

export function utf8ByteLength({ text }: { text: string }): number {
	return new TextEncoder().encode(text).length;
}

export function estimateSpeechCost({
	text,
	direction = "",
}: {
	text: string;
	direction?: string;
}): { byteCount: number; cost: number } {
	const byteCount = utf8ByteLength({
		text: buildDirectedSpeechText({ text, direction }),
	});
	return {
		byteCount,
		cost: (byteCount / 1_000_000) * SPEECH_PRICE_PER_MILLION_BYTES,
	};
}

export function formatSpeechCost({ cost }: { cost: number }): string {
	return cost.toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0");
}
