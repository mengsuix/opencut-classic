import type { EditorCore } from "@/core";
import type {
	HtmlPreset,
	TProject,
	TProjectMetadata,
	TProjectSortKey,
	TProjectSortOption,
	TProjectSettings,
	TTimelineViewState,
} from "@/project/types";
import type { ExportOptions, ExportResult, ExportState } from "@/export";
import { storageService } from "@/services/storage/service";
import { toast } from "sonner";
import { t } from "@/i18n";
import { generateUUID } from "@/utils/id";
import { UpdateProjectSettingsCommand } from "@/commands/project";
import { DEFAULT_BACKGROUND_COLOR } from "@/background/color";
import { DEFAULT_CANVAS_SIZE } from "@/canvas/sizes";
import { DEFAULT_FPS } from "@/fps/defaults";
import { buildDefaultScene, getProjectDurationFromScenes } from "@/timeline/scenes";
import { buildScene } from "@/services/renderer/scene-builder";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import {
	CURRENT_PROJECT_VERSION,
	migrations,
	runStorageMigrations,
	type MigrationProgress,
} from "@/services/storage/migrations";
import { loadFonts } from "@/fonts/google-fonts";
import { DEFAULTS } from "@/timeline/defaults";
import { getElementFontFamilies } from "@/timeline/element-utils";
import { getRaisedProjectFpsForImportedMedia } from "@/fps/utils";
import { processMediaAssets } from "@/media/processing";
import { buildFxFile, FX_FORMAT, FX_FORMAT_VERSION } from "@/media/fx";
import type { MediaAsset } from "@/media/types";

/** Stable empty reference so subscription snapshots don't churn. */
const EMPTY_HTML_PRESETS: HtmlPreset[] = [];

/** Minimum gap between export progress notifications (see `export`). */
const EXPORT_PROGRESS_NOTIFY_INTERVAL_MS = 100;

export interface MigrationState {
	isMigrating: boolean;
	fromVersion: number | null;
	toVersion: number | null;
	projectName: string | null;
}

export class ProjectManager {
	private active: TProject | null = null;
	private savedProjects: TProjectMetadata[] = [];
	private isLoading = true;
	private isInitialized = false;
	private projectRevision = 0;
	private projectReady = false;
	private operationQueue: Promise<unknown> = Promise.resolve();
	private invalidProjectIds = new Set<string>();
	private storageMigrationPromise: Promise<void> | null = null;
	private listeners = new Set<() => void>();
	private migrationState: MigrationState = {
		isMigrating: false,
		fromVersion: null,
		toVersion: null,
		projectName: null,
	};
	private exportState: ExportState = {
		isExporting: false,
		progress: 0,
		result: null,
	};
	private exportCancelRequested = false;

	constructor(private editor: EditorCore) {}

	getRevision(): number {
		return this.projectRevision;
	}

	getIsReady(): boolean {
		return this.projectReady && !this.isLoading && !this.migrationState.isMigrating && this.active !== null;
	}

	runExclusiveProjectOperation<T>(operation: () => T | Promise<T>): Promise<T> {
		const result = this.operationQueue.then(operation);
		this.operationQueue = result.catch(() => undefined);
		return result;
	}

	private async ensureStorageMigrations(): Promise<void> {
		if (this.storageMigrationPromise) {
			await this.storageMigrationPromise;
			return;
		}

		this.storageMigrationPromise = (async () => {
			await runStorageMigrations({
				migrations,
				onProgress: (progress: MigrationProgress) => {
					this.migrationState = progress;
					this.notify();
				},
			});
		})();

		await this.storageMigrationPromise;
	}

	async createNewProject({ name }: { name: string }): Promise<string> {
		return this.runExclusiveProjectOperation(async () => {
			this.projectRevision++;
			this.projectReady = false;
			this.isLoading = true;
			this.editor.save.pause();
			this.notify();
			try {
				const id = await this.createProject({ name });
				this.projectReady = true;
				return id;
			} finally {
				this.isLoading = false;
				this.editor.save.resume();
				this.notify();
			}
		});
	}

