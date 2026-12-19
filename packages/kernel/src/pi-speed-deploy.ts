// pi-speed-deploy.ts —— wa-pi 内置「生成速度」扩展的部署与首装 seed。
//
// 2026-12-19 起本文件是 builtin-extension-deploy.ts（通用模块）的薄封装：
// 只负责给出 pi-speed 这一份配置，并把历史导出名原样保留，调用方与测试无需改动。
//
// 形态（2026-12-11 拍板 B）：作为**可卸载的本地路径扩展**——
//   1. 每次启动把扩展入口写到 <rootDir>/pi-extensions/pi-speed/（跟随 app 版本刷新）；
//   2. 首次启动把该目录的绝对路径写进 settings.json 的 packages（pi 官方机制自动加载）；
//   3. 写一次性标记 <rootDir>/.wa-pi-seeded-pi-speed：用户卸载后永不自动装回；
//   4. 卸载只移除条目、保留目录 → 「安装」时可瞬时写回，无需联网。
//
// 部署源解析沿用 tui-host-deploy 的三段式：dev 读同目录源码，打包读 assets/ 平铺资产。
// 漏加 scripts/compile-binary.ts 的 KERNEL_ASSET_FILES 会导致打包版部署失败（单测护栏另行覆盖）。

import { WA_PI_DIR } from "@wa-pi/shared";
import {
	builtinExtDir,
	ensureBuiltinReady,
	isBuiltinInstalled,
	markBuiltinUninstalled,
	reinstallBuiltinPackage,
	type BuiltinExtensionSpec,
	type BuiltinReadyOptions,
	type BuiltinReadyResult,
} from "./builtin-extension-deploy";

/** 扩展目录名（相对 <rootDir>/pi-extensions/） */
export const PI_SPEED_EXT_NAME = "pi-speed";
/** 扩展包名：扩展管理列表里显示的身份 */
export const PI_SPEED_PKG_NAME = "@wa-pi/pi-speed";
/** 扩展包版本（跟随 app 发布，不单独升级） */
export const PI_SPEED_VERSION = "1.0.0";
/** 一次性 seed 标记文件名（相对 <rootDir>） */
export const PI_SPEED_SEED_MARKER = ".wa-pi-seeded-pi-speed";
/**
 * 用户主动卸载标记（相对 <rootDir>）。
 * 与 seed 标记配合区分两种「条目不在 packages」的情况：
 * - 有卸载标记 = 用户主动卸了 → 启动/升级绝不再加回（可卸载是真的可卸载）；
 * - 无卸载标记 = 条目丢失（例如其它进程整文件写回 settings 的并发覆盖）→ 启动时补回。
 */
export const PI_SPEED_UNINSTALL_MARKER = ".wa-pi-uninstalled-pi-speed";

export const PI_SPEED_SPEC: BuiltinExtensionSpec = {
	extName: PI_SPEED_EXT_NAME,
	pkgName: PI_SPEED_PKG_NAME,
	version: PI_SPEED_VERSION,
	description: "wa-pi 内置 · 显示生成速度与首字延迟",
	sourceFileName: "pi-speed.extension.ts",
	seedMarker: PI_SPEED_SEED_MARKER,
	uninstallMarker: PI_SPEED_UNINSTALL_MARKER,
};

export type PiSpeedReadyOptions = BuiltinReadyOptions;
export type PiSpeedReadyResult = BuiltinReadyResult;

/** 扩展目录路径（供扩展管理/测试复用） */
export function piSpeedExtDir(rootDir: string = WA_PI_DIR): string {
	return builtinExtDir(PI_SPEED_SPEC, rootDir);
}

/** 当前是否已安装（按 settings.packages 是否含本扩展目录判定）。 */
export function isPiSpeedInstalled(
	rootDir: string = WA_PI_DIR,
): Promise<boolean> {
	return isBuiltinInstalled(PI_SPEED_SPEC, rootDir);
}

/** 启动时调用：部署扩展目录 + 首装 seed。任何失败都不阻塞启动。 */
export function ensurePiSpeedReady(
	opts: PiSpeedReadyOptions = {},
): Promise<PiSpeedReadyResult> {
	return ensureBuiltinReady(PI_SPEED_SPEC, opts);
}

/** 用户主动重装（扩展管理里点「安装」）：写回 packages。 */
export function reinstallPiSpeedPackage(
	opts: PiSpeedReadyOptions = {},
): Promise<PiSpeedReadyResult> {
	return reinstallBuiltinPackage(PI_SPEED_SPEC, opts);
}

/** 用户主动卸载：写卸载标记，之后启动/升级不再把条目加回；目录保留供重装。 */
export function markPiSpeedUninstalled(
	rootDir: string = WA_PI_DIR,
): Promise<void> {
	return markBuiltinUninstalled(PI_SPEED_SPEC, rootDir);
}
