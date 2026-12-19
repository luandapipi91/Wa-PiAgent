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

test("指导档：白名单含会话与只读/打开工具，不再提供 bring_to_front；提示词要求不切前台、后台直接读窗口并一次标完所有步骤", () => {
	const g = exposureFor("guide");
	for (const t of [
		"start_session",
		"end_session",
		"list_sessions",
		"launch_app",
		"set_window_frame",
	]) {
		expect(g.toolExposure![t]).toBe("direct");
	}
	// 用户反馈 guide 会把应用切到前台：把窗口提到最前的工具不再对指导档开放
	expect(g.toolExposure!.bring_to_front).toBeUndefined();
	expect(GUIDE_TOOLS).not.toContain("bring_to_front");
	const p = promptFor("guide")!;
	expect(p).toContain("wa_cua_guide");
	expect(p).toContain("编号");
	expect(p).toContain("launch_app");
	// 不再要求（甚至不再提到）把窗口提到最前；明确说明后台可读（最小化也自动处理、不让用户去点）
	expect(p).not.toContain("bring_to_front");
	expect(p).not.toContain("窗口被挡住就");
	expect(p).not.toContain("点一下任务栏");
	expect(p).not.toContain("让用户点");
	expect(p).toContain("前台");
	expect(p).toContain("最小化");
	expect(p).toContain("不抢焦点");
	// 不要再向用户解释"没有点击权限"
	expect(p).toContain("不要解释");
});

// 最小 PNG 头（仅 IHDR 尺寸）：宽 1568 高 845，贴近用户真机截图
function pngHeader(width: number, height: number): string {
	const hdr = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(hdr, 0);
	hdr.writeUInt32BE(13, 8);
	hdr.write("IHDR", 12, "ascii");
	hdr.writeUInt32BE(width, 16);
	hdr.writeUInt32BE(height, 20);
	return hdr.toString("base64");
}

