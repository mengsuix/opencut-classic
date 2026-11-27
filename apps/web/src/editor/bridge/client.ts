import { EditorCore } from "@/core";
import { BRIDGE_COMMANDS } from "./registry";

const BRIDGE_PORT = process.env.NEXT_PUBLIC_OPENCUT_MCP_PORT ?? "7331";
const BRIDGE_URL = `ws://127.0.0.1:${BRIDGE_PORT}`;
const RECONNECT_DELAY_MS = 3000;
const CLIENT_ID_STORAGE_KEY = "opencut-bridge-client-id";

interface BridgeRequest {
	type: "request";
	id: string;
	command: string;
	args?: Record<string, unknown>;
	projectId?: string;
	projectRevision?: number;
}

/**
 * 页面在后台时 Chromium 会暂停 rAF：播放不推进、预览不刷新、抽帧只是旧帧。
 * 而本地桥（ws://127.0.0.1:7331）只有一个连接位，后台标签页占着它，agent 的
 * 所有命令都会落到用户看不见的实例上——所以本地桥只在页面可见时连接。
 */
function isPageVisible(): boolean {
	return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** 同一标签页复用同一个 id，便于在日志里分辨是哪个标签页占着桥。 */
function getClientId(): string {
	try {
		const existing = window.sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
		if (existing) return existing;
		const id = crypto.randomUUID();
		window.sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, id);
		return id;
	} catch {
		return "unknown";
	}
}

