"use client";

import { useEffect, useRef, useState } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Spinner } from "@/components/ui/spinner";
import { ReactMarkdownWrapper } from "@/components/ui/react-markdown-wrapper";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	useAiChatStore,
	parseUserMessageContent,
	type AiChatMessage,
	type AiChatReference,
	type AiChatReferenceSummary,
} from "@/editor/ai/ai-chat-store";
import { EditorCore } from "@/core";
import { useEditor } from "@/editor/use-editor";
import {
	describeSelectedElements,
	findTimelineElement,
} from "@/editor/ai/reference-snapshot";
import { toast } from "sonner";
import {
	PlusIcon,
	Square,
	SendHorizonal,
	Image as ImageIcon,
	Video,
	Music,
	Film,
	Scan,
	Timer,
	MapPin,
	X,
} from "lucide-react";

function getProjectId(): string | null {
	const project = EditorCore.getInstance().project.getActiveOrNull();
	return project?.metadata.id ?? null;
}

/** 等待秒数：基于请求开始时间每秒刷新，让用户确认请求没有卡死 */
function useElapsedSeconds(startedAt: number | null): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!startedAt) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [startedAt]);
	if (!startedAt) return 0;
	return Math.max(0, Math.floor((now - startedAt) / 1000));
}

export function AiChatPanel() {
	return (
		<div className="panel bg-background flex h-full flex-col overflow-hidden rounded-sm border">
			<AiChatHeader />
			<MessageList />
			<InputArea />
		</div>
	);
}

function AiChatHeader() {
	const newSession = useAiChatStore((s) => s.newSession);
	const sending = useAiChatStore((s) => s.sending);

	return (
		<div className="flex h-10 shrink-0 items-center justify-between border-b px-3">
			<span className="text-sm font-medium">AI 剪辑助手</span>
			<TooltipProvider delayDuration={0}>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							variant="text"
							size="icon"
							className="h-7 w-7"
							disabled={sending}
							onClick={() => {
								const projectId = getProjectId();
								if (projectId) newSession({ projectId });
							}}
							aria-label="新建对话"
						>
							<PlusIcon className="size-4" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">新建对话</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		</div>
	);
}

function MessageBubble({ message }: { message: AiChatMessage }) {
	if (message.role === "system") {
		return (
			<p className="text-muted-foreground px-1 py-0.5 text-center text-xs">
				{message.content}
			</p>
		);
	}
	const isUser = message.role === "user";
	if (isUser) {
		const { references, text } = parseUserMessageContent(message.content);
		return (
			<div className="flex max-w-[90%] min-w-0 flex-col gap-1.5 self-end rounded-lg bg-[hsl(200,25%,45%)] px-3 py-2 text-sm leading-relaxed break-words text-white">
				{references.length > 0 && (
					<div className="flex flex-col gap-1">
						{references.map((reference) => (
							<ReferenceCard key={reference.refId} reference={reference} />
						))}
					</div>
				)}
				{message.attachments && message.attachments.length > 0 && (
					<div className="flex flex-wrap gap-1.5">
						{message.attachments.map((dataUrl, index) => (
							<img
								// 同一气泡内可能粘贴多张相同图片，索引参与 key
								key={`${message.id}-${index}`}
								src={dataUrl}
								alt={`附带的图片 ${index + 1}`}
								className="max-h-40 rounded border object-contain"
							/>
						))}
					</div>
				)}
				{text}
			</div>
		);
	}
	return (
		<div className="bg-muted max-w-[90%] min-w-0 self-start rounded-lg px-3 py-2 text-sm leading-relaxed break-words">
			<ReactMarkdownWrapper>{message.content}</ReactMarkdownWrapper>
		</div>
	);
}

