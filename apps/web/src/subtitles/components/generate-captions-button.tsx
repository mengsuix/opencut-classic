import { useReducer } from "react";
import { toast } from "sonner";
import { ClosedCaptionIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { extractTimelineAudio } from "@/media/mediabunny";
import { decodeAudioToFloat32 } from "@/media/audio";
import { useEditor } from "@/editor/use-editor";
import { TRANSCRIPTION_DIAGNOSTICS_SCOPE } from "@/transcription/diagnostics";
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from "@/transcription/audio";
import type { TranscriptionProgress } from "@/transcription/types";
import { transcriptionService } from "@/services/transcription/service";
import { buildCaptionChunks } from "@/transcription/caption";
import { insertCaptionChunksAsTextTrack } from "@/subtitles/insert";
import { cn } from "@/utils/ui";
import { useT } from "@/i18n";

type ProcessingState =
	| { status: "idle" }
	| { status: "processing"; step: string };

type ProcessingAction =
	| { type: "start"; step: string }
	| { type: "update_step"; step: string }
	| { type: "finish" };

const IDLE_STATE: ProcessingState = { status: "idle" };

/* eslint-disable opencut/prefer-object-params -- React reducers must accept (state, action). */
function processingReducer(
	state: ProcessingState,
	action: ProcessingAction,
): ProcessingState {
	switch (action.type) {
		case "start":
			return { status: "processing", step: action.step };
		case "update_step":
			if (state.status !== "processing") return state;
			return { status: "processing", step: action.step };
		case "finish":
			return { status: "idle" };
	}
}
/* eslint-enable opencut/prefer-object-params */

/**
 * 时间轴工具栏的「生成字幕」按钮：转写整条时间线音频并插入字幕文本轨。
 * 处理中按钮原地换成转圈 + 当前步骤文案，失败用 toast 提示。
 */
export function GenerateCaptionsButton() {
	const t = useT();
	const editor = useEditor();
	const [processing, dispatch] = useReducer(processingReducer, IDLE_STATE);

	const isProcessing = processing.status === "processing";

	const activeDiagnostics = useEditor((e) =>
		e.diagnostics.getActive({ scope: TRANSCRIPTION_DIAGNOSTICS_SCOPE }),
	);
	// 禁用时 tooltip 说明原因（无音频），而不是重复按钮名
	const blockedReason = activeDiagnostics[0]?.message;

	const handleProgress = (progress: TranscriptionProgress) => {
		dispatch({
			type: "update_step",
			step:
				progress.status === "uploading"
					? t("assets.uploadingAudio")
					: t("assets.transcribing"),
		});
	};

	const handleGenerate = async () => {
		dispatch({ type: "start", step: t("assets.extractingAudio") });
		try {
			const audioBlob = await extractTimelineAudio({
				tracks: editor.scenes.getActiveScene().tracks,
				mediaAssets: editor.media.getAssets(),
				totalDuration: editor.timeline.getTotalDuration(),
			});

			dispatch({ type: "update_step", step: t("assets.preparingAudio") });
			const { samples, sampleRate } = await decodeAudioToFloat32({
				audioBlob,
				sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
			});

			const result = await transcriptionService.transcribe({
				audio: { samples, sampleRate },
				projectId: editor.project.getActive().metadata.id,
				onProgress: handleProgress,
			});

			dispatch({ type: "update_step", step: t("assets.generatingCaptions") });
			const captionChunks = buildCaptionChunks({ words: result.words });

			if (captionChunks.length === 0) {
				// 转写成功但一个词都没有：通常是纯音乐或无声，别报成「生成失败」
				toast.error(
					result.words.length === 0
						? t("assets.noSpeechDetected")
						: t("assets.noCaptionsGenerated"),
				);
				return;
			}

			const trackId = insertCaptionChunksAsTextTrack({
				editor,
				captions: captionChunks,
			});
			if (!trackId) {
				toast.error(t("assets.noCaptionsGenerated"));
				return;
			}
		} catch (error) {
			console.error("Transcription failed:", error);
			toast.error(
				error instanceof Error ? error.message : t("assets.unexpectedError"),
			);
		} finally {
			dispatch({ type: "finish" });
		}
	};

	const tooltip = isProcessing
		? processing.step
		: (blockedReason ?? t("assets.generateTranscriptHint"));

	const button = (
		<Button
			variant="text"
			size={isProcessing ? "sm" : "icon"}
			disabled={isProcessing || !!blockedReason}
			aria-label={tooltip}
			onClick={() => void handleGenerate()}
			className={cn(
				"rounded-sm",
				isProcessing && "gap-1.5",
				// Button 基础样式自带 disabled:opacity-50，同特异性下会盖掉普通 opacity 类，
				// 这里用 disabled 变体 + ! 覆盖，否则禁用态还是 50% 看不出来
				isProcessing || blockedReason
					? "cursor-not-allowed grayscale disabled:opacity-30!"
					: "",
			)}
		>
			{isProcessing ? (
				<>
					<Spinner />
					{processing.step}
				</>
			) : (
				<HugeiconsIcon icon={ClosedCaptionIcon} />
			)}
		</Button>
	);

	return (
		<Tooltip delayDuration={200}>
			<TooltipTrigger asChild>
				{isProcessing || blockedReason ? (
					<span className="inline-flex">{button}</span>
				) : (
					button
				)}
			</TooltipTrigger>
			<TooltipContent>{tooltip}</TooltipContent>
		</Tooltip>
	);
}
