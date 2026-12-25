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
	readLanguage,
	exposureFor,
	formatStatus,
	promptFor,
	locateDriver,
	rootDirFromEnv,
	supportsLegacyMcpFlag,
	mcpServerArgs,
} from "../src/cua.extension";

test("parseLevelArg：三档大小写不敏感、on 等同 guide；空/非法 → null", () => {
	expect(LEVELS).toEqual(["auto", "guide", "off"]);
	expect(parseLevelArg("guide")).toBe("guide");
	expect(parseLevelArg("AUTO")).toBe("auto");
	expect(parseLevelArg("Off")).toBe("off");
	expect(parseLevelArg("on")).toBe("guide"); // 别名：on = guide
	expect(parseLevelArg("ON")).toBe("guide");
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

test("exposureFor：guide 服务级 hidden + 白名单精确名 direct；auto 服务级 codemode", () => {
	const g = exposureFor("guide");
	expect(g.exposure).toBe("hidden");
	expect(Object.keys(g.toolExposure!).sort()).toEqual([...GUIDE_TOOLS].sort());
	for (const v of Object.values(g.toolExposure!)) expect(v).toBe("direct");
	expect(g.toolExposure!.click).toBeUndefined();
	const a = exposureFor("auto");
	expect(a.exposure).toBe("codemode");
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

test("readLanguage：读 settings.json 的 language；缺失/非法/损坏 → zh（默认回落）", () => {
	const root = mkdtempSync(join(tmpdir(), "wa-cua-lang-"));
	try {
		expect(readLanguage(root)).toBe("zh"); // 文件缺失
		writeFileSync(join(root, "settings.json"), JSON.stringify({ language: "en" }));
		expect(readLanguage(root)).toBe("en");
		writeFileSync(join(root, "settings.json"), JSON.stringify({ language: "zh" }));
		expect(readLanguage(root)).toBe("zh");
		writeFileSync(join(root, "settings.json"), JSON.stringify({ language: "fr" }));
		expect(readLanguage(root)).toBe("zh"); // 白名单外
		writeFileSync(join(root, "settings.json"), "{ broken");
		expect(readLanguage(root)).toBe("zh"); // 损坏 JSON
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("formatStatus：英文界面输出英文文案，颜色与中文一致", () => {
	expect(formatStatus({ kind: "level", level: "auto" }, "en")).toBe(
		"🖥 \x1b[38;2;74;222;128mAutomation · Auto\x1b[0m",
	);
	expect(formatStatus({ kind: "level", level: "guide" }, "en")).toContain(
		"Automation · Guide",
	);
	expect(formatStatus({ kind: "level", level: "off" }, "en")).toContain(
		"Automation · Off",
	);
	expect(formatStatus({ kind: "driverMissing" }, "en")).toContain(
		"Automation · Driver not installed",
	);
	expect(formatStatus({ kind: "conflict" }, "en")).toContain(
		"Automation · Driver in use by another extension",
	);
	expect(formatStatus({ kind: "registerFailed" }, "en")).toContain(
		"Automation · Driver registration failed",
	);
	expect(formatStatus({ kind: "installing" }, "en")).toContain(
		"Automation · Installing driver…",
	);
	expect(formatStatus({ kind: "installFailed" }, "en")).toContain(
		"Automation · Driver installation failed",
	);
	expect(formatStatus({ kind: "needsPermission" }, "en")).toContain(
		"Automation · Driver needs permission",
	);
	expect(formatStatus({ kind: "installing" }, "en")).toContain(
		"\x1b[38;2;251;191;36m",
	);
	expect(formatStatus({ kind: "installFailed" }, "en")).toContain(
		"\x1b[38;2;239;68;68m",
	);
});

test("promptFor：off → undefined；auto/guide 含关键约束（后台不占键鼠 / codemode 先 describeNamespace）", () => {
	expect(promptFor("off")).toBeUndefined();
	for (const level of ["auto", "guide"] as const) {
		expect(promptFor(level)).toContain("不占用用户的鼠标和键盘");
	}
	expect(promptFor("auto")).toContain("mcp__cua_driver__");
	expect(promptFor("auto")).toContain("tools.mcp__cua_driver__");
	expect(promptFor("auto")).toContain('describeNamespace("mcp__cua_driver")');
	expect(promptFor("auto")).toContain("codemode");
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
	// 图上只放短标签（≤12 字），完整说明留给编号清单——原版标注图能保持清爽的关键
	expect(p).toContain("短标题：说明");
	expect(p).toContain("右侧说明面板");
	// 框的形状（圆/椭圆/圆角矩形）与虚线框、控件宽高
	expect(p).toContain("screenshot_frame.width");
	expect(p).toContain("圆角矩形");
	expect(p).toContain("dashed: true");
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

// 用户当前图 1 的真实 9 步（2026-12-19 08:26 腾讯文档首页，1568×845）
const FIG1_STEPS = [
	{ n: 1, x: 91, y: 97, note: "点「新建」，选在线文档 / 表格 / 幻灯片 / 收集表等类型" },
	{ n: 2, x: 91, y: 137, note: "点「上传」，把本地 Word / Excel / PPT 导入成在线文档" },
	{ n: 3, x: 420, y: 56, note: "搜索框：按名称找文档，也能搜模板、文库和工具" },
	{ n: 4, x: 730, y: 128, note: "点「模板」：用现成模板快速开一份文档（旁边是文库）" },
	{ n: 5, x: 320, y: 268, note: "「最近文档」列表：点文档名即可打开继续编辑或协作" },
	{ n: 6, x: 91, y: 241, note: "左侧「云盘」：按文件夹分类管理自己的文档" },
	{ n: 7, x: 91, y: 272, note: "「本地文件」：浏览电脑里的本地文档，可直接打开或上传" },
	{ n: 8, x: 91, y: 303, note: "「回收站」：误删的文档到这里找回" },
	{ n: 9, x: 1541, y: 56, note: "点右上角「AI」：打开 AI 助手，帮你写文档、做表、总结" },
];

test("指导标注图：pngSize 解析 IHDR；renderGuideSvg 输出「截图 + 右侧说明面板」——红圈/编号徽章在截图上、面板红字标题+黑字说明、note 拆标题说明并做 XML 转义", async () => {
	const { pngSize, renderGuideSvg, layoutGuide, writeGuideFile } = await import("../src/cua.extension");
	const b64 = pngHeader(640, 360);
	expect(pngSize(b64)).toEqual({ width: 640, height: 360 });
	expect(pngSize("AAAA")).toBeNull();

	const steps = [
		{ n: 1, x: 100, y: 200, note: "点「6」：按一下" },
		{ n: 2, x: 200, y: 200, note: "点 × & <清零>" },
	];
	const layout = layoutGuide({ width: 640, height: 360, steps });
	expect(layout.totalWidth).toBe(640 + layout.panel.width);
	expect(layout.totalHeight).toBe(360);

	const svg = renderGuideSvg({ imageBase64: b64, mimeType: "image/png", steps });
	expect(svg).toContain(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${layout.totalWidth}" height="${layout.totalHeight}" viewBox="0 0 ${layout.totalWidth} ${layout.totalHeight}">`,
	);
	expect(svg).toContain("data:image/png;base64,");
	// 右侧白底说明面板 + 分隔线
	expect(svg).toContain(`<rect class="wa-panel-bg" x="640" y="0" width="${layout.panel.width}" height="${layout.totalHeight}" fill="#ffffff"/>`);
	expect(svg).toContain('class="wa-panel-divider" x1="640"');
	// 截图上的标注框（不传 w/h 默认红圈 r24）与编号徽章（在框外右上，与框之间有小箭头）
	expect(svg.match(/class="wa-frame" data-step="1" data-shape="circle" cx="100" cy="200" r="24"/)).toHaveLength(1);
	expect(svg.match(/class="wa-frame" data-step="2" data-shape="circle" cx="200" cy="200" r="24"/)).toHaveLength(1);
	expect(svg.match(/class="wa-badge"/g)).toHaveLength(2);
	expect(svg).toContain(">1</text>");
	expect(svg).toContain(">2</text>");
	// 标注框与编号徽章之间的小箭头 + 箭头 marker
	expect(svg).toContain('<marker id="waBadgeArrow"');
	expect(svg.match(/class="wa-arrow" data-step="/g)).toHaveLength(2);
	expect(svg).toContain('marker-end="url(#waBadgeArrow)"');
	// 说明文字只在右侧面板里：红字粗体标题 + 黑字说明
	expect(svg).toContain('class="wa-panel-title"');
	expect(svg).toContain(`font-size="${21}" font-weight="700" fill="#ef4444"`);
	expect(svg).toContain('class="wa-panel-desc"');
	expect(svg).toContain('font-size="18" font-weight="400" fill="#1f2937"');
	expect(svg).toContain(">点「6」</text>");
	expect(svg).toContain(">按一下</text>");
	// 无标点的整句当标题；XML 转义
	expect(svg).toContain(">点 × &amp; &lt;清零&gt;</text>");
	expect(svg).not.toContain("× & <");
	// 截图上不再有任何说明文字（除了编号数字之外没有 wa-panel 之外的长文本）——由 panel-item 分组承载
	expect(svg.match(/<g class="wa-panel-item" data-step="/g)).toHaveLength(2);
	// 不再画旧版底部说明区/旧步骤连线箭头
	expect(svg).not.toContain("wa-legend");
	expect(svg).not.toContain("waCuaArrow");

	const root = mkdtempSync(join(tmpdir(), "wa-cua-guide-"));
	try {
		const p = writeGuideFile(root, svg);
		expect(p.startsWith(join(root, ".wa-pi", "wa-cua-guide").replace(/\\/g, "/"))).toBe(true);
		expect(readFileSync(p, "utf8")).toContain("<svg");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("指导标注图布局（参考图样式）：用户图 1 的 9 步 → 右侧白底面板占 ~32% 宽、按编号逐条排红标题+黑说明、纵向不重叠、与截图等高", async () => {
	const {
		layoutGuide,
		estimateTextWidth,
		GUIDE_PANEL_PADDING_TOP,
		GUIDE_PANEL_PADDING_BOTTOM,
	} = await import("../src/cua.extension");
	const W = 1568, H = 845;
	const l = layoutGuide({ width: W, height: H, steps: FIG1_STEPS });
	expect(l.width).toBe(W);
	expect(l.height).toBe(H);
	expect(l.panel.x).toBe(W);
	expect(l.panel.width).toBe(502); // round(1568*0.32)
	expect(l.totalWidth).toBe(W + 502);
	expect(l.totalHeight).toBe(H); // 9 条单行说明装得下，和截图等高
	expect(l.panel.height).toBe(l.totalHeight);
	expect(l.anchors.map((a) => [a.n, a.x, a.y])).toEqual(FIG1_STEPS.map((s) => [s.n, s.x, s.y]));

	// 每条：编号一一对应、标题/说明拆对
	expect(l.panel.items.map((i) => i.n)).toEqual(FIG1_STEPS.map((s) => s.n));
	const first = l.panel.items[0]!;
	expect(first.top).toBe(GUIDE_PANEL_PADDING_TOP);
	expect(first.titleLines).toEqual(["点「新建」"]);
	expect(first.descLines).toEqual(["选在线文档 / 表格 / 幻灯片 / 收集表等类型"]);
	const titles = l.panel.items.map((i) => i.titleLines.join(""));
	expect(titles).toEqual([
		"点「新建」", "点「上传」", "搜索框", "点「模板」", "「最近文档」列表",
		"左侧「云盘」", "「本地文件」", "「回收站」", "点右上角「AI」",
	]);
	// 每条：每行不超面板文字宽度；标题在上、说明在下；条目纵向排开互不重叠
	for (let i = 0; i < l.panel.items.length; i++) {
		const it = l.panel.items[i]!;
		expect(it.titleLines.length).toBeGreaterThanOrEqual(1);
		for (const line of it.titleLines) {
			expect(estimateTextWidth(line, 21)).toBeLessThanOrEqual(l.panel.textMaxWidth);
		}
		for (const line of it.descLines) {
			expect(estimateTextWidth(line, 18)).toBeLessThanOrEqual(l.panel.textMaxWidth);
		}
		const titleBottom = it.top + it.titleLines.length * 29;
		if (it.descLines.length > 0) {
			expect(it.descBaselineY!).toBeGreaterThan(titleBottom);
			expect(it.badgeCenterY).toBeGreaterThanOrEqual(it.top);
			expect(it.badgeCenterY).toBeLessThan(titleBottom);
		}
		const bottom = titleBottom + it.descLines.length * 27;
		const next = l.panel.items[i + 1];
		if (next) expect(next.top).toBeGreaterThanOrEqual(bottom);
		else expect(bottom).toBeLessThanOrEqual(l.totalHeight - GUIDE_PANEL_PADDING_BOTTOM);
	}
});

test("指导标注图布局：截图区只画红圈+编号徽章（不再有图上说明文字）——徽章默认原版右上角、互不重叠、不越界；无 note 时面板为空", async () => {
	const { layoutGuide, GUIDE_BADGE_RADIUS, GUIDE_ANCHOR_RADIUS } = await import("../src/cua.extension");
	const W = 1568, H = 845;
	const l = layoutGuide({ width: W, height: H, steps: FIG1_STEPS });
	expect(l.anchors[0]).toEqual({ n: 1, x: 91, y: 97 });
	expect(l.badges).toHaveLength(9);
	for (const b of l.badges) {
		expect(b.x).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		expect(b.x).toBeLessThanOrEqual(W - GUIDE_BADGE_RADIUS);
		expect(b.y).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		expect(b.y).toBeLessThanOrEqual(H - GUIDE_BADGE_RADIUS);
	}
	for (let i = 0; i < l.badges.length; i++) {
		for (let j = i + 1; j < l.badges.length; j++) {
			const a = l.badges[i]!, b = l.badges[j]!;
			expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * GUIDE_BADGE_RADIUS + 2);
		}
	}
	// 徽章默认在标注框右上方外侧（与框留出画箭头的间隙）：1 号锚点 (91,97) 默认红圈 r24 → 徽章中心在 45° 方向距圆心 24+16+20=60 → (133,55)
	expect(l.frames[0]).toMatchObject({ n: 1, shape: "circle", r: 24, dashed: false });
	expect(l.badges.find((b) => b.n === 1)).toEqual({ n: 1, x: 133, y: 55 });
	// 锚点圈半径/默认样式常量
	expect(GUIDE_ANCHOR_RADIUS).toBe(24);
	expect(GUIDE_BADGE_RADIUS).toBe(16);

	// 没有 note：不产生面板条目，但整体仍是「截图 + 空白面板」
	const bare = layoutGuide({ width: 640, height: 360, steps: [{ n: 1, x: 100, y: 200 }, { n: 2, x: 200, y: 200 }] });
	expect(bare.panel.items).toEqual([]);
	expect(bare.panel.width).toBe(300);
	expect(bare.totalWidth).toBe(940);
	expect(bare.totalHeight).toBe(360);
});

test("splitNoteParts 拆标题/说明；面板自动换行、条目多时整体加高；贴边/越界锚点与徽章不越界；wrapGuideText 行为不变", async () => {
	const {
		splitNoteParts,
		layoutGuide,
		wrapGuideText,
		estimateTextWidth,
		GUIDE_PANEL_TITLE_FONT_SIZE,
		GUIDE_PANEL_DESC_FONT_SIZE,
		GUIDE_PANEL_PADDING_BOTTOM,
	} = await import("../src/cua.extension");
	// 标题/说明拆分：冒号、分号、逗号、破折号
	expect(splitNoteParts("点「新建」，选在线文档 / 表格 / 幻灯片 / 收集表等类型")).toEqual({
		title: "点「新建」",
		desc: "选在线文档 / 表格 / 幻灯片 / 收集表等类型",
	});
	expect(splitNoteParts("搜索框：按名称找文档。")).toEqual({ title: "搜索框", desc: "按名称找文档。" });
	expect(splitNoteParts("点「+」新开一个标签页；顶部每个标签可切换")).toEqual({
		title: "点「+」新开一个标签页",
		desc: "顶部每个标签可切换",
	});
	expect(splitNoteParts("「开始」——最常用的区域")).toEqual({ title: "「开始」", desc: "最常用的区域" });
	// 无标点 → 整句当标题
	expect(splitNoteParts("点 × & <清零>")).toEqual({ title: "点 × & <清零>", desc: "" });
	// 标题过长（>28 字）→ 不拆，整句当标题
	const longNoPunct = "这是一个没有任何标点而且长度明显超过二十八个字符所以整句话都只能当作标题来换行显示的说明文字";
	expect(splitNoteParts(longNoPunct)).toEqual({ title: longNoPunct, desc: "" });

	// 贴边/越界锚点：夹进画面，徽章与面板条目都在画布内
	const E = 800, F = 600;
	const edges = [
		{ n: 1, x: 1, y: 1, note: "左上角" },
		{ n: 2, x: E - 1, y: 1, note: "右上角：说明" },
		{ n: 3, x: E - 1, y: F - 1, note: "右下角" },
		{ n: 4, x: 1, y: F - 1, note: "左下角" },
		{ n: 5, x: -20, y: 300, note: "越界坐标" },
	];
	const el = layoutGuide({ width: E, height: F, steps: edges });
	expect(el.anchors[0]).toMatchObject({ x: 1, y: 1 });
	expect(el.anchors[4]).toMatchObject({ x: 0, y: 300 });
	for (const b of el.badges) {
		expect(b.x).toBeGreaterThanOrEqual(0);
		expect(b.x).toBeLessThanOrEqual(E);
		expect(b.y).toBeGreaterThanOrEqual(0);
		expect(b.y).toBeLessThanOrEqual(F);
	}
	for (let i = 0; i < el.panel.items.length; i++) {
		const it = el.panel.items[i]!;
		const bottom = it.top + it.titleLines.length * 29 + it.descLines.length * 27;
		const next = el.panel.items[i + 1];
		if (next) expect(next.top).toBeGreaterThanOrEqual(bottom);
		else expect(bottom).toBeLessThanOrEqual(el.totalHeight - GUIDE_PANEL_PADDING_BOTTOM);
	}

	// 长说明：自动换行、每行不超面板文字宽度；条目多时整体加高（totalHeight > 截图高度）
	const longDesc = "很长的说明文字".repeat(40);
	const manySteps = [
		{ n: 1, x: 400, y: 100, note: "长说明： " + longDesc },
		{ n: 2, x: 400, y: 200, note: "另一条：短说明" },
	];
	const l2 = layoutGuide({ width: E, height: F, steps: manySteps });
	const it0 = l2.panel.items[0]!;
	expect(it0.titleLines).toEqual(["长说明"]);
	expect(it0.descLines.length).toBeGreaterThan(1);
	for (const line of it0.descLines) {
		expect(estimateTextWidth(line, GUIDE_PANEL_DESC_FONT_SIZE)).toBeLessThanOrEqual(l2.panel.textMaxWidth);
	}
	for (const line of it0.titleLines) {
		expect(estimateTextWidth(line, GUIDE_PANEL_TITLE_FONT_SIZE)).toBeLessThanOrEqual(l2.panel.textMaxWidth);
	}
	expect(l2.totalHeight).toBeGreaterThan(F);
	expect(l2.panel.height).toBe(l2.totalHeight);
	const it1 = l2.panel.items[1]!;
	expect(it1.top).toBeGreaterThanOrEqual(it0.top + it0.titleLines.length * 29 + it0.descLines.length * 27);
	expect(it1.top + 29 + 27).toBeLessThanOrEqual(l2.totalHeight - GUIDE_PANEL_PADDING_BOTTOM);

	// wrapGuideText：中文逐字可断；超长英文词硬切；换行不丢字
	expect(wrapGuideText("一二三四五六", 40, 20)).toEqual(["一二", "三四", "五六"]);
	const wrapped = wrapGuideText("supercalifragilisticexpialidocious", 80, 20);
	expect(wrapped.length).toBeGreaterThan(1);
	expect(wrapped.join("")).toBe("supercalifragilisticexpialidocious");
	for (const line of wrapped) expect(estimateTextWidth(line, 20)).toBeLessThanOrEqual(80);
	expect(wrapGuideText("alpha beta gamma", 70, 20).every((l) => !l.startsWith(" ") && !l.endsWith(" "))).toBe(true);
});

test("指导标注图布局：标注框支持圆/椭圆/圆角矩形与虚线，且每个徽章到框边都有连接小箭头", async () => {
	const { layoutGuide, renderGuideSvg, GUIDE_BADGE_RADIUS, GUIDE_FRAME_PADDING: PAD } = await import("../src/cua.extension");
	const steps = [
		{ n: 1, x: 200, y: 200, w: 40, h: 40, note: "方形：圆" }, // 1:1 → circle r=20+6=26
		{ n: 2, x: 500, y: 200, w: 120, h: 60, note: "长方形：椭圆" }, // 2:1 → ellipse rx=66, ry=36
		{ n: 3, x: 900, y: 200, w: 320, h: 44, dashed: true, note: "很宽：虚线圆角矩形" }, // 7.3:1 → rect 332×56 虚线
		{ n: 4, x: 200, y: 400, shape: "ellipse" as const, note: "显式椭圆" },
		{ n: 5, x: 500, y: 400, shape: "rect" as const, note: "显式矩形" },
		{ n: 6, x: 800, y: 500, note: "默认红圈" },
	];
	const l = layoutGuide({ width: 1568, height: 845, steps });
	const f = (n: number) => l.frames.find((x) => x.n === n)!;
	expect(f(1)).toMatchObject({ shape: "circle", dashed: false, r: 40 / 2 + PAD });
	expect(f(2)).toMatchObject({ shape: "ellipse", rx: 120 / 2 + PAD, ry: 60 / 2 + PAD });
	expect(f(3)).toMatchObject({ shape: "rect", dashed: true, width: 320 + 2 * PAD, height: 44 + 2 * PAD });
	expect(f(4).shape).toBe("ellipse");
	expect(f(5).shape).toBe("rect");
	expect(f(6)).toMatchObject({ shape: "circle", r: 24, dashed: false });

	expect(l.badges).toHaveLength(6);
	expect(l.frames).toHaveLength(6);
	for (const frame of l.frames) {
		const b = l.badges.find((x) => x.n === frame.n)!;
		// 默认方位：徽章在框的右上方外侧
		expect(b.x).toBeGreaterThan(frame.cx);
		expect(b.y).toBeLessThan(frame.cy);
		// 每个徽章都有一条连到框边的小箭头
		expect(frame.arrow).not.toBeNull();
		const a = frame.arrow!;
		// 箭头线从徽章圆心出发（被徽章盖住，视觉上从数字底部连到框边，中间没有断线）
		expect(a.x1).toBe(b.x);
		expect(a.y1).toBe(b.y);
		// 箭头终点落在框的包围盒上（允许 1.2px 外扩描边余量）
		expect(a.x2).toBeGreaterThanOrEqual(frame.left - 2);
		expect(a.x2).toBeLessThanOrEqual(frame.right + 2);
		expect(a.y2).toBeGreaterThanOrEqual(frame.top - 2);
		expect(a.y2).toBeLessThanOrEqual(frame.bottom + 2);
		// 箭头有足够长的可见线段（徽章外沿到框边至少 16px 以上，叠上箭头尖清晰可见）
		expect(Math.hypot(a.x2 - a.x1, a.y2 - a.y1)).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS + 12);
		// 徽章不压框：徽章中心在框包围盒外
		const outside = b.x >= frame.right - 1 || b.x <= frame.left + 1 || b.y >= frame.bottom - 1 || b.y <= frame.top + 1;
		expect(outside).toBe(true);
	}

	const b64 = pngHeader(1568, 845);
	const svg = renderGuideSvg({ imageBase64: b64, mimeType: "image/png", steps });
	expect(svg).toContain('<circle class="wa-frame" data-step="1" data-shape="circle"');
	expect(svg).toContain('<ellipse class="wa-frame" data-step="2" data-shape="ellipse"');
	expect(svg).toContain('<rect class="wa-frame" data-step="3" data-shape="rect" stroke-dasharray="8 6"');
	expect(svg).toContain('<circle class="wa-frame" data-step="6" data-shape="circle" cx="800" cy="500" r="24"');
	expect(svg).toContain('<marker id="waBadgeArrow"');
	expect(svg.match(/class="wa-arrow" data-step="/g)).toHaveLength(6);
	expect(svg.match(/marker-end="url\(#waBadgeArrow\)"/g)).toHaveLength(6);
});

// 用户最新一版截图（2026-12-19 09:17，腾讯文档使用教程，9 步都带 w/h + shape:rect）——徽章一度压到别的步骤的框上
const LATEST_STEPS = [
	{ n: 1, x: 92, y: 98, w: 159, h: 31, shape: "rect" as const, note: "新建文档：点左侧蓝色「新建」→ 选在线文档 / 表格 / 幻灯片 / 智能文档等，从空白开始" },
	{ n: 2, x: 730, y: 129, w: 340, h: 67, shape: "rect" as const, note: "套用模板：不想从零写？点「模板」，按场景挑现成模板直接编辑" },
	{ n: 3, x: 92, y: 138, w: 159, h: 31, shape: "rect" as const, note: "上传本地文件：点「上传」，把电脑里的 Word / Excel / PPT / PDF 转成在线文档" },
	{ n: 4, x: 741, y: 56, w: 1060, h: 32, shape: "rect" as const, note: "搜索：在顶部搜索框输入关键词，可搜文档、模板、文库和工具" },
	{ n: 5, x: 242, y: 195, w: 61, h: 25, shape: "rect" as const, note: "最近文档 & 收藏：默认列出最近查看的文件，点文件名即可打开；切到旁边「收藏」看标星文档" },
	{ n: 6, x: 1219, y: 195, w: 58, h: 25, shape: "rect" as const, note: "筛选：文件多时点「筛选」，按类型、所有者、时间等缩小范围" },
	{ n: 7, x: 92, y: 241, w: 159, h: 28, shape: "rect" as const, note: "云盘：点「云盘」按文件夹管理文档（可新建、移动、共享），左侧小箭头可展开子目录" },
	{ n: 8, x: 92, y: 303, w: 159, h: 28, shape: "rect" as const, note: "回收站：文件误删了到这里找回；确认不要的文档也可在此彻底删除" },
	{ n: 9, x: 1424, y: 745, w: 249, h: 40, shape: "rect" as const, note: "AI 助手：在右侧输入框描述需求（如“帮我写本周周报”），回车或点发送即可生成 / 处理" },
];

test("指导标注图布局：徽章避让所有步骤的标注框（用户最新 9 步 rect 数据，不再出现数字压到别的框上）；箭头线从数字连到框边", async () => {
	const { layoutGuide, GUIDE_BADGE_RADIUS } = await import("../src/cua.extension");
	const l = layoutGuide({ width: 1568, height: 845, steps: LATEST_STEPS });
	expect(l.frames).toHaveLength(9);
	const distToFrame = (x: number, y: number, f: (typeof l.frames)[number]) => {
		const nx = Math.min(Math.max(x, f.left), f.right);
		const ny = Math.min(Math.max(y, f.top), f.bottom);
		return Math.hypot(x - nx, y - ny);
	};
	for (const b of l.badges) {
		const own = l.frames.find((f) => f.n === b.n)!;
		// 徽章不压自己的框
		expect(distToFrame(b.x, b.y, own)).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		// 也不压任何别的步骤的框（修复：用户截图里 1/2/7 号徽章曾压到搜索框/最近文档框）
		for (const other of l.frames) {
			if (other === own) continue;
			expect(distToFrame(b.x, b.y, other)).toBeGreaterThanOrEqual(GUIDE_BADGE_RADIUS);
		}
		// 箭头线从徽章圆心连到框边，长度足够（> 徽章半径，保证框和数字之间有一截清楚的连线+箭头）
		const a = own.arrow!;
		expect(a).not.toBeNull();
		expect(a.x1).toBe(b.x);
		expect(a.y1).toBe(b.y);
		expect(Math.hypot(a.x2 - a.x1, a.y2 - a.y1)).toBeGreaterThan(GUIDE_BADGE_RADIUS + 10);
	}
	// 徽章两两不重叠
	for (let i = 0; i < l.badges.length; i++) {
		for (let j = i + 1; j < l.badges.length; j++) {
			const a = l.badges[i]!, b = l.badges[j]!;
			expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * GUIDE_BADGE_RADIUS + 2);
		}
	}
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

// 0.84.1 起 `cua-driver mcp` 默认只暴露打包面（apps/computer/browser/recording）；
// 旧工具面（list_windows/get_window_state/type_text…）要加 --legacy-mcp 才给。
// 旧驱动不认识该参数，所以按 help 文本探测，不能无脑加。
test("supportsLegacyMcpFlag：按 `mcp --help` 是否列出 --legacy-mcp 判定", () => {
	expect(
		supportsLegacyMcpFlag(
			"Options:\n  --legacy-mcp                      Serve the full legacy tool surface\n",
		),
	).toBe(true);
	expect(
		supportsLegacyMcpFlag("Run the stdio MCP server.\nOptions:\n  --socket <string>\n"),
	).toBe(false);
	expect(supportsLegacyMcpFlag("")).toBe(false);
});

test("mcpServerArgs：只有支持该参数时才带上，旧驱动保持原样", () => {
	expect(mcpServerArgs(true)).toEqual(["mcp", "--legacy-mcp"]);
	expect(mcpServerArgs(false)).toEqual(["mcp"]);
});

test("parseDriverVersion / compareDriverVersions：解析 --version 输出并按数值逐段比较", async () => {
	const { parseDriverVersion, compareDriverVersions } = await import("../src/cua.extension");
	expect(parseDriverVersion("cua-driver 0.84.1\n")).toBe("0.84.1");
	expect(parseDriverVersion("cua-driver v0.86.0")).toBe("0.86.0");
	expect(parseDriverVersion("no version here")).toBeNull();
	expect(compareDriverVersions("0.84.1", "0.86.0")).toBeLessThan(0);
	expect(compareDriverVersions("0.86.0", "0.86.0")).toBe(0);
	expect(compareDriverVersions("0.9.0", "0.10.0")).toBeLessThan(0);
	expect(compareDriverVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
});

test("ensureCuaDriver 自动升级：已装旧版 → 按 latest.json 版本跑安装脚本，复核版本并记 upgrading；已是最新 → 不动", async () => {
	const { ensureCuaDriver, readInstallProgress } = await import("../src/cua.extension");
	const manifest = {
		version: "0.86.0",
		tag: "cua-driver-rs-v0.86.0",
		assets: {
			win32: "cua-driver-rs-0.86.0-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.86.0-darwin-universal.tar.gz",
		},
	};
	const root = mkdtempSync(join(tmpdir(), "wa-cua-upg-"));
	try {
		const scriptsDir = join(root, "scripts");
		mkdirSync(scriptsDir, { recursive: true });
		for (const f of ["install.ps1", "_install-common.psm1", "install.sh", "_install-rust.sh", "_install-common.sh"])
			writeFileSync(join(scriptsDir, f), "# stub\n", "utf8");
		let version = "0.84.1";
		let spawns = 0;
		let fetches = 0;
		const cmds: any[] = [];
		const deps = {
			rootDir: root, platform: "win32" as const, env: {}, mirrorUrl: "https://oss.wapiagent.top/cua-driver/", scriptsDir,
			fetchFn: (async () => { fetches++; return new Response(JSON.stringify(manifest)); }) as never,
			spawnFn: (cmd: any) => {
				cmds.push(cmd);
				spawns++;
				version = manifest.version;
				return { exited: Promise.resolve(0), kill: () => {} } as never;
			},
			now: () => 10_000_000,
			locateDriver: () => "C:/fake/cua-driver.exe",
			driverVersionFn: () => version,
		};
		const r = await ensureCuaDriver(deps as never);
		expect(r?.state).toBe("done");
		expect(r?.version).toBe("0.86.0");
		expect(r?.upgrading).toBe(true);
		expect(r?.upgradedFrom).toBe("0.84.1");
		expect(r?.failures).toBe(0);
		expect(spawns).toBe(1);
		expect(fetches).toBe(1);
		expect(cmds[0].args).toContain("-Release");
		expect(cmds[0].args).toContain("0.86.0");
		expect(readInstallProgress(root)).toMatchObject({ state: "done", version: "0.86.0", upgrading: true, upgradedFrom: "0.84.1" });
		// 已是最新：只读 latest.json 比对，不再下载/启动安装
		expect(await ensureCuaDriver(deps as never)).toBeNull();
		expect(spawns).toBe(1);
		expect(fetches).toBe(2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ensureCuaDriver 升级边界：读不出版本/查不到 latest.json 保持现状；脚本退出 0 但版本没变 → failed", async () => {
	const { ensureCuaDriver, readInstallProgress } = await import("../src/cua.extension");
	const manifest = {
		version: "0.86.0",
		tag: "cua-driver-rs-v0.86.0",
		assets: {
			win32: "cua-driver-rs-0.86.0-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.86.0-darwin-universal.tar.gz",
		},
	};
	const mk = (opts: { version?: string | null; fetchFail?: boolean; exit?: number }) => {
		const root = mkdtempSync(join(tmpdir(), "wa-cua-upg-"));
		const scriptsDir = join(root, "scripts");
		mkdirSync(scriptsDir, { recursive: true });
		for (const f of ["install.ps1", "_install-common.psm1", "install.sh", "_install-rust.sh", "_install-common.sh"])
			writeFileSync(join(scriptsDir, f), "# stub\n", "utf8");
		let fetches = 0;
		let spawns = 0;
		const deps = {
			rootDir: root, platform: "win32" as const, env: {}, mirrorUrl: "https://oss.wapiagent.top/cua-driver/", scriptsDir,
			fetchFn: (async () => {
				fetches++;
				if (opts.fetchFail) throw new Error("offline");
				return new Response(JSON.stringify(manifest));
			}) as never,
			spawnFn: () => {
				spawns++;
				return { exited: Promise.resolve(opts.exit ?? 0), kill: () => {} } as never;
			},
			now: () => 10_000_000,
			locateDriver: () => "C:/fake/cua-driver.exe",
			driverVersionFn: () => opts.version ?? null,
		};
		return { root, deps, fetches: () => fetches, spawns: () => spawns };
	};
	// 读不出版本（自定义/异常驱动）：不查也不动
	const unknown = mk({ version: null });
	expect(await ensureCuaDriver(unknown.deps as never)).toBeNull();
	expect(unknown.fetches()).toBe(0);
	expect(unknown.spawns()).toBe(0);
	rmSync(unknown.root, { recursive: true, force: true });
	// 查不到 latest.json：不升级也不计失败
	const offline = mk({ version: "0.84.1", fetchFail: true });
	expect(await ensureCuaDriver(offline.deps as never)).toBeNull();
	expect(offline.spawns()).toBe(0);
	expect(readInstallProgress(offline.root)).toBeNull();
	rmSync(offline.root, { recursive: true, force: true });
	// 脚本退出 0 但驱动版本仍是旧的：复核拦下
	const stuck = mk({ version: "0.84.1", exit: 0 });
	const r = await ensureCuaDriver(stuck.deps as never);
	expect(r?.state).toBe("failed");
	expect(r?.message).toContain("升级后驱动版本仍为 0.84.1");
	expect(r?.upgrading).toBe(true);
	expect(r?.failures).toBe(1);
	rmSync(stuck.root, { recursive: true, force: true });
});

test("formatStatus：updating 显示「驱动升级中…」/「Updating driver…」（琥珀色，非红色告警）", async () => {
	expect(formatStatus({ kind: "updating" }, "zh")).toContain("驱动升级中…");
	const en = formatStatus({ kind: "updating" }, "en");
	expect(en).toContain("Updating driver…");
	expect(en).toContain("\x1b[38;2;251;191;36m");
});
