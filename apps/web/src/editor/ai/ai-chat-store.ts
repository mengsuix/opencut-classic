/**
 * AI 对话面板状态（移植 infer-web useChat 的 SSE 消费模式为 zustand）。
 * 面板打开即创建/恢复会话并连接云端编辑器桥，关闭即断开。
 */

import { create } from "zustand";
import { toast } from "sonner";
import {
	getEditorWsUrl,
	interruptAgent,
	isAgentEnabled,
	openAgentSession,
	sendAgentMessage,
} from "./agent-client";

export interface AiChatMessage {
	/** 渲染用的稳定标识：同一气泡在流式更新与历史重载之间保持不变。 */
	id: string;
	role: "user" | "assistant" | "system";
	content: string;
	timestamp: number;
	/** 本轮附带的图片（data URL）。仅内存态：服务端只落库文本，刷新后不再回放。 */
	attachments?: string[];
}

/** 待发送的图片附件：只进对话，不导入项目素材。 */
export interface AiChatAttachment {
	id: string;
	name: string;
	/** 读取中缺省：粘贴后先占位，FileReader 完成后才填入，供预览与发送。 */
	dataUrl?: string;
}

/** 与网关校验保持一致：一次最多 4 张、单张不超过 5MB。 */
export const MAX_CHAT_ATTACHMENTS = 4;
export const MAX_CHAT_ATTACHMENT_BYTES = 5 * 1024 * 1024;

let attachmentSequence = 0;

function readFileAsDataUrl({ file }: { file: File }): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
		reader.readAsDataURL(file);
	});
}

function toAgentImage({ dataUrl }: { dataUrl: string }): {
	mediaType: string;
	data: string;
} {
	const separatorIndex = dataUrl.indexOf(";");
	const commaIndex = dataUrl.indexOf(",");
	return {
		mediaType: dataUrl.slice("data:".length, separatorIndex),
		data: dataUrl.slice(commaIndex + 1),
	};
}

let messageSequence = 0;

function nextMessageId(): string {
	return `m${++messageSequence}`;
}

interface AiChatReferenceBase {
	/** 会话内稳定且不复用的引用标识，同时作为用户可见编号。 */
	refId: string;
	name: string;
}

export interface MediaChatReference extends AiChatReferenceBase {
	kind: "media";
	mediaId: string;
	type: string;
	duration?: number | null;
}

export interface TrackChatReference extends AiChatReferenceBase {
	kind: "track";
	trackId: string;
	type: string;
	row: number;
	elementCount: number;
}

export interface ElementChatReference extends AiChatReferenceBase {
	kind: "element";
	trackId: string;
	elementId: string;
	trackType: string;
	type: string | null;
	startTime: number;
	duration: number;
	mediaId?: string;
	text?: string;
}

export interface CanvasChatReference extends AiChatReferenceBase {
	kind: "canvas";
	left: number;
	top: number;
	right: number;
	bottom: number;
	time: number;
}

export interface TimeRangeChatReference extends AiChatReferenceBase {
	kind: "time-range";
	startTime: number;
	endTime: number;
}

/** 时间轴上的单点标记：只标一个时刻，没有范围。 */
export interface TimePointChatReference extends AiChatReferenceBase {
	kind: "time-point";
	time: number;
}

export type AiChatReference =
	| MediaChatReference
	| TrackChatReference
	| ElementChatReference
	| CanvasChatReference
	| TimeRangeChatReference
	| TimePointChatReference;

export type AiChatReferenceInput =
	| Omit<MediaChatReference, "refId">
	| Omit<TrackChatReference, "refId">
	| Omit<ElementChatReference, "refId">
	| Omit<CanvasChatReference, "refId">
	| Omit<TimeRangeChatReference, "refId">
	| Omit<TimePointChatReference, "refId">;

