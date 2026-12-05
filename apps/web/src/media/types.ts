import type { MediaAssetData } from "@/services/storage/types";
import type { FxPackage } from "@/media/fx";

export type MediaType = "image" | "video" | "audio" | "fx";

export interface MediaAsset
	extends Omit<MediaAssetData, "size" | "lastModified"> {
	file: File;
	url?: string;
	/** 解析后的 .ocfx 包；仅运行时存在，加载时由文件内容重建。 */
	fx?: FxPackage;
}