	private async createProject({ name }: { name: string }): Promise<string> {
		const mainScene = buildDefaultScene({
			name: t("timeline.mainScene"),
			isMain: true,
		});
		const newProject: TProject = {
			metadata: {
				id: generateUUID(),
				name,
				duration: getProjectDurationFromScenes({ scenes: [mainScene] }),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			scenes: [mainScene],
			currentSceneId: mainScene.id,
			settings: {
				fps: DEFAULT_FPS,
				canvasSize: DEFAULT_CANVAS_SIZE,
				canvasSizeMode: "preset",
				lastCustomCanvasSize: null,
				originalCanvasSize: null,
				background: {
					type: "color",
					color: DEFAULT_BACKGROUND_COLOR,
				},
			},
			version: CURRENT_PROJECT_VERSION,
		};

		this.active = newProject;
		this.notify();

		this.editor.media.clearAllAssets();
		this.editor.scenes.initializeScenes({
			scenes: newProject.scenes,
			currentSceneId: newProject.currentSceneId,
		});

		try {
			await storageService.saveProject({ project: newProject });
			this.updateMetadata(newProject);

			return newProject.metadata.id;
		} catch (error) {
			toast.error(t("toasts.projectSaveFailed"));
			throw error;
		}
	}

	async loadProject({ id, signal, beforeLoad }: { id: string; signal?: AbortSignal; beforeLoad?: () => void }): Promise<void> {
		return this.runExclusiveProjectOperation(async () => {
			if (signal?.aborted) return;
			beforeLoad?.();
			if (this.active?.metadata.id === id && this.getIsReady()) return;
			await this.loadProjectFromStorage({ id });
		});
	}

	private async loadProjectFromStorage({ id }: { id: string }): Promise<void> {
		this.projectRevision++;
		this.projectReady = false;
		this.isLoading = true;
		this.editor.save.pause();
		this.notify();

		try {
			await this.ensureStorageMigrations();
			const result = await storageService.loadProject({ id });
			if (!result) {
				throw new Error(`Project with id ${id} not found`);
			}

			const project = result.project;

			this.editor.media.clearAllAssets();
			this.editor.scenes.clearScenes();
			this.active = project;
			this.notify();

			if (project.scenes && project.scenes.length > 0) {
				this.editor.scenes.initializeScenes({
					scenes: project.scenes,
					currentSceneId: project.currentSceneId,
				});
			}

			await this.editor.media.loadProjectMedia({ projectId: id });

			await this.migrateHtmlPresetsToFxAssets({ project });

			// Web fonts come from a CDN; don't hold the editor on them. The preview
			// redraws once they land, and final-image paths await them separately.
			const fontsLoaded = loadFonts({
				families: [
					...new Set(
						(project.scenes ?? []).flatMap((scene) =>
							getElementFontFamilies({ tracks: scene.tracks }),
						),
					),
				],
			}).then(() => this.editor.renderer.invalidate());

			if (!project.metadata.thumbnail) {
				void fontsLoaded.then(async () => {
					if (this.active?.metadata.id !== id) return;
					try {
						const didUpdateThumbnail = await this.updateThumbnailFromTimeline();
						if (didUpdateThumbnail && this.active?.metadata.id === id) {
							await this.saveCurrentProject();
						}
					} catch (error) {
						console.error("Failed to generate project thumbnail:", error);
					}
				});
			}
			this.projectReady = true;
		} catch (error) {
			console.error("Failed to load project:", error);
			throw error;
		} finally {
			this.isLoading = false;
			this.notify();
			this.editor.save.resume();
		}
	}

	/**
	 * 一次性迁移：把旧的工程级 htmlPresets（特效面板"生成特效"）转成素材库里的
	 * fx 素材。全部成功后才清空 htmlPresets，中途失败则保留原数据下次重试。
	 */
	private async migrateHtmlPresetsToFxAssets({
		project,
	}: {
		project: TProject;
	}): Promise<void> {
		const presets = project.htmlPresets ?? [];
		if (presets.length === 0) return;

		const projectId = project.metadata.id;
		let migratedCount = 0;
		for (const preset of presets) {
			try {
				const [processed] = await processMediaAssets({
					files: [
						buildFxFile({
							pkg: {
								format: FX_FORMAT,
								version: FX_FORMAT_VERSION,
								kind: "html",
								name: preset.name,
								html: preset.html,
								// opacity 是时间线瞬时状态，不能随包冻结。
								params: { ...preset.params, opacity: 1 },
								intrinsicWidth: preset.intrinsicWidth,
								intrinsicHeight: preset.intrinsicHeight,
							},
						}),
					],
				});
				if (!processed) continue;
				const added = await this.editor.media.addMediaAsset({
					projectId,
					asset: processed,
				});
				if (added) migratedCount += 1;
			} catch (error) {
				console.error("Failed to migrate HTML preset to fx asset:", error);
			}
		}

		if (migratedCount !== presets.length) return;
		if (this.active?.metadata.id !== projectId) return;

		this.active = { ...this.active, htmlPresets: [] };
		this.notify();
		await this.saveCurrentProject();
	}

	async saveCurrentProject(): Promise<void> {
		if (!this.active) return;
		const active = this.active;
		const revision = this.projectRevision;

		try {
			const scenes = this.editor.scenes.getScenes();
			const updatedProject = {
				...this.active,
				scenes,
				metadata: {
					...this.active.metadata,
					duration: getProjectDurationFromScenes({ scenes }),
					updatedAt: new Date(),
				},
			};

			await storageService.saveProject({ project: updatedProject });
			if (this.projectRevision === revision && this.active === active) {
				this.active = updatedProject;
			}
			this.updateMetadata(updatedProject);
		} catch (error) {
			console.error("Failed to save project:", error);
		}
	}

	async export({ options }: { options: ExportOptions }): Promise<ExportResult> {
		this.exportCancelRequested = false;
		this.exportState = { isExporting: true, progress: 0, result: null };
		this.notify();

		// Progress arrives once per encoded frame. Notifying on every one of them
		// re-evaluates every `useEditor` selector on the main thread while the
		// export loop is also decoding and compositing there, so coalesce to a
		// UI-rate update — the progress bar cannot show more than this anyway.
		let lastProgressNotify = 0;
		const result = await this.editor.renderer.exportProject({
			options,
			onProgress: ({ progress }) => {
				this.exportState = { ...this.exportState, progress };
				const now = performance.now();
				if (now - lastProgressNotify >= EXPORT_PROGRESS_NOTIFY_INTERVAL_MS) {
					lastProgressNotify = now;
					this.notify();
				}
			},
			onCancel: () => this.exportCancelRequested,
		});

		this.exportState = {
			isExporting: false,
			progress: this.exportState.progress,
			result,
		};
		this.notify();

		return result;
	}

	cancelExport(): void {
		this.exportCancelRequested = true;
	}

	clearExportState(): void {
		this.exportState = { isExporting: false, progress: 0, result: null };
		this.notify();
	}

	getExportState(): ExportState {
		return this.exportState;
	}

	async loadAllProjects(): Promise<void> {
		await this.runExclusiveProjectOperation(() => this.loadProjectList());
	}

	private async loadProjectList(): Promise<void> {
		if (!this.isInitialized) {
			this.isLoading = true;
			this.notify();
		}

		try {
			await this.ensureStorageMigrations();
			try {
				const metadata = await storageService.loadAllProjectsMetadata();
				this.savedProjects = metadata;
				this.notify();
			} catch (error) {
				console.error("Failed to load projects:", error);
			} finally {
				this.isLoading = false;
				this.isInitialized = true;
				this.notify();
			}
		} catch (error) {
			console.error("Failed to run migrations:", error);
			this.isLoading = false;
			this.isInitialized = true;
			this.notify();
		}
	}

	async deleteProjects({ ids }: { ids: string[] }): Promise<void> {
		await this.runExclusiveProjectOperation(() => this.deleteProjectRecords({ ids }));
	}

	private async deleteProjectRecords({ ids }: { ids: string[] }): Promise<void> {
		const uniqueIds = Array.from(new Set(ids));
		if (uniqueIds.length === 0) return;

		try {
			await Promise.all(
				uniqueIds.map((id) =>
					Promise.all([
						storageService.deleteProjectMedia({ projectId: id }),
						storageService.deleteProject({ id }),
					]),
				),
			);

			const idSet = new Set(uniqueIds);
			this.savedProjects = this.savedProjects.filter(
				(project) => !idSet.has(project.id),
			);

			const shouldClearActive =
				this.active && idSet.has(this.active.metadata.id);

			if (shouldClearActive) {
				this.projectRevision++;
				this.active = null;
				this.editor.media.clearAllAssets();
				this.editor.scenes.clearScenes();
			}

			this.notify();
		} catch (error) {
			console.error("Failed to delete projects:", error);
		}
	}

	async closeProject(): Promise<void> {
		await this.runExclusiveProjectOperation(async () => {
			if (this.active) await this.saveCurrentProject();
			this.projectRevision++;
			this.active = null;
			this.editor.media.clearAllAssets();
			this.editor.scenes.clearScenes();
			this.notify();
		});
	}

	async renameProject({
		id,
		name,
	}: {
		id: string;
		name: string;
	}): Promise<void> {
		try {
			if (this.active?.metadata.id === id) {
				this.active = { ...this.active, metadata: { ...this.active.metadata, name, updatedAt: new Date() } };
				this.notify();
				await this.saveCurrentProject();
				return;
			}
			const result = await storageService.loadProject({ id });
			if (!result) {
				toast.error(t("toasts.projectNotFound"), {
					description: t("toasts.tryAgain"),
				});
				return;
			}

			const updatedProject: TProject = {
				...result.project,
				metadata: {
					...result.project.metadata,
					name,
					updatedAt: new Date(),
				},
			};

			await storageService.saveProject({ project: updatedProject });

			if (this.active?.metadata.id === id) {
				this.active = updatedProject;
				this.notify();
			}

			this.updateMetadata(updatedProject);
		} catch (error) {
			console.error("Failed to rename project:", error);
			toast.error(t("toasts.projectRenameFailed"), {
				description:
					error instanceof Error ? error.message : t("toasts.tryAgain"),
			});
		}
	}

	async duplicateProjects({ ids }: { ids: string[] }): Promise<string[]> {
		const uniqueIds = Array.from(new Set(ids));
		if (uniqueIds.length === 0) return [];

		try {
			const getDuplicateBaseName = ({ name }: { name: string }) => {
				const match = name.match(/^\((\d+)\)\s+(.+)$/);
				const number = match ? Number.parseInt(match[1], 10) : null;
				const baseName = match ? match[2] : name;
				return { baseName, number };
			};

			const loadResults = await Promise.all(
				uniqueIds.map(async (projectId) => {
					const result = await storageService.loadProject({ id: projectId });
					return { projectId, project: result?.project ?? null };
				}),
			);

			const missingProjectIds = loadResults
				.filter((result) => !result.project)
				.map((result) => result.projectId);

			if (missingProjectIds.length > 0) {
				toast.error(
					missingProjectIds.length === 1
						? t("toasts.projectNotFound")
						: t("toasts.projectsNotFound"),
					{
						description:
							missingProjectIds.length === 1
								? t("toasts.tryAgain")
								: t("toasts.projectsSomeNotFound"),
					},
				);
				throw new Error(`Projects not found: ${missingProjectIds.join(", ")}`);
			}

			const projectsToDuplicate = loadResults.flatMap((result) =>
				result.project ? [result.project] : [],
			);

			const maxNumberByBaseName = new Map<string, number>();

			for (const project of this.savedProjects) {
				const { baseName, number } = getDuplicateBaseName({
					name: project.name,
				});

				if (number === null) continue;

				const currentMax = maxNumberByBaseName.get(baseName);
				if (currentMax === undefined || number > currentMax) {
					maxNumberByBaseName.set(baseName, number);
				}
			}

			const nextNumberByBaseName = new Map<string, number>();
			for (const [baseName, maxNumber] of maxNumberByBaseName) {
				nextNumberByBaseName.set(baseName, maxNumber + 1);
			}

			const duplicationPlans = projectsToDuplicate.map((project) => {
				const { baseName } = getDuplicateBaseName({
					name: project.metadata.name,
				});
				const nextNumber = nextNumberByBaseName.get(baseName) ?? 1;
				nextNumberByBaseName.set(baseName, nextNumber + 1);

				const newProjectId = generateUUID();
				const newProject: TProject = {
					...project,
					metadata: {
						...project.metadata,
						id: newProjectId,
						name: `(${nextNumber}) ${baseName}`,
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				};

				return {
					newProjectId,
					newProject,
					sourceProjectId: project.metadata.id,
				};
			});

			await Promise.all(
				duplicationPlans.map(({ newProject }) =>
					storageService.saveProject({ project: newProject }),
				),
			);

			await Promise.all(
				duplicationPlans.map(async ({ sourceProjectId, newProjectId }) => {
					const sourceMediaAssets = await storageService.loadAllMediaAssets({
						projectId: sourceProjectId,
					});

					await Promise.all(
						sourceMediaAssets.map((mediaAsset) =>
							storageService.saveMediaAsset({
								projectId: newProjectId,
								mediaAsset,
							}),
						),
					);
				}),
			);

			for (const { newProject } of duplicationPlans) {
				this.updateMetadata(newProject);
			}

			return duplicationPlans.map((plan) => plan.newProjectId);
		} catch (error) {
			console.error("Failed to duplicate projects:", error);
			toast.error(t("toasts.projectsDuplicateFailed"), {
				description:
					error instanceof Error ? error.message : t("toasts.tryAgain"),
			});
			throw error;
		}
	}

	async updateSettings({
		settings,
		pushHistory = true,
	}: {
		settings: Partial<TProjectSettings>;
		pushHistory?: boolean;
	}): Promise<void> {
		if (!this.active) return;

		const command = new UpdateProjectSettingsCommand(settings);
		if (pushHistory) {
			this.editor.command.execute({ command });
			return;
		}

		command.execute();
	}

	ratchetFpsForImportedMedia({
		importedAssets,
	}: {
		importedAssets: Array<Pick<MediaAsset, "type" | "fps">>;
	}): import("opencut-wasm").FrameRate | null {
		if (!this.active) return null;

		const nextFps = getRaisedProjectFpsForImportedMedia({
			currentFps: this.active.settings.fps,
			importedAssets,
		});
		if (nextFps === null) return null;

		new UpdateProjectSettingsCommand({ fps: nextFps }).execute();
		return nextFps;
	}

	async updateThumbnail({ thumbnail }: { thumbnail: string }): Promise<void> {
		if (!this.active) return;

		const updatedProject: TProject = {
			...this.active,
			metadata: { ...this.active.metadata, thumbnail, updatedAt: new Date() },
		};
		this.active = updatedProject;
		this.notify();
		this.updateMetadata(updatedProject);
		this.editor.save.markDirty();
	}

	async prepareExit(): Promise<void> {
		if (!this.active) return;

		try {
			const didUpdateThumbnail = await this.updateThumbnailFromTimeline();
			if (didUpdateThumbnail) {
				await this.editor.save.flush();
			}
		} catch (error) {
			console.error("Failed to generate project thumbnail on exit:", error);
		}
	}

	getFilteredAndSortedProjects({
		searchQuery,
		sortOption,
	}: {
		searchQuery: string;
		sortOption: TProjectSortOption;
	}): TProjectMetadata[] {
		const filteredProjects = this.savedProjects.filter((project) =>
			project.name.toLowerCase().includes(searchQuery.toLowerCase()),
		);

		const [key, order] = sortOption.split("-") as [
			TProjectSortKey,
			"asc" | "desc",
		];

		const sortedProjects = [...filteredProjects].sort((a, b) => {
			const aValue = a[key];
			const bValue = b[key];

			if (order === "asc") {
				if (aValue < bValue) return -1;
				if (aValue > bValue) return 1;
				return 0;
			}
			if (aValue > bValue) return -1;
			if (aValue < bValue) return 1;
			return 0;
		});

		return sortedProjects;
	}

	isInvalidProjectId({ id }: { id: string }): boolean {
		return this.invalidProjectIds.has(id);
	}

	markProjectIdAsInvalid({ id }: { id: string }): void {
		this.invalidProjectIds.add(id);
		this.notify();
	}

	clearInvalidProjectIds(): void {
		this.invalidProjectIds.clear();
		this.notify();
	}

	getActive(): TProject {
		if (!this.active) {
			throw new Error("No active project");
		}
		return this.active;
	}

	/**
	 * for agents:
	 * in most cases, the project is guaranteed to be active, in which getActive() should be used instead.
	 * for very rare cases, this function may be used.
	 */
	getActiveOrNull(): TProject | null {
		return this.active;
	}

	getTimelineViewState(): TTimelineViewState {
		return this.active?.timelineViewState ?? DEFAULTS.timeline.viewState;
	}

	setTimelineViewState({ viewState }: { viewState: TTimelineViewState }): void {
		if (!this.active) return;
		// Updated in place and without notifying, on purpose. The view state is
		// persistence-only (nothing renders from it reactively) and zoom /
		// scroll / seek write it at interaction rate. Replacing `active` made
		// every `useEditor((e) => e.project.getActive())` consumer (header,
		// assets panel, export…) re-render on the next unrelated notification —
		// a ~60ms commit on every timeline click; notifying did it immediately.
		this.active.timelineViewState = viewState ?? undefined;
		this.editor.save.markDirty();
	}

	getHtmlPresets(): HtmlPreset[] {
		return this.active?.htmlPresets ?? EMPTY_HTML_PRESETS;
	}

	setHtmlPresets({ presets }: { presets: HtmlPreset[] }): void {
		if (!this.active) return;
		this.active = { ...this.active, htmlPresets: presets };
		this.editor.save.markDirty();
		this.notify();
	}

	getSavedProjects(): TProjectMetadata[] {
		return this.savedProjects;
	}

	getIsLoading(): boolean {
		return this.isLoading;
	}

	getIsInitialized(): boolean {
		return this.isInitialized;
	}

	getMigrationState(): MigrationState {
		return this.migrationState;
	}

	setActiveProject({ project }: { project: TProject }): void {
		this.active = project;
		this.notify();
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private async updateThumbnailFromTimeline(): Promise<boolean> {
		if (!this.active) return false;

		const tracks = this.editor.scenes.getActiveScene().tracks;
		const mediaAssets = this.editor.media.getAssets();
		const duration = this.editor.timeline.getTotalDuration();
		const { canvasSize, background } = this.active.settings;

		const scene = buildScene({
			tracks,
			mediaAssets,
			duration: duration || 1,
			canvasSize,
			background,
		});

		const renderer = new CanvasRenderer({
			width: canvasSize.width,
			height: canvasSize.height,
			fps: this.active.settings.fps,
		});

		const tempCanvas = document.createElement("canvas");
		tempCanvas.width = canvasSize.width;
		tempCanvas.height = canvasSize.height;

		await renderer.renderToCanvas({
			node: scene,
			time: 0,
			targetCanvas: tempCanvas,
		});
		renderer.dispose();

		const thumbnailDataUrl = tempCanvas.toDataURL("image/png");

		await this.updateThumbnail({ thumbnail: thumbnailDataUrl });
		return true;
	}

	private updateMetadata(project: TProject): void {
		const index = this.savedProjects.findIndex(
			(p) => p.id === project.metadata.id,
		);

		if (index !== -1) {
			this.savedProjects = this.savedProjects.with(index, project.metadata);
		} else {
			this.savedProjects = [project.metadata, ...this.savedProjects];
		}

		this.notify();
	}

	private notify(): void {
		this.listeners.forEach((fn) => {
			fn();
		});
	}
}
