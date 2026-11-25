import type { ParamValues } from "@/params";
import type { TransitionInputPlayback } from "@/timeline/transition";
import { BaseNode, type AnyBaseNode } from "./base-node";
import type { ResolvedVisualNodeState, VisualNodeParams } from "./visual-node";

export type CodeRenderMode = "generator" | "effect" | "transition";

export type CodeRenderNodeParams = VisualNodeParams & {
	mode: CodeRenderMode;
	code: string;
	codeParams: ParamValues;
	inputPlayback?: TransitionInputPlayback;
	inputTimeRanges?: Array<{ startTime: number; endTime: number }>;
};

export type ResolvedCodeRenderNodeState = {
	progress: number;
	time: number;
	duration: number;
	visual: ResolvedVisualNodeState | null;
};

export class CodeRenderNode extends BaseNode<
	CodeRenderNodeParams,
	ResolvedCodeRenderNodeState
> {
	constructor({
		inputs,
		...params
	}: CodeRenderNodeParams & { inputs: AnyBaseNode[] }) {
		super(params);
		for (const input of inputs) this.add(input);
	}

	getInputTime({ index, time }: { index: number; time: number }): number {
		const range = this.params.inputTimeRanges?.[index];
		if (
			this.params.mode !== "transition" ||
			!range ||
			time <= this.params.timeOffset ||
			time >= this.params.timeOffset + this.params.duration
		) {
			return time;
		}
		if (this.params.inputPlayback === "motion") {
			const startTime = this.params.timeOffset;
			const endTime = startTime + this.params.duration;
			const progress = (time - startTime) / this.params.duration;
			const sampleStart = Math.max(startTime, range.startTime);
			const sampleEnd = Math.min(endTime, range.endTime);
			return Math.min(
				sampleStart + progress * (sampleEnd - sampleStart),
				range.endTime - 1,
			);
		}
		return Math.max(range.startTime, Math.min(time, range.endTime - 1));
	}

	get source() {
		return this.children[0];
	}

	get outgoing() {
		return this.children[0];
	}

	get incoming() {
		return this.children[1];
	}
}