interface AiChatState {
	isOpen: boolean;
	sessionId: string | null;
	messages: AiChatMessage[];
	input: string;
	sending: boolean;
	loading: boolean;
	streamingText: string;
	toolStatus: string;
	/** 本轮请求开始时间戳（ms），用于展示等待秒数；非发送中为 null */
	sendStartedAt: number | null;
	references: AiChatReference[];
	attachments: AiChatAttachment[];

	openPanel: ({ projectId }: { projectId: string }) => void;
	closePanel: () => void;
	setInput: ({ value }: { value: string }) => void;
	addReference: ({ reference }: { reference: AiChatReferenceInput }) => void;
	removeReference: ({ refId }: { refId: string }) => void;
	clearReferences: (options?: { resetNumbering?: boolean }) => void;
	addAttachments: ({ files }: { files: File[] }) => Promise<void>;
	removeAttachment: ({ id }: { id: string }) => void;
	sendMessage: () => Promise<void>;
	abort: () => void;
	newSession: ({ projectId }: { projectId: string }) => void;
}

let abortController: AbortController | null = null;
let abortedByUser = false;
let bridgeCleanup: (() => void) | null = null;
let sessionGeneration = 0;

function nowSeconds(): number {
	return Date.now() / 1000;
}

const REFERENCE_PREFIXES: Record<AiChatReference["kind"], string> = {
	media: "M",
	track: "R",
	element: "E",
	canvas: "C",
	"time-range": "T",
	"time-point": "P",
};

const nextReferenceNumbers: Record<AiChatReference["kind"], number> = {
	media: 1,
	track: 1,
	element: 1,
	canvas: 1,
	"time-range": 1,
	"time-point": 1,
};

function resetReferenceNumbering() {
	nextReferenceNumbers.media = 1;
	nextReferenceNumbers.track = 1;
	nextReferenceNumbers.element = 1;
	nextReferenceNumbers.canvas = 1;
	nextReferenceNumbers["time-range"] = 1;
	nextReferenceNumbers["time-point"] = 1;
}

/** 页面刷新恢复同一会话时，沿用历史消息中的最大编号，避免重复指代。 */
function retainReferenceNumbering(contents: string[]) {
	for (const content of contents) {
		for (const match of content.matchAll(/^\[([MECTPR])(\d+)\]/gm)) {
			const kind = REFERENCE_KIND_BY_PREFIX[match[1]];
			nextReferenceNumbers[kind] = Math.max(
				nextReferenceNumbers[kind],
				Number(match[2]) + 1,
			);
		}
	}
}

function formatSeconds(value: number): string {
	return `${Number(value.toFixed(3))}s`;
}

function formatReferenceLine(reference: AiChatReference): string {
	const name = reference.name.replace(/\s+/g, " ");
	switch (reference.kind) {
		case "media":
			return [
				`[${reference.refId}] 素材「${name}」`,
				`type=${reference.type}`,
				reference.duration != null
					? `duration=${formatSeconds(reference.duration)}`
					: null,
				`mediaId=${reference.mediaId}`,
			]
				.filter(Boolean)
				.join(" ");
		case "track":
			return `[${reference.refId}] 轨道「${name}」 type=${reference.type} trackId=${reference.trackId} row=${reference.row} elements=${reference.elementCount}`;
		case "element":
			return [
				`[${reference.refId}] 元素「${name}」`,
				`type=${reference.type ?? "unknown"}`,
				`trackId=${reference.trackId}`,
				`elementId=${reference.elementId}`,
				`range=${formatSeconds(reference.startTime)}~${formatSeconds(reference.startTime + reference.duration)}`,
				reference.mediaId ? `mediaId=${reference.mediaId}` : null,
			]
				.filter(Boolean)
				.join(" ");
		case "canvas":
			return `[${reference.refId}] 区域 time=${formatSeconds(reference.time)} rect=[${[reference.left, reference.top, reference.right, reference.bottom].join(",")}]`;
		case "time-range":
			return `[${reference.refId}] 时间范围 start=${formatSeconds(reference.startTime)} end=${formatSeconds(reference.endTime)}`;
		case "time-point":
			return `[${reference.refId}] 时间点 time=${formatSeconds(reference.time)}`;
	}
}

