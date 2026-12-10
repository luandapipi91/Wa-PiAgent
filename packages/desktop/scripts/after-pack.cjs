// afterPack 钩子：
//  - macOS：对 .app 做稳定签名（未签名应用在 macOS 15 上屏幕录制 TCC 权限绑定失效，
//    重装后权限丢失，system 源录音报 "Invalid capture constraints"）
//  - Windows：签名的实际动作由 electron-builder 内置的 osslsigncode 路径完成
//    （win.signtoolOptions 配好后：extraResources 的 exe 在拷贝时签、主程序在 resEdit
//    之后签、NSIS 安装包与卸载器在打包时签，顺序由 electron-builder 保证）。
//    这里只做 electron-builder 不知道的一件事：签名会改变 resources/kernel/WaPiKernel.exe
//    的大小，而应用启动的壳/核一致性自检按大小比对，必须同步刷新 manifest.json。
//  - 图标/版本信息由 electron-builder 内置的 resEdit（纯 JS PE 资源编辑）自动嵌入。
const path = require("node:path");
const fs = require("node:fs");
// 不解构，保留延迟属性查找：测试可替换缓存对象上的方法做 mock
const macSign = require("./mac-sign.cjs");
const winSign = require("./win-sign.cjs");

/** macOS：对打包产物签名（在 dmg/zip 生成前，签名会进入安装包）。 */
function signMacArtifact(appOutDir, packager) {
	const appPath = path.join(
		appOutDir,
		`${packager.appInfo.productFilename}.app`,
	);
	if (!fs.existsSync(appPath)) {
		console.log(`[afterPack] ${appPath} 不存在，跳过签名`);
		return;
	}
	const result = macSign.signMacApp(appPath);
	if (result.signed) {
		console.log(
			`[afterPack] ✅ macOS 产物已签名 (identity=${result.identity}) → ${appPath}`,
		);
	} else {
		// 直接报错终止打包：无签名/坏签名的包会导致已装用户 OTA 更新验证失败（0.9.1 教训），
		// 不能让坏包流入产物目录。错误信息含修复指引（来自 resolveIdentity/signMacApp）。
		throw new Error(
			`[afterPack] macOS 产物签名失败，终止打包（无签名包会导致 OTA 断更新）: ${result.error}`,
		);
	}
}

/**
 * Windows：签名已改变内核 exe 大小（extraResources 拷贝时签的），刷新相容清单。
 * 不刷新会让应用启动自检每天在 desktop.log 里误报 size-mismatch，掩盖真正的问题。
 */
function refreshWindowsKernelManifest(appOutDir) {
	const kernelDir = path.join(appOutDir, "resources", "kernel");
	const r = winSign.refreshKernelManifest(kernelDir);
	if (r.updated) {
		const skipped = process.env.WA_PI_SKIP_WIN_SIGN === "1";
		console.log(
			`[afterPack] ✅ Windows 内核清单已刷新（${skipped ? "产物大小变化" : "签名改变 exe 大小"}）: size ${r.before?.size} → ${r.after?.size}`,
		);
	} else if (r.reason) {
		console.log(
			`[afterPack] Windows 内核清单未刷新（${r.reason}）→ ${kernelDir}`,
		);
	} else {
		console.log("[afterPack] Windows 内核清单与产物一致，无需刷新");
	}
}

/** 构建期按 arch 分目录的资源根（resources/<arch>/kernel、resources/<arch>/native） */
const RES_DIR = path.join(__dirname, "..", "resources");

/** Electron Arch 枚举 → 目录名（ia32=0 / x64=1 / armv7l=2 / arm64=3 / universal=4） */
function archDirName(arch) {
	if (arch === 1) return "x64";
	if (arch === 3) return "arm64";
	throw new Error(
		`[afterPack] 不支持的架构枚举 ${arch}（本项目只打包 x64=1 / arm64=3）`,
	);
}

