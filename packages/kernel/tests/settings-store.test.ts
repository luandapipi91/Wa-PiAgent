import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WA_PI_DIR } from "@wa-pi/shared";
import {
	BASE_DELAY_MAX_MS,
	BASE_DELAY_MIN_MS,
	MAX_RETRIES_LIMIT,
	RETRY_DEFAULTS,
	DEFAULT_HTTP_IDLE_TIMEOUT_MS,
	loadRetrySettings,
	saveRetrySettings,
	loadHttpIdleTimeoutMs,
	saveHttpIdleTimeoutMs,
	ensureHttpIdleTimeout,
	loadLanguage,
	saveLanguage,
	loadSessionDir,
	saveSessionDir,
	resolveSessionsDir,
} from "../src/settings-store";
import { errorCodeOf } from "./helpers/kernel-error-code";

// settings-store 直接读写磁盘 settings.json：用临时目录隔离，不碰真实 ~/.wa-pi
let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "wa-pi-settings-test-"));
	file = join(dir, "settings.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

test("loadRetrySettings：文件不存在 → 返回 pi 默认值（3 次 / 2000ms）", async () => {
	expect(await loadRetrySettings(file)).toEqual(RETRY_DEFAULTS);
});

test("loadRetrySettings：retry 字段缺失/类型错误 → 逐字段回退默认值", async () => {
	await writeFile(file, JSON.stringify({ defaultModel: "m1" }), "utf8");
	expect(await loadRetrySettings(file)).toEqual(RETRY_DEFAULTS);

	await writeFile(
		file,
		JSON.stringify({ retry: { maxRetries: "abc" } }),
		"utf8",
	);
	expect(await loadRetrySettings(file)).toEqual({
		maxRetries: RETRY_DEFAULTS.maxRetries,
		baseDelayMs: RETRY_DEFAULTS.baseDelayMs,
	});
});

test("saveRetrySettings：写入 retry 并保留其他字段（read-modify-write）", async () => {
	await writeFile(
		file,
		JSON.stringify({ defaultProvider: "deepseek", waPiPackages: ["a"] }),
		"utf8",
	);
	const saved = await saveRetrySettings(
		{ maxRetries: 5, baseDelayMs: 3000 },
		file,
	);
	expect(saved).toEqual({ maxRetries: 5, baseDelayMs: 3000 });

	const onDisk = JSON.parse(await readFile(file, "utf8"));
	expect(onDisk.retry).toEqual({ maxRetries: 5, baseDelayMs: 3000 });
	// 其他字段不被冲掉
	expect(onDisk.defaultProvider).toBe("deepseek");
	expect(onDisk.waPiPackages).toEqual(["a"]);

	// 回读一致
	expect(await loadRetrySettings(file)).toEqual({
		maxRetries: 5,
		baseDelayMs: 3000,
	});
});

test("saveRetrySettings：边界值 0 次与上限 10 次均可保存，11 次拒绝", async () => {
	await saveRetrySettings({ maxRetries: 0, baseDelayMs: 2000 }, file);
	await saveRetrySettings(
		{ maxRetries: MAX_RETRIES_LIMIT, baseDelayMs: 2000 },
		file,
	);
	await expect(
		saveRetrySettings(
			{ maxRetries: MAX_RETRIES_LIMIT + 1, baseDelayMs: 2000 },
			file,
		),
	).rejects.toThrow();
	expect(
		await errorCodeOf(
			saveRetrySettings(
				{ maxRetries: MAX_RETRIES_LIMIT + 1, baseDelayMs: 2000 },
				file,
			),
		),
	).toBe("settings.invalidRetries");
});

test("saveRetrySettings：拒绝非整数 / 负数 / 越界间隔", async () => {
	expect(
		await errorCodeOf(
			saveRetrySettings({ maxRetries: 1.5, baseDelayMs: 2000 }, file),
		),
	).toBe("settings.invalidRetries");
	expect(
		await errorCodeOf(
			saveRetrySettings({ maxRetries: -1, baseDelayMs: 2000 }, file),
		),
	).toBe("settings.invalidRetries");
	await expect(
		saveRetrySettings(
			{ maxRetries: 3, baseDelayMs: BASE_DELAY_MIN_MS - 1 },
			file,
		),
	).rejects.toThrow();
	await expect(
		saveRetrySettings(
			{ maxRetries: 3, baseDelayMs: BASE_DELAY_MAX_MS + 1 },
			file,
		),
	).rejects.toThrow();
});

test("saveRetrySettings：merge 而非覆盖——保留 retry.provider / retry.enabled 等 pi 子字段", async () => {
	// pi 官方 settings：retry 下还有 provider.timeoutMs / enabled 等 wa-pi 未管理字段
	await writeFile(
		file,
		JSON.stringify({
			retry: {
				enabled: true,
				maxRetries: 5,
				baseDelayMs: 3000,
				provider: { timeoutMs: 60000, maxRetries: 2, maxRetryDelayMs: 30000 },
			},
		}),
		"utf8",
	);
	await saveRetrySettings({ maxRetries: 2, baseDelayMs: 1000 }, file);
	const onDisk = JSON.parse(await readFile(file, "utf8"));
	// wa-pi 管理的两个字段已更新
	expect(onDisk.retry.maxRetries).toBe(2);
	expect(onDisk.retry.baseDelayMs).toBe(1000);
	// pi 的子字段不被覆盖式冲掉
	expect(onDisk.retry.enabled).toBe(true);
	expect(onDisk.retry.provider).toEqual({
		timeoutMs: 60000,
		maxRetries: 2,
		maxRetryDelayMs: 30000,
	});
});

test("loadHttpIdleTimeoutMs：文件不存在 → 返回 wa-pi 默认值（120000ms，非 pi 的 300000）", async () => {
	expect(await loadHttpIdleTimeoutMs(file)).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
});

test("loadHttpIdleTimeoutMs：显式配置则原样读取，非数字回退默认", async () => {
	await writeFile(file, JSON.stringify({ httpIdleTimeoutMs: 60000 }), "utf8");
	expect(await loadHttpIdleTimeoutMs(file)).toBe(60000);
	await writeFile(file, JSON.stringify({ httpIdleTimeoutMs: 0 }), "utf8");
	expect(await loadHttpIdleTimeoutMs(file)).toBe(0);
	await writeFile(file, JSON.stringify({ httpIdleTimeoutMs: "abc" }), "utf8");
	expect(await loadHttpIdleTimeoutMs(file)).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
});

test("saveHttpIdleTimeoutMs：写入并保留其他字段（read-modify-write）", async () => {
	await writeFile(
		file,
		JSON.stringify({
			retry: { maxRetries: 5, baseDelayMs: 3000 },
			defaultModel: "m",
		}),
		"utf8",
	);
	const saved = await saveHttpIdleTimeoutMs(90000, file);
	expect(saved).toBe(90000);

	const onDisk = JSON.parse(await readFile(file, "utf8"));
	expect(onDisk.httpIdleTimeoutMs).toBe(90000);
	// retry 等其他字段不被冲掉
	expect(onDisk.retry).toEqual({ maxRetries: 5, baseDelayMs: 3000 });
	expect(onDisk.defaultModel).toBe("m");
});

test("ensureHttpIdleTimeout：字段缺失时写入默认值，保留文件其他字段", async () => {
	await writeFile(file, JSON.stringify({ retry: { maxRetries: 5 } }), "utf8");
	await ensureHttpIdleTimeout(file);
	const raw = JSON.parse(await readFile(file, "utf8"));
	expect(raw.httpIdleTimeoutMs).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
	expect(raw.retry.maxRetries).toBe(5); // 其他字段不动
});

test("ensureHttpIdleTimeout：已有用户值不覆盖；非数字（如字符串）归一为默认", async () => {
	await writeFile(file, JSON.stringify({ httpIdleTimeoutMs: 90_000 }), "utf8");
	await ensureHttpIdleTimeout(file);
	expect(JSON.parse(await readFile(file, "utf8")).httpIdleTimeoutMs).toBe(
		90_000,
	);

	await writeFile(file, JSON.stringify({ httpIdleTimeoutMs: "120000" }), "utf8");
	await ensureHttpIdleTimeout(file);
	expect(JSON.parse(await readFile(file, "utf8")).httpIdleTimeoutMs).toBe(
		DEFAULT_HTTP_IDLE_TIMEOUT_MS,
	);
});

test("saveHttpIdleTimeoutMs：拒绝 0 / 负数 / 小数 / Infinity（0 会被 pi 翻译成永不超时）", async () => {
	await writeFile(file, JSON.stringify({}), "utf8");
	expect(await errorCodeOf(saveHttpIdleTimeoutMs(0, file))).toBe(
		"settings.invalidIdleTimeout",
	);
	expect(await errorCodeOf(saveHttpIdleTimeoutMs(-1000, file))).toBe(
		"settings.invalidIdleTimeout",
	);
	expect(await errorCodeOf(saveHttpIdleTimeoutMs(1500.5, file))).toBe(
		"settings.invalidIdleTimeout",
	);
	expect(await errorCodeOf(saveHttpIdleTimeoutMs(Infinity, file))).toBe(
		"settings.invalidIdleTimeout",
	);
	// 合法值正常保存
	await expect(saveHttpIdleTimeoutMs(60_000, file)).resolves.toBe(60_000);
});

// —— defaultTools（默认内置工具清单：pi 引擎默认激活集仅 read/bash/edit/write，
// grep/find/ls 注册但未激活；用 settings.json.defaultTools 替换默认激活集，
// 不生成硬白名单，扩展/MCP 工具仍全放行）——
import {
	loadDefaultTools,
	saveDefaultTools,
	defaultToolsForPlatform,
	ensureDefaultTools,
	ensureShellPath,
	WINDOWS_DEFAULT_TOOLS,
	UNIX_DEFAULT_TOOLS,
	LEGACY_WINDOWS_DEFAULT_TOOLS,
} from "../src/settings-store";

test("saveDefaultTools/loadDefaultTools: 写入并读回（保留其他字段）", async () => {
	const p = join(dir, "settings-defaulttools.json");
	await writeFile(p, JSON.stringify({ retry: { maxRetries: 3 } }), "utf8");
	await saveDefaultTools(["read", "powershell", "edit", "write"], p);
	const raw = JSON.parse(await readFile(p, "utf8"));
	expect(raw.defaultTools).toEqual(["read", "powershell", "edit", "write"]);
	// 保留其他字段（read-modify-write）
	expect(raw.retry.maxRetries).toBe(3);
	expect(await loadDefaultTools(p)).toEqual([
		"read",
		"powershell",
		"edit",
		"write",
	]);
});

test("loadDefaultTools: 未配置/格式非法返回 undefined", async () => {
	const p1 = join(dir, "settings-no-defaulttools.json");
	await writeFile(p1, JSON.stringify({}), "utf8");
	expect(await loadDefaultTools(p1)).toBeUndefined();
	// 非字符串数组的脏数据视同未配置
	const p2 = join(dir, "settings-bad-defaulttools.json");
	await writeFile(p2, JSON.stringify({ defaultTools: ["read", 42] }), "utf8");
	expect(await loadDefaultTools(p2)).toBeUndefined();
});

test("defaultToolsForPlatform: 全平台返回清单，均含 grep/find/ls；win 用 powershell 换 bash", () => {
	expect(defaultToolsForPlatform("win32", false)).toEqual(WINDOWS_DEFAULT_TOOLS);
	expect(defaultToolsForPlatform("darwin", false)).toEqual(UNIX_DEFAULT_TOOLS);
	expect(defaultToolsForPlatform("linux", false)).toEqual(UNIX_DEFAULT_TOOLS);
	// 全平台清单都必须补齐 pi 注册表里的 grep/find/ls（根因修复：默认激活集缺失）
	for (const list of [WINDOWS_DEFAULT_TOOLS, UNIX_DEFAULT_TOOLS]) {
		for (const t of ["grep", "find", "ls"]) {
			expect(list).toContain(t);
		}
	}
	// Windows 平台语义：bash 由 powershell 接管
	expect(WINDOWS_DEFAULT_TOOLS).toContain("powershell");
	expect(WINDOWS_DEFAULT_TOOLS).not.toContain("bash");
	// macOS/Linux 平台语义：bash 在列、无 powershell
	expect(UNIX_DEFAULT_TOOLS).toContain("bash");
	expect(UNIX_DEFAULT_TOOLS).not.toContain("powershell");
});

test("defaultToolsForPlatform: win32 有 bash 时用 bash 清单（检测优先），无 bash 才用 powershell", () => {
	expect(defaultToolsForPlatform("win32", true)).toEqual(UNIX_DEFAULT_TOOLS);
	expect(defaultToolsForPlatform("win32", false)).toEqual(WINDOWS_DEFAULT_TOOLS);
	// 非 Windows 不受该开关影响
	expect(defaultToolsForPlatform("darwin", false)).toEqual(UNIX_DEFAULT_TOOLS);
});

test("ensureDefaultTools: win32 有 bash 时把 powershell 自动清单升级为 bash 清单", async () => {
	const p = join(dir, "settings-ensure-win-bash.json");
	await saveDefaultTools([...WINDOWS_DEFAULT_TOOLS], p);
	await expect(ensureDefaultTools(p, "win32", true)).resolves.toBe("upgraded");
	expect(await loadDefaultTools(p)).toEqual(UNIX_DEFAULT_TOOLS);
});

test("ensureDefaultTools: win32 无 bash 时把 bash 自动清单改回 powershell 清单", async () => {
	const p = join(dir, "settings-ensure-win-nobash.json");
	await saveDefaultTools([...UNIX_DEFAULT_TOOLS], p);
	await expect(ensureDefaultTools(p, "win32", false)).resolves.toBe("upgraded");
	expect(await loadDefaultTools(p)).toEqual(WINDOWS_DEFAULT_TOOLS);
});

test("ensureDefaultTools: 平台判定翻转时用户自定义清单仍不覆盖", async () => {
	const p = join(dir, "settings-ensure-custom-win.json");
	const custom = ["read", "bash", "grep"];
	await saveDefaultTools(custom, p);
	await expect(ensureDefaultTools(p, "win32", false)).resolves.toBe("kept");
	expect(await loadDefaultTools(p)).toEqual(custom);
});

test("ensureShellPath: win32 探测到 bash 且用户未设置 → 写入 shellPath", async () => {
	const p = join(dir, "settings-shellpath-write.json");
	await writeFile(p, JSON.stringify({ retry: { maxRetries: 3 } }), "utf8");
	await expect(
		ensureShellPath("C:\\Program Files\\Git\\bin\\bash.exe", p, "win32"),
	).resolves.toBe("written");
	const raw = JSON.parse(await readFile(p, "utf8"));
	expect(raw.shellPath).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
	// 保留其他字段
	expect(raw.retry.maxRetries).toBe(3);
});

test("ensureShellPath: 用户已设置 → 不覆盖（kept）", async () => {
	const p = join(dir, "settings-shellpath-user.json");
	await writeFile(p, JSON.stringify({ shellPath: "D:\\My\\bash.exe" }), "utf8");
	await expect(
		ensureShellPath("C:\\Program Files\\Git\\bin\\bash.exe", p, "win32"),
	).resolves.toBe("kept");
	expect(JSON.parse(await readFile(p, "utf8")).shellPath).toBe("D:\\My\\bash.exe");
});

test("ensureShellPath: 未探测到 bash / 非 win32 → 不写", async () => {
	const p1 = join(dir, "settings-shellpath-none.json");
	await writeFile(p1, JSON.stringify({}), "utf8");
	await expect(ensureShellPath(null, p1, "win32")).resolves.toBe("kept");
	expect(JSON.parse(await readFile(p1, "utf8")).shellPath).toBeUndefined();

	const p2 = join(dir, "settings-shellpath-posix.json");
	await writeFile(p2, JSON.stringify({}), "utf8");
	await expect(ensureShellPath("/bin/bash", p2, "darwin")).resolves.toBe("kept");
	expect(JSON.parse(await readFile(p2, "utf8")).shellPath).toBeUndefined();
});

test("ensureShellPath: 已是同值 → 幂等 kept", async () => {
	const p = join(dir, "settings-shellpath-same.json");
	const v = "C:\\Program Files\\Git\\bin\\bash.exe";
	await writeFile(p, JSON.stringify({ shellPath: v }), "utf8");
	await expect(ensureShellPath(v, p, "win32")).resolves.toBe("kept");
});

test("ensureDefaultTools: 未配置 → 写入当前平台清单（written）", async () => {
	const p = join(dir, "settings-ensure-missing.json");
	await writeFile(p, JSON.stringify({ retry: { maxRetries: 3 } }), "utf8");
	await expect(ensureDefaultTools(p)).resolves.toBe("written");
	expect(await loadDefaultTools(p)).toEqual(defaultToolsForPlatform());
});

test("ensureDefaultTools: 旧版自动写入的清单 → 升级为新清单（upgraded）", async () => {
	const p = join(dir, "settings-ensure-legacy.json");
	await saveDefaultTools([...LEGACY_WINDOWS_DEFAULT_TOOLS], p);
	await expect(ensureDefaultTools(p)).resolves.toBe("upgraded");
	expect(await loadDefaultTools(p)).toEqual(defaultToolsForPlatform());
});

test("ensureDefaultTools: 用户自定义清单 → 不覆盖（kept）", async () => {
	const p = join(dir, "settings-ensure-custom.json");
	const custom = ["read", "bash"];
	await saveDefaultTools(custom, p);
	await expect(ensureDefaultTools(p)).resolves.toBe("kept");
	expect(await loadDefaultTools(p)).toEqual(custom);
});

test("ensureDefaultTools: 已是新清单 → 幂等 kept", async () => {
	const p = join(dir, "settings-ensure-current.json");
	await saveDefaultTools(defaultToolsForPlatform(), p);
	await expect(ensureDefaultTools(p)).resolves.toBe("kept");
	expect(await loadDefaultTools(p)).toEqual(defaultToolsForPlatform());
});

// —— language（界面语言偏好：前端切换语言时双写 kernel settings.json，后端 i18n 基建）——

test("loadLanguage：文件不存在/未配置 → 返回 undefined（跟随前端，不落默认值）", async () => {
	expect(await loadLanguage(file)).toBeUndefined();
	await writeFile(file, JSON.stringify({ retry: { maxRetries: 3 } }), "utf8");
	expect(await loadLanguage(file)).toBeUndefined();
});

// 照抄 loadDefaultTools 的语义：磁盘脏数据（白名单外/非字符串）视同未配置
test("loadLanguage：磁盘脏数据（白名单外字符串/非字符串）→ 视同未配置返回 undefined", async () => {
	await writeFile(file, JSON.stringify({ language: "fr" }), "utf8");
	expect(await loadLanguage(file)).toBeUndefined();
	await writeFile(file, JSON.stringify({ language: 42 }), "utf8");
	expect(await loadLanguage(file)).toBeUndefined();
});

test("saveLanguage/loadLanguage：zh 与 en 写入并持久化，保留其他字段（read-modify-write）", async () => {
	await writeFile(
		file,
		JSON.stringify({ retry: { maxRetries: 5 }, defaultModel: "m1" }),
		"utf8",
	);
	expect(await saveLanguage("en", file)).toBe("en");
	const onDisk = JSON.parse(await readFile(file, "utf8"));
	expect(onDisk.language).toBe("en");
	// 其他字段不被冲掉
	expect(onDisk.retry.maxRetries).toBe(5);
	expect(onDisk.defaultModel).toBe("m1");
	expect(await loadLanguage(file)).toBe("en");

	// 切回 zh 同样可写可读
	expect(await saveLanguage("zh", file)).toBe("zh");
	expect(await loadLanguage(file)).toBe("zh");
});

test("saveLanguage：白名单外（fr/空串/非字符串）→ throw 且不落盘", async () => {
	await writeFile(file, JSON.stringify({ language: "zh" }), "utf8");
	await expect(saveLanguage("fr" as any, file)).rejects.toThrow();
	await expect(saveLanguage("" as any, file)).rejects.toThrow();
	await expect(saveLanguage(42 as any, file)).rejects.toThrow();
	// 非法值不落盘：文件内容保持原样
	expect(JSON.parse(await readFile(file, "utf8")).language).toBe("zh");
});

// ===== pi 1.6.1：转录通知设置由 pi 侧写入，Wa-Pi 必须原样保留 =====
//
// 1.6.1 把 showCacheMissNotices 拆成 settings.json 里的 notices.{cacheMisses,
// cacheWarming,compactionCosts,reasoningDrops}，迁移由 pi 的 SettingsManager 自己完成
// （它会把结果写回 settings.json 并删掉旧键）。Wa-Pi 的 settings-store 是
// read-modify-write 全量回写，只要不白名单过滤未知键，pi 写进去的 notices 就会一直留着；
// 反过来，若哪天有人把读写改成「只认已知字段」，用户的四个开关会在下一次改设置时被抹掉。

test("pi 1.6.1：notices 四个开关经 Wa-Pi 任意一次设置写入后仍完整保留", async () => {
	const notices = {
		cacheMisses: true,
		cacheWarming: false,
		compactionCosts: true,
		reasoningDrops: false,
	};
	await writeFile(
		file,
		JSON.stringify({ notices, language: "zh" }),
		"utf8",
	);

	// 用最常用的一个写入路径（重试设置）触发 read-modify-write
	await saveRetrySettings({ maxRetries: 4, baseDelayMs: 1500 }, file);

	const after = JSON.parse(await readFile(file, "utf8"));
	expect(after.notices).toEqual(notices);
	expect(after.language).toBe("zh");
	expect(after.retry).toEqual({ maxRetries: 4, baseDelayMs: 1500 });
});

test("pi 1.6.1：迁移后的 settings.json（无旧键、只有 notices）不会被 Wa-Pi 写回旧键", async () => {
	await writeFile(
		file,
		JSON.stringify({ notices: { cacheMisses: false } }),
		"utf8",
	);
	await saveLanguage("en", file);
	const after = JSON.parse(await readFile(file, "utf8"));
	// pi 已删除的旧键不得被 Wa-Pi 重新引入（那会让 pi 再次迁移，语义漂移）
	expect("showCacheMissNotices" in after).toBe(false);
	expect(after.notices).toEqual({ cacheMisses: false });
	expect(after.language).toBe("en");
});

// ---------- 新会话目录（sessionDir：全局设置，只影响新建会话，不迁移已有会话） ----------

test("loadSessionDir / saveSessionDir：缺省空串；trim 后写入；read-modify-write 保留其它字段", async () => {
	expect(await loadSessionDir(file)).toBe("");
	await writeFileSync(file, JSON.stringify({ httpProxy: "http://x", sessionDir: "  /tmp/sess  " }));
	expect(await loadSessionDir(file)).toBe("/tmp/sess");
	await saveSessionDir("", file);
	const raw = JSON.parse(readFileSync(file, "utf8"));
	expect(raw.sessionDir).toBe("");
	expect(raw.httpProxy).toBe("http://x");
});

test("saveSessionDir：相对路径与 ~ 开头抛 settings.sessionDir.relative，Windows 盘符路径与尾斜杠合法", async () => {
	await expect(saveSessionDir("sessions/x", file)).rejects.toMatchObject({ code: "settings.sessionDir.relative" });
	await expect(saveSessionDir("~/sess", file)).rejects.toMatchObject({ code: "settings.sessionDir.relative" });
	expect(await saveSessionDir("D:\\sessions", file)).toBe("D:\\sessions");
	expect(await saveSessionDir("/a/b/", file)).toBe("/a/b/");
});

test("resolveSessionsDir：空设置回退 WA_PI_DIR/sessions", async () => {
	expect(await resolveSessionsDir(file)).toBe(`${WA_PI_DIR}/sessions`);
});

test("loadSessionDir 读路径宽容：settings.json 存量非法值（手改的相对路径）回退空串不抛错，saveSessionDir 仍严格拒绝", async () => {
	// 读路径宽容：settings.json 只能经 PUT 路由写入合法值，非法值只能来自手改/外部写入；
	// 读脏数据抛错会让 kernel 启动（index.ts await loadSessionDir）、createSession、主会话
	// spawn 全部失败——本文件既有惯例是读脏数据宽容回退默认（readSettingsJson catch → {}）
	await writeFileSync(file, JSON.stringify({ sessionDir: "sessions/x" }));
	expect(await loadSessionDir(file)).toBe("");
	await writeFileSync(file, JSON.stringify({ sessionDir: "~/sess" }));
	expect(await loadSessionDir(file)).toBe("");
	// 回退空串后 sessions 目录解析到默认位置
	await writeFileSync(file, JSON.stringify({ sessionDir: "sessions/x" }));
	expect(await resolveSessionsDir(file)).toBe(`${WA_PI_DIR}/sessions`);
	// 写路径仍严格：saveSessionDir 拒绝相对路径
	await expect(saveSessionDir("sessions/x", file)).rejects.toMatchObject({
		code: "settings.sessionDir.relative",
	});
});