/** 引用块包含发送时的完整快照，后续选区或标记变化不会改变本轮指代。 */
export function buildReferencesBlock(references: AiChatReference[]): string {
	return [
		"引用：",
		...references.map(formatReferenceLine),
	].join("\n");
}

/** 展示用引用摘要：卡片只需要标识、名称与一行关键信息，不回放完整快照。 */
export interface AiChatReferenceSummary {
	refId: string;
	kind: AiChatReference["kind"];
	name: string;
	type?: string;
	detail: string;
}

const REFERENCE_KIND_BY_PREFIX: Record<string, AiChatReference["kind"]> = {
	M: "media",
	R: "track",
	E: "element",
	C: "canvas",
	T: "time-range",
	P: "time-point",
};

const REFERENCE_LINE = /^\[([MECTPR])(\d+)\] (.*)$/;
const NAMED_REFERENCE_BODY = /^(?:素材|轨道|元素)「(.*)」\s*(.*)$/;

function parseReferenceParams(text: string): Record<string, string> {
	const params: Record<string, string> = {};
	for (const token of text.split(" ")) {
		const index = token.indexOf("=");
		if (index > 0) params[token.slice(0, index)] = token.slice(index + 1);
	}
	return params;
}

/** 区域坐标只用于展示，保留 3 位小数即可（发送内容仍带完整精度）。 */
function formatRect(rect: string): string {
	return rect.replace(/-?\d+\.\d+/g, (value) =>
		String(Number(Number(value).toFixed(3))),
	);
}

function parseReferenceLine(line: string): AiChatReferenceSummary | null {
	const match = REFERENCE_LINE.exec(line);
	if (!match) return null;
	const kind = REFERENCE_KIND_BY_PREFIX[match[1]];
	const named = NAMED_REFERENCE_BODY.exec(match[3]);
	const params = parseReferenceParams(named ? named[2] : match[3]);
	const detail = (() => {
		switch (kind) {
			case "media":
				return params.duration ?? "";
			case "track":
				return [params.row ? `第 ${Number(params.row) + 1} 行` : null, params.elements ? `${params.elements} 个元素` : null]
					.filter(Boolean)
					.join(" · ");
			case "element":
				return params.range ?? "";
			case "canvas":
				return [
					params.time,
					params.rect ? formatRect(params.rect) : null,
				]
					.filter(Boolean)
					.join(" · ");
			case "time-range":
				return [params.start, params.end].filter(Boolean).join(" ~ ");
			case "time-point":
				return params.time ?? "";
		}
	})();
	return {
		refId: `${match[1]}${match[2]}`,
		kind,
		name: named
			? named[1]
			: kind === "canvas"
				? "画面区域"
				: kind === "time-point"
					? "时间点"
					: "时间范围",
		type: params.type,
		detail,
	};
}

const REFERENCES_HEADER = "引用：\n";
const INSTRUCTION_SEPARATOR = "\n\n用户指令：\n";

/** 把发出的引用块还原为卡片摘要 + 用户指令原文；无引用时原样返回文本。 */
export function parseUserMessageContent(content: string): {
	references: AiChatReferenceSummary[];
	text: string;
} {
	if (!content.startsWith(REFERENCES_HEADER)) {
		return { references: [], text: content };
	}
	const separatorIndex = content.indexOf(INSTRUCTION_SEPARATOR);
	const block = content.slice(
		REFERENCES_HEADER.length,
		separatorIndex >= 0 ? separatorIndex : undefined,
	);
	const text =
		separatorIndex >= 0
			? content.slice(separatorIndex + INSTRUCTION_SEPARATOR.length)
			: "";
	const references = block
		.split("\n")
		.map(parseReferenceLine)
		.filter((item): item is AiChatReferenceSummary => item !== null);
	return { references, text };
}

