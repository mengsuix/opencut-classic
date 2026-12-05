import { toast } from "sonner";
import { t } from "@/i18n";
import { getMediaTypeFromFile } from "@/media/media-utils";
import { parseFxPackage, type FxKind, type FxPackage } from "@/media/fx";
import { formatStorageBytes } from "@/services/storage/quota";
import { storageService } from "@/services/storage/service";
import { loadHtmlSource } from "@/services/renderer/nodes/html-node";
import type { MediaAsset } from "@/media/types";
import { readVideoFile } from "./mediabunny";
import type { VideoFileData } from "./mediabunny";
import { renderThumbnailDataUrl } from "./thumbnail";

export interface ProcessedMediaAsset extends Omit<MediaAsset, "id"> {}

const getUnsupportedVideoDescription = ({
	codec,
}: {
	codec: VideoFileData["codec"];
}): string => {
	const codecLabel = codec ? codec.toUpperCase() : t("toasts.thisVideoCodec");

	return codec === "hevc"
		? t("toasts.videoCodecUndecodableHevc", { codec: codecLabel })
		: t("toasts.videoCodecUndecodable", { codec: codecLabel });
};

const getStorageLimitDescription = ({
	fileSize,
	availableBytes,
}: {
	fileSize: number;
	availableBytes: number | null;
}): string => {
	const fileSizeLabel = formatStorageBytes({ bytes: fileSize });

	if (availableBytes === null) {
		return t("toasts.storageLimitFileOnly", { size: fileSizeLabel });
	}

	return t("toasts.storageLimitDetail", {
		size: fileSizeLabel,
		available: formatStorageBytes({ bytes: availableBytes }),
	});
};

async function generateImageThumbnail({
	imageFile,
}: {
	imageFile: File;
}): Promise<{ thumbnailUrl: string; width: number; height: number }> {
	return new Promise((resolve, reject) => {
		const image = new window.Image();
		const objectUrl = URL.createObjectURL(imageFile);

		image.addEventListener("load", () => {
			try {
				const thumbnailUrl = renderThumbnailDataUrl({
					width: image.naturalWidth,
					height: image.naturalHeight,
					draw: ({ context, width, height }) => {
						context.drawImage(image, 0, 0, width, height);
					},
				});
				resolve({
					thumbnailUrl,
					width: image.naturalWidth,
					height: image.naturalHeight,
				});
			} catch (error) {
				reject(
					error instanceof Error ? error : new Error("Could not render image"),
				);
			} finally {
				URL.revokeObjectURL(objectUrl);
				image.remove();
			}
		});

		image.addEventListener("error", () => {
			URL.revokeObjectURL(objectUrl);
			image.remove();
			reject(new Error("Could not load image"));
		});

		image.src = objectUrl;
	});
}

async function generateFxThumbnail({
	pkg,
}: {
	pkg: FxPackage;
}): Promise<string | undefined> {
	if (pkg.kind !== "html" || !pkg.html) return undefined;
	if (!pkg.intrinsicWidth || !pkg.intrinsicHeight) return undefined;
	try {
		const rendered = await loadHtmlSource({
			html: pkg.html,
			params: pkg.params ?? {},
			width: pkg.intrinsicWidth,
			height: pkg.intrinsicHeight,
			// 静态 HTML 忽略 seconds；带动画的 HTML 取开场之后的一帧，避免空白缩略图。
			seconds: 0.5,
		});
		if (rendered.width <= 0 || rendered.height <= 0) return undefined;
		return renderThumbnailDataUrl({
			width: rendered.width,
			height: rendered.height,
			draw: ({ context, width, height }) => {
				context.drawImage(rendered.source, 0, 0, width, height);
			},
		});
	} catch (error) {
		console.warn("Failed to render fx thumbnail:", error);
		return undefined;
	}
}

