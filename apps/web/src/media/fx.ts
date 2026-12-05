import type { ParamValues } from "@/params";

/**
 * Agent 生成的可编辑代码特效（活 HTML / 实时 Canvas2D 代码）在素材库里的
 * 自定义单文件格式。一个产物 = 一个自包含文件，因此导出即下载、导入即入库，
 * 跨项目复用不需要额外的打包层。
 */
export const FX_MIME_TYPE = "application/vnd.opencut.fx+json";
export const FX_FILE_EXTENSION = ".ocfx";
export const FX_FORMAT = "opencut-fx";
export const FX_FORMAT_VERSION = 1;

export type FxKind = "html" | "code";

export interface FxPackage {
	format: typeof FX_FORMAT;
	version: number;
	kind: FxKind;
	name: string;
	/** kind="html" 时的完整自包含 HTML 文档。 */
	html?: string;
	/** kind="code" 时定义 render(ctx, frame) 的 JavaScript。 */
	code?: string;
	/** kind="html" 时 data-param 槽位初值。 */
	params?: ParamValues;
	/** kind="code" 时的代码参数。 */
	codeParams?: ParamValues;
	/** kind="html" 必填：栅格化源尺寸。 */
	intrinsicWidth?: number;
	intrinsicHeight?: number;
	/** 建议时长（秒）；缺省时按编辑器默认时长插入。 */
	duration?: number;
}

export function isFxFile({ file }: { file: File }): boolean {
	return (
		file.type === FX_MIME_TYPE ||
		file.name.toLowerCase().endsWith(FX_FILE_EXTENSION)
	);
}

export function withFxExtension({ name }: { name: string }): string {
	return name.toLowerCase().endsWith(FX_FILE_EXTENSION)
		? name
		: `${name}${FX_FILE_EXTENSION}`;
}

export function buildFxFile({ pkg }: { pkg: FxPackage }): File {
	return new File([JSON.stringify(pkg, null, 2)], withFxExtension({ name: pkg.name }), {
		type: FX_MIME_TYPE,
	});
}

function readParamValues({
	value,
	field,
}: {
	value: unknown;
	field: string;
}): ParamValues | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`特效包 ${field} 必须是对象`);
	}
	const result: ParamValues = {};
	for (const [key, item] of Object.entries(value)) {
		if (
			typeof item !== "number" &&
			typeof item !== "string" &&
			typeof item !== "boolean"
		) {
			throw new Error(`特效包 ${field}.${key} 只能是字符串、数字或布尔值`);
		}
		result[key] = item;
	}
	return result;
}

function readPositiveNumber({
	value,
	field,
	required,
}: {
	value: unknown;
	field: string;
	required: boolean;
}): number | undefined {
	if (value === undefined || value === null) {
		if (required) throw new Error(`特效包缺少 ${field}`);
		return undefined;
	}
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error(`特效包 ${field} 必须是正数`);
	}
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseFxPackage({ text }: { text: string }): FxPackage {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error("不是有效的 .ocfx 文件：JSON 解析失败");
	}
	if (!isRecord(raw)) {
		throw new Error("不是有效的 .ocfx 文件：顶层必须是对象");
	}
	const record = raw;
	if (record.format !== FX_FORMAT) {
		throw new Error(`不是 OpenCut 特效包：format 必须是 "${FX_FORMAT}"`);
	}
	const version = record.version;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
		throw new Error("特效包缺少有效的 version");
	}
	if (version > FX_FORMAT_VERSION) {
		throw new Error(
			`特效包版本 ${version} 高于当前支持的 ${FX_FORMAT_VERSION}，请升级编辑器`,
		);
	}
	const kind = record.kind;
	if (kind !== "html" && kind !== "code") {
		throw new Error('特效包 kind 必须是 "html" 或 "code"');
	}
	const source = kind === "html" ? record.html : record.code;
	if (typeof source !== "string" || !source.trim()) {
		throw new Error(`特效包缺少 ${kind} 源码`);
	}
	const name =
		typeof record.name === "string" && record.name.trim() ? record.name : "特效";
	const intrinsicWidth = readPositiveNumber({
		value: record.intrinsicWidth,
		field: "intrinsicWidth",
		required: kind === "html",
	});
	const intrinsicHeight = readPositiveNumber({
		value: record.intrinsicHeight,
		field: "intrinsicHeight",
		required: kind === "html",
	});
	const duration = readPositiveNumber({
		value: record.duration,
		field: "duration",
		required: false,
	});

	return {
		format: FX_FORMAT,
		version,
		kind,
		name,
		...(kind === "html"
			? { html: source, params: readParamValues({ value: record.params, field: "params" }) }
			: {
					code: source,
					codeParams: readParamValues({ value: record.codeParams, field: "codeParams" }),
				}),
		...(intrinsicWidth !== undefined ? { intrinsicWidth } : {}),
		...(intrinsicHeight !== undefined ? { intrinsicHeight } : {}),
		...(duration !== undefined ? { duration } : {}),
	};
}