export const useAiChatStore = create<AiChatState>()((set, get) => {
	const pushMessage = (message: AiChatMessage) =>
		set((state) => ({ messages: [...state.messages, message] }));

	const commitStreamingText = (suffix = "") => {
		const text = get().streamingText;
		if (!text) return;
		pushMessage({
			id: nextMessageId(),
			role: "assistant",
			content: text + suffix,
			timestamp: nowSeconds(),
		});
		set({ streamingText: "" });
	};

	const handleSSEEvent = ({
		event,
		data,
	}: {
		event: string;
		data: Record<string, unknown>;
	}) => {
		if (event === "text" && typeof data.text === "string") {
			set((state) => ({
				streamingText: state.streamingText + data.text,
				toolStatus: "",
			}));
		} else if (event === "thinking") {
			set({ toolStatus: "思考中..." });
		} else if (event === "tool_use") {
			const tool = typeof data.tool === "string" ? data.tool : "工具";
			const summary =
				typeof data.summary === "string" && data.summary
					? ` → ${data.summary}`
					: "";
			set({ toolStatus: `正在执行: ${tool}${summary}` });
		} else if (event === "result") {
			commitStreamingText();
			set({ toolStatus: "" });
		} else if (event === "error") {
			commitStreamingText();
			pushMessage({
				id: nextMessageId(),
				role: "system",
				content: `错误: ${String(data.error ?? "未知错误")}`,
				timestamp: nowSeconds(),
			});
			set({ toolStatus: "" });
		}
	};

	/** 消费 SSE 流；返回本轮是否收到过 result / error 事件 */
	const consumeSSEStream = async (
		reader: ReadableStreamDefaultReader<Uint8Array>,
		generation: number,
	): Promise<{ sawResult: boolean; sawError: boolean }> => {
		const decoder = new TextDecoder();
		let buffer = "";
		let currentEvent = "";
		let sawResult = false;
		let sawError = false;

		while (true) {
			const { done, value } = await reader.read();
			if (generation !== sessionGeneration) {
				await reader.cancel();
				return { sawResult, sawError };
			}
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";

			for (const line of lines) {
				if (line.startsWith("event: ")) {
					currentEvent = line.slice(7).trim();
				} else if (line.startsWith("data: ")) {
					try {
						handleSSEEvent({
							event: currentEvent,
							data: JSON.parse(line.slice(6)),
						});
						if (currentEvent === "result") sawResult = true;
						if (currentEvent === "error") sawError = true;
					} catch {
						// 忽略单行解析错误
					}
					currentEvent = "";
				} else if (line.trim() === "") {
					currentEvent = "";
				}
			}
		}
		commitStreamingText();
		return { sawResult, sawError };
	};

	const connectEditorBridge = async ({ sessionId, generation }: { sessionId: string; generation: number }) => {
		try {
			const url = await getEditorWsUrl({ sessionId });
			if (generation !== sessionGeneration || !get().isOpen) return;
			const { startCloudEditorBridge } = await import("../bridge/client");
			if (generation !== sessionGeneration || !get().isOpen) return;
			bridgeCleanup = startCloudEditorBridge({ url });
		} catch (error) {
			console.warn("[ai-chat] 编辑器桥连接失败:", error);
		}
	};

	const initSession = async ({
		projectId,
		forceNew,
	}: {
		projectId: string;
		forceNew: boolean;
	}) => {
		const generation = ++sessionGeneration;
		bridgeCleanup?.();
		bridgeCleanup = null;
		set({
			loading: true,
			messages: [],
			sessionId: null,
			streamingText: "",
			input: "",
			toolStatus: "",
			attachments: [],
		});
		try {
			const session = await openAgentSession({ projectId, forceNew });
			if (generation !== sessionGeneration || !get().isOpen) return;
			retainReferenceNumbering(
				session.history
					.filter((message) => message.role === "user")
					.map((message) => message.content),
			);
			set({
				sessionId: session.sessionId,
				messages: session.history.map((msg) => ({
					id: nextMessageId(),
					role: msg.role,
					content: msg.content,
					timestamp: msg.created_at,
				})),
			});
			await connectEditorBridge({ sessionId: session.sessionId, generation });
		} catch (error) {
			if (generation !== sessionGeneration || !get().isOpen) return;
			pushMessage({
				id: nextMessageId(),
				role: "system",
				content: `连接 AI 服务失败: ${error instanceof Error ? error.message : String(error)}`,
				timestamp: nowSeconds(),
			});
		} finally {
			if (generation === sessionGeneration) set({ loading: false });
		}
	};

	return {
		isOpen: false,
		sessionId: null,
		messages: [],
		input: "",
		sending: false,
		loading: false,
		streamingText: "",
		toolStatus: "",
		sendStartedAt: null,
		references: [],
		attachments: [],

		closePanel: () => {
			sessionGeneration++;
			abortController?.abort();
			abortController = null;
			bridgeCleanup?.();
			bridgeCleanup = null;
			set({
				isOpen: false, sessionId: null, loading: false, sending: false,
				streamingText: "", toolStatus: "", references: [], attachments: [],
				sendStartedAt: null,
			});
		},

		openPanel: ({ projectId }) => {
			set({ isOpen: true });
			if (!isAgentEnabled()) {
				pushMessage({
					id: nextMessageId(),
					role: "system",
					content: "AI 功能未配置（缺少 NEXT_PUBLIC_AGENT_GATEWAY_URL）",
					timestamp: nowSeconds(),
				});
				return;
			}
			void initSession({ projectId, forceNew: false });
		},

		newSession: ({ projectId }) => {
			abortController?.abort();
			abortController = null;
			get().clearReferences({ resetNumbering: true });
			void initSession({ projectId, forceNew: true });
		},

		setInput: ({ value }) => set({ input: value }),

		addReference: ({ reference }) =>
			set((state) => {
				const existingIndex = state.references.findIndex((item) => {
					if (item.kind !== reference.kind) return false;
					if (reference.kind === "media" && item.kind === "media") {
						return item.mediaId === reference.mediaId;
					}
					if (reference.kind === "track" && item.kind === "track") {
						return item.trackId === reference.trackId;
					}
					if (reference.kind === "element" && item.kind === "element") {
						return (
							item.trackId === reference.trackId &&
							item.elementId === reference.elementId
						);
					}
					return false;
				});
				if (existingIndex >= 0) {
					const references = [...state.references];
					references[existingIndex] = {
						...reference,
						refId: references[existingIndex].refId,
					} as AiChatReference;
					return { references };
				}
				const refId = `${REFERENCE_PREFIXES[reference.kind]}${nextReferenceNumbers[reference.kind]++}`;
				return {
					references: [...state.references, { ...reference, refId } as AiChatReference],
				};
			}),

		removeReference: ({ refId }) =>
			set((state) => ({
				references: state.references.filter((item) => item.refId !== refId),
			})),

		clearReferences: ({ resetNumbering = false } = {}) => {
			if (resetNumbering) resetReferenceNumbering();
			set({ references: [] });
		},

		addAttachments: async ({ files }) => {
			const current = get().attachments;
			if (current.length + files.length > MAX_CHAT_ATTACHMENTS) {
				toast.error(`一次最多附带 ${MAX_CHAT_ATTACHMENTS} 张图片`);
				return;
			}
			const oversized = files.find(
				(file) => file.size > MAX_CHAT_ATTACHMENT_BYTES,
			);
			if (oversized) {
				toast.error(
					`「${oversized.name || "图片"}」超过 ${MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024)}MB`,
				);
				return;
			}

			// 先占位再读文件：粘贴后立刻有反馈，不用等 FileReader（大图可能几百毫秒）
			const placeholders: AiChatAttachment[] = files.map((file) => ({
				id: `a${++attachmentSequence}`,
				name: file.name || "粘贴的图片",
			}));
			set({ attachments: [...get().attachments, ...placeholders] });

			await Promise.all(
				files.map(async (file, index) => {
					const id = placeholders[index].id;
					try {
						const dataUrl = await readFileAsDataUrl({ file });
						// 读取期间可能已被用户移除，map 不会把它加回来
						set((state) => ({
							attachments: state.attachments.map((item) =>
								item.id === id ? { ...item, dataUrl } : item,
							),
						}));
					} catch {
						set((state) => ({
							attachments: state.attachments.filter((item) => item.id !== id),
						}));
						toast.error("读取图片失败");
					}
				}),
			);
		},

		removeAttachment: ({ id }) =>
			set((state) => ({
				attachments: state.attachments.filter((item) => item.id !== id),
			})),

		sendMessage: async () => {
			const { input, sending, sessionId, references, attachments } = get();
			const message = input.trim();
			// 允许只发图片不带文字；图片还在读取时不能发
			if ((!message && attachments.length === 0) || sending || !sessionId) return;
			if (attachments.some((item) => !item.dataUrl)) return;
			const generation = sessionGeneration;

			const fullMessage = references.length
				? `${buildReferencesBlock(references)}\n\n用户指令：\n${message}`
				: message;

			pushMessage({
				id: nextMessageId(),
				role: "user",
				content: fullMessage,
				timestamp: nowSeconds(),
				attachments: attachments.flatMap((item) =>
					item.dataUrl ? [item.dataUrl] : [],
				),
			});
			// 立即给出等待提示：首 token 到达前（长上下文可达 1-2 分钟）界面不能空着
			// references 随快照一并清空：窗口期新增的引用不会被误清（与 input 策略一致，失败不恢复）
			set({
				input: "",
				references: [],
				attachments: [],
				sending: true,
				streamingText: "",
				toolStatus: "思考中...",
				sendStartedAt: Date.now(),
			});

			let sawResult = false;
			let sawError = false;
			let failed = false;
			try {
				abortController = new AbortController();
				const res = await sendAgentMessage({
					sessionId,
					message: fullMessage,
					images: attachments.flatMap((item) =>
						item.dataUrl ? [toAgentImage({ dataUrl: item.dataUrl })] : [],
					),
					signal: abortController.signal,
				});
				const reader = res.body?.getReader();
				if (reader) {
					const streamState = await consumeSSEStream(reader, generation);
					sawResult = streamState.sawResult;
					sawError = streamState.sawError;
				}
			} catch (error) {
				if (generation !== sessionGeneration) return;
				failed = true;
				if (error instanceof DOMException && error.name === "AbortError") {
					if (abortedByUser) commitStreamingText("\n\n_(已停止)_");
				} else {
					commitStreamingText();
					pushMessage({
						id: nextMessageId(),
						role: "system",
						content: `发送失败: ${error instanceof Error ? error.message : String(error)}`,
						timestamp: nowSeconds(),
					});
				}
			} finally {
				if (generation !== sessionGeneration) return;
				// 流已结束但没收到 result 也没收到 error：连接中断/被截断，明确告知用户，避免"静默结束"
				if (!sawResult && !sawError && !failed && !abortedByUser) {
					pushMessage({
						id: nextMessageId(),
						role: "system",
						content: "连接中断：未收到完整回复，请重试",
						timestamp: nowSeconds(),
					});
				}
				set({ sending: false, toolStatus: "", sendStartedAt: null });
				abortController = null;
				abortedByUser = false;
			}
		},

		abort: () => {
			const { sending, sessionId } = get();
			if (!abortController || !sending) return;
			abortedByUser = true;
			if (sessionId) void interruptAgent({ sessionId });
			abortController.abort();
			abortController = null;
		},
	};
});