test("指导标注图：pngSize 解析 IHDR；renderGuideSvg 嵌入截图、每步一个编号锚点、无步骤间连线、note 做 XML 转义", async () => {
	const { pngSize, renderGuideSvg, writeGuideFile } = await import("../src/cua.extension");
	const b64 = pngHeader(640, 360);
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
	// 高度 = 原图 + 底部说明区（两条短说明各占一行）
	expect(svg).toMatch(/<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="640" height="\d+" viewBox="0 0 640 \d+"/);
	expect(svg).toContain("data:image/png;base64,");
	expect(svg.match(/class="wa-anchor" cx="100" cy="200"/)).toHaveLength(1);
	expect(svg.match(/class="wa-anchor" cx="200" cy="200"/)).toHaveLength(1);
	expect(svg).toContain(">1</text>");
	expect(svg).toContain(">2</text>");
	// 去掉相邻步骤之间的斜穿虚线箭头（编号本身就是顺序）
	expect(svg).not.toContain("marker-end");
	expect(svg).not.toContain("stroke-dasharray");
	// 说明文字不再浮在图面上：统一排到图下方白底说明区
	expect(svg).toContain('class="wa-legend-bg" x="0" y="360" width="640"');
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

test("指导标注图布局：密集相邻控件的编号徽章互不重叠、不压其它锚点、不越界（用户截图复现）", async () => {
	const {
		layoutGuide,
		GUIDE_ANCHOR_RADIUS,
		GUIDE_BADGE_RADIUS,
	} = await import("../src/cua.extension");
	const W = 1568, H = 845;
	const steps = [
		{ n: 1, x: 50, y: 55, note: "点左上角的绿色图标回到「腾讯文档-首页」：新建文档、搜索和找回历史文件都在这里。" },
		{ n: 2, x: 78, y: 55, note: "点「+」新开一个标签页；顶部每个标签是一份打开的文档，可随时切换。" },
		{ n: 3, x: 104, y: 55, note: "「开始」：最常用的区域——字体字号、加粗、颜色、对齐、条件格式、筛选、冻结都在这。" },
		{ n: 4, x: 130, y: 55, note: "「插入」：插入图片、图表、透视表，以及 PDF 转换、图片转表格、打印。" },
		{ n: 5, x: 156, y: 55, note: "「数据」：对表格做排序、筛选、数据校验等分析处理。" },
		{ n: 6, x: 182, y: 55, note: "「公式」：插入函数，做求和、平均、条件统计等计算。" },
		{ n: 7, x: 208, y: 55, note: "「协作」：多人编辑时的评论、协作记录等入口。" },
		{ n: 8, x: 1500, y: 100, note: "点「分享」：邀请同事并设置权限（仅查看 / 可编辑）。" },
		{ n: 9, x: 1450, y: 100, note: "点「AI」：唤起智能助手，可帮你写公式、总结和生成内容。" },
		{ n: 10, x: 800, y: 55, note: "这里显示自动保存状态；腾讯文档实时保存，无需手动 Ctrl+S。" },
		{ n: 11, x: 300, y: 840, note: "点底部「+」新建工作表；右键工作表标签可重命名、复制或删除。" },
	];
	const layout = layoutGuide({ width: W, height: H, steps });
	// 锚点保持原截图像素坐标（仅贴边/越界时向图内收到留出一个圈半径的位置，圈不被裁）
	const clamp = (v: number, max: number) => Math.min(Math.max(v, GUIDE_ANCHOR_RADIUS), max - GUIDE_ANCHOR_RADIUS);
	expect(layout.anchors.map((a) => [a.n, a.x, a.y])).toEqual(
		steps.map((s) => [s.n, clamp(s.x, W), clamp(s.y, H)]),
	);
	// 前 10 步坐标正常，原样保留；第 11 步贴底，锚点收进图内一个圈半径
	expect(layout.anchors[10]).toMatchObject({ x: 300, y: H - GUIDE_ANCHOR_RADIUS });
	expect(layout.badges).toHaveLength(steps.length);
	for (const b of layout.badges) {
		// 徽章完整落在截图范围内（贴边的 8/9/11 也不被裁掉）
		expect(b.x).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		expect(b.x).toBeLessThanOrEqual(W - GUIDE_BADGE_RADIUS);
		expect(b.y).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		expect(b.y).toBeLessThanOrEqual(H - GUIDE_BADGE_RADIUS);
	}
	// 徽章两两不重叠（留 2px 间距）
	for (let i = 0; i < layout.badges.length; i++) {
		for (let j = i + 1; j < layout.badges.length; j++) {
			const a = layout.badges[i]!, b = layout.badges[j]!;
			expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * GUIDE_BADGE_RADIUS + 2);
		}
	}
	// 徽章不压任何一步的锚点圈
	for (const b of layout.badges) {
		for (const a of layout.anchors) {
			expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS + GUIDE_ANCHOR_RADIUS);
		}
	}
});

