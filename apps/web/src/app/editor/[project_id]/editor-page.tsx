"use client";

import { useParams } from "next/navigation";
import {
	ResizablePanelGroup,
	ResizablePanel,
	ResizableHandle,
} from "@/components/ui/resizable";
import { AssetsPanel } from "@/components/editor/panels/assets";
import { PropertiesPanel } from "@/components/editor/panels/properties";
import { AiChatPanel } from "@/components/editor/panels/ai-chat";
import { useAiChatStore } from "@/editor/ai/ai-chat-store";
import { Timeline } from "@/timeline/components";
import { PreviewPanel } from "@/preview/components";
import { EditorHeader } from "@/components/editor/editor-header";
import { EditorProvider } from "@/components/providers/editor-provider";
import { MigrationDialog } from "@/project/components/migration-dialog";
import { usePanelStore } from "@/editor/panel-store";
import { usePasteMedia } from "@/media/use-paste-media";
import { MobileGate } from "@/components/editor/mobile-gate";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useEditor } from "@/editor/use-editor";
import { useUserMarksStore } from "@/editor/user-marks-store";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Button } from "@/components/ui/button";
import {
	createPreviewOverlayControl,
	isPreviewOverlayVisible,
	mergePreviewOverlaySources,
} from "@/preview/overlays";
import { usePreviewStore } from "@/preview/preview-store";
import { getGuidePreviewOverlaySource } from "@/guides";
import {
	bookmarkNotesPreviewOverlay,
	getBookmarkPreviewOverlaySource,
	getBookmarksActiveAtTime,
} from "@/timeline/bookmarks/index";
import type { Bookmark } from "@/timeline";
import type { MediaTime } from "@/wasm";

export default function Editor() {
	const params = useParams();
	const projectId = params.project_id as string;

	// References belong to the project context — cover route changes between projects.
	useEffect(() => {
		const chat = useAiChatStore.getState();
		chat.closePanel();
		chat.clearReferences({ resetNumbering: true });
		chat.openPanel({ projectId });
		const marks = useUserMarksStore.getState();
		marks.setRegionMarking(false);
		marks.setRangeMarking(false);
	}, [projectId]);

	return (
		<MobileGate>
			<EditorProvider projectId={projectId}>
				<div className="bg-background flex h-screen w-screen flex-col overflow-hidden">
					<DegradedRendererBanner />
					<EditorHeader />
					<div className="min-h-0 min-w-0 flex-1">
						<EditorLayout />
					</div>
					<MigrationDialog />
				</div>
			</EditorProvider>
		</MobileGate>
	);
}

function DegradedRendererBanner() {
	const isDegraded = useEditor((e) => e.renderer.isDegraded);
	const [dismissed, setDismissed] = useState(false);
	if (!isDegraded || dismissed) return null;

	return (
		<div className="bg-accent border-b h-9 flex items-center justify-center gap-2 text-xs text-muted-foreground">
			<span>For the best experience, open OpenCut in Chrome.</span>
			<Button
				variant="text"
				size="icon"
				className="p-0 w-auto [&_svg]:size-3.5"
				onClick={() => setDismissed(true)}
				aria-label="Dismiss"
			>
				<HugeiconsIcon icon={Cancel01Icon} />
			</Button>
		</div>
	);
}

