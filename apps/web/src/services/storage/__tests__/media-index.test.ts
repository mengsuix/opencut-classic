import { describe, expect, mock, test } from "bun:test";
import type { MediaAsset } from "@/media/types";

const stores = new Map<string, Map<string, unknown>>();
let rejectMetadataWrite = false;
let fileWrites = 0;
class MemoryAdapter {
	private store: Map<string, unknown>;
	private isMetadata: boolean;
	constructor(config: string | { dbName: string; storeName: string }) {
		const key = typeof config === "string" ? config : `${config.dbName}/${config.storeName}`;
		this.isMetadata = key.endsWith("media-metadata");
		this.store = stores.get(key) ?? new Map();
		stores.set(key, this.store);
	}
	async set({ key, value }: { key: string; value: unknown }) {
		this.store.set(key, value);
		if (!this.isMetadata) fileWrites++;
		if (this.isMetadata && rejectMetadataWrite) throw new Error("metadata write failed");
	}
	async get(key: string) { return this.store.get(key); }
	async remove(key: string) { this.store.delete(key); }
	async list() { return [...this.store.keys()]; }
}
mock.module("@/services/storage/indexeddb-adapter", () => ({ IndexedDBAdapter: MemoryAdapter }));
mock.module("@/services/storage/opfs-adapter", () => ({ OPFSAdapter: MemoryAdapter }));
mock.module("@/services/storage/migrations", () => ({ migrations: [], runStorageMigrations: async () => {} }));
mock.module("@/timeline/scenes", () => ({ getProjectDurationFromScenes: () => 0 }));
mock.module("@/wasm", () => ({ roundMediaTime: ({ time }: { time: number }) => time }));
const { storageService } = await import("../service");

function asset(id: string): MediaAsset {
	return { id, name: "fx.png", type: "image", file: new File(["png"], "fx.png", { type: "image/png" }), width: 128, height: 72, ephemeral: true };
}

describe("fx media storage index", () => {
	test("unindex excludes media from actual reload and reindex preserves stored bytes", async () => {
		const mediaAsset = asset("reload");
		await storageService.saveMediaAsset({ projectId: "reload-test", mediaAsset });
		const writes = fileWrites;
		await storageService.setMediaAssetIndexed({ projectId: "reload-test", mediaAsset, indexed: false });
		expect(await storageService.loadAllMediaAssets({ projectId: "reload-test" })).toEqual([]);
		await storageService.setMediaAssetIndexed({ projectId: "reload-test", mediaAsset, indexed: true });
		const loaded = await storageService.loadAllMediaAssets({ projectId: "reload-test" });
		expect(loaded).toHaveLength(1);
		expect(loaded[0].id).toBe(mediaAsset.id);
		expect(loaded[0].file).toBe(mediaAsset.file);
		expect(fileWrites).toBe(writes);
		if (loaded[0].url) URL.revokeObjectURL(loaded[0].url);
	});

	test("partial metadata save failure removes both metadata and bytes", async () => {
		const mediaAsset = asset("partial");
		rejectMetadataWrite = true;
		try {
			await expect(storageService.saveMediaAsset({ projectId: "partial-test", mediaAsset })).rejects.toThrow("metadata write failed");
		} finally { rejectMetadataWrite = false; }
		expect(await storageService.loadAllMediaAssets({ projectId: "partial-test" })).toEqual([]);
		expect(stores.get("media-files-partial-test")?.size).toBe(0);
		expect(stores.get("video-editor-media-partial-test/media-metadata")?.size).toBe(0);
	});
});