test("指导标注图布局：贴边/越界锚点的徽章仍在图内；无 note 不加说明区；长说明自动换行且每行不超宽", async () => {
	const {
		layoutGuide,
		wrapGuideText,
		estimateTextWidth,
		GUIDE_ANCHOR_RADIUS,
		GUIDE_BADGE_RADIUS,
		GUIDE_LEGEND_FONT_SIZE,
		GUIDE_LEGEND_LINE_HEIGHT,
	} = await import("../src/cua.extension");
	const W = 800, H = 600;
	const edges = [
		{ n: 1, x: 1, y: 1, note: "左上角" },
		{ n: 2, x: W - 1, y: 1, note: "右上角" },
		{ n: 3, x: W - 1, y: H - 1, note: "右下角" },
		{ n: 4, x: 1, y: H - 1, note: "左下角" },
		{ n: 5, x: -20, y: 300, note: "越界坐标贴到图内" },
	];
	const layout = layoutGuide({ width: W, height: H, steps: edges });
	// 越界坐标向图内收，且锚点圈整体留在图内
	expect(layout.anchors[0]).toMatchObject({ x: GUIDE_ANCHOR_RADIUS, y: GUIDE_ANCHOR_RADIUS });
	expect(layout.anchors[4]).toMatchObject({ x: GUIDE_ANCHOR_RADIUS, y: 300 });
	for (const a of layout.anchors) {
		expect(a.x).toBeGreaterThanOrEqual(GUIDE_ANCHOR_RADIUS);
		expect(a.x).toBeLessThanOrEqual(W - GUIDE_ANCHOR_RADIUS);
		expect(a.y).toBeGreaterThanOrEqual(GUIDE_ANCHOR_RADIUS);
		expect(a.y).toBeLessThanOrEqual(H - GUIDE_ANCHOR_RADIUS);
	}
	for (const b of layout.badges) {
		expect(b.x).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		expect(b.x).toBeLessThanOrEqual(W - GUIDE_BADGE_RADIUS);
		expect(b.y).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		expect(b.y).toBeLessThanOrEqual(H - GUIDE_BADGE_RADIUS);
	}

	// 无 note：不加说明区，总高度 = 原图高度
	const bare = layoutGuide({ width: 640, height: 360, steps: [{ n: 1, x: 100, y: 200 }, { n: 2, x: 200, y: 200 }] });
	expect(bare.legend.height).toBe(0);
	expect(bare.legend.items).toEqual([]);
	expect(bare.totalHeight).toBe(360);

	// 长说明：自动换行、逐行不超宽、说明条目纵向排开互不重叠
	const long = "这是一段非常长的说明文字，用来验证标注图的说明区会自动换行并且每一行都不会超过可用宽度，Or maybe a really long English explanation as well.";
	const l2 = layoutGuide({
		width: W,
		height: H,
		steps: [
			{ n: 1, x: 400, y: 100, note: long },
			{ n: 2, x: 400, y: 200, note: "短说明\n带换行" },
		],
	});
	expect(l2.legend.items.map((i) => i.n)).toEqual([1, 2]);
	const [it1, it2] = l2.legend.items;
	expect(it1!.lines.length).toBeGreaterThan(1);
	for (const line of it1!.lines) {
		expect(estimateTextWidth(line, GUIDE_LEGEND_FONT_SIZE)).toBeLessThanOrEqual(l2.legend.textMaxWidth);
	}
	expect(it2!.lines).toEqual(["短说明", "带换行"]);
	expect(it2!.top).toBeGreaterThanOrEqual(it1!.top + it1!.lines.length * GUIDE_LEGEND_LINE_HEIGHT);
	expect(l2.legend.height).toBeGreaterThanOrEqual(it2!.top + it2!.lines.length * GUIDE_LEGEND_LINE_HEIGHT);
	expect(l2.totalHeight).toBe(H + l2.legend.height);

	// wrapGuideText：中文逐字可断；超长英文词硬切；换行不丢字
	expect(wrapGuideText("一二三四五六", 40, 20)).toEqual(["一二", "三四", "五六"]);
	const wrapped = wrapGuideText("supercalifragilisticexpialidocious", 80, 20);
	expect(wrapped.length).toBeGreaterThan(1);
	expect(wrapped.join("")).toBe("supercalifragilisticexpialidocious");
	for (const line of wrapped) expect(estimateTextWidth(line, 20)).toBeLessThanOrEqual(80);
	expect(wrapGuideText("alpha beta gamma", 70, 20).every((l) => !l.startsWith(" ") && !l.endsWith(" "))).toBe(true);
});

test("createWindowControl：非 Windows 平台不动窗口（restore 返回未恢复、minimize 不抛错）", async () => {
	const { createWindowControl } = await import("../src/cua.extension");
	const wc = createWindowControl("linux");
	expect(await wc.restoreMinimized(12345, 678)).toEqual({ restored: false });
	await wc.minimizeInactive(12345);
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
