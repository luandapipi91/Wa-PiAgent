// cua-deploy.ts —— wa-pi 内置「自动化控制」扩展（@wa-pi/cua）的部署与首装 seed。
//
// 与 pi-speed-deploy 同构：只给出 cua 这一份配置，流程全部在 builtin-extension-deploy.ts 里。
// 形态：可卸载的本地路径扩展——
//   1. 每次启动把扩展入口写到 <rootDir>/pi-extensions/cua/（跟随 app 版本刷新）；
//   2. 首次启动把该目录的绝对路径写进 settings.json 的 packages（pi 官方机制自动加载）；
//   3. 写一次性标记 <rootDir>/.wa-pi-seeded-cua：用户卸载后永不自动装回；
//   4. 卸载只移除条目、保留目录 → 「安装」时可瞬时写回，无需联网。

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
export const CUA_EXT_NAME = "cua";
/** 扩展包名：扩展管理列表里显示的身份 */
export const CUA_PKG_NAME = "@wa-pi/cua";
/** 扩展包版本（跟随 app 发布，不单独升级） */
export const CUA_VERSION = "1.0.0";
/** 一次性 seed 标记文件名（相对 <rootDir>） */
export const CUA_SEED_MARKER = ".wa-pi-seeded-cua";
/** 用户主动卸载标记文件名（相对 <rootDir>）；语义同 pi-speed */
export const CUA_UNINSTALL_MARKER = ".wa-pi-uninstalled-cua";

// 官方安装脚本（MIT）随扩展部署到 pi-extensions/cua/cua-driver/，扩展运行时从 OSS 拉驱动资产执行。
// Bun text import：编译期把脚本全文内嵌为字符串，打包产物不需要额外的资产文件。
// @ts-expect-error Bun text import：非 TS 模块
import installPs1 from "../assets/cua-driver/install.ps1" with { type: "text" };
// @ts-expect-error Bun text import：非 TS 模块
import installCommonPsm1 from "../assets/cua-driver/_install-common.psm1" with { type: "text" };
// @ts-expect-error Bun text import：非 TS 模块
import installSh from "../assets/cua-driver/install.sh" with { type: "text" };
// @ts-expect-error Bun text import：非 TS 模块
import installRustSh from "../assets/cua-driver/_install-rust.sh" with { type: "text" };
// @ts-expect-error Bun text import：非 TS 模块
import installCommonSh from "../assets/cua-driver/_install-common.sh" with { type: "text" };

export const CUA_SPEC: BuiltinExtensionSpec = {
	extName: CUA_EXT_NAME,
	pkgName: CUA_PKG_NAME,
	version: CUA_VERSION,
	description: "wa-pi 内置 · 本机桌面自动化控制（/wa-cua on|guide|auto|off）",
	sourceFileName: "cua.extension.ts",
	seedMarker: CUA_SEED_MARKER,
	uninstallMarker: CUA_UNINSTALL_MARKER,
	extraFiles: {
		"install.ps1": installPs1,
		"_install-common.psm1": installCommonPsm1,
		"install.sh": installSh,
		"_install-rust.sh": installRustSh,
		"_install-common.sh": installCommonSh,
	},
	extraSubdir: "cua-driver",
};

export type CuaReadyOptions = BuiltinReadyOptions;
export type CuaReadyResult = BuiltinReadyResult;

/** 扩展目录路径（供扩展管理/测试复用） */
export function cuaExtDir(rootDir: string = WA_PI_DIR): string {
	return builtinExtDir(CUA_SPEC, rootDir);
}

/** 当前是否已安装（按 settings.packages 是否含本扩展目录判定）。 */
export function isCuaInstalled(rootDir: string = WA_PI_DIR): Promise<boolean> {
	return isBuiltinInstalled(CUA_SPEC, rootDir);
}

/** 启动时调用：部署扩展目录 + 首装 seed。任何失败都不阻塞启动。 */
export function ensureCuaReady(opts: CuaReadyOptions = {}): Promise<CuaReadyResult> {
	return ensureBuiltinReady(CUA_SPEC, opts);
}

/** 用户主动重装（扩展管理里点「安装」）：写回 packages。 */
export function reinstallCuaPackage(
	opts: CuaReadyOptions = {},
): Promise<CuaReadyResult> {
	return reinstallBuiltinPackage(CUA_SPEC, opts);
}

/** 用户主动卸载：写卸载标记，之后启动/升级不再把条目加回；目录保留供重装。 */
export function markCuaUninstalled(rootDir: string = WA_PI_DIR): Promise<void> {
	return markBuiltinUninstalled(CUA_SPEC, rootDir);
}
