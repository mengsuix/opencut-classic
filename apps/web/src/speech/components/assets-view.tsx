"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Square } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { useEditor } from "@/editor/use-editor";
import { useT, type MessageKey } from "@/i18n";
import type { MediaAsset } from "@/media/types";
import { downloadBlob } from "@/utils/browser";
import {
	estimateSpeechCost,
	formatSpeechCost,
} from "@/services/speech/pricing";
import {
	generateSpeech,
	insertSpeechAsset,
	listSpeechVoices,
	saveSpeechAsset,
	type SpeechAudioFormat,
	type SpeechVoice,
} from "@/services/speech/service";

const MAX_TEXT_LENGTH = 20_000;
const VOICE_PREFERENCE_KEY = "opencut-speech-voice";
const REFERENCE_VOICE_ID = "reference-audio";
const DESIGN_VOICE_ID = "voice-design";

function formatDuration({ seconds }: { seconds?: number }): string {
	if (seconds == null) return "--:--";
	const minutes = Math.floor(seconds / 60);
	const remainder = Math.floor(seconds % 60);
	return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}

const TONE_PRESETS: Array<{
	id: string;
	labelKey: MessageKey;
	direction: string;
}> = [
	{ id: "natural", labelKey: "assets.speechToneNatural", direction: "" },
	{ id: "news", labelKey: "assets.speechToneNews", direction: "clear, composed news narration" },
	{ id: "warm", labelKey: "assets.speechToneWarm", direction: "warm, reassuring" },
	{ id: "lively", labelKey: "assets.speechToneLively", direction: "energetic, upbeat" },
	{ id: "serious", labelKey: "assets.speechToneSerious", direction: "serious, measured documentary narration" },
	{ id: "custom", labelKey: "assets.speechToneCustom", direction: "" },
];

interface SpeechResult {
	blob: Blob;
	url: string;
	name: string;
	extension: SpeechAudioFormat;
	signature: string;
	asset?: MediaAsset;
}

function timestamp(): string {
	return new Date().toISOString().slice(11, 19).replace(/:/g, "");
}

