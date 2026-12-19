// cua.extension.ts 纯逻辑单测（先红后绿）：
// 等级文件读写（审查重点 1、5）、指导档曝光白名单、状态条五种文案与颜色、
// 三档提示词、驱动查找（审查重点 4：WA_CUA_DRIVER 显式即裁决、路径含空格/中文原样返回）、根目录解析。
import { test, expect } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	LEVELS,
	GUIDE_TOOLS,
	parseLevelArg,
	readLevel,
	writeLevel,
	exposureFor,
	formatStatus,
	promptFor,
	locateDriver,
	rootDirFromEnv,
} from "../src/cua.extension";

test("parseLevelArg：三参数大小写不敏感；空/非法 → null", () => {
	expect(LEVELS).toEqual(["auto", "guide", "off"]);
	expect(parseLevelArg("guide")).toBe("guide");
	expect(parseLevelArg("AUTO")).toBe("auto");
	expect(parseLevelArg("Off")).toBe("off");
	expect(parseLevelArg("")).toBeNull();
	expect(parseLevelArg(undefined)).toBeNull();
	expect(parseLevelArg("bogus")).toBeNull();
});

test("readLevel：缺失/损坏/非法值/路径是目录 → guide（默认指导档）；合法值往返", () => {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-"));
	try {
		expect(readLevel(root)).toBe("guide"); // 文件缺失 → 默认指导档
		writeLevel(root, "auto");
		expect(readLevel(root)).toBe("auto"); // 非默认值往返
		writeFileSync(join(root, "wa-cua.json"), "{ not json");
		expect(readLevel(root)).toBe("guide"); // 审查重点 1：损坏 → 回落默认指导档
		writeFileSync(
			join(root, "wa-cua.json"),
			JSON.stringify({ level: "xxx" }),
		);
		expect(readLevel(root)).toBe("guide");
		rmSync(join(root, "wa-cua.json"));
		mkdirSync(join(root, "wa-cua.json"));
		expect(readLevel(root)).toBe("guide"); // 路径是目录
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("writeLevel：原子写，不留 .tmp-* 残骸，内容为 {\"level\":...}", () => {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-"));
	try {
		writeLevel(root, "off");
		expect(readdirSync(root)).toEqual(["wa-cua.json"]); // 审查重点 5
		expect(
			JSON.parse(readFileSync(join(root, "wa-cua.json"), "utf8")),
		).toEqual({ level: "off" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("exposureFor：guide 服务级 hidden + 白名单精确名 direct；auto 服务级 direct", () => {
	const g = exposureFor("guide");
	expect(g.exposure).toBe("hidden");
	expect(Object.keys(g.toolExposure!).sort()).toEqual([...GUIDE_TOOLS].sort());
	for (const v of Object.values(g.toolExposure!)) expect(v).toBe("direct");
	expect(g.toolExposure!.click).toBeUndefined();
	const a = exposureFor("auto");
	expect(a.exposure).toBe("direct");
	expect(a.toolExposure).toBeUndefined();
});

test("formatStatus：五种情形的文案与颜色", () => {
	expect(formatStatus({ kind: "level", level: "auto" })).toBe(
		"🖥 \x1b[38;2;74;222;128m自动化 · 自动\x1b[0m",
	);
	expect(formatStatus({ kind: "level", level: "guide" })).toContain(
		"自动化 · 指导",
	);
	expect(formatStatus({ kind: "level", level: "guide" })).toContain(
		"\x1b[38;2;251;191;36m",
	);
	expect(formatStatus({ kind: "level", level: "off" })).toContain(
		"自动化 · 关闭",
	);
	expect(formatStatus({ kind: "level", level: "off" })).toContain(
		"\x1b[38;2;156;163;175m",
	);
	expect(formatStatus({ kind: "driverMissing" })).toContain(
		"自动化 · 驱动未安装",
	);
	expect(formatStatus({ kind: "driverMissing" })).toContain(
		"\x1b[38;2;239;68;68m",
	);
	expect(formatStatus({ kind: "conflict" })).toContain(
		"自动化 · 驱动被其他扩展占用",
	);
});

test("promptFor：off → undefined；auto/guide 含关键约束", () => {
	expect(promptFor("off")).toBeUndefined();
	expect(promptFor("auto")).toContain("mcp__cua_driver__");
	expect(promptFor("auto")).toContain("不可逆操作");
	expect(promptFor("guide")).toContain("「指导」");
	expect(promptFor("guide")).toContain("wa_cua_guide");
	expect(promptFor("guide")).toContain("不能点击");
});

test("locateDriver：显式 WA_CUA_DRIVER 即裁决（存在→用它；不存在→null，不兜底）", () => {
	const dir = mkdtempSync(join(tmpdir(), "wa cua 用户 目录-"));
	const exe = join(dir, "cua-driver.exe");
	writeFileSync(exe, "");
	try {
		const exists = (p: string) => p === exe;
		// 审查重点 4：路径含空格与中文，原样返回、不加引号
		expect(
			locateDriver({ WA_CUA_DRIVER: exe, PATH: "/nonexistent" }, "win32", exists),
		).toBe(exe);
		// PATH 上有可用候选，但显式路径不存在 → 仍判未安装
		expect(
			locateDriver({ WA_CUA_DRIVER: join(dir, "missing.exe"), PATH: dir }, "win32", exists),
		).toBeNull();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("locateDriver：无显式变量时按 PATH → Windows 默认目录 → ~/.local/bin → ~/.cua-driver/packages/current", () => {
	const home = mkdtempSync(join(tmpdir(), "wa-cua-home-"));
	const local = mkdtempSync(join(tmpdir(), "wa-cua-local-"));
	const onPath = join(home, "cua-driver.exe");
	writeFileSync(onPath, "");
	const exists = (p: string) => p === onPath;
	try {
		expect(
			locateDriver(
				{ PATH: home, LOCALAPPDATA: local, HOME: home, USERPROFILE: home },
				"win32",
				exists,
			),
		).toBe(onPath);
		expect(
			locateDriver(
				{ LOCALAPPDATA: local, HOME: home, USERPROFILE: home },
				"win32",
				() => true,
			),
		).toBe(
			join(local, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
		);
		expect(
			locateDriver({ HOME: home, USERPROFILE: home }, "linux", () => true),
		).toBe(join(home, ".local", "bin", "cua-driver"));
		expect(
			locateDriver(
				{ HOME: home, USERPROFILE: home, WA_CUA_DRIVER: undefined },
				"linux",
				(p) => p.includes(".cua-driver"),
			),
		).toBe(join(home, ".cua-driver", "packages", "current", "cua-driver"));
		expect(
			locateDriver({ HOME: home, USERPROFILE: home }, "linux", () => false),
		).toBeNull();
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(local, { recursive: true, force: true });
	}
});

test("rootDirFromEnv：PI_CODING_AGENT_DIR → WA_PI_DIR → ~/.pi/agent", () => {
	const home = mkdtempSync(join(tmpdir(), "wa-cua-env-"));
	try {
		expect(
			rootDirFromEnv({
				PI_CODING_AGENT_DIR: "/a",
				WA_PI_DIR: "/b",
				HOME: home,
				USERPROFILE: home,
			}),
		).toBe("/a");
		expect(
			rootDirFromEnv({ WA_PI_DIR: "/b", HOME: home, USERPROFILE: home }),
		).toBe("/b");
		expect(rootDirFromEnv({ HOME: home, USERPROFILE: home })).toBe(
			join(home, ".pi", "agent"),
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("指导档：白名单含会话与窗口可见性工具，提示词要求先让窗口可见、再一次标完所有步骤并嵌入标注图", () => {
	const g = exposureFor("guide");
	for (const t of [
		"start_session",
		"end_session",
		"list_sessions",
		"launch_app",
		"bring_to_front",
		"set_window_frame",
	]) {
		expect(g.toolExposure![t]).toBe("direct");
	}
	const p = promptFor("guide")!;
	expect(p).toContain("wa_cua_guide");
	expect(p).toContain("编号");
	expect(p).toContain("bring_to_front");
	expect(p).toContain("launch_app");
	// 不要再向用户解释"没有点击权限"
	expect(p).toContain("不要解释");
});

test("指导标注图：pngSize 解析 IHDR；renderGuideSvg 嵌入截图、每步一个编号圈、相邻步之间有箭头、note 做 XML 转义", async () => {
	const { pngSize, renderGuideSvg, writeGuideFile } = await import("../src/cua.extension");
	// 最小 PNG 头：签名 + IHDR（宽 640 高 360）
	const hdr = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		Buffer.from([0, 0, 0, 13]),
		Buffer.from("IHDR"),
		Buffer.from([0, 0, 2, 0x80]),
		Buffer.from([0, 0, 1, 0x68]),
		Buffer.from([8, 6, 0, 0, 0]),
	]);
	const b64 = hdr.toString("base64");
	expect(pngSize(b64)).toEqual({ width: 640, height: 360 });
	expect(pngSize("AAAA")).toBeNull();

	const svg = renderGuideSvg({
		imageBase64: b64,
		mimeType: "image/png",
		steps: [
			{ n: 1, x: 100, y: 200, note: "点「6」" },
			{ n: 2, x: 200, y: 200, note: "点 × & <清零>" },
		],
	});
	expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"');
	expect(svg).toContain("data:image/png;base64,");
	expect(svg.match(/<circle cx="100" cy="200"/)).toHaveLength(1);
	expect(svg.match(/<circle cx="200" cy="200"/)).toHaveLength(1);
	expect(svg).toContain(">1</text>");
	expect(svg).toContain(">2</text>");
	expect(svg).toContain('x1="100" y1="200" x2="200" y2="200"');
	expect(svg).toContain("点「6」");
	expect(svg).toContain("&amp; &lt;清零&gt;");
	expect(svg).not.toContain("× & <");

	const root = mkdtempSync(join(tmpdir(), "wa-cua-guide-"));
	try {
		const p = writeGuideFile(root, svg);
		expect(p.startsWith(join(root, ".wa-pi", "wa-cua-guide").replace(/\\/g, "/"))).toBe(true);
		expect(readFileSync(p, "utf8")).toContain("<svg");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("parseManifest：合法 → 对象；非 JSON/缺字段/版本非 x.y.z/资产名不含版本 → null（审查重点 1）", async () => {
	const { parseManifest } = await import("../src/cua.extension");
	const ok = {
		version: "0.73.7",
		tag: "cua-driver-v0.73.7",
		assets: {
			win32: "cua-driver-rs-0.73.7-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz",
		},
	};
	expect(parseManifest(ok)).toEqual(ok);
	expect(parseManifest(null)).toBeNull();
	expect(parseManifest("latest")).toBeNull();
	expect(parseManifest({ ...ok, version: "latest" })).toBeNull();
	expect(parseManifest({ ...ok, version: "0.73" })).toBeNull();
	expect(
		parseManifest({ ...ok, assets: { win32: "x.zip", darwin: "y.tar.gz" } }),
	).toBeNull();
	expect(
		parseManifest({ ...ok, assets: { win32: ok.assets.win32 } }),
	).toBeNull();
});

test("buildInstallCommand：win32 带 -NoAutoStart/-NoTest/-NoConnect 与镜像变量；darwin 带 --no-connect --no-test 与版本变量", async () => {
	const { buildInstallCommand, CUA_DRIVER_MIRROR_URL } = await import("../src/cua.extension");
	const m = {
		version: "0.73.7",
		tag: "cua-driver-v0.73.7",
		assets: {
			win32: "cua-driver-rs-0.73.7-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz",
		},
	};
	const w = buildInstallCommand("win32", join("C:", "tmp", "scripts"), m, CUA_DRIVER_MIRROR_URL);
	expect(w.file).toBe("powershell");
	expect(w.args).toEqual([
		"-NoProfile",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		join("C:", "tmp", "scripts", "install.ps1"),
		"-Release",
		"0.73.7",
		"-NoTest",
		"-NoConnect",
		"-NoAutoStart",
	]);
	expect(w.env).toEqual({ CUA_DRIVER_RS_DOWNLOAD_BASE_URL: "https://oss.wapiagent.top/cua-driver/" });
	const d = buildInstallCommand("darwin", "/tmp/scripts", m, CUA_DRIVER_MIRROR_URL);
	expect(d.file).toBe("bash");
	expect(d.args).toEqual([join("/tmp/scripts", "install.sh"), "--no-connect", "--no-test"]);
	expect(d.env).toEqual({
		CUA_DRIVER_RS_DOWNLOAD_BASE_URL: "https://oss.wapiagent.top/cua-driver/",
		CUA_DRIVER_RS_VERSION: "0.73.7",
	});
});

test("shouldAutoInstall：平台/等级/显式驱动/进行中/失败次数五道门（审查重点 3）", async () => {
	const { shouldAutoInstall } = await import("../src/cua.extension");
	const now = 1_000_000_000;
	expect(
		shouldAutoInstall({ platform: "linux", level: "guide", explicitDriverEnv: undefined, progress: null, now }).ok,
	).toBe(false);
	expect(
		shouldAutoInstall({ platform: "win32", level: "off", explicitDriverEnv: undefined, progress: null, now }).ok,
	).toBe(false);
	expect(
		shouldAutoInstall({ platform: "win32", level: "guide", explicitDriverEnv: "C:/x/cua-driver.exe", progress: null, now }).ok,
	).toBe(false);
	expect(
		shouldAutoInstall({ platform: "win32", level: "guide", explicitDriverEnv: undefined, progress: null, now }),
	).toEqual({ ok: true });
	const running = {
		state: "installing" as const,
		startedAt: new Date(now - 60_000).toISOString(),
		updatedAt: new Date(now - 60_000).toISOString(),
		failures: 0,
	};
	expect(
		shouldAutoInstall({ platform: "win32", level: "guide", explicitDriverEnv: undefined, progress: running, now }).ok,
	).toBe(false);
	const stale = { ...running, updatedAt: new Date(now - 11 * 60_000).toISOString() };
	expect(
		shouldAutoInstall({ platform: "win32", level: "guide", explicitDriverEnv: undefined, progress: stale, now }).ok,
	).toBe(true);
	const failed3 = { state: "failed" as const, startedAt: "", updatedAt: "", failures: 3, message: "x" };
	expect(
		shouldAutoInstall({ platform: "win32", level: "guide", explicitDriverEnv: undefined, progress: failed3, now }).ok,
	).toBe(false);
});

test("进度文件：原子读写；镜像地址非 https → installCuaDriverNow 直接 failed 且不发请求（审查重点 5）", async () => {
	const { readInstallProgress, writeInstallProgress, installCuaDriverNow } = await import("../src/cua.extension");
	const root = mkdtempSync(join(tmpdir(), "wa-cua-inst-"));
	try {
		expect(readInstallProgress(root)).toBeNull();
		writeInstallProgress(root, { state: "installing", startedAt: "t", updatedAt: "t", failures: 0 });
		expect(readInstallProgress(root)?.state).toBe("installing");
		expect(readdirSync(root).filter((f) => f.includes(".tmp-"))).toEqual([]);
		let fetches = 0;
		const r = await installCuaDriverNow({
			rootDir: root,
			platform: "win32",
			env: {},
			mirrorUrl: "http://insecure.example/",
			fetchFn: (async () => {
				fetches++;
				return new Response("{}");
			}) as never,
			spawnFn: () => {
				throw new Error("不应启动");
			},
			now: () => 1,
		});
		expect(fetches).toBe(0);
		expect(r.state).toBe("failed");
		expect(r.message).toContain("https");
		expect(readInstallProgress(root)?.state).toBe("failed");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("installCuaDriverNow 全流程：latest.json 非法 → failed；合法 → 释放脚本、按平台拼命令、退出 0 且找到驱动 → done", async () => {
	const { installCuaDriverNow } = await import("../src/cua.extension");
	const manifest = {
		version: "0.73.7",
		tag: "cua-driver-v0.73.7",
		assets: {
			win32: "cua-driver-rs-0.73.7-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz",
		},
	};
	const mkDeps = (body: unknown, exit: number, driverAfter: string | null, root: string) => {
		const cmds: Array<{ file: string; args: string[]; env: Record<string, string> }> = [];
		const scriptsDir = join(root, "scripts");
		mkdirSync(scriptsDir, { recursive: true });
		for (const f of ["install.ps1", "_install-common.psm1", "install.sh", "_install-rust.sh", "_install-common.sh"])
			writeFileSync(join(scriptsDir, f), "# stub\n", "utf8");
		return {
			cmds,
			deps: {
				rootDir: root,
				platform: "win32" as const,
				env: {},
				mirrorUrl: "https://oss.wapiagent.top/cua-driver/",
				fetchFn: (async () => new Response(JSON.stringify(body))) as never,
				spawnFn: (cmd: any) => {
					cmds.push(cmd);
					return { exited: Promise.resolve(exit), kill: () => {} };
				},
				scriptsDir,
				now: () => 1,
				locateDriver: () => driverAfter,
			},
		};
	};
	const bad = mkDeps({ version: "latest" }, 0, null, mkdtempSync(join(tmpdir(), "wa-cua-inst-")));
	const r1 = await installCuaDriverNow(bad.deps as never);
	expect(r1.state).toBe("failed");
	expect(bad.cmds).toHaveLength(0);
	const good = mkDeps(manifest, 0, "C:/fake/cua-driver.exe", mkdtempSync(join(tmpdir(), "wa-cua-inst-")));
	const r2 = await installCuaDriverNow(good.deps as never);
	expect(r2.state).toBe("done");
	expect(r2.version).toBe("0.73.7");
	expect(good.cmds).toHaveLength(1);
	expect(good.cmds[0]!.args).toContain("-NoAutoStart");
	expect(good.cmds[0]!.env.CUA_DRIVER_RS_DOWNLOAD_BASE_URL).toBe("https://oss.wapiagent.top/cua-driver/");
});

test("locateDriver：WA_CUA_DRIVER_FORCE_MISSING=1 时恒为未安装（E2E 在装了真驱动的机器上也能走安装流程）", async () => {
	const { locateDriver } = await import("../src/cua.extension");
	expect(
		locateDriver({ WA_CUA_DRIVER_FORCE_MISSING: "1", WA_CUA_DRIVER: "C:/real/cua-driver.exe" }, "win32", () => true),
	).toBeNull();
});

test("镜像门：loopback 的 http（127.0.0.1 / localhost）放行供假镜像测试，其余 http 仍拒绝（审查 Important 1）", async () => {
	const { installCuaDriverNow } = await import("../src/cua.extension");
	const manifest = {
		version: "0.73.7",
		tag: "cua-driver-rs-v0.73.7",
		assets: { win32: "cua-driver-rs-0.73.7-windows-x86_64.zip", darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz" },
	};
	const mk = (mirrorUrl: string) => {
		const root = mkdtempSync(join(tmpdir(), "wa-cua-mirror-"));
		const scriptsDir = join(root, "scripts");
		mkdirSync(scriptsDir, { recursive: true });
		for (const f of ["install.ps1", "_install-common.psm1", "install.sh", "_install-rust.sh", "_install-common.sh"])
			writeFileSync(join(scriptsDir, f), "# stub\n", "utf8");
		let fetches = 0;
		const deps = {
			rootDir: root, platform: "win32" as const, env: {}, mirrorUrl, scriptsDir,
			fetchFn: (async () => { fetches++; return new Response(JSON.stringify(manifest)); }) as never,
			spawnFn: () => ({ exited: Promise.resolve(0), kill: () => {} }) as never,
			now: () => 1, locateDriver: () => "C:/fake/cua-driver.exe",
		};
		return { root, deps, fetches: () => fetches };
	};
	for (const ok of ["http://127.0.0.1:9787/", "http://localhost:9787/", "https://oss.wapiagent.top/cua-driver/"]) {
		const t = mk(ok);
		const r = await installCuaDriverNow(t.deps as never);
		expect(r.state).toBe("done");
		expect(t.fetches()).toBe(1);
	}
	const bad = mk("http://insecure.example/");
	const r = await installCuaDriverNow(bad.deps as never);
	expect(r.state).toBe("failed");
	expect(bad.fetches()).toBe(0);
});

test("跨进程互斥：新鲜的锁文件在 → 不发请求不启动、进度不动、不计失败；过期锁 → 清掉后继续（审查 Important 2）", async () => {
	const { installCuaDriverNow, installLockPath } = await import("../src/cua.extension");
	const manifest = {
		version: "0.73.7",
		tag: "cua-driver-rs-v0.73.7",
		assets: { win32: "cua-driver-rs-0.73.7-windows-x86_64.zip", darwin: "cua-driver-rs-0.73.7-darwin-universal.tar.gz" },
	};
	const mk = (root: string, nowMs: number) => {
		const scriptsDir = join(root, "scripts");
		mkdirSync(scriptsDir, { recursive: true });
		for (const f of ["install.ps1", "_install-common.psm1", "install.sh", "_install-rust.sh", "_install-common.sh"])
			writeFileSync(join(scriptsDir, f), "# stub\n", "utf8");
		let fetches = 0;
		const deps = {
			rootDir: root, platform: "win32" as const, env: {}, mirrorUrl: "https://oss.wapiagent.top/cua-driver/", scriptsDir,
			fetchFn: (async () => { fetches++; return new Response(JSON.stringify(manifest)); }) as never,
			spawnFn: () => ({ exited: Promise.resolve(0), kill: () => {} }) as never,
			now: () => nowMs, locateDriver: () => "C:/fake/cua-driver.exe",
		};
		return { deps, fetches: () => fetches };
	};
	// 新鲜锁：另一进程正在安装
	const root1 = mkdtempSync(join(tmpdir(), "wa-cua-lock-"));
	writeFileSync(installLockPath(root1), new Date(9_999_000).toISOString());
	writeFileSync(join(root1, "cua-driver-install.json"), JSON.stringify({ state: "installing", startedAt: "x", updatedAt: new Date(9_999_000).toISOString(), failures: 0 }));
	const t1 = mk(root1, 10_000_000);
	const r1 = await installCuaDriverNow(t1.deps as never);
	expect(t1.fetches()).toBe(0);
	expect(r1.state).toBe("installing");
	expect(existsSync(installLockPath(root1))).toBe(true);
	// 过期锁（写入时间早于超时）→ 清掉并继续
	const root2 = mkdtempSync(join(tmpdir(), "wa-cua-lock-"));
	writeFileSync(installLockPath(root2), new Date(10_000_000 - 11 * 60_000).toISOString());
	const t2 = mk(root2, 10_000_000);
	const r2 = await installCuaDriverNow(t2.deps as never);
	expect(r2.state).toBe("done");
	expect(t2.fetches()).toBe(1);
	expect(existsSync(installLockPath(root2))).toBe(false); // 完成后释放
});
