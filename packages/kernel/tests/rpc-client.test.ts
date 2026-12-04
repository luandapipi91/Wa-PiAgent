import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { existsSync } from "node:fs";
import {
	collectProxyEnv,
	resolvePiRuntime,
	mapToolsForPlatform,
	buildPiArgs,
} from "../src/rpc-client";

// 代理变量列表（与 collectProxyEnv 内部一致）
const PROXY_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"ALL_PROXY",
	"all_proxy",
];

afterEach(() => {
	for (const k of PROXY_KEYS) delete process.env[k];
});

describe("resolvePiRuntime", () => {
	// globalThis.Bun 在 bun 下只读无法 mock；Bun.which 又用启动时的 PATH 快照，
	// 动态改 process.env.PATH 无效。因此直接依赖本机真实环境：桌面版会往
	// ~/.pi/agent/bin 放 bun 链接，Bun.which("bun") 命中它且 ≠ process.execPath。
	const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");
	const originalEnvRuntime = process.env.WA_PI_PI_RUNTIME;

	// 宿主 shell 若被启动链 export 过 WA_PI_PI_RUNTIME，会让两个用例在第一行
	// 提前返回（覆盖 win32/which 分支），单测必须与宿主 env 解耦
	beforeEach(() => {
		delete process.env.WA_PI_PI_RUNTIME;
	});

	afterEach(() => {
		if (platformDesc) Object.defineProperty(process, "platform", platformDesc);
		if (originalEnvRuntime === undefined) delete process.env.WA_PI_PI_RUNTIME;
		else process.env.WA_PI_PI_RUNTIME = originalEnvRuntime;
	});

	test("env 覆盖 WA_PI_PI_RUNTIME 优先级最高", () => {
		process.env.WA_PI_PI_RUNTIME = "/custom/bun";
		expect(resolvePiRuntime()).toBe("/custom/bun");
	});

	test("win32：跳过 PATH 上的 bun（含 .cmd shim），用 process.execPath", () => {
		// 回归背景：桌面端把 bun.cmd shim 放上 PATH，cmd.exe 按 GBK 解析含中文
		// 安装路径的批处理导致 pi rpc 全部启动失败。Windows 上必须绕开 shim。
		Object.defineProperty(process, "platform", { value: "win32" });
		expect(resolvePiRuntime()).toBe(process.execPath);
	});

	test("非 win32：Bun.which 命中的 bun 仍被使用", () => {
		// 必须显式固定平台：win32 下 resolvePiRuntime 走「跳过 PATH 上的 bun」分支直接返回
		// process.execPath，与下面的 which 期望天然不符（本机 PATH 上的 bun 是桌面端放的 shim，
		// execPath 却是打包内核 WaPiKernel.exe）→ Windows 上恒红、且测的是错误的分支。
		Object.defineProperty(process, "platform", { value: "darwin" });
		const which = (globalThis as any).Bun?.which;
		if (typeof which !== "function") return; // 非 bun 运行时，无可断言
		const found = which("bun");
		if (!found || !existsSync(found)) return; // 环境无 bun，跳过
		expect(resolvePiRuntime()).toBe(found);
	});
});

describe("collectProxyEnv", () => {
	test("显式收集代理变量（Bun 的 Object.keys 不含它们，但直接读能拿到）", () => {
		process.env.HTTP_PROXY = "http://127.0.0.1:7890";
		process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
		const out = collectProxyEnv();
		expect(out.HTTP_PROXY).toBe("http://127.0.0.1:7890");
		expect(out.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
	});

	test("未设置的代理变量不返回", () => {
		const out = collectProxyEnv();
		expect(out.HTTP_PROXY).toBeUndefined();
		expect(out.NO_PROXY).toBeUndefined();
	});

	test("大小写都收集", () => {
		process.env.http_proxy = "http://127.0.0.1:7890";
		process.env.https_proxy = "http://127.0.0.1:7890";
		const out = collectProxyEnv();
		expect(out.http_proxy).toBe("http://127.0.0.1:7890");
		expect(out.https_proxy).toBe("http://127.0.0.1:7890");
	});
});

// —— mapToolsForPlatform（Windows bash→powershell 运行时映射）——

describe("mapToolsForPlatform", () => {
	test("win32：bash 映射为 powershell，其余工具原样", () => {
		expect(mapToolsForPlatform(["read", "bash", "grep"], "win32", false)).toEqual([
			"read",
			"powershell",
			"grep",
		]);
	});

	test("win32：bash 与 powershell 并存时映射后去重", () => {
		expect(mapToolsForPlatform(["bash", "powershell", "edit"], "win32", false)).toEqual([
			"powershell",
			"edit",
		]);
	});

	test("非 win32：原样返回（macOS/Linux 继续用 bash）", () => {
		const tools = ["read", "bash", "grep"];
		expect(mapToolsForPlatform(tools, "darwin")).toBe(tools);
		expect(mapToolsForPlatform(tools, "linux")).toBe(tools);
	});
});

test("win32 且 bash 可用：bash 原样保留（检测到 Git Bash 就用它）", () => {
	expect(mapToolsForPlatform(["read", "bash", "edit"], "win32", true)).toEqual([
		"read",
		"bash",
		"edit",
	]);
});

test("win32 且 bash 不可用：bash 映射为 powershell", () => {
	expect(mapToolsForPlatform(["read", "bash", "edit"], "win32", false)).toEqual([
		"read",
		"powershell",
		"edit",
	]);
});

test("非 win32：bash 可用与否都不影响结果", () => {
	expect(mapToolsForPlatform(["read", "bash"], "darwin", false)).toEqual([
		"read",
		"bash",
	]);
});

test("buildPiArgs：win32 下 --tools 清单经平台映射（注入 bashAvailable 两分支确定性）", () => {
	const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		// 注入 bashAvailable 摆脱本机探测缓存：装了 Git Bash 的 Windows 开发机上
		// isBashAvailable() === true，原断言（无注入）隐含「本机无 bash」假设必红（存量失败根因）
		const args = buildPiArgs({ tools: ["read", "bash"], bashAvailable: false });
		expect(args).toContain("--tools");
		expect(args[args.indexOf("--tools") + 1]).toBe("read,powershell");
		// 注入 true → bash 原样保留（检测到 Git Bash 就用它）
		const argsKeep = buildPiArgs({ tools: ["read", "bash"], bashAvailable: true });
		expect(argsKeep[argsKeep.indexOf("--tools") + 1]).toBe("read,bash");
		// 缺省 → 走进程探测，两种合法形态之一（不钉死本机事实）
		const argsDefault = buildPiArgs({ tools: ["read", "bash"] });
		expect(argsDefault[argsDefault.indexOf("--tools") + 1]).toMatch(/^read,(bash|powershell)$/);
	} finally {
		if (platformDesc) Object.defineProperty(process, "platform", platformDesc);
	}
});

test("buildPiArgs：sessionDir 追加 --session-dir 且紧跟在 --session 之后；缺省不传", () => {
	const args = buildPiArgs({ sessionFile: "/a.jsonl", sessionDir: "/sess" });
	expect(args).toContain("--session-dir");
	expect(args[args.indexOf("--session-dir") + 1]).toBe("/sess");
	// 紧跟在 --session 值之后（--session /a.jsonl --session-dir /sess）
	expect(args.indexOf("--session-dir") - args.indexOf("--session")).toBe(2);
	// 不传 sessionDir：不含该参数（升级前行为不变）
	const argsWithout = buildPiArgs({ sessionFile: "/a.jsonl" });
	expect(argsWithout).not.toContain("--session-dir");
});