function EditorLayout() {
	usePasteMedia();
	const { panels, setPanel } = usePanelStore();
	const hasSelectedElements = useEditor(
		(editor) => editor.selection.getSelectedElements().length > 0,
	);

	return (
		<ResizablePanelGroup
			direction="horizontal"
			className="size-full gap-[0.18rem] pr-3"
			onLayout={(sizes) => {
				setPanel({ panel: "ai", size: sizes[1] ?? panels.ai });
			}}
		>
			<ResizablePanel
				defaultSize={100 - panels.ai}
				minSize={40}
				className="min-h-0 min-w-0"
			>
				<ResizablePanelGroup
					direction="vertical"
					className="size-full gap-[0.18rem]"
					onLayout={(sizes) => {
						setPanel({
							panel: "mainContent",
							size: sizes[0] ?? panels.mainContent,
						});
						setPanel({
							panel: "timeline",
							size: sizes[1] ?? panels.timeline,
						});
					}}
				>
					<ResizablePanel
						defaultSize={panels.mainContent}
						minSize={30}
						maxSize={85}
						className="min-h-0"
					>
						<ResizablePanelGroup
							direction="horizontal"
							className="size-full gap-[0.19rem] px-3"
							onLayout={(sizes) => {
								setPanel({
									panel: "tools",
									size: sizes[0] ?? panels.tools,
								});
								setPanel({
									panel: "preview",
									size: sizes[1] ?? panels.preview,
								});
								if (hasSelectedElements) {
									setPanel({
										panel: "properties",
										size: sizes[2] ?? panels.properties,
									});
								}
							}}
						>
							<ResizablePanel
								id="tools"
								order={1}
								defaultSize={panels.tools}
								minSize={18}
								maxSize={35}
								className="min-w-0"
							>
								<AssetsPanel />
							</ResizablePanel>
							<ResizableHandle withHandle />

							<ResizablePanel
								id="preview"
								order={2}
								defaultSize={panels.preview}
								minSize={30}
								className="min-h-0 min-w-0 flex-1"
							>
								<PreviewWithOverlays />
							</ResizablePanel>

							{hasSelectedElements && (
								<>
									<ResizableHandle withHandle />
									<ResizablePanel
										id="properties"
										order={3}
										defaultSize={panels.properties}
										minSize={18}
										maxSize={35}
										className="min-w-0"
									>
										<PropertiesPanel />
									</ResizablePanel>
								</>
							)}
						</ResizablePanelGroup>
					</ResizablePanel>

					<ResizableHandle withHandle />

					<ResizablePanel
						defaultSize={panels.timeline}
						minSize={15}
						maxSize={70}
						className="min-h-0 px-3 pb-3"
					>
						<Timeline />
					</ResizablePanel>
				</ResizablePanelGroup>
			</ResizablePanel>

			<ResizableHandle withHandle />
			<ResizablePanel
				id="ai"
				order={2}
				defaultSize={panels.ai}
				minSize={15}
				maxSize={45}
				className="min-h-0 min-w-0 pb-3"
			>
				<AiChatPanel />
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}

/**
 * A playhead time for the bookmark-notes overlay that only changes when the
 * set of bookmarks under the playhead changes. Subscribing to the raw current
 * time re-rendered the whole preview subtree (canvas host, toolbar, transform
 * handles, menus) on every seek, and still missed playback, which advances
 * time without a store notification.
 */
function useBookmarkOverlayTime({
	bookmarks,
}: {
	bookmarks: Bookmark[] | undefined;
}): MediaTime {
	const editor = useEditor();
	const snapshotRef = useRef<{ key: string; time: MediaTime } | null>(null);

	const subscribe = useCallback(
		(onChange: () => void) => {
			const unsubscribeUpdate = editor.playback.onUpdate(onChange);
			const unsubscribeSeek = editor.playback.onSeek(onChange);
			return () => {
				unsubscribeUpdate();
				unsubscribeSeek();
			};
		},
		[editor],
	);

	const getSnapshot = useCallback((): MediaTime => {
		const now = editor.playback.getCurrentTime();
		const key = getBookmarksActiveAtTime({ bookmarks: bookmarks ?? [], time: now })
			.map((bookmark) => bookmark.time)
			.join(",");
		if (snapshotRef.current?.key !== key) {
			snapshotRef.current = { key, time: now };
		}
		return snapshotRef.current.time;
	}, [editor, bookmarks]);

	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function PreviewWithOverlays() {
	const activeScene = useEditor((editor) =>
		editor.scenes.getActiveSceneOrNull(),
	);
	const currentTime = useBookmarkOverlayTime({
		bookmarks: activeScene?.bookmarks,
	});
	const activeGuide = usePreviewStore((state) => state.activeGuide);
	const overlays = usePreviewStore((state) => state.overlays);
	const setOverlayVisibility = usePreviewStore(
		(state) => state.setOverlayVisibility,
	);
	const showBookmarkNotes = isPreviewOverlayVisible({
		overlay: bookmarkNotesPreviewOverlay,
		overlays,
	});

	const overlaySource = useMemo(
		() =>
			mergePreviewOverlaySources({
				sources: [
					getGuidePreviewOverlaySource({
						guideId: activeGuide,
					}),
					activeScene
						? getBookmarkPreviewOverlaySource({
								bookmarks: activeScene.bookmarks,
								time: currentTime,
								isVisible: showBookmarkNotes,
							})
						: {
								definitions: [bookmarkNotesPreviewOverlay],
								instances: [],
							},
				],
			}),
		[activeGuide, activeScene, currentTime, showBookmarkNotes],
	);

	const overlayControls = useMemo(
		() =>
			overlaySource.definitions.map((overlay) =>
				createPreviewOverlayControl({ overlay, overlays }),
			),
		[overlaySource.definitions, overlays],
	);

	return (
		<PreviewPanel
			overlayControls={overlayControls}
			overlayInstances={overlaySource.instances}
			onOverlayVisibilityChange={setOverlayVisibility}
		/>
	);
}