/** 从构建期 resources/<arch>/ 拷入 app 的 kernel/native（extraResources 已不再静态拷贝） */
function copyArchResources({ resourcesRoot, appResourcesDir, arch }) {
	const archName = archDirName(arch);
	const srcRoot = path.join(resourcesRoot, archName);
	for (const part of ["kernel", "native"]) {
		const src = path.join(srcRoot, part);
		if (!fs.existsSync(src)) {
			throw new Error(
				`[afterPack] 缺少 ${src}（构建期未准备 ${archName} 资源？）`,
			);
		}
		const dst = path.join(appResourcesDir, part);
		fs.rmSync(dst, { recursive: true, force: true });
		fs.cpSync(src, dst, { recursive: true });
	}
	console.log(
		`[afterPack] ✅ 已拷入 ${archName} 的 kernel/native → ${appResourcesDir}`,
	);
}

/** app 内 resources 目录（mac 在 .app/Contents/Resources，win/linux 在分区根 resources） */
function appResourcesDirFor(appOutDir, packager, electronPlatformName) {
	if (electronPlatformName === "darwin") {
		return path.join(
			appOutDir,
			`${packager.appInfo.productFilename}.app`,
			"Contents",
			"Resources",
		);
	}
	return path.join(appOutDir, "resources");
}

/** @param {import('app-builder-lib').AfterPackContext} context */
exports.default = async (context) => {
	const { appOutDir, packager, electronPlatformName, arch } = context;
	// 先按 arch 拷入内核/原生资源（extraResources 已移除这两项，见 electron-builder.yml）。
	// 必须在 Windows 清单刷新与 macOS 签名之前——两者都读/签 app 内的资源。
	copyArchResources({
		resourcesRoot: RES_DIR,
		appResourcesDir: appResourcesDirFor(appOutDir, packager, electronPlatformName),
		arch,
	});
	if (electronPlatformName === "win32") {
		// kernel 不再走 extraResources（双架构：按 arch 分目录、afterPack 拷入），
		// 而 electron-builder 的 Windows 签名 pass 不遍历 resources/ 下的 exe
		// （只走 appOutDir 根 + resources/app.asar.unpacked + swiftshader）——
		// 之前靠 extraResources 的 CopyFileTransformer 顺带签，现在必须在拷贝后主动补签。
		// 顺序：补签 → 刷新清单（签名会改变 exe 大小）。
		const kernelExe = path.join(
			appOutDir,
			"resources",
			"kernel",
			"WaPiKernel.exe",
		);
		if (process.env.WA_PI_SKIP_WIN_SIGN === "1") {
			console.log(
				"[afterPack] ⏭️ WA_PI_SKIP_WIN_SIGN=1，跳过 Windows 内核 exe 补签",
			);
		} else if (
			fs.existsSync(kernelExe) &&
			packager &&
			typeof packager.signIf === "function"
		) {
			await packager.signIf(kernelExe);
			console.log(
				`[afterPack] ✅ Windows 内核 exe 已签名（afterPack 拷入后补签）→ ${kernelExe}`,
			);
		} else {
			console.warn(
				"[afterPack] ⚠️ 未找到 Windows 内核 exe 或签名器不可用，产物可能不带签名",
			);
		}
		refreshWindowsKernelManifest(appOutDir);
		return;
	}
	if (electronPlatformName === "darwin") {
		// WA_PI_SKIP_MAC_SIGN=1：跳过 macOS 签名——测试/本地打包用，避免 codesign 访问
		// 钥匙串自签名证书私钥时弹出钥匙串密码授权框（阻塞/用户不知密码）。
		// 正式发版不设此变量，即照常用 mac-sign.cjs 的自签名（或正式身份）签名。
		if (process.env.WA_PI_SKIP_MAC_SIGN === "1") {
			console.log(
				"[afterPack] ⏭️ WA_PI_SKIP_MAC_SIGN=1，跳过 macOS 签名（测试包；屏幕录制等 TCC 权限需在系统设置手动授权）",
			);
			return;
		}
		signMacArtifact(appOutDir, packager);
	}
};

exports.refreshWindowsKernelManifest = refreshWindowsKernelManifest;
exports.archDirName = archDirName;
exports.copyArchResources = copyArchResources;
exports.appResourcesDirFor = appResourcesDirFor;
