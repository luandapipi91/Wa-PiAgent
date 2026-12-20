// kernel 单二进制编译：bun build --compile 把 desktop-server.ts 连同全部依赖
// 内联进原生可执行文件；--asset 把 bridge/tui-host 扩展等
// 运行时资产嵌入到产物 import.meta.dir/assets/（bridge-extension.ts / tui-host-deploy.ts 运行时读取）。
// 只有原生 .node 依赖（@napi-rs/keyring）external——无法内联进虚拟 FS。
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildWebAccessBundle } from "../src/web-access-bundle";

const KERNEL_SRC = join(import.meta.dir, "..", "src");
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/** kernel 运行时需嵌入编译产物的资产：--asset 嵌入源（编译产物 import.meta.dir/assets/ 运行时读取）。
 * - bridge 扩展三文件：bridge-extension.ts 从 assets/ 读取后部署到 GENERATED_DIR；
 * - tui-host 扩展六文件：tui-host-deploy.ts 从 assets/ 读取后部署到 GENERATED_DIR
 *   （入口 + 入口相对 import 的 tui-host/ 5 模块，缺一即面板静默不可用）；
 * - preview-inspect.js：ws-server.ts 的 /preview-inspect.js 路由经
 *   new URL("./assets/preview-inspect.js", import.meta.url) 读取，注入本地 html 预览提供元素选中。
 * 关键：bun --compile 不会自动打包 new URL(...) 引用的文件（Bun.file(new URL(...)) 会 ENOENT），
 * 必须显式列入本清单才会被 --asset 嵌入产物。preview-inspect.js 曾漏加 → 打包版 /preview-inspect.js
 * 读取失败 → 注入的 inspect 脚本加载失败 → 本地预览「无元素选择、无高亮」且页面正常渲染。 */
export const KERNEL_ASSET_FILES = [
	join(KERNEL_SRC, "wa-pi-bridge.extension.ts"),
	join(KERNEL_SRC, "file-snapshot.ts"),
	join(KERNEL_SRC, "date-context.ts"),
	join(KERNEL_SRC, "background-notify.ts"),
	// web-access 扩展是预构建单文件 bundle（源码 + 依赖全内联）：扩展经 -e 加载时
	// 无法解析裸 import，故 compileKernelBinary 先构建它再嵌入（见下方主流程）。
	join(KERNEL_SRC, "assets", "web-access.bundle.js"),
	join(REPO_ROOT, "packages", "shared", "src", "tool-schemas.ts"),
	join(KERNEL_SRC, "assets", "preview-inspect.js"),
	join(KERNEL_SRC, "wa-pi-tui-host.extension.ts"),
	// pi-speed：打包版从产物 assets/ 读取后部署到 <agentDir>/pi-extensions/pi-speed/
	join(KERNEL_SRC, "pi-speed.extension.ts"),
	// cua：同上，部署到 <agentDir>/pi-extensions/cua/
	join(KERNEL_SRC, "cua.extension.ts"),
	join(KERNEL_SRC, "tui-host", "terminal.ts"),
	join(KERNEL_SRC, "tui-host", "frame.ts"),
	join(KERNEL_SRC, "tui-host", "click.ts"),
	join(KERNEL_SRC, "tui-host", "panel.ts"),
	join(KERNEL_SRC, "tui-host", "widget.ts"),
	join(KERNEL_SRC, "tui-host", "host.ts"),
];

/** 必须 external 的包：原生 .node 依赖无法内联进虚拟 FS，运行时从磁盘 node_modules 加载 */
export const EXTERNAL_PACKAGES = ["@napi-rs/keyring"];

/** 编译产物文件名（分发进程名不暴露 bun；替代旧 wa-pi-kernel 命名） */
export function kernelBinaryName(target?: "win" | "linux" | "darwin"): string {
	const plat =
		target ??
		(process.platform === "win32"
			? "win"
			: process.platform === "linux"
				? "linux"
				: "darwin");
	return plat === "win" ? "WaPiKernel.exe" : "WaPiKernel";
}

/** 目标架构（仅 x64/arm64；本项目不发布 ia32/armv7） */
export type TargetArch = "x64" | "arm64";

/** 构建机架构（未知/其他平台按 x64 处理，与历史行为一致） */
export function hostArch(): TargetArch {
	return process.arch === "arm64" ? "arm64" : "x64";
}

/** 目标平台 → bun --target 交叉编译参数。
 *  win/linux 固定 x64（electron-builder 只出 x64）；
 *  darwin 与构建机同 arch 时返回 undefined（本机编译，bun 默认 host 平台），
 *  交叉 arch 时返回 bun-darwin-<arch>（Intel 构建机可出 arm64 包，反之亦然）。 */
