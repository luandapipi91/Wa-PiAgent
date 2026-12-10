// afterAllArtifactBuild 钩子：zip 生成后用 ditto 重新打包。
//
// 问题：electron-builder 内部用 zip 打包 macOS .app，不保留 .framework 的符号链接
// 结构——Versions/A/Electron Framework（205MB 实际文件）被丢失，只留下 35 字节的
// 符号链接路径。Squirrel.Mac 安装时 ditto 找不到文件 → "No such file or directory"。
//
// 解法：在所有产物生成后，用 macOS 原生 ditto 重新打包 zip（--keepParent 保留符号链接
// 和扩展属性）。必须同时更新 blockmap（electron-builder 用它做增量下载）。
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
// 不解构，保留延迟属性查找：测试可替换缓存对象上的方法做 mock
const winSign = require("./win-sign.cjs");

// app-builder-lib 由 electron-builder 依赖携带（bun 安装下其他包不可直接解析），
// 从 electron-builder 的解析起点加载，确保打包/测试环境均可解析。
let buildBlockMapFn = null;
function resolveBuildBlockMap() {
	if (buildBlockMapFn) return buildBlockMapFn;
	const ebDir = path.dirname(require.resolve("electron-builder"));
	const ebRequire = createRequire(path.join(ebDir, "package.json"));
	buildBlockMapFn =
		ebRequire("app-builder-lib/out/targets/blockmap/blockmap").buildBlockMap;
	return buildBlockMapFn;
}

/**
 * 对 zip 重新生成 differential blockmap（增量下载需要）。
 * ditto 重打包后 electron-builder 内部生成的旧 blockmap 与 zip 内容不一致，
 * 必须重算；用 app-builder-lib 的纯 JS buildBlockMap（Rabin 分块，无外部二进制依赖）。
 */
async function regenerateBlockmap(zipPath, blockmapPath) {
	const buildBlockMap = resolveBuildBlockMap();
	await buildBlockMap(zipPath, "gzip", blockmapPath);
}

/** 产物文件名 → 架构（本项目 mac 产物名带 -x64/-arm64，见 electron-builder.yml 的 mac.artifactName；
 *  旧版单架构产物无后缀 → 按 x64 处理，保持兼容）。 */
function archOfZipName(zipPath) {
	return path.basename(zipPath).includes("arm64") ? "arm64" : "x64";
}

/** zip 对应的 app 目录：electron-builder 的约定是 mac（x64）/ mac-arm64（arm64）。 */
function macAppDirForZip(zipPath, outDir) {
	return path.join(outDir, archOfZipName(zipPath) === "arm64" ? "mac-arm64" : "mac");
}

/**
 * latest-mac.yml 按文件名精确更新 sha512/size（纯函数，便于测试）。
 * 双架构时不能全局 replace——同一个哈希会被刷到两个 arch 的条目上，OTA 校验必失败。
 * 兼容两种形态：files[] 数组条目 + 顶部 path/sha512/size（旧格式）。
 */
function rewriteLatestMacYml(yml, entries) {
	const byFile = new Map(entries.map((e) => [e.file, e]));
	const lines = yml.split("\n");
	let current = null;
	const out = [];
	for (const line of lines) {
		const urlMatch = line.match(/^\s*(?:-\s*)?url:\s*(\S+)/);
		const pathMatch = line.match(/^path:\s*(\S+)/);
		if (urlMatch) current = byFile.get(urlMatch[1]) ?? null;
		if (pathMatch) current = byFile.get(pathMatch[1]) ?? null;
		if (current) {
			const sha = line.match(/^(\s*(?:-\s*)?sha512:\s*).+$/);
			if (sha) {
				out.push(sha[1] + current.sha512);
				continue;
			}
			const size = line.match(/^(\s*(?:-\s*)?size:\s*)\d+$/);
			if (size) {
				out.push(size[1] + String(current.size));
				continue;
			}
		}
		out.push(line);
	}
	return out.join("\n");
}