function MessageList() {
	const messages = useAiChatStore((s) => s.messages);
	const streamingText = useAiChatStore((s) => s.streamingText);
	const toolStatus = useAiChatStore((s) => s.toolStatus);
	const loading = useAiChatStore((s) => s.loading);
	const sending = useAiChatStore((s) => s.sending);
	const sendStartedAt = useAiChatStore((s) => s.sendStartedAt);
	const elapsedSeconds = useElapsedSeconds(sendStartedAt);
	const bottomRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		bottomRef.current?.scrollIntoView({ block: "end" });
	}, [messages.length, streamingText, toolStatus]);

	return (
		<ScrollArea className="min-h-0 flex-1">
			<div className="flex flex-col gap-2 p-3">
				{loading && (
					<div className="flex items-center justify-center py-6">
						<Spinner className="size-5" />
					</div>
				)}
				{!loading && messages.length === 0 && !streamingText && (
					<div className="text-muted-foreground px-1 py-4 text-xs leading-relaxed">
						<p className="text-foreground mb-2 font-medium">
							我是你的 AI 剪辑助手，可以直接操作当前工程：
						</p>
						<ul className="list-disc space-y-1.5 pl-4">
							<li>
								<strong>基础剪辑：</strong>
								分割、裁剪、移动、复制、删除、变速、冻结帧和轨道管理
							</li>
							<li>
								<strong>文字与字幕：</strong>
								添加/编辑文字、套用文字样式、音频转写并生成字幕
							</li>
							<li>
								<strong>画面与动画：</strong>
								特效、转场、蒙版、关键帧、画中画/分屏，以及自定义 HTML/Canvas
								特效
							</li>
							<li>
								<strong>音频处理：</strong>
								生成配音、配乐和音效，分离视频原声、自动压低背景音乐
							</li>
							<li>
								<strong>素材与工程：</strong>
								查看和理解素材，管理素材与场景，调整画布、帧率和背景
							</li>
							<li>
								<strong>导出与历史：</strong>
								导出 MP4/WebM，撤销/重做、查看和回退编辑历史
							</li>
						</ul>
						<p className="mt-3">
							你可以引用素材、片段、画面区域或时间范围，也可以粘贴参考图片，再用自然语言描述需求。
						</p>
						<p className="mt-1.5">
							在线生成配音、配乐或音效前，我会先与你确认内容和费用。暂不支持 AI
							文生图或文生视频。
						</p>
					</div>
				)}
				{messages.map((message) => (
					<MessageBubble key={message.id} message={message} />
				))}
				{streamingText && (
					<div className="bg-muted max-w-[90%] min-w-0 self-start rounded-lg px-3 py-2 text-sm leading-relaxed break-words">
						<ReactMarkdownWrapper>{streamingText}</ReactMarkdownWrapper>
						<span className="bg-foreground ml-0.5 inline-block h-3.5 w-1.5 animate-pulse" />
					</div>
				)}
				{toolStatus && (
					<p className="text-muted-foreground flex items-center gap-1.5 px-1 text-xs">
						<Spinner className="size-3" />
						<span>{toolStatus}</span>
						{sending && elapsedSeconds >= 3 && (
							<span className="tabular-nums">{elapsedSeconds}s</span>
						)}
					</p>
				)}
				<div ref={bottomRef} />
			</div>
		</ScrollArea>
	);
}

const REFERENCE_TYPE_ICONS: Record<string, typeof ImageIcon> = {
	image: ImageIcon,
	video: Video,
	audio: Music,
};

const REFERENCE_KIND_ICONS = {
	element: Film,
	canvas: Scan,
	"time-range": Timer,
	"time-point": MapPin,
};

/** 已发出消息里的引用卡片：标识 + 名称 + 一行关键信息 */
function ReferenceCard({
	reference,
}: {
	reference: AiChatReferenceSummary;
}) {
	const Icon =
		reference.kind === "media"
			? (REFERENCE_TYPE_ICONS[reference.type ?? ""] ?? ImageIcon)
			: REFERENCE_KIND_ICONS[reference.kind];
	return (
		<div className="flex items-center gap-2 rounded-md border border-white/20 bg-white/10 px-2 py-1.5">
			<Icon className="size-4 shrink-0 text-white/70" />
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-1 text-xs">
					<span className="shrink-0 font-medium text-white/70">
						[{reference.refId}]
					</span>
					<span className="truncate font-medium">{reference.name}</span>
				</div>
				{(reference.type || reference.detail) && (
					<p className="truncate text-[11px] text-white/70">
						{[reference.type, reference.detail].filter(Boolean).join(" · ")}
					</p>
				)}
			</div>
		</div>
	);
}

function ReferenceChips() {
	const editor = useEditor();
	const selectedElements = useEditor((e) => e.selection.getSelectedElements());
	const references = useAiChatStore((s) => s.references);
	const removeReference = useAiChatStore((s) => s.removeReference);

	useEffect(() => {
		const selectedKeys = new Set(
			selectedElements.map((ref) => `${ref.trackId}:${ref.elementId}`),
		);
		const store = useAiChatStore.getState();
		for (const reference of store.references) {
			if (
				reference.kind === "element" &&
				!selectedKeys.has(`${reference.trackId}:${reference.elementId}`)
			) {
				store.removeReference({ refId: reference.refId });
			}
		}
		for (const element of describeSelectedElements(editor)) {
			if ("error" in element) continue;
			store.addReference({
				reference: {
					kind: "element",
					...element,
					name: element.name ?? element.elementId,
				},
			});
		}
	}, [editor, selectedElements]);

	return (
		<div className="flex flex-wrap items-center gap-1 pb-2">
			{references.map((reference: AiChatReference) => {
				const Icon =
					reference.kind === "media"
						? (REFERENCE_TYPE_ICONS[reference.type] ?? ImageIcon)
						: REFERENCE_KIND_ICONS[reference.kind];
				return (
					<span
						key={reference.refId}
						className="bg-muted flex max-w-40 items-center gap-1 rounded px-1.5 py-0.5 text-xs"
						title={`${reference.refId} ${reference.name}`}
					>
						<Icon className="size-3 shrink-0" />
						<span className="shrink-0 font-medium">[{reference.refId}]</span>
						<span className="truncate">{reference.name}</span>
						<button
							type="button"
							onClick={() => removeReference({ refId: reference.refId })}
							aria-label={`移除引用 ${reference.refId}`}
						>
							<X className="size-3 shrink-0 opacity-60 hover:opacity-100" />
						</button>
					</span>
				);
			})}
		</div>
	);
}

