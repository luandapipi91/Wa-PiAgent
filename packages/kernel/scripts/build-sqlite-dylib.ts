// 编译 vanilla SQLite dylib（macOS 专用）——bun:sqlite 在 macOS 上用 Apple 专有构建，
// 不支持动态扩展加载（sqlite-vector 语义检索的前提），需用 Database.setCustomSQLite()
// 切换到标准构建。本脚本从 sqlite.org 下载 amalgamation 源码，用系统 clang 编译出 dylib。
//
// 用法：bun run scripts/build-sqlite-dylib.ts [--force] [--arch=x64|arm64]
// 产物：packages/kernel/assets/sqlite/libsqlite3.dylib（x64，兼容现有缓存）
//       packages/kernel/assets/sqlite/libsqlite3-arm64.dylib（arm64，交叉打包用）
// 说明：arch 缺省随构建机；Intel 构建机可显式 --arch=arm64 交叉编译（clang -arch arm64），
//       打包时由 stage-native-assets 按目标 arch 选取，两个文件可并存。
//       产物不入库（gitignore）。
//
// flags 口径：覆盖 bun 内嵌构建的特性面（FTS5 是词法检索 memories_fts 的硬依赖），
// 与 Homebrew sqlite 构建口径对齐。
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const SQLITE_VERSION = "3.53.4";
const AMALG_VERSION = "3530400"; // 3.53.4 → 3530400
const YEAR_DIR = "2026";
const URL = `https://www.sqlite.org/${YEAR_DIR}/sqlite-amalgamation-${AMALG_VERSION}.zip`;

export type DylibArch = "x64" | "arm64";

/** 解析 --arch（缺省随构建机）；只接受 x64/arm64，其余直接报错（不静默回退）。 */
export function parseDylibArch(
	argv: string[],
	hostArch: string = process.arch,
): DylibArch {
	const raw = (argv.find((a) => a.startsWith("--arch=")) ?? "").split("=")[1];
	if (!raw) return hostArch === "arm64" ? "arm64" : "x64";
	if (raw === "x64" || raw === "arm64") return raw;
	throw new Error(`--arch 只支持 x64 / arm64（收到 ${raw}）`);
}

/** 产物文件名：x64 沿用 libsqlite3.dylib（兼容历史缓存），arm64 带后缀区分。 */
export function sqliteDylibFileName(arch: DylibArch): string {
	return arch === "arm64" ? "libsqlite3-arm64.dylib" : "libsqlite3.dylib";
}

/** 项目架构名 → clang -arch 参数值。clang 不认 "x64"（报 invalid arch name），
 *  macOS 的 Intel 架构名是 x86_64；arm64 两端同名。 */
export function clangArchName(arch: DylibArch): string {
	return arch === "x64" ? "x86_64" : "arm64";
}

/** clang 编译参数（纯函数，便于测试断言）。 */
export function clangDylibArgs(opts: {
	src: string;
	out: string;
	arch: DylibArch;
}): string[] {
	const flags = [
		"-DSQLITE_ENABLE_COLUMN_METADATA",
		"-DSQLITE_ENABLE_DBSTAT_VTAB",
		"-DSQLITE_ENABLE_FTS3_PARENTHESIS",
		"-DSQLITE_ENABLE_FTS4",
		"-DSQLITE_ENABLE_FTS5",
		"-DSQLITE_ENABLE_JSON1",
		"-DSQLITE_ENABLE_MATH_FUNCTIONS",
		"-DSQLITE_ENABLE_RTREE",
		"-DSQLITE_ENABLE_UNLOCK_NOTIFY",
		"-DSQLITE_SOUNDEX",
		"-DSQLITE_ENABLE_EXPLAIN_COMMENTS",
		"-DSQLITE_THREADSAFE=1",
		"-DHAVE_USLEEP=1",
	];
	return [
		"clang",
		"-arch",
		clangArchName(opts.arch),
		"-dynamiclib",
		opts.src,
		"-o",
		opts.out,
		...flags,
		"-O2",
		"-fPIC",
		"-install_name",
		opts.out,
	];
}

async function main() {
	const kernelDir = join(import.meta.dir, "..");
	const outDir = join(kernelDir, "assets", "sqlite");
	const arch = parseDylibArch(process.argv);
	const outDylib = join(outDir, sqliteDylibFileName(arch));

	const force = process.argv.includes("--force");
	if (existsSync(outDylib) && !force) {
		console.log(`已存在：${outDylib}（--force 重新编译）`);
		return;
	}

	if (process.platform !== "darwin") {
		console.error("仅 macOS 需要（Windows/Linux 的 bun 构建原生支持扩展加载）");
		process.exit(1);
	}

	const tmpDir = join(outDir, `.build-${Date.now()}`);
	mkdirSync(tmpDir, { recursive: true });
	try {
		console.log(`下载 ${URL} ...`);
		const res = await fetch(URL);
		if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
		const zipPath = join(tmpDir, "amalgamation.zip");
		await Bun.write(zipPath, res);

		console.log("解压 ...");
		const proc = Bun.spawnSync(["unzip", "-oq", zipPath, "-d", tmpDir]);
		if (proc.exitCode !== 0) throw new Error(`解压失败：${proc.stderr.toString()}`);

		const srcDir = join(tmpDir, `sqlite-amalgamation-${AMALG_VERSION}`);
		console.log(`编译（arch=${arch}）...`);
		const cc = Bun.spawnSync(
			clangDylibArgs({ src: join(srcDir, "sqlite3.c"), out: outDylib, arch }),
			{ stdout: "pipe", stderr: "pipe" },
		);
		if (cc.exitCode !== 0) throw new Error(`编译失败：\n${cc.stderr.toString()}`);

		console.log(`✅ 产物：${outDylib}`);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await main();
}