exports.default = async (context) => {
	if (isWindowsBuild(context)) {
		return verifyWindowsArtifacts(context);
	}
	// ⚠️ BuildResult 没有 electronPlatformName / packager（见 app-builder-lib 的 BuildResult 类型），
	// 平台判定只能看产物扩展名：含 .zip 即 macOS 产物（与 isWindowsBuild 同口径）。
	// 旧实现用 context.electronPlatformName !== "darwin" 直接 return —— 该字段恒为 undefined，
	// 导致 ditto 重打包 / blockmap 重生成 / latest-mac.yml 更新从未执行（死代码，本次一并修复）。
	const macZips = (context.artifactPaths || []).filter((p) => p.endsWith(".zip"));
	if (macZips.length === 0) return [];

	const appName = context.configuration?.productName || "WA PI Agent";
	const ymlPath = path.join(context.outDir, "latest-mac.yml");
	const entries = [];

	for (const zipPath of macZips) {
		if (!fs.existsSync(zipPath)) continue;
		const appPath = path.join(
			macAppDirForZip(zipPath, context.outDir),
			`${appName}.app`,
		);
		if (!fs.existsSync(appPath)) {
			console.error(
				`[afterAllArtifactBuild] ❌ 找不到 app：${appPath}（zip 无法重打包，符号链接可能丢失）`,
			);
			continue;
		}

		console.log(
			`[afterAllArtifactBuild] ditto 重新打包 zip（保留符号链接）→ ${zipPath}`,
		);
		fs.unlinkSync(zipPath);
		execFileSync("ditto", ["-c", "-k", "--keepParent", appPath, zipPath]);
		console.log(
			`[afterAllArtifactBuild] ✅ zip 重打包完成 (${(fs.statSync(zipPath).size / 1024 / 1024).toFixed(1)}MB)`,
		);

		// 重新生成 blockmap（增量下载需要）：ditto 重打包后旧 blockmap 与 zip 内容不一致。
		const blockmapPath = zipPath + ".blockmap";
		if (fs.existsSync(blockmapPath)) {
			fs.unlinkSync(blockmapPath);
		}
		try {
			await regenerateBlockmap(zipPath, blockmapPath);
			console.log(
				`[afterAllArtifactBuild] ✅ blockmap 重新生成 (${(fs.statSync(blockmapPath).size / 1024).toFixed(1)}KB)`,
			);
		} catch (e) {
			// blockmap 缺失/失效不会让安装失败，但 macOS 增量更新会退化为全量下载。
			console.error(
				"[afterAllArtifactBuild] ❌ blockmap 重新生成失败，macOS 增量更新将退化为全量下载",
				e instanceof Error ? e.message : e,
			);
		}

		const buf = fs.readFileSync(zipPath);
		entries.push({
			file: path.basename(zipPath),
			sha512: crypto.createHash("sha512").update(buf).digest("base64"),
			size: fs.statSync(zipPath).size,
		});
	}

	if (entries.length > 0 && fs.existsSync(ymlPath)) {
		const yml = fs.readFileSync(ymlPath, "utf8");
		fs.writeFileSync(ymlPath, rewriteLatestMacYml(yml, entries));
		console.log(
			`[afterAllArtifactBuild] ✅ latest-mac.yml sha512/size 已更新（${entries
				.map((e) => e.file)
				.join(", ")}）`,
		);
	}

	return [];
};

exports.regenerateBlockmap = regenerateBlockmap;
exports.archOfZipName = archOfZipName;
exports.macAppDirForZip = macAppDirForZip;
exports.rewriteLatestMacYml = rewriteLatestMacYml;

/**
 * 判定本次构建是否含 Windows 产物。
 * ⚠️ afterAllArtifactBuild 收到的是 BuildResult（outDir / artifactPaths /
 * platformToTargets / configuration），**没有** electronPlatformName，也没有 packager
 * （那是 afterPack 的 PackContext）。因此用产物扩展名判定：本次产物里出现 .exe 即 Windows。
 */
function isWindowsBuild(context) {
	return (context.artifactPaths || []).some((p) => p.endsWith(".exe"));
}

/**
 * Windows：校验产物真的带签名（未签名 → UAC 显示「未知的发布者」）。
 * 注意：latest.yml 由 electron-builder 在本钩子**之后**才写（PublishManager.awaitTasks），
 * 所以清单哈希一致性放在外层 build.ts 收尾做（见 verifyWindowsRelease）。
 */
function verifyWindowsArtifacts(context) {
	if (process.env.WA_PI_SKIP_WIN_SIGN === "1") {
		console.log(
			"[afterAllArtifactBuild] ⏭️ WA_PI_SKIP_WIN_SIGN=1，跳过 Windows 签名校验（测试包）",
		);
		return [];
	}
	const artifactPaths = context.artifactPaths || [];
	const exeArtifacts = artifactPaths.filter((p) => p.endsWith(".exe"));
	const appOutDir = context.appOutDir || path.join(context.outDir, "win-unpacked");
	const results = winSign.verifyWindowsArtifacts({
		appOutDir,
		// BuildResult 没有 packager；productName 是「WA PI Agent」这种带空格的原名
		productFilename: context.configuration?.productName || "WA PI Agent",
		artifactPaths: exeArtifacts,
	});
	for (const r of results) {
		console.log(
			`[afterAllArtifactBuild] ✅ 已签名 ${path.basename(r.file)}${r.timestamp ? "（含时间戳）" : ""}`,
		);
	}
	return [];
}

exports.verifyWindowsArtifacts = verifyWindowsArtifacts;
exports.isWindowsBuild = isWindowsBuild;
