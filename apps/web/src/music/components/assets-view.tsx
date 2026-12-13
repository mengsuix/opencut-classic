"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useT, type MessageKey } from "@/i18n";
import { generateMusicToTimeline } from "@/services/music/service";

const MAX_PROMPT_LENGTH = 1000;
const MIN_DURATION_SECONDS = 10;
const MAX_DURATION_SECONDS = 600;
const DEFAULT_DURATION_SECONDS = 60;

interface StylePreset {
	id: string;
	labelKey: MessageKey;
	prompt: string;
}

/** 选预设会把整段要求填进输入框，之后仍可自由改写。 */
const STYLE_PRESETS: StylePreset[] = [
	{ id: "custom", labelKey: "assets.musicStyleCustom", prompt: "" },
	{
		id: "upbeat",
		labelKey: "assets.musicStyleUpbeat",
		prompt: "Upbeat and bright, light percussion, plucky guitar, 120 BPM",
	},
	{
		id: "relaxed",
		labelKey: "assets.musicStyleRelaxed",
		prompt: "Relaxed lo-fi, soft electric piano, warm bass, 80 BPM",
	},
	{
		id: "epic",
		labelKey: "assets.musicStyleEpic",
		prompt: "Epic cinematic, strings and brass, steady build, 90 BPM",
	},
	{
		id: "tech",
		labelKey: "assets.musicStyleTech",
		prompt: "Modern tech, clean synth arpeggios, tight drums, 110 BPM",
	},
	{
		id: "suspense",
		labelKey: "assets.musicStyleSuspense",
		prompt: "Suspenseful, low drones, ticking pulse, 70 BPM",
	},
];

export function MusicView() {
	const t = useT();
	const [styleId, setStyleId] = useState("custom");
	const [prompt, setPrompt] = useState("");
	const [duration, setDuration] = useState(DEFAULT_DURATION_SECONDS);
	const [instrumental, setInstrumental] = useState(true);
	const [lyrics, setLyrics] = useState("");
	const [isGenerating, setIsGenerating] = useState(false);

	const handleStyleChange = (value: string) => {
		setStyleId(value);
		const preset = STYLE_PRESETS.find((candidate) => candidate.id === value);
		if (preset?.prompt) setPrompt(preset.prompt);
	};

	const handleGenerate = async () => {
		const trimmedPrompt = prompt.trim();
		if (!trimmedPrompt) {
			toast.error(t("assets.musicPromptRequired"));
			return;
		}

		const clampedDuration = Math.min(
			MAX_DURATION_SECONDS,
			Math.max(
				MIN_DURATION_SECONDS,
				Math.round(duration) || DEFAULT_DURATION_SECONDS,
			),
		);
		setDuration(clampedDuration);

		setIsGenerating(true);
		try {
			await generateMusicToTimeline({
				prompt: trimmedPrompt,
				duration: clampedDuration,
				instrumental,
				lyrics: instrumental ? undefined : lyrics,
				name: t("assets.musicAssetName", {
					time: new Date().toISOString().slice(11, 19).replace(/:/g, ""),
				}),
			});
			toast.success(t("assets.musicAdded"));
		} catch (error) {
			console.error("Failed to generate music:", error);
			toast.error(
				error instanceof Error ? error.message : t("assets.musicGenerateFailed"),
			);
		} finally {
			setIsGenerating(false);
		}
	};

	return (
		<div className="flex h-full flex-col gap-4 overflow-y-auto p-5">
			<div className="flex flex-col gap-2">
				<Label htmlFor="music-style">{t("assets.musicStyleLabel")}</Label>
				<Select value={styleId} onValueChange={handleStyleChange}>
					<SelectTrigger id="music-style">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{STYLE_PRESETS.map((preset) => (
							<SelectItem key={preset.id} value={preset.id}>
								{t(preset.labelKey)}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			<div className="flex flex-col gap-2">
				<div className="flex items-center justify-between">
					<Label htmlFor="music-prompt">{t("assets.musicPromptLabel")}</Label>
					<span className="text-muted-foreground text-xs">
						{prompt.length}/{MAX_PROMPT_LENGTH}
					</span>
				</div>
				<Textarea
					id="music-prompt"
					value={prompt}
					onChange={(event) => setPrompt(event.target.value)}
					placeholder={t("assets.musicPromptPlaceholder")}
					maxLength={MAX_PROMPT_LENGTH}
					className="min-h-[120px] resize-y"
				/>
			</div>

			<div className="flex flex-col gap-2">
				<Label htmlFor="music-duration">{t("assets.musicDurationLabel")}</Label>
				<Input
					id="music-duration"
					type="number"
					min={MIN_DURATION_SECONDS}
					max={MAX_DURATION_SECONDS}
					step={1}
					value={duration}
					onChange={(event) => setDuration(Number(event.target.value))}
				/>
			</div>

			<div className="flex items-center justify-between">
				<Label htmlFor="music-instrumental">
					{t("assets.musicInstrumental")}
				</Label>
				<Switch
					id="music-instrumental"
					checked={instrumental}
					onCheckedChange={setInstrumental}
				/>
			</div>

			{!instrumental && (
				<div className="flex flex-col gap-2">
					<Label htmlFor="music-lyrics">{t("assets.musicLyricsLabel")}</Label>
					<Textarea
						id="music-lyrics"
						value={lyrics}
						onChange={(event) => setLyrics(event.target.value)}
						placeholder={t("assets.musicLyricsPlaceholder")}
						className="min-h-[120px] resize-y"
					/>
				</div>
			)}

			<Button
				onClick={handleGenerate}
				disabled={isGenerating || prompt.trim().length === 0}
			>
				{isGenerating ? (
					<>
						<Spinner className="size-4" />
						{t("assets.musicGenerating")}
					</>
				) : (
					t("assets.musicGenerate")
				)}
			</Button>
		</div>
	);
}