function createBridgeConnection({
	url,
	yieldWhenHidden = false,
}: {
	url: string;
	yieldWhenHidden?: boolean;
}): () => void {
	let socket: WebSocket | null = null;
	let closed = false;
	let reconnectTimer: number | null = null;
	let lastHello = "";
	const editor = EditorCore.getInstance();
	const sendHello = () => {
		if (closed || socket?.readyState !== WebSocket.OPEN) return;
		const project = editor.project.getActiveOrNull();
		const hello = JSON.stringify({
			type: "hello", role: "editor", clientId: getClientId(), visible: isPageVisible(),
			projectId: project?.metadata.id ?? null,
			projectName: project?.metadata.name ?? null,
			projectRevision: editor.project.getRevision(),
			ready: editor.project.getIsReady(),
		});
		if (hello === lastHello) return;
		socket.send(hello);
		lastHello = hello;
	};
	const unsubscribeProject = editor.project.subscribe(sendHello);

	const scheduleReconnect = () => {
		if (closed || reconnectTimer !== null) return;
		reconnectTimer = window.setTimeout(() => {
			reconnectTimer = null;
			connect();
		}, RECONNECT_DELAY_MS);
	};

	const handleRequest = async (request: BridgeRequest, requestSocket: WebSocket) => {
		const editor = EditorCore.getInstance();
		const projectId = request.projectId ?? editor.project.getActiveOrNull()?.metadata.id;
		const revision = request.projectRevision ?? editor.project.getRevision();
		const respond = (payload: Record<string, unknown>) => {
			if (requestSocket.readyState === WebSocket.OPEN) {
				requestSocket.send(JSON.stringify(payload));
			}
		};
		const checkContext = () => {
			if (closed || socket !== requestSocket || requestSocket.readyState !== WebSocket.OPEN) {
				throw new Error("EDITOR_CONNECTION_CHANGED: request belongs to an old connection");
			}
			if (request.command === "commands.list") return;
			if (!editor.project.getIsReady()) {
				throw new Error("EDITOR_LOADING: wait for project loading to finish; do not recreate elements");
			}
			if (!projectId || editor.project.getActiveOrNull()?.metadata.id !== projectId || editor.project.getRevision() !== revision) {
				throw new Error("EDITOR_CONTEXT_CHANGED: refresh editor state before editing");
			}
			if (!yieldWhenHidden && request.command === "project.open" && request.args?.projectId !== projectId) {
				throw new Error("EDITOR_PROJECT_MISMATCH: open a new AI session in the target project");
			}
		};

		try {
			const definition = BRIDGE_COMMANDS[request.command];
			if (!definition) {
				throw new Error(`Unknown command: ${request.command}. Use commands.list to discover available commands.`);
			}
			checkContext();
			const execute = async () => {
				checkContext();
				const previousMeta = editor.command.currentMeta;
				const rippleWasEnabled = editor.command.isRippleEnabled;
				editor.command.currentMeta = { source: "agent", label: request.command };
				editor.command.isRippleEnabled = false;
				try {
					return await definition.run({ editor, args: request.args ?? {} });
				} finally {
					editor.command.isRippleEnabled = rippleWasEnabled;
					editor.command.currentMeta = previousMeta;
				}
			};
			let result: unknown;
			if (request.command === "project.open") {
				const id = request.args?.projectId;
				if (typeof id !== "string" || !id) throw new Error("Missing or invalid projectId");
				await editor.project.loadProject({ id, beforeLoad: checkContext });
				const project = editor.project.getActive();
				result = { projectId: project.metadata.id, projectName: project.metadata.name };
			} else {
				result = await editor.project.runExclusiveProjectOperation(execute);
			}
			respond({ type: "response", id: request.id, ok: true, result: result ?? null });
		} catch (error) {
			respond({ type: "response", id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	};

	const connect = () => {
		if (closed) return;
		// 后台标签页不抢连接位（等 visibilitychange 唤醒重连）。
		if (yieldWhenHidden && !isPageVisible()) return;

		try {
			socket = new WebSocket(url);
		} catch {
			scheduleReconnect();
			return;
		}

		const connectedSocket = socket;
		connectedSocket.onopen = () => {
			if (closed || socket !== connectedSocket) return;
			sendHello();
			console.info(`[command-bridge] Connected to agent bridge (${getClientId()})`);
		};

		connectedSocket.onmessage = (event) => {
			if (closed || socket !== connectedSocket) return;
			let message: BridgeRequest;
			try {
				message = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (message?.type !== "request") return;
			void handleRequest(message, connectedSocket);
		};

		connectedSocket.onclose = (event) => {
			if (socket !== connectedSocket) return;
			socket = null;
			lastHello = "";
			if (event.code === 1013 || event.code === 4403) return;
			if (yieldWhenHidden && !isPageVisible()) return;
			scheduleReconnect();
		};

		connectedSocket.onerror = () => connectedSocket.close();
	};

	const handleVisibilityChange = () => {
		if (closed) return;
		if (document.visibilityState === "hidden") {
			// 让出唯一的连接位，避免 agent 操作到看不见的实例上。
			if (reconnectTimer !== null) {
				window.clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			socket?.close();
			return;
		}
		if (socket) return;
		if (reconnectTimer !== null) {
			window.clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
		connect();
	};

	if (yieldWhenHidden && typeof document !== "undefined") {
		document.addEventListener("visibilitychange", handleVisibilityChange);
	}

	connect();

	return () => {
		closed = true;
		unsubscribeProject();
		if (reconnectTimer !== null) {
			window.clearTimeout(reconnectTimer);
		}
		if (yieldWhenHidden && typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		}
		socket?.close();
	};
}

/** 本地开发模式：连接本机 MCP server（packages/mcp-server，ws://127.0.0.1:7331） */
export function startEditorCommandBridge(): () => void {
	// 本地桥只有一个连接位：由可见的标签页独占，后台标签页让位。
	return createBridgeConnection({ url: BRIDGE_URL, yieldWhenHidden: true });
}

/** 云端模式：AI 面板打开后连接 Agent Gateway（wss://.../ws/editor?session_id=...） */
export function startCloudEditorBridge({ url }: { url: string }): () => void {
	// 云端按 session 隔离，且"用户切走后 agent 继续干活"是正常用法，故不让位。
	return createBridgeConnection({ url });
}
