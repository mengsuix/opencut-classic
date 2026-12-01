"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useDeepCompareEffect from "use-deep-compare-effect";
import { useEditor } from "@/editor/use-editor";
import { useRafLoop } from "@/hooks/use-raf-loop";
import { useContainerSize } from "@/hooks/use-container-size";
import { useFullscreen } from "@/hooks/use-fullscreen";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { TICKS_PER_SECOND } from "@/wasm";
import type { RootNode } from "@/services/renderer/nodes/root-node";
import { buildScene } from "@/services/renderer/scene-builder";
import { PreviewOverlayLayer } from "./overlay-layer";
import { PreviewInteractionOverlay } from "./preview-interaction-overlay";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import type {
	PreviewOverlayControl,
	PreviewOverlayInstance,
} from "@/preview/overlays";
import { PreviewContextMenu } from "./context-menu";
import { PreviewToolbar } from "./toolbar";
import {
	PreviewViewportProvider,
	usePreviewViewportState,
} from "./preview-viewport";

const MAX_RENDER_RETRIES = 3;

function usePreviewSize() {
	const canvasSize = useEditor(
		(e) => e.project.getActive()?.settings.canvasSize,
	);

	return {
		width: canvasSize?.width,
		height: canvasSize?.height,
	};
}

function normalizeWheelDelta({
	delta,
	deltaMode,
	pageSize,
}: {
	delta: number;
	deltaMode: number;
	pageSize: number;
}): number {
	if (deltaMode === WheelEvent.DOM_DELTA_LINE) {
		return delta * 16;
	}

	if (deltaMode === WheelEvent.DOM_DELTA_PAGE) {
		return delta * pageSize;
	}

	return delta;
}