function AttachmentPreviews() {
	const attachments = useAiChatStore((s) => s.attachments);
	const removeAttachment = useAiChatStore((s) => s.removeAttachment);

	if (attachments.length === 0) return null;

	return (
		<div className="flex flex-wrap items-center gap-2 pb-2">
			{attachments.map((attachment) => (
				<span key={attachment.id} className="relative">
					{attachment.dataUrl ? (
						<img
							src={attachment.dataUrl}
							alt={attachment.name}
							className="size-14 rounded border object-cover"
						/>
					) : (
						// 粘贴后立刻占位：读文件期间也能确认粘贴成功
						<span
							role="status"
							aria-label={`正在读取图片 ${attachment.name}`}
							title={attachment.name}
							className="bg-muted flex size-14 items-center justify-center rounded border"
						>
							<Spinner className="size-4" />
						</span>
					)}
					<button
						type="button"
						onClick={() => removeAttachment({ id: attachment.id })}
						aria-label={`移除图片 ${attachment.name}`}
						className="bg-background absolute -top-1.5 -right-1.5 rounded-full border p-0.5"
					>
						<X className="size-3 opacity-60 hover:opacity-100" />
					</button>
				</span>
			))}
		</div>
	);
}

/** 剪贴板里的图片文件；纯文本粘贴返回空数组，保持浏览器默认行为。 */
function extractImageFiles(clipboardData: DataTransfer | null): File[] {
	if (!clipboardData?.items) return [];

	const files: File[] = [];
	for (const item of clipboardData.items) {
		if (item.kind !== "file") continue;
		if (!item.type.startsWith("image/")) continue;
		const file = item.getAsFile();
		if (file) files.push(file);
	}
	return files;
}

function InputArea() {
	const input = useAiChatStore((s) => s.input);
	const setInput = useAiChatStore((s) => s.setInput);
	const sendMessage = useAiChatStore((s) => s.sendMessage);
	const abort = useAiChatStore((s) => s.abort);
	const sending = useAiChatStore((s) => s.sending);
	const sessionId = useAiChatStore((s) => s.sessionId);
	const references = useAiChatStore((s) => s.references);
	const attachments = useAiChatStore((s) => s.attachments);
	const addAttachments = useAiChatStore((s) => s.addAttachments);
	const editor = useEditor();

	const sendWithValidation = () => {
		const staleReference = references.find(
			(reference) =>
				reference.kind === "element" &&
				!findTimelineElement({
					editor,
					trackId: reference.trackId,
					elementId: reference.elementId,
				}),
		);
		if (staleReference) {
			toast.error(`引用 ${staleReference.refId} 已失效，请移除后重新引用`);
			return;
		}
		void sendMessage();
	};

	return (
		<div className="shrink-0 border-t px-3 pt-2 pb-4">
			<ReferenceChips />
			<AttachmentPreviews />
			<div className="flex items-end gap-2">
				<Textarea
					value={input}
					onChange={(e) => setInput({ value: e.target.value })}
					onPaste={(e) => {
						const files = extractImageFiles(e.clipboardData);
						if (files.length === 0) return;
						// 图片只作为对话附件，不走编辑器的全局粘贴导入素材
						e.preventDefault();
						void addAttachments({ files });
					}}
					onKeyDown={(e) => {
						if (
							e.key === "Enter" &&
							!e.shiftKey &&
							!e.nativeEvent.isComposing
						) {
							e.preventDefault();
							sendWithValidation();
						}
					}}
					placeholder="描述你想做的剪辑..."
					className="max-h-60 min-h-24 flex-1 resize-none text-sm [field-sizing:content]"
					rows={4}
				/>
				{sending ? (
					<Button
						variant="secondary"
						size="icon"
						className="h-9 w-9 shrink-0"
						onClick={abort}
						aria-label="停止生成"
					>
						<Square className="size-4" />
					</Button>
				) : (
					<Button
						size="icon"
						className="h-9 w-9 shrink-0"
						disabled={
							(!input.trim() && attachments.length === 0) ||
							attachments.some((attachment) => !attachment.dataUrl) ||
							!sessionId
						}
						onClick={sendWithValidation}
						aria-label="发送"
					>
						<SendHorizonal className="size-4" />
					</Button>
				)}
			</div>
		</div>
	);
}
