// cua.extension.ts 纯逻辑单测（先红后绿）：
// 等级文件读写（审查重点 1、5）、指导档曝光白名单、状态条五种文案与颜色、
// 三档提示词、驱动查找（审查重点 4：WA_CUA_DRIVER 显式即裁决、路径含空格/中文原样返回）、根目录解析。
import { test, expect } from "bun:test";
import {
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