export function PreviewPanel({
	overlayControls,
	overlayInstances,
	onOverlayVisibilityChange,
}: {
	overlayControls: PreviewOverlayControl[];
	overlayInstances: PreviewOverlayInstance[];
	onOverlayVisibilityChange: (params: {
		overlayId: string;
		isVisible: boolean;
	}) => void;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const [container, setContainer] = useState<HTMLDivElement | null>(null);
	const { toggleFullscreen } = useFullscreen({ containerRef });
	const handleContainerRef = useCallback((node: HTMLDivElement | null) => {
		containerRef.current = node;
		setContainer(node);
	}, []);

	return (
		<div
			ref={handleContainerRef}
			className="panel bg-background relative flex size-full min-h-0 min-w-0 flex-col rounded-sm border"
		>
			<PreviewCanvas
				container={container}
				onToggleFullscreen={toggleFullscreen}
				overlayControls={overlayControls}
				overlayInstances={overlayInstances}
				onOverlayVisibilityChange={onOverlayVisibilityChange}
			/>
			<RenderTreeController />
		</div>
	);
}

function RenderTreeController() {
	const editor = useEditor();
	const tracks = useEditor(
		(e) => e.timeline.getPreviewTracks() ?? e.scenes.getActiveScene().tracks,
	);
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const activeProject = useEditor((e) => e.project.getActive());

	const { width, height } = usePreviewSize();

	useDeepCompareEffect(() => {
		if (!activeProject) return;

		const duration = editor.timeline.getTotalDuration();
		const renderTree = buildScene({
			tracks,
			mediaAssets,
			duration,
			canvasSize: { width, height },
			background: activeProject.settings.background,
			isPreview: true,
		});

		editor.renderer.setRenderTree({ renderTree });
	}, [tracks, mediaAssets, activeProject?.settings.background, width, height]);

	return null;
}

function PreviewCanvas({
	container,
	onToggleFullscreen,
	overlayControls,
	overlayInstances,
	onOverlayVisibilityChange,
}: {
	container: HTMLElement | null;
	onToggleFullscreen: () => void;
	overlayControls: PreviewOverlayControl[];
	overlayInstances: PreviewOverlayInstance[];
	onOverlayVisibilityChange: (params: {
		overlayId: string;
		isVisible: boolean;
	}) => void;
}) {
	const canvasMountRef = useRef<HTMLDivElement>(null);
	const viewportRef = useRef<HTMLDivElement>(null);
	const lastFrameRef = useRef(-1);
	const lastSceneRef = useRef<RootNode | null>(null);
	const activeRenderControllerRef = useRef<AbortController | null>(null);
	const seekRevisionRef = useRef(0);
	const renderedSeekRevisionRef = useRef(0);
	const renderFailureRef = useRef<{ key: string; count: number } | null>(
		null,
	);
	const renderRef = useRef<(() => void) | null>(null);
	// Set when a seek render finished with decode cancellation on: the follow-up
	// pass only has to re-run resolve with prefetch enabled. The frame it would
	// present is identical (decoded frames are exact either way), so presenting
	// it again was a wasted upload + composite + present on every seek.
	const prefetchPassRef = useRef<{
		frame: number;
		seekRevision: number;
		renderTree: RootNode;
	} | null>(null);
	const { width: nativeWidth, height: nativeHeight } = usePreviewSize();
	const viewportSize = useContainerSize({ containerRef: viewportRef });
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const renderTree = useEditor((e) => e.renderer.getRenderTree());
	const viewport = usePreviewViewportState({
		canvasHeight: nativeHeight,
		canvasWidth: nativeWidth,
		viewportHeight: viewportSize.height,
		viewportRef,
		viewportWidth: viewportSize.width,
	});
	const { canPan, panByScreenDelta, scaleZoom } = viewport;

	const renderer = useMemo(() => {
		return new CanvasRenderer({
			width: nativeWidth,
			height: nativeHeight,
			fps: activeProject.settings.fps,
			priority: "interactive",
		});
	}, [nativeWidth, nativeHeight, activeProject.settings.fps]);

	// Tell the renderer how many device pixels each canvas pixel occupies, so
	// video/image textures upload at on-screen size. Changing it invalidates
	// the last presented frame so the new resolution shows up immediately.
	const displayScale =
		nativeWidth && viewport.sceneWidth > 0
			? (viewport.sceneWidth *
					(typeof window === "undefined" ? 1 : window.devicePixelRatio || 1)) /
				nativeWidth
			: null;
	useEffect(() => {
		if (renderer.setDisplayScale({ displayScale })) {
			lastFrameRef.current = -1;
		}
	}, [renderer, displayScale]);

	// Mount this renderer's stable output; only complete frames are copied here.
	// Intermediate compositor snapshots stay on its hidden working canvas.
	useEffect(() => {
		const mount = canvasMountRef.current;
		if (!mount) return;
		const outputCanvas = renderer.getOutputCanvas();
		outputCanvas.style.display = "block";
		outputCanvas.style.width = "100%";
		outputCanvas.style.height = "100%";
		mount.appendChild(outputCanvas);
		return () => {
			if (outputCanvas.parentElement === mount) {
				mount.removeChild(outputCanvas);
			}
		};
	}, [renderer]);

	const render = useCallback(() => {
		if (!renderTree) return;

		// Supersede semantics: an in-flight render only blocks while it is still
		// live. Once a newer seek aborts it, the newest render starts right away
		// instead of waiting for the stale one to unwind; the stale render is
		// dropped at the present step via `shouldRender`.
		const activeRender = activeRenderControllerRef.current;
		if (activeRender && !activeRender.signal.aborted) return;

		const renderTime = Math.min(
			editor.playback.getCurrentTime(),
			editor.timeline.getLastFrameTime(),
		);
		const ticksPerFrame = Math.round(
			(TICKS_PER_SECOND * renderer.fps.denominator) / renderer.fps.numerator,
		);
		const frame = Math.floor(renderTime / ticksPerFrame);
		const seekRevision = seekRevisionRef.current;

		if (
			frame === lastFrameRef.current &&
			renderTree === lastSceneRef.current &&
			seekRevision === renderedSeekRevisionRef.current
		) {
			return;
		}

		// A failed render used to re-queue itself from `finally`, so a
		// deterministic failure (e.g. a rejected frame descriptor) spun the
		// main thread forever. Cap retries per frame instead.
		const renderKey = `${seekRevision}:${frame}`;
		const failure = renderFailureRef.current;
		if (failure?.key === renderKey && failure.count >= MAX_RENDER_RETRIES) {
			return;
		}

		const controller = new AbortController();
		const prefetchPass = prefetchPassRef.current;
		prefetchPassRef.current = null;
		const isPrefetchOnly =
			prefetchPass !== null &&
			prefetchPass.frame === frame &&
			prefetchPass.seekRevision === seekRevision &&
			prefetchPass.renderTree === renderTree;
		// Any render that is behind the latest seek drops prefetching and
		// cancels pending decodes, so the seek target frame gets decoded first.
		const cancelVideoDecode =
			seekRevision !== renderedSeekRevisionRef.current;
		activeRenderControllerRef.current = controller;
		void renderer
			.render({
				node: renderTree,
				time: renderTime,
				signal: controller.signal,
				cancelVideoDecode,
				shouldRender: () => !controller.signal.aborted && !isPrefetchOnly,
			})
			.then(() => {
				const isStale =
					controller.signal.aborted ||
					editor.renderer.getRenderTree() !== renderTree;

				if (isStale) {
					lastSceneRef.current = null;
					lastFrameRef.current = -1;
					return;
				}

				lastSceneRef.current = renderTree;
				lastFrameRef.current = frame;
				renderedSeekRevisionRef.current = seekRevision;
				renderFailureRef.current = null;
			})
			.catch((error) => {
				if (controller.signal.aborted) return;
				const previousFailure = renderFailureRef.current;
				renderFailureRef.current = {
					key: renderKey,
					count:
						previousFailure?.key === renderKey
							? previousFailure.count + 1
							: 1,
				};
				lastSceneRef.current = null;
				lastFrameRef.current = -1;
				console.warn("Preview render failed:", error);
			})
			.finally(() => {
				if (activeRenderControllerRef.current === controller) {
					activeRenderControllerRef.current = null;
				}
				// Failed renders retry on the next RAF tick (bounded by
				// MAX_RENDER_RETRIES) instead of re-queueing immediately.
				if (renderFailureRef.current?.key === renderKey) {
					return;
				}
				if (seekRevision !== seekRevisionRef.current) {
					queueMicrotask(() => renderRef.current?.());
				} else if (cancelVideoDecode && !editor.playback.getIsScrubbing()) {
					prefetchPassRef.current = { frame, seekRevision, renderTree };
					lastFrameRef.current = -1;
					queueMicrotask(() => renderRef.current?.());
				}
			});
	}, [renderer, renderTree, editor]);

	useEffect(() => {
		renderRef.current = render;
		return () => {
			if (renderRef.current === render) {
				renderRef.current = null;
			}
		};
	}, [render]);

	useEffect(() => {
		let wasScrubbing = editor.playback.getIsScrubbing();
		return editor.playback.subscribe(() => {
			const isScrubbing = editor.playback.getIsScrubbing();
			if (wasScrubbing && !isScrubbing) {
				lastFrameRef.current = -1;
				queueMicrotask(() => renderRef.current?.());
			}
			wasScrubbing = isScrubbing;
		});
	}, [editor]);

	useRafLoop(render);

	// Redraw the current frame when something outside the render tree changes
	// its output (late web fonts), since frame + tree identity are unchanged.
	useEffect(
		() =>
			editor.renderer.onInvalidate(() => {
				lastFrameRef.current = -1;
			}),
		[editor],
	);

	useEffect(() => {
		const unsubscribe = editor.playback.onSeek(() => {
			seekRevisionRef.current += 1;
			if (!editor.playback.getIsScrubbing()) {
				activeRenderControllerRef.current?.abort();
			}
			queueMicrotask(() => render());
		});

		return () => {
			unsubscribe();
			activeRenderControllerRef.current?.abort();
		};
	}, [editor, render]);

	useEffect(() => {
		const container = viewportRef.current;
		if (!container) return;

		let pendingZoomDelta = 0;
		let pendingPanDeltaX = 0;
		let pendingPanDeltaY = 0;
		let zoomRafId: ReturnType<typeof requestAnimationFrame> | null = null;
		let panRafId: ReturnType<typeof requestAnimationFrame> | null = null;

		const onWheel = (event: WheelEvent) => {
			const normalizedDeltaX = normalizeWheelDelta({
				delta: event.deltaX,
				deltaMode: event.deltaMode,
				pageSize: container.clientWidth,
			});
			const normalizedDeltaY = normalizeWheelDelta({
				delta: event.deltaY,
				deltaMode: event.deltaMode,
				pageSize: container.clientHeight,
			});
			const isZoomGesture = event.ctrlKey || event.metaKey;
			if (isZoomGesture) {
				event.preventDefault();
				pendingZoomDelta += normalizedDeltaY;

				if (zoomRafId === null) {
					zoomRafId = requestAnimationFrame(() => {
						const cappedDelta =
							Math.sign(pendingZoomDelta) *
							Math.min(Math.abs(pendingZoomDelta), 30);
						const zoomFactor = Math.exp(-cappedDelta / 300);

						scaleZoom({ factor: zoomFactor });
						pendingZoomDelta = 0;
						zoomRafId = null;
					});
				}

				return;
			}

			if (!canPan) {
				return;
			}

			if (normalizedDeltaX === 0 && normalizedDeltaY === 0) {
				return;
			}

			event.preventDefault();
			pendingPanDeltaX += normalizedDeltaX;
			pendingPanDeltaY += normalizedDeltaY;

			if (panRafId === null) {
				panRafId = requestAnimationFrame(() => {
					panByScreenDelta({
						deltaX: pendingPanDeltaX,
						deltaY: pendingPanDeltaY,
					});
					pendingPanDeltaX = 0;
					pendingPanDeltaY = 0;
					panRafId = null;
				});
			}
		};

		container.addEventListener("wheel", onWheel, {
			capture: true,
			passive: false,
		});

		return () => {
			container.removeEventListener("wheel", onWheel, {
				capture: true,
			});
			if (zoomRafId !== null) {
				cancelAnimationFrame(zoomRafId);
			}
			if (panRafId !== null) {
				cancelAnimationFrame(panRafId);
			}
		};
	}, [canPan, panByScreenDelta, scaleZoom]);

	return (
		<PreviewViewportProvider value={viewport}>
			<div className="flex size-full min-h-0 min-w-0 flex-col">
				<div className="flex min-h-0 min-w-0 flex-1 p-2 pb-0">
					<ContextMenu>
						<ContextMenuTrigger asChild>
							<div
								ref={viewportRef}
								className="relative flex size-full min-h-0 min-w-0 items-center justify-center overflow-hidden"
							>
								<div
									ref={canvasMountRef}
									className="absolute block border"
									style={{
										left: viewport.sceneLeft,
										top: viewport.sceneTop,
										width: viewport.sceneWidth,
										height: viewport.sceneHeight,
										background:
											activeProject.settings.background.type === "blur"
												? "transparent"
												: activeProject?.settings.background.color,
									}}
								/>

								<PreviewOverlayLayer
									instances={overlayInstances}
									plane="under-interaction"
								/>
								<PreviewInteractionOverlay />
								<PreviewOverlayLayer
									instances={overlayInstances}
									plane="over-interaction"
								/>
							</div>
						</ContextMenuTrigger>
						<PreviewContextMenu
							onToggleFullscreen={onToggleFullscreen}
							container={container}
							overlayControls={overlayControls}
							onOverlayVisibilityChange={onOverlayVisibilityChange}
						/>
					</ContextMenu>
				</div>
				<PreviewToolbar onToggleFullscreen={onToggleFullscreen} />
			</div>
		</PreviewViewportProvider>
	);
}