export async function processMediaAssets({
	files,
	onProgress,
}: {
	files: FileList | File[];
	onProgress?: ({ progress }: { progress: number }) => void;
}): Promise<ProcessedMediaAsset[]> {
	const fileArray = Array.from(files);
	const processedAssets: ProcessedMediaAsset[] = [];

	const total = fileArray.length;
	let completed = 0;

	for (const file of fileArray) {
		const fileType = getMediaTypeFromFile({ file });

		if (!fileType) {
			toast.error(t("toasts.unsupportedFileType", { name: file.name }));
			continue;
		}

		const storageCheck = await storageService.canStoreFile({
			size: file.size,
		});

		if (!storageCheck.canStore) {
			toast.error(t("toasts.notEnoughStorageForFile", { name: file.name }), {
				description: getStorageLimitDescription({
					fileSize: file.size,
					availableBytes: storageCheck.availableBytes,
				}),
			});
			continue;
		}

		const url = URL.createObjectURL(file);
		let thumbnailUrl: string | undefined;
		let duration: number | undefined;
		let width: number | undefined;
		let height: number | undefined;
		let fps: number | undefined;
		let hasAudio: boolean | undefined;
		let fx: FxPackage | undefined;
		let fxKind: FxKind | undefined;

		try {
			if (fileType === "image") {
				const result = await generateImageThumbnail({ imageFile: file });
				thumbnailUrl = result.thumbnailUrl;
				width = result.width;
				height = result.height;
			} else if (fileType === "video") {
				try {
					const videoData = await readVideoFile({ file });
					duration = videoData.duration;
					width = videoData.width;
					height = videoData.height;
					fps = Number.isFinite(videoData.fps)
						? Math.round(videoData.fps)
						: undefined;
					hasAudio = videoData.hasAudio;
					thumbnailUrl = videoData.thumbnailUrl ?? undefined;

					if (!videoData.canDecode) {
						toast.error(t("toasts.cannotPreviewFile", { name: file.name }), {
							description: getUnsupportedVideoDescription({
								codec: videoData.codec,
							}),
						});
					}
				} catch (error) {
					const message =
						error instanceof Error
							? error.message
							: t("toasts.videoProcessFailed");

					toast.error(t("toasts.fileCouldNotProcess", { name: file.name }), {
						description: message,
					});
				}
			} else if (fileType === "audio") {
				duration = await getMediaDuration({ file });
			} else if (fileType === "fx") {
				fx = parseFxPackage({ text: await file.text() });
				fxKind = fx.kind;
				width = fx.intrinsicWidth;
				height = fx.intrinsicHeight;
				duration = fx.duration;
				thumbnailUrl = await generateFxThumbnail({ pkg: fx });
			}

			processedAssets.push({
				name: file.name,
				type: fileType,
				file,
				url,
				thumbnailUrl,
				duration,
				width,
				height,
				fps,
				hasAudio,
				...(fx ? { fx, fxKind } : {}),
			});

			await new Promise((resolve) => setTimeout(resolve, 0));

			completed += 1;
			if (onProgress) {
				const percent = Math.round((completed / total) * 100);
				onProgress({ progress: percent });
			}
		} catch (error) {
			console.error("Error processing file:", file.name, error);
			toast.error(t("toasts.fileFailedToProcess", { name: file.name }), {
				description: error instanceof Error ? error.message : undefined,
			});
			URL.revokeObjectURL(url);
		}
	}

	return processedAssets;
}

const getMediaDuration = ({ file }: { file: File }): Promise<number> => {
	return new Promise((resolve, reject) => {
		const element = document.createElement(
			file.type.startsWith("video/") ? "video" : "audio",
		) as HTMLVideoElement;
		const objectUrl = URL.createObjectURL(file);

		element.addEventListener("loadedmetadata", () => {
			resolve(element.duration);
			URL.revokeObjectURL(objectUrl);
			element.remove();
		});

		element.addEventListener("error", () => {
			reject(new Error("Could not load media"));
			URL.revokeObjectURL(objectUrl);
			element.remove();
		});

		element.src = objectUrl;
		element.load();
	});
};