export function SpeechView() {
	const t = useT();
	const mediaAssets = useEditor((current) => current.media.getAssets());
	const audioAssets = useMemo(
		() => mediaAssets.filter((asset) => asset.type === "audio"),
		[mediaAssets],
	);

	const [text, setText] = useState("");
	const [officialVoices, setOfficialVoices] = useState<SpeechVoice[]>([]);
	const [selectedVoiceId, setSelectedVoiceId] = useState("");
	const [referenceAssetId, setReferenceAssetId] = useState("");
	const [referenceText, setReferenceText] = useState("");
	const [voiceDescription, setVoiceDescription] = useState("");
	const [voiceLanguage, setVoiceLanguage] = useState("zh");
	const [voicesLoading, setVoicesLoading] = useState(true);
	const [voicesError, setVoicesError] = useState("");
	const [toneId, setToneId] = useState("natural");
	const [customDirection, setCustomDirection] = useState("");
	const [format, setFormat] = useState<SpeechAudioFormat>("mp3");
	const [result, setResult] = useState<SpeechResult | null>(null);
	const [isGenerating, setIsGenerating] = useState(false);
	const [isSaving, setIsSaving] = useState(false);
	const [elapsedSeconds, setElapsedSeconds] = useState(0);
	const abortRef = useRef<AbortController | null>(null);

	const isReferenceVoice = selectedVoiceId === REFERENCE_VOICE_ID;
	const isDesignVoice = selectedVoiceId === DESIGN_VOICE_ID;
	const selectedVoice = officialVoices.find((voice) => voice.id === selectedVoiceId);
	const selectedReferenceAsset = audioAssets.find((asset) => asset.id === referenceAssetId);
	const direction =
		toneId === "custom"
			? customDirection.trim()
			: (TONE_PRESETS.find((preset) => preset.id === toneId)?.direction ?? "");
	const estimate = useMemo(
		() => estimateSpeechCost({ text: text.trim(), direction }),
		[direction, text],
	);
	const signature = JSON.stringify({
		text: text.trim(),
		selectedVoiceId,
		referenceAssetId,
		referenceText: referenceText.trim(),
		voiceDescription: voiceDescription.trim(),
		voiceLanguage,
		direction,
		format,
	});

	const loadVoices = useCallback(async () => {
		setVoicesLoading(true);
		setVoicesError("");
		try {
			const voices = await listSpeechVoices();
			setOfficialVoices(voices.official);
			setSelectedVoiceId((current) => {
				if (current === REFERENCE_VOICE_ID || current === DESIGN_VOICE_ID) return current;
				if (voices.official.some((voice) => voice.id === current)) return current;
				const preferred = localStorage.getItem(VOICE_PREFERENCE_KEY);
				return (
					voices.official.find(
						(voice) => voice.id === preferred && voice.state === "trained",
					)?.id ??
					voices.official.find((voice) => voice.state === "trained")?.id ??
					""
				);
			});
		} catch (error) {
			setVoicesError(
				error instanceof Error ? error.message : t("assets.speechVoicesFailed"),
			);
		} finally {
			setVoicesLoading(false);
		}
	}, [t]);

	useEffect(() => {
		const timer = setTimeout(() => void loadVoices(), 0);
		return () => clearTimeout(timer);
	}, [loadVoices]);

	useEffect(() => {
		if (selectedVoiceId) {
			localStorage.setItem(VOICE_PREFERENCE_KEY, selectedVoiceId);
		}
	}, [selectedVoiceId]);

	const resultUrl = result?.url;
	useEffect(() => {
		if (!resultUrl) return;
		return () => URL.revokeObjectURL(resultUrl);
	}, [resultUrl]);

	useEffect(() => {
		if (!isGenerating) return;
		const startedAt = Date.now();
		const timer = setInterval(
			() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)),
			1000,
		);
		return () => clearInterval(timer);
	}, [isGenerating]);

	useEffect(() => () => abortRef.current?.abort(), []);

	const handleGenerate = async () => {
		const trimmedText = text.trim();
		const hasOfficialVoice = !isReferenceVoice && !isDesignVoice && selectedVoice?.state === "trained";
		const hasReferenceAudio = isReferenceVoice && selectedReferenceAsset && referenceText.trim();
		const hasVoiceDescription = isDesignVoice && voiceDescription.trim();
		if (!trimmedText || (!hasOfficialVoice && !hasReferenceAudio && !hasVoiceDescription)) return;
		const controller = new AbortController();
		abortRef.current = controller;
		setElapsedSeconds(0);
		setIsGenerating(true);
		try {
			const generated = await generateSpeech({
				text: trimmedText,
				referenceId: isReferenceVoice || isDesignVoice ? undefined : selectedVoiceId,
				referenceAudio: isReferenceVoice ? selectedReferenceAsset?.file : undefined,
				referenceText: isReferenceVoice ? referenceText.trim() : undefined,
				voiceDescription: isDesignVoice ? voiceDescription.trim() : undefined,
				language: isDesignVoice ? voiceLanguage : undefined,
				direction,
				format,
				signal: controller.signal,
			});
			setResult({
				blob: generated.blob,
				url: URL.createObjectURL(generated.blob),
				name: t("assets.speechAssetName", {
					voice: isReferenceVoice
						? (selectedReferenceAsset?.name ?? t("assets.speechDefaultName"))
						: isDesignVoice
							? voiceDescription.trim().slice(0, 24)
							: (selectedVoice?.title ?? t("assets.speechDefaultName")),
					time: timestamp(),
				}),
				extension: generated.extension,
				signature,
			});
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") {
				toast.warning(t("assets.speechGenerationAborted"));
			} else {
				toast.error(
					error instanceof Error ? error.message : t("assets.speechGenerateFailed"),
				);
			}
		} finally {
			abortRef.current = null;
			setIsGenerating(false);
		}
	};

	const ensureSaved = async (): Promise<MediaAsset | null> => {
		if (!result) return null;
		if (result.asset) return result.asset;
		setIsSaving(true);
		try {
			const asset = await saveSpeechAsset({
				blob: result.blob,
				name: result.name,
				extension: result.extension,
			});
			setResult((current) =>
				current?.url === result.url ? { ...current, asset } : current,
			);
			return asset;
		} catch (error) {
			toast.error(error instanceof Error ? error.message : t("assets.speechSaveFailed"));
			return null;
		} finally {
			setIsSaving(false);
		}
	};

	const handleSave = async () => {
		if (await ensureSaved()) toast.success(t("assets.speechSaved"));
	};

	const handleAddToTimeline = async () => {
		const asset = await ensureSaved();
		if (!asset) return;
		insertSpeechAsset({ asset });
		toast.success(t("assets.speechAdded"));
	};

	return (
		<PanelView title={t("assets.speechPanelTitle")} contentClassName="px-3 pb-5">
			<div className="flex flex-col gap-4">
				{voicesError && (
					<div className="flex flex-col gap-2 rounded-md border border-destructive/30 p-3 text-sm">
						<span className="text-destructive">{voicesError}</span>
						<Button variant="outline" size="sm" onClick={loadVoices}>
							{t("assets.speechRetry")}
						</Button>
					</div>
				)}

				<div className="flex flex-col gap-2">
					<div className="flex items-center justify-between">
						<Label htmlFor="speech-text">{t("assets.speechTextLabel")}</Label>
						<span className="text-muted-foreground text-xs">
							{text.length}/{MAX_TEXT_LENGTH}
						</span>
					</div>
					<Textarea
						id="speech-text"
						value={text}
						onChange={(event) => setText(event.target.value)}
						placeholder={t("assets.speechTextPlaceholder")}
						maxLength={MAX_TEXT_LENGTH}
						className="min-h-[140px] resize-y"
					/>
					<span className="text-muted-foreground text-xs">
						{t("assets.speechByteCount", { count: estimate.byteCount })}
					</span>
				</div>

				<div className="flex flex-col gap-2">
					<Label>{t("assets.speechVoiceLabel")}</Label>
					<Select
						value={selectedVoiceId}
						onValueChange={setSelectedVoiceId}
					disabled={voicesLoading}
				>
					<SelectTrigger className="w-full" aria-label={t("assets.speechVoiceLabel")}>
						<SelectValue
							placeholder={
								voicesLoading
									? t("assets.speechVoicesLoading")
									: t("assets.speechSelectVoice")
							}
						/>
					</SelectTrigger>
					<SelectContent>
						{officialVoices.length > 0 && (
							<SelectGroup>
								<SelectLabel>{t("assets.speechOfficialVoices")}</SelectLabel>
								{officialVoices.map((voice) => (
									<SelectItem key={voice.id} value={voice.id}>
										{voice.title}
									</SelectItem>
								))}
							</SelectGroup>
						)}
						<SelectItem value={REFERENCE_VOICE_ID}>
							{t("assets.speechReferenceVoice")}
						</SelectItem>
						<SelectItem value={DESIGN_VOICE_ID}>
							{t("assets.speechDesignVoice")}
						</SelectItem>
					</SelectContent>
				</Select>
				{isReferenceVoice && (
					<div className="flex flex-col gap-2 rounded-md border p-3">
						<Label>{t("assets.speechReferenceAudio")}</Label>
						<Select value={referenceAssetId} onValueChange={setReferenceAssetId}>
							<SelectTrigger className="w-full" aria-label={t("assets.speechReferenceAudio")}>
								<SelectValue placeholder={t("assets.speechSelectAudio")} />
							</SelectTrigger>
							<SelectContent>
								{audioAssets.map((asset) => (
									<SelectItem key={asset.id} value={asset.id}>
										{asset.name} · {formatDuration({ seconds: asset.duration })}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						{selectedReferenceAsset?.url && (
							// eslint-disable-next-line jsx-a11y/media-has-caption -- 用户导入的参考音频没有字幕轨
							<audio
								controls
								src={selectedReferenceAsset.url}
								className="h-9 w-full"
								aria-label={t("assets.speechReferencePreview")}
							/>
						)}
						<Label htmlFor="speech-reference-text">{t("assets.speechReferenceTextLabel")}</Label>
						<Textarea
							id="speech-reference-text"
							value={referenceText}
							onChange={(event) => setReferenceText(event.target.value)}
							placeholder={t("assets.speechReferenceTextPlaceholder")}
							maxLength={MAX_TEXT_LENGTH}
							className="min-h-[100px] resize-y"
						/>
						<p className="text-muted-foreground text-xs leading-relaxed">
							{t("assets.speechReferenceHint")}
						</p>
					</div>
				)}
				{isDesignVoice && (
					<div className="flex flex-col gap-2 rounded-md border p-3">
						<Label htmlFor="speech-voice-description">{t("assets.speechVoiceDescriptionLabel")}</Label>
						<Textarea
							id="speech-voice-description"
							value={voiceDescription}
							onChange={(event) => setVoiceDescription(event.target.value)}
							placeholder={t("assets.speechVoiceDescriptionPlaceholder")}
							maxLength={2000}
							className="min-h-[100px] resize-y"
						/>
						<Label>{t("assets.speechVoiceLanguageLabel")}</Label>
						<Select value={voiceLanguage} onValueChange={setVoiceLanguage}>
							<SelectTrigger className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="zh">中文</SelectItem>
								<SelectItem value="en">English</SelectItem>
							</SelectContent>
						</Select>
						<p className="text-muted-foreground text-xs leading-relaxed">
							{t("assets.speechDesignHint")}
						</p>
					</div>
				)}
					{selectedVoice?.sampleUrl && (
						// eslint-disable-next-line jsx-a11y/media-has-caption -- 音色试听为纯音频，没有字幕轨
						<audio
							controls
							src={selectedVoice.sampleUrl}
							className="h-9 w-full"
							aria-label={t("assets.speechVoicePreview")}
						/>
					)}
				</div>

				<div className="flex flex-col gap-2">
					<Label>{t("assets.speechToneLabel")}</Label>
					<Select value={toneId} onValueChange={setToneId}>
						<SelectTrigger className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{TONE_PRESETS.map((preset) => (
								<SelectItem key={preset.id} value={preset.id}>
									{t(preset.labelKey)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{toneId === "custom" && (
						<Input
							value={customDirection}
							onChange={(event) => setCustomDirection(event.target.value)}
							placeholder={t("assets.speechCustomTonePlaceholder")}
							maxLength={200}
						/>
					)}
				</div>

				<details className="text-sm">
					<summary className="cursor-pointer text-muted-foreground">
						{t("assets.speechAdvanced")}
					</summary>
					<div className="mt-3 flex flex-col gap-2">
						<Label>{t("assets.speechOutputFormat")}</Label>
						<Select
							value={format}
							onValueChange={(value) => {
								if (value === "mp3" || value === "wav") setFormat(value);
							}}
						>
							<SelectTrigger className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="mp3">MP3</SelectItem>
								<SelectItem value="wav">WAV</SelectItem>
							</SelectContent>
						</Select>
					</div>
				</details>

				<div className="text-muted-foreground flex flex-col gap-1 text-xs">
					<span>
						{t("assets.speechEstimatedCost", {
							cost: formatSpeechCost({ cost: estimate.cost }),
						})}
					</span>
					<span>{t("assets.speechCostHint")}</span>
				</div>

				<div className="flex gap-2">
					<Button
						className="flex-1"
						onClick={handleGenerate}
						disabled={
							isGenerating ||
							!text.trim() ||
							!selectedVoiceId ||
							(!isReferenceVoice && !isDesignVoice && selectedVoice?.state !== "trained") ||
							(isReferenceVoice && (!selectedReferenceAsset || !referenceText.trim())) ||
							(isDesignVoice && !voiceDescription.trim())
						}
					>
						{isGenerating && <Spinner className="size-4" />}
						{isGenerating
							? t("assets.speechGenerating", { seconds: elapsedSeconds })
							: result
								? t("assets.speechRegenerate")
								: t("assets.speechGenerate")}
					</Button>
					{isGenerating && (
						<Button
							variant="outline"
							size="icon"
							onClick={() => abortRef.current?.abort()}
							title={t("assets.speechStopWaiting")}
						>
							<Square />
						</Button>
					)}
				</div>

				{result && (
					<div className="flex flex-col gap-3 rounded-md border p-3">
						<div className="flex flex-col gap-1">
							<span className="truncate text-sm font-medium">
								{result.name}.{result.extension}
							</span>
							{result.signature !== signature && (
								<span className="text-muted-foreground text-xs">
									{t("assets.speechParamsChanged")}
								</span>
							)}
						</div>
						{/* eslint-disable-next-line jsx-a11y/media-has-caption -- 生成的配音没有独立字幕轨 */}
						<audio controls src={result.url} className="w-full" />
						<div className="grid grid-cols-2 gap-2">
							<Button onClick={handleAddToTimeline} disabled={isSaving}>
								{isSaving && <Spinner className="size-4" />}
								{t("assets.speechAddToTimeline")}
							</Button>
							<Button
								variant="outline"
								onClick={handleSave}
								disabled={isSaving || Boolean(result.asset)}
							>
								{result.asset
									? t("assets.speechSavedAlready")
									: t("assets.speechSaveOnly")}
							</Button>
							<Button variant="outline" onClick={handleGenerate} disabled={isGenerating}>
								{t("assets.speechRegenerate")}
							</Button>
							<Button
								variant="outline"
								onClick={() =>
									downloadBlob({
										blob: result.blob,
										filename: `${result.name}.${result.extension}`,
									})
								}
							>
								<Download /> {t("assets.speechDownload")}
							</Button>
						</div>
					</div>
				)}
			</div>
		</PanelView>
	);
}