export function bunTargetFor(
	target: "win" | "linux" | "darwin",
	arch: TargetArch = hostArch(),
): string | undefined {
	if (target === "win") return "bun-windows-x64";
	if (target === "linux") return "bun-linux-x64";
	// darwin：同 arch 走本机编译（不传 --target，保持原有行为）
	return arch === hostArch() ? undefined : `bun-darwin-${arch}`;
}

/**
 * bun build --compile 参数（纯函数，便于测试断言）。
 *
 * Bun 1.5 编译特性取舍（2026-12-20 实测，Windows x64，同一测量脚本）：
 * - 不用 `bun compile` / `--aot`：内核产物同时充当所有子进程的 bun 运行时（BUN_BE_BUN=1 →
 *   pi RPC 子进程 / bun add 装插件 / MCP 服务器，见 rpc-client.resolvePiRuntime 与
 *   npm-package-service），而 AOT 产物不含 bun 命令行——实测 `BUN_BE_BUN=1` 直接报
 *   "this executable doesn't include the Bun command line"，整条子进程链全断；另外 AOT 只能在
 *   构建机所在平台编译（本链路要交叉出 win/linux/mac）、启动时读不到 --asset 嵌入资产
 *   （B:\~BUN\root\file-snapshot.ts ENOENT）、产物 245MB 反而更大。
 * - 不用 `--trim`：同样移除 bun 命令行，后果同上。
 * - 不用 `--bytecode-order`：按启动 profile 重排后热启动 654ms→713ms，无收益（内核启动耗时在 I/O 不在字节码布局）。
 * - Bun 1.5 运行时本身的红利随产物自动带入：常驻 RSS 120MB→88MB（-27%）、Windows 事件循环改 IOCP
 *   （子进程输出读取提速）、新分配器、空闲 CPU 大降、TLS/HTTP/fetch 安全修复；代价是产物 162MB→217MB（+34%）。
 */
export function buildCompileArgs(
	outfile: string,
	assetDir: string,
	target?: "win" | "linux" | "darwin",
	arch: TargetArch = hostArch(),
): string[] {
	const args = [
		"build",
		join(KERNEL_SRC, "desktop-server.ts"),
		"--compile",
		// 性能体检（2026-11-06）：JSC 惰性 GC 使空闲堆水位停在高点（实测空载稳态 727MB→349MB），
		// --smol 让编译产物内置激进 GC 策略压住峰值；启动耗时无回退（实测 1.4-2.7s 与常规持平）。
		"--smol",
		// bytecode 缓存（2026-12-11 实测，Bun 1.4.5）：热启动 1.45s→0.95s（-35%）、
		// 启动后 RSS 134MB→108MB（-20%），代价是产物 116MB→141MB（+21%）与构建 +7s。
		// 必须显式 format=esm：不给时 bytecode 默认 CJS，产物运行时报
		// "import.meta is only valid inside modules"（实测；入口是 ESM）。
		"--bytecode",
		"--format",
		"esm",
		...EXTERNAL_PACKAGES.flatMap((p) => ["--external", p]),
		"--asset",
		assetDir,
		"--outfile",
		outfile,
	];
	const bunTarget = bunTargetFor(target!, arch);
	if (bunTarget) args.push("--target", bunTarget);
	return args;
}

/** 把 bridge 三文件平铺到临时目录作为 --asset 嵌入源；调用方负责 rm */
export function stageAssetDir(): string {
	// bun 1.4.0 --asset 把「目录名」挂到虚拟根：--asset ./assets → 产物 B:\~BUN\root\assets\。
	// bridge-extension.ts 固定读 __dirname/assets/，故嵌入目录必须字面叫 assets——
	// 先 mkdtemp 拿唯一父目录，再在其下建 assets/ 子目录（避免 tmp 下多实例撞名）。
	const parent = mkdtempSync(join(tmpdir(), "wa-pi-kernel-assets-"));
	const dir = join(parent, "assets");
	mkdirSync(dir);
	for (const f of KERNEL_ASSET_FILES) cpSync(f, join(dir, basename(f)));
	return dir;
}

/** 桌面端放在 PATH 首位的 bun shim：一个很小的脚本，BUN_BE_BUN=1 exec 打包内核。
 *  它伪装成 bun，但 `bun build --compile` 会失败（InvalidObject / SectionExists）。 */
export function isBunShim(candidate: string): boolean {
	try {
		if (statSync(candidate).size > 1024 * 1024) return false; // 真实 bun 几十 MB
		const head = readFileSync(candidate, "utf8").slice(0, 1024);
		return head.startsWith("#!") && head.includes("BUN_BE_BUN");
	} catch {
		return false;
	}
}

/**
 * 读 bun 可执行文件的真实版本号（"1.5.0"），读不到返回 null。
 * 打包链路用它把编译器版本打到日志里，并对低于 1.5.0 的 bun 告警（上方取舍均以 1.5 实测为准）。
 */
