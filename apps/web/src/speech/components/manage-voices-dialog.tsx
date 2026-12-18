"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/i18n";
import {
	deleteSpeechVoice,
	renameSpeechVoice,
	type SpeechVoice,
} from "@/services/speech/service";

export function ManageVoicesDialog({
	open,
	onOpenChange,
	voices,
	onUpdated,
	onDeleted,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	voices: SpeechVoice[];
	onUpdated: (voice: SpeechVoice) => void;
	onDeleted: (voiceId: string) => void;
}) {
	const t = useT();
	const [drafts, setDrafts] = useState<Record<string, string>>(() =>
		Object.fromEntries(voices.map((voice) => [voice.id, voice.title])),
	);
	const [busyId, setBusyId] = useState<string | null>(null);

	const handleRename = async (voice: SpeechVoice) => {
		const title = drafts[voice.id]?.trim();
		if (!title || title === voice.title) return;
		setBusyId(voice.id);
		try {
			onUpdated(await renameSpeechVoice({ voiceId: voice.id, title }));
			toast.success(t("assets.speechRenameSuccess"));
		} catch (error) {
			toast.error(error instanceof Error ? error.message : t("assets.speechRenameFailed"));
		} finally {
			setBusyId(null);
		}
	};

	const handleDelete = async (voice: SpeechVoice) => {
		if (!window.confirm(t("assets.speechDeleteConfirm", { name: voice.title }))) {
			return;
		}
		setBusyId(voice.id);
		try {
			await deleteSpeechVoice({ voiceId: voice.id });
			onDeleted(voice.id);
			toast.success(t("assets.speechDeleteSuccess"));
		} catch (error) {
			toast.error(error instanceof Error ? error.message : t("assets.speechDeleteFailed"));
		} finally {
			setBusyId(null);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("assets.speechManageVoices")}</DialogTitle>
					<DialogDescription>
						{t("assets.speechManageDescription")}
					</DialogDescription>
				</DialogHeader>
				<DialogBody className="max-h-[60vh] overflow-y-auto">
					{voices.length === 0 ? (
						<p className="text-muted-foreground py-6 text-center text-sm">
							{t("assets.speechNoClonedVoices")}
						</p>
					) : (
						voices.map((voice) => (
							<div key={voice.id} className="flex items-center gap-2">
								<Input
									value={drafts[voice.id] ?? voice.title}
									onChange={(event) =>
										setDrafts((current) => ({
											...current,
											[voice.id]: event.target.value,
										}))
									}
									maxLength={80}
									disabled={busyId === voice.id}
									aria-label={voice.title}
								/>
								<Button
									variant="outline"
									size="sm"
									onClick={() => handleRename(voice)}
									disabled={
										busyId === voice.id ||
										!drafts[voice.id]?.trim() ||
										drafts[voice.id]?.trim() === voice.title
									}
								>
									{busyId === voice.id ? (
										<Spinner className="size-4" />
									) : (
										t("common.save")
									)}
								</Button>
								<Button
									variant="destructive-foreground"
									size="sm"
									onClick={() => handleDelete(voice)}
									disabled={busyId === voice.id}
								>
									{t("common.delete")}
								</Button>
							</div>
						))
					)}
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}
