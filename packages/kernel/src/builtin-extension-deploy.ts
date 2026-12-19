// builtin-extension-deploy.ts —— wa-pi 内置扩展的通用部署与首装 seed。
//
// 形态（2026-12-11 拍板 B，pi-speed 首创；2026-12-19 抽成通用模块供多个内置扩展共用）：
//   1. 每次启动把扩展入口写到 <rootDir>/pi-extensions/<extName>/（跟随 app 版本刷新）；
//   2. 首次启动把该目录的绝对路径写进 settings.json 的 packages（pi 官方机制自动加载）；
//   3. 写一次性标记 <rootDir>/<seedMarker>：用户卸载后永不自动装回；
//   4. 卸载只移除条目、保留目录 → 「安装」时可瞬时写回，无需联网。
//
// 部署源解析沿用 tui-host-deploy 的三段式：dev 读同目录源码，打包读 assets/ 平铺资产。
// 漏加 scripts/compile-binary.ts 的 KERNEL_ASSET_FILES 会导致打包版部署失败（单测护栏另行覆盖）。

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WA_PI_DIR } from "@wa-pi/shared";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 一个内置扩展的部署配置：各内置扩展只需给出这些取值，其余流程全部共用。 */
export interface BuiltinExtensionSpec {
	/** 扩展目录名（相对 <rootDir>/pi-extensions/） */
	extName: string;
	/** 扩展包名：扩展管理列表里显示的身份 */
	pkgName: string;
	/** 扩展包版本（跟随 app 发布，不单独升级） */
	version: string;
	/** 部署 package.json 的 description */
	description: string;
	/** 扩展入口源文件名：dev 下与本模块同目录，打包下在 assets/ 平铺 */
	sourceFileName: string;
	/** 随扩展部署的附加文件：文件名 → 全文（编译期内嵌为字符串）；缺省无 */
	extraFiles?: Readonly<Record<string, string>>;
	/** 附加文件部署到 <extDir>/ 下的子目录名；缺省 "extras" */
	extraSubdir?: string;
	/** 一次性 seed 标记文件名（相对 <rootDir>） */
	seedMarker: string;
	/**
	 * 用户主动卸载标记文件名（相对 <rootDir>）。
	 * 与 seed 标记配合区分两种「条目不在 packages」的情况：
	 * - 有卸载标记 = 用户主动卸了 → 启动/升级绝不再加回（可卸载是真的可卸载）；
	 * - 无卸载标记 = 条目丢失（例如其它进程整文件写回 settings 的并发覆盖）→ 启动时补回。
	 */
	uninstallMarker: string;
}

export interface BuiltinReadyOptions {
	/** 根目录，默认 ~/.pi/agent；测试注入临时目录 */
	rootDir?: string;
	/** 扩展入口源文件；缺省按 dev/assets 三段式解析 */
	sourceFile?: string;
}

export interface BuiltinReadyResult {
	/** 本次是否成功写入了扩展目录 */
	deployed: boolean;
	/** 本次是否执行了首装 seed（写入 packages） */
	seeded: boolean;
	/** 失败原因（不抛异常，调用方只记日志） */
	error?: string;
}

/** 默认扩展入口源：dev 同目录 → 打包 assets/ → 兜底同目录（让 readFile 报带路径的 ENOENT）。 */
function defaultSourceFile(spec: BuiltinExtensionSpec): string {
	const local = join(__dirname, spec.sourceFileName);
	if (existsSync(local)) return local;
	const asset = join(__dirname, "assets", spec.sourceFileName);
	if (existsSync(asset)) return asset;
	return local;
}