export function bunVersionOf(bunPath: string): string | null {
	try {
		const r = spawnSync(bunPath, ["--version"], { encoding: "utf8", timeout: 10_000 });
		const v = (r.stdout ?? "").trim();
		return /^\d+\.\d+\.\d+$/.test(v) ? v : null;
	} catch {
		return null;
	}
}

/** 语义化版本比较：a >= b（按 major.minor.patch 逐段） */
export function versionAtLeast(a: string, b: string): boolean {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
	}
	return true;
}

/** 打包链路实测依据的最低 Bun 版本（见 buildCompileArgs 注释） */
export const MEASURED_BUN_MIN = "1.5.0";

/**
 * 找一个能真编译的 bun（跳过桌面端 shim）。
 *
 * 候选顺序：桌面端注入的真 bun（WA_PI_PI_RUNTIME）→ bun 官方安装器默认位置
 * （~/.bun/bin/bun，PATH 被 shim 顶掉时的可靠来源）→ PATH → process.execPath。
 */
export function resolveCompilerBun(candidates?: string[]): string | null {
	const looksLikeBun = (p: string) => /(^|[\\/])bun(\.exe)?$/i.test(p);
	const list = candidates ?? [
		process.env.WA_PI_PI_RUNTIME,
		join(
			homedir(),
			".bun",
			"bin",
			process.platform === "win32" ? "bun.exe" : "bun",
		),
		Bun.which("bun"),
		process.execPath,
	];
	for (const candidate of list) {
		if (
			candidate &&
			looksLikeBun(candidate) &&
			existsSync(candidate) &&
			!isBunShim(candidate)
		) {
			return candidate;
		}
	}
	return null;
}

/** 编译 kernel 单二进制到 outfile。用 process.execPath（真实 bun，≥1.4.0）避免 .cmd shim 问题。
 * target 传 win/linux 时用 --target 交叉编译（bun ≥1.4 支持，首次会下载目标平台 runtime）；
 * arch 传入时按目标架构交叉（darwin-arm64 可在 Intel 构建机上产出）。
 * bunPath 可注入：PATH 首位可能是桌面端放的 bun shim（execPath 是打包内核自己，
 * 拿它编译会报 SectionExists），调用方（如打包链/打包态冒烟测试）可传真 bun 路径。 */
export async function compileKernelBinary(
	outfile: string,
	target?: "win" | "linux" | "darwin",
	// 默认编译器走 resolveCompilerBun（跳过桌面端 bun shim / 打包内核自身）：
	// 宿主启动的 bash 里 PATH 首位是 shim、execPath 是打包内核，拿去 --compile 报
	// SectionExists（2026-11-07 实测）；resolveCompilerBun 失败才回退 execPath（原行为）。
	bunPath: string = resolveCompilerBun() ?? process.execPath,
	arch: TargetArch = hostArch(),
): Promise<void> {
	// 先把扩展源码与依赖打成预构建资产（web-access-deploy.ts packaged 分支读它）；
	// 必须在 stageAssetDir 之前完成，否则 cpSync 找不到 assets/web-access.bundle.js。
	await buildWebAccessBundle(join(KERNEL_SRC, "assets", "web-access.bundle.js"));
	const assetDir = stageAssetDir();
	try {
		const args = buildCompileArgs(outfile, assetDir, target, arch);
		// 编译器版本显式打出来：1.5 的取舍与实测都在 buildCompileArgs 注释里，用老 bun 编出来
		// 的产物拿不到那些红利，且容易被忽略（PATH 被 shim 顶掉时 resolveCompilerBun 会静默换源）。
		const bunVer = bunVersionOf(bunPath);
		console.log(
			`[compile] 编译器 bun ${bunVer ?? "(版本未知)"} @ ${bunPath}`,
		);
		if (bunVer && !versionAtLeast(bunVer, MEASURED_BUN_MIN))
			console.warn(
				`[compile] ⚠️ bun ${bunVer} 低于 ${MEASURED_BUN_MIN}：产物拿不到 Bun ${MEASURED_BUN_MIN} 运行时改进（常驻内存 -27% 等），建议升级后重新打包`,
			);
		console.log(`[compile] $ bun ${args.join(" ")}`);
		const r = spawnSync(bunPath, args, { stdio: "inherit" });
		if (r.status !== 0)
			throw new Error(`bun build --compile 失败 (exit=${r.status})`);
		console.log(`[compile] ✅ ${outfile}`);
	} finally {
		rmSync(assetDir, { recursive: true, force: true });
		// assetDir 是 mkdtemp 随机目录下的 assets/ 子目录：连带清理父目录（wa-pi-kernel-assets-*），
		// 否则父目录泄漏到 tmp。
		rmSync(join(assetDir, ".."), { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await compileKernelBinary(
		join(import.meta.dir, "..", "dist", kernelBinaryName()),
	);
}
