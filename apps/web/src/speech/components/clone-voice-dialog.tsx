"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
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
import { useAssetsPanelStore } from "@/components/editor/panels/assets/assets-panel-store";
import { useT } from "@/i18n";
import type { MediaAsset } from "@/media/types";
import { cloneSpeechVoice, type SpeechVoice } from "@/services/speech/service";

function formatDuration({ seconds }: { seconds?: number }): string {
	if (seconds == null) return "--:--";
	const minutes = Math.floor(seconds / 60);
	const remainder = Math.floor(seconds % 60);
	return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}

export function CloneVoiceDialog({
	open,
	onOpenChange,
	audioAssets,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	audioAssets: MediaAsset[];
	onCreated: (voice: SpeechVoice) => void;
}) {
	const t = useT();
	const [title, setTitle] = useState("");
	const [assetId, setAssetId] = useState("");
	const [consent, setConsent] = useState(false);
	const [isCloning, setIsCloning] = useState(false);

	const selectedAsset = useMemo(
		() => audioAssets.find((asset) => asset.id === assetId),
		[assetId, audioAssets],
	);

	const handleOpenMedia = () => {
		useAssetsPanelStore.getState().setActiveTab("media");
		onOpenChange(false);
	};

	const handleClone = async () => {
		if (!selectedAsset || !title.trim() || !consent) return;
		setIsCloning(true);
		try {
			const voice = await cloneSpeechVoice({
				title: title.trim(),
				audio: selectedAsset.file,
			});
			onCreated(voice);
			onOpenChange(false);
			toast.success(t("assets.speechCloneSuccess"));
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : t("assets.speechCloneFailed"),
			);
		} finally {
			setIsCloning(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("assets.speechCloneTitle")}</DialogTitle>
					<DialogDescription>
						{t("assets.speechCloneDescription")}
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<div className="flex flex-col gap-2">
						<Label htmlFor="clone-voice-name">{t("assets.speechVoiceName")}</Label>
						<Input
							id="clone-voice-name"
							value={title}
							onChange={(event) => setTitle(event.target.value)}
							placeholder={t("assets.speechVoiceNamePlaceholder")}
							maxLength={80}
							disabled={isCloning}
						/>
					</div>

					{audioAssets.length === 0 ? (
						<div className="flex flex-col gap-3 rounded-md border p-3 text-sm">
							<span className="text-muted-foreground">
								{t("assets.speechNoAudioAssets")}
							</span>
							<Button variant="outline" onClick={handleOpenMedia}>
								{t("assets.speechGoImportAudio")}
							</Button>
						</div>
					) : (
						<div className="flex flex-col gap-2">
							<Label>{t("assets.speechReferenceAudio")}</Label>
							<Select
								value={assetId}
								onValueChange={setAssetId}
								disabled={isCloning}
							>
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
							{selectedAsset?.url && (
								// eslint-disable-next-line jsx-a11y/media-has-caption -- 用户导入的参考音频没有字幕轨
								<audio
									controls
									src={selectedAsset.url}
									className="h-9 w-full"
									aria-label={t("assets.speechReferencePreview")}
								/>
							)}
							<p className="text-muted-foreground text-xs leading-relaxed">
								{t("assets.speechReferenceHint")}
							</p>
						</div>
					)}

					<label className="flex cursor-pointer items-start gap-2 text-sm leading-relaxed">
						<Checkbox
							checked={consent}
							onCheckedChange={(checked) => setConsent(checked === true)}
							disabled={isCloning}
							className="mt-0.5"
						/>
						<span>{t("assets.speechCloneConsent")}</span>
					</label>
				</DialogBody>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={isCloning}
					>
						{t("common.cancel")}
					</Button>
					<Button
						onClick={handleClone}
						disabled={
							isCloning || !title.trim() || !selectedAsset || !consent
						}
					>
						{isCloning && <Spinner className="size-4" />}
						{isCloning
							? t("assets.speechCloning")
							: t("assets.speechCreateVoice")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