/** 同目录临时文件 + rename，避免半截 JSON 被并发进程读到（历史事故根因）。 */
async function writeAtomic(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random()
		.toString(36)
		.slice(2)}`;
	await writeFile(tmp, content, "utf8");
	await rename(tmp, path);
}

interface SettingsLike {
	packages?: string[];
	[key: string]: unknown;
}

async function readSettingsSafe(settingsPath: string): Promise<SettingsLike> {
	try {
		const raw = await readFile(settingsPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as SettingsLike;
		}
		return {};
	} catch {
		return {};
	}
}

/** 扩展目录路径（供扩展管理/测试复用） */
export function builtinExtDir(
	spec: BuiltinExtensionSpec,
	rootDir: string = WA_PI_DIR,
): string {
	return join(rootDir, "pi-extensions", spec.extName);
}

/** 当前是否已安装（按 settings.packages 是否含本扩展目录判定）。 */
export async function isBuiltinInstalled(
	spec: BuiltinExtensionSpec,
	rootDir: string = WA_PI_DIR,
): Promise<boolean> {
	const settings = await readSettingsSafe(join(rootDir, "settings.json"));
	return (
		Array.isArray(settings.packages) &&
		settings.packages.includes(builtinExtDir(spec, rootDir))
	);
}

/** 把扩展入口与 package.json 写入目标目录（幂等，内容随源刷新）；附加文件写到 <extDir>/<extraSubdir>/。 */
async function deployFiles(
	spec: BuiltinExtensionSpec,
	extDir: string,
	sourceFile: string,
): Promise<void> {
	const source = await readFile(sourceFile, "utf8");
	await writeAtomic(join(extDir, "index.ts"), source);
	const pkg = {
		name: spec.pkgName,
		version: spec.version,
		description: spec.description,
		pi: { extensions: ["./index.ts"] },
	};
	await writeAtomic(join(extDir, "package.json"), JSON.stringify(pkg, null, 2));
	for (const [name, content] of Object.entries(spec.extraFiles ?? {})) {
		await writeAtomic(join(extDir, spec.extraSubdir ?? "extras", name), content);
	}
}

/**
 * 启动时调用：部署扩展目录 + 首装 seed。任何失败都不阻塞启动。
 */
export async function ensureBuiltinReady(
	spec: BuiltinExtensionSpec,
	opts: BuiltinReadyOptions = {},
): Promise<BuiltinReadyResult> {
	const rootDir = opts.rootDir ?? WA_PI_DIR;
	const extDir = builtinExtDir(spec, rootDir);
	const settingsPath = join(rootDir, "settings.json");
	const markerPath = join(rootDir, spec.seedMarker);
	const uninstallMarkerPath = join(rootDir, spec.uninstallMarker);
	const sourceFile = opts.sourceFile ?? defaultSourceFile(spec);

	try {
		if (!existsSync(sourceFile)) {
			return {
				deployed: false,
				seeded: false,
				error: `${spec.extName} 扩展源不存在: ${sourceFile}`,
			};
		}

		// 1) 部署（每次启动刷新内容，跟随 app 版本；卸载后保留目录便于重装）
		await deployFiles(spec, extDir, sourceFile);

		// 2) 用户主动卸载过：只刷新目录（供重装），不动 packages
		if (existsSync(uninstallMarkerPath)) {
			return { deployed: true, seeded: false };
		}

		// 3) 保证条目存在：
		//    - 老用户升级（无 seed 标记）→ 首次写入（自动获得内置扩展）；
		//    - 已 seed 但条目丢失（例如其它进程整文件写回 settings 的并发覆盖）→ 补回。
		const seededBefore = existsSync(markerPath);
		const settings = await readSettingsSafe(settingsPath);
		const packages = Array.isArray(settings.packages) ? settings.packages : [];
		if (!packages.includes(extDir)) {
			settings.packages = [...packages, extDir];
			await writeAtomic(settingsPath, JSON.stringify(settings, null, 2));
		}
		if (!seededBefore) await writeAtomic(markerPath, new Date().toISOString());
		return { deployed: true, seeded: !seededBefore };
	} catch (err) {
		return {
			deployed: false,
			seeded: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * 用户主动重装（扩展管理里点「安装」）：写回 packages。
 * 目录因卸载而保留时瞬时完成；目录被清掉时先重新部署。
 */
export async function reinstallBuiltinPackage(
	spec: BuiltinExtensionSpec,
	opts: BuiltinReadyOptions = {},
): Promise<BuiltinReadyResult> {
	const rootDir = opts.rootDir ?? WA_PI_DIR;
	const extDir = builtinExtDir(spec, rootDir);
	const settingsPath = join(rootDir, "settings.json");
	const uninstallMarkerPath = join(rootDir, spec.uninstallMarker);
	const sourceFile = opts.sourceFile ?? defaultSourceFile(spec);

	try {
		if (!existsSync(join(extDir, "index.ts"))) {
			if (!existsSync(sourceFile)) {
				return {
					deployed: false,
					seeded: false,
					error: `${spec.extName} 扩展源不存在: ${sourceFile}`,
				};
			}
			await deployFiles(spec, extDir, sourceFile);
		}
		const settings = await readSettingsSafe(settingsPath);
		const packages = Array.isArray(settings.packages) ? settings.packages : [];
		if (!packages.includes(extDir)) {
			settings.packages = [...packages, extDir];
			await writeAtomic(settingsPath, JSON.stringify(settings, null, 2));
		}
		// 主动重装即撤销「用户卸载」标记，恢复启动时保持条目存在的语义
		if (existsSync(uninstallMarkerPath)) {
			await rm(uninstallMarkerPath, { force: true });
		}
		return { deployed: true, seeded: true };
	} catch (err) {
		return {
			deployed: false,
			seeded: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * 用户主动卸载（routes/extensions 的 uninstall 对内置扩展名调用）：
 * 写卸载标记，之后启动/升级不再把条目加回；目录保留供重装。
 * 失败不抛出：卸载本身不应因标记写失败而失败（最坏是下次启动补回一条）。
 */
export async function markBuiltinUninstalled(
	spec: BuiltinExtensionSpec,
	rootDir: string = WA_PI_DIR,
): Promise<void> {
	try {
		await writeAtomic(
			join(rootDir, spec.uninstallMarker),
			new Date().toISOString(),
		);
	} catch {
		/* 忽略 */
	}
}
