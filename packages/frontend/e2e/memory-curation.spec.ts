// memory-curation.spec.ts — 内置「记忆整理」四层验收 E2E（任务 12，规格 §4.6）
//
// 浏览器层覆盖（单测/组件/API 集成已由 kernel tests/memory-curation-* 与
// 前端 MemoryPage.test / CurationTaskCard.test 覆盖，本 spec 只补真实浏览器链路）：
// 1. 自动化面板：内置「记忆整理」默认开启、可暂停/恢复、模型选择生效、只读提示词
//    （无任何编辑控件）、卡片无删除入口；DELETE curation 接口 405。
// 2. 记忆页：全局画像摘要（自动正文）+ 用户备注写入；手工添加锁定知识
//    （origin=user + locked=1，含徽标与 API/DB 断言）；整理后内容保留以 API 断言模拟
//    （真实模型整理在 E2E 无模型可用，保留语义由 kernel 单测 memory-curation-retention /
//    consolidate「locked 条目 update/invalidate 拒绝」覆盖）。
// 3. 项目作用域：项目摘要 + 项目备注；时间线 tab 显示会话摘要与旧 execution（只读）。
// 4. 混合搜索：知识 + 会话双通道同屏命中（sourceType 徽标）、REST 与页面同源、
//    语义开关切换重跑检索。
// 5. 修订回滚：种一版快照 → 模拟整理改写画像 → UI 点回滚 → 画像恢复、锁定知识幸存、
//    回滚本身记一版。
//
// 测试数据：beforeAll 经 REST + 直接写隔离库 <E2E_WA_PI_DIR>/memories.db 种入
// （画像/项目摘要文档、memory_sessions 时间线行、修订快照——这些无写接口；用
// node:sqlite 开第二个 WAL 连接，kernel 侧全部实时读库，无缓存问题）。种入的
// memory_sessions 行 source_type='session'，整理器只重提取 legacy_execution，绝不触碰。
// afterAll 清理全部测试数据；本 spec 不产生任何截图（未调用 page.screenshot，
// playwright 配置也未开启失败截图/trace 落盘到仓库内）。
import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { E2E_WS_PORT, E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const DB_PATH = join(E2E_WA_PI_DIR, "memories.db");
const PROJECT_UI_ID = "e2e-proj-1"; // global-setup 预置项目的 UI id
const PROJECT_LABEL = "e2e-project"; // 项目登记 label（cwd basename）

// 种子常量（锚点词确保检索唯一性，避免与预置记忆/迁移行串台）
const PROVIDER_SLUG = "e2e-curation";
const MODEL_ID = "curation-model";
const PROFILE_V1 = "E2E画像v1：用户偏好深色主题，常用 TypeScript 与 Bun。";
const PROFILE_V2 = "E2E画像v2：整理器改写后的画像正文，锚点词北极星。";
const PROJECT_SUMMARY = "E2E项目摘要：e2e-project 正在做记忆子系统重构（锚点词银河）。";
const NOTES_GLOBAL = "E2E用户备注：我补充的上下文（锚点词南十字星）。";
const NOTES_PROJECT = "E2E项目备注：仅本项目的补充说明。";
const KNOW_ANCHOR = "蓝色猎户座";
const KNOW_TEXT = `E2E锁定知识：${KNOW_ANCHOR}是本机混合检索验证的锚点词条目。`;
const SESS_GLOBAL_SUMMARY = "E2E会话B摘要：讨论了猎户座腰带三星的检索策略（全局锚点）。";
const SESS_PROJ_SUMMARY = "E2E会话A摘要：修复了天狼星检索的排序回归（项目锚点）。";
const EXEC_TEXT = "E2E旧执行记录：修复登录页空指针异常（legacy 原料时间线锚点）。";
const REVISION_ID = "e2e-curation-rev-1";
const RUN_DETAIL_ID = "e2e-curation-run-detail";
const RUN_DETAIL_SESSION_TITLE = "E2E会话：产出明细验证";
const RUN_DETAIL_PROFILE_AFTER = "E2E画像：运行产出里的修订后正文（锚点词仙女座）。";

/** 底层 REST 调用（风格对齐 automation.spec.ts 局部实现） */
async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(`${BASE}${path}`, {
		method,
		headers:
			body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const data: any = await res.json().catch(() => ({}));
	if (!res.ok) {
		const err = new Error(`REST ${method} ${path} 失败(${res.status}): ${data?.error ?? ""}`) as any;
		err.status = res.status;
		err.code = data?.code;
		throw err;
	}
	return data as T;
}

/** 轮询直到 fn 不抛 / 返回真值 */
async function pollUntil<T>(fn: () => Promise<T>, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	for (;;) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (e) {
			last = e;
		}
		if (Date.now() > deadline) {
			throw new Error(`pollUntil 超时${last ? `：${String(last)}` : ""}`);
		}
		await new Promise((r) => setTimeout(r, 200));
	}
}

/** 打开系统设置 → 记忆分区（provider 已在 beforeAll 种入，无 onboarding 拦截） */
async function openMemorySection(page: import("@playwright/test").Page) {
	await setUiPrefs(page, "zh");
	await page.goto("/");
	await page.getByTestId("settings-btn").click();
	await expect(page.getByTestId("settings-modal")).toBeVisible();
	await page.getByTestId("settings-nav-memory").click();
	await expect(page.getByTestId("memory-page")).toBeVisible({ timeout: 5000 });
}

/** 作用域切换：点下拉 → 选全局 / 指定项目 */
async function switchScope(page: import("@playwright/test").Page, optionTestid: string) {
	await page.getByTestId("memory-scope-select").click();
	await page.getByTestId("memory-scope-menu").waitFor({ state: "visible" });
	await page.getByTestId(optionTestid).click();
	await expect(page.getByTestId("memory-scope-menu")).toHaveCount(0);
}

test.describe
	.serial("内置记忆整理任务", () => {
		// 隔离库第二个连接（WAL 并发）：seed / 断言 / 清理共用
		let db: DatabaseSync;
		let registryId: string;

		test.beforeAll(async () => {
			// 假 provider：既防 onboarding 向导拦截，也给「整理模型」下拉一个可选项
			await saveProvider({
				id: "e2e-curation-provider",
				name: "E2E整理模型",
				slug: PROVIDER_SLUG,
				baseUrl: "http://localhost:9999/v1",
				apiKey: "sk-e2e",
				api: "openai-completions",
				models: [{ id: MODEL_ID, contextWindow: 128000, maxTokens: 4096 }],
			});
			// 等 kernel 记忆 API 就绪（库文件已建表）
			await pollUntil(async () => {
				const d = await api("GET", "/api/memories/docs");
				return !!d?.docs;
			});
			// 触发项目登记（resolveProjectKey 落 memory_projects 行），拿到登记 id
			await api("GET", `/api/memories/docs?projectId=${PROJECT_UI_ID}`);
			db = new DatabaseSync(DB_PATH);
			db.exec("PRAGMA busy_timeout = 5000");
			const hit = db
				.prepare("SELECT id FROM memory_projects WHERE label = ?")
				.get(PROJECT_LABEL) as { id: string } | null;
			if (!hit) throw new Error("项目登记行未生成：memory_projects 缺 e2e-project");
			registryId = hit.id;

			const now = Date.now();
			// ① 全局画像 v1 + 项目摘要（无写接口，直接种库）
			db.prepare(
				`INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, created_at, revision, model, prompt_version)
				 VALUES ('global:profile', 'global', NULL, ?, ?, ?, 0, NULL, NULL)`,
			).run(PROFILE_V1, now, now);
			db.prepare(
				`INSERT INTO memory_docs (doc_key, scope, project_id, content, updated_at, created_at, revision, model, prompt_version)
				 VALUES (?, 'project', ?, ?, ?, ?, 0, NULL, NULL)`,
			).run(`project:${registryId}:summary`, registryId, PROJECT_SUMMARY, now, now);
			// ② 项目备注经 API 写入（locked 语义读面）
			await api("PUT", "/api/memories/docs/notes", {
				scope: "project",
				projectId: PROJECT_UI_ID,
				content: NOTES_PROJECT,
			});
			// ③ 拍「迁移后」修订快照：当前 docs 全集 + knowledge 全集 + sources 全集
			//   （必须含迁移出的既有 knowledge 行——回滚恢复时才不会误删他 spec 依赖的预置记忆）
			const docs = db.prepare("SELECT * FROM memory_docs").all();
			const knowledge = db
				.prepare(
					`SELECT id, target, scope, project_id, content, title, tags, source,
					        created_at, updated_at, archived, archived_at, origin, locked,
					        invalidated_at, invalidated_reason
					   FROM memories WHERE kind = 'knowledge'`,
				)
				.all();
			const sources = db.prepare("SELECT * FROM memory_sources").all();
			db.prepare(
				`INSERT INTO memory_revisions (id, created_at, kind, run_id, model, prompt_version, snapshot)
				 VALUES (?, ?, 'manual', NULL, NULL, NULL, ?)`,
			).run(REVISION_ID, now, JSON.stringify({ docs, knowledge, sources }));
			// ④ 模拟一次合并改写：画像 v1 → v2（快照仍是 v1，回滚可复原）
			db.prepare(
				"UPDATE memory_docs SET content = ?, updated_at = ? WHERE doc_key = 'global:profile'",
			).run(PROFILE_V2, Date.now());
				// ④' 运行产出明细种子：一条带 detail 的运行记录（真实运行需模型，E2E 直接写行）
			db.prepare(
				`INSERT INTO memory_runs (id, trigger, started_at, finished_at, status, sessions_processed,
				                     tokens_in, tokens_out, model, prompt_version, revision_id, detail)
				 VALUES (?, 'manual', ?, ?, 'ok', 1, 1200, 300, ?, 'e2e', NULL, ?)`,
			).run(
				RUN_DETAIL_ID,
				now,
				now + 1000,
				MODEL_ID,
				JSON.stringify({
					summaries: [{
						docKey: "global:profile",
						scope: "global",
						projectId: null,
						label: "全局",
						entryCount: 5,
						before: PROFILE_V1,
						after: RUN_DETAIL_PROFILE_AFTER,
						clipped: true,
						droppedCount: 0,
					}],
					failed: [{ docKey: "project:e2e-p2:summary", label: "E2E项目二", error: "模型调用失败（锚点词飞马座）" }],
					windowEmpty: ["project:e2e-p3:summary"],
					skipped: [{ docKey: "project:e2e-proj-1:summary", label: "e2e-project" }],
				}),
			);
		// ⑤ 时间线原料：两条会话摘要（全局 1 + 项目 1，status=extracted 可被检索）
			//   source_type='session'：整理器只重提取 legacy_execution，本行绝不会被触碰
			const insertSession = db.prepare(
				`INSERT INTO memory_sessions (session_id, source_type, source_ref, project_id, status,
				                              raw_memory, session_summary, keywords, created_at, updated_at)
				 VALUES (?, 'session', NULL, ?, 'extracted', '', ?, '', ?, ?)`,
			);
			insertSession.run("e2e-curation-sess-global", null, SESS_GLOBAL_SUMMARY, now, now);
			insertSession.run("e2e-curation-sess-proj", registryId, SESS_PROJ_SUMMARY, now, now);
			// ⑥ 旧 execution 原料行（时间线「执行记录」条目；不入候选、不入默认注入）
			db.prepare(
				`INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags,
				                       source, created_at, updated_at, origin, locked)
				 VALUES ('e2e-curation-exec-1', 'execution', 'memory', 'project', ?, ?, ?, '',
				         'legacy', ?, ?, 'legacy', 0)`,
			).run(registryId, EXEC_TEXT, "修复登录页空指针异常", now, now);
		});

		test.beforeEach(async ({ page }) => {
			test.setTimeout(90_000);
			await setUiPrefs(page, "zh");
		});

		test("自动化面板：内置任务默认开启、暂停/恢复、模型选择、只读提示词、无删除入口", async ({
			page,
		}) => {
			await page.goto("/");
			await page.getByTestId("sidebar-tab-automation").click();
			// 内置任务与普通任务同列在左侧列表；未选中时不常驻右侧详情区
			const sidebarCard = page.getByTestId("automation-builtin-curation");
			await expect(sidebarCard).toBeVisible({ timeout: 10_000 });
			await expect(sidebarCard).toContainText("记忆整理");
			await expect(page.getByTestId("curation-task-card")).toHaveCount(0);
			await sidebarCard.click();
			const card = page.getByTestId("curation-task-card");
			await expect(card).toBeVisible({ timeout: 10_000 });

			// 默认开启：内置徽标 + 「已开启」+ 开关 on
			await expect(card.getByTestId("curation-builtin-badge")).toHaveText("内置");
			await expect(card.getByTestId("curation-pause-label")).toHaveText("已开启");
			await expect(card.getByTestId("curation-pause-switch")).toHaveAttribute(
				"data-on",
				"true",
			);

			// 模型选择：下拉含预置 provider/model，无「跟随默认」空选项；选择后任务级模型生效（PUT + status 回读）
			const select = card.getByTestId("curation-model-select");
			await expect(select).toContainText("E2E整理模型");
			await expect(select.locator('option[value=""]')).toHaveCount(0);
			await select.selectOption(`${PROVIDER_SLUG}/${MODEL_ID}`);
			await pollUntil(async () => {
				const s = await api("GET", "/api/memories/curation/status");
				return s?.status?.model === `${PROVIDER_SLUG}/${MODEL_ID}` ? s : null;
			});
			// 模型必选：清空（null）被拒绝 400，配置不变
			const cleared = await api("PUT", "/api/memories/curation/model", { model: null }).then(
				() => null,
				(e: any) => e,
			);
			expect(cleared?.status).toBe(400);
			expect(cleared?.code).toBe("memory.curation.modelRequired");
			expect((await api("GET", "/api/memories/curation/status")).status.model).toBe(
				`${PROVIDER_SLUG}/${MODEL_ID}`,
			);

			// 生成范围选择：默认「全部」，可选「全局」与各项目
			const groupSelect = card.getByTestId("curation-run-group-select");
			await expect(groupSelect).toHaveValue("all");
			const groupOptions = await groupSelect.locator("option").allTextContents();
			expect(groupOptions[0]).toBe("全部");
			expect(groupOptions).toContain("全局");
			expect(groupOptions.length).toBeGreaterThanOrEqual(2);

			// 立即运行：无候选（种入会话非 legacy_execution、projectStore 无会话）→ 不调模型，
			// 只新增一条运行记录（手动触发出现在运行历史）
			const runsBefore = (await api("GET", "/api/memories/curation/runs")).runs.length;
			await card.getByTestId("curation-run-now").click();
			await pollUntil(async () => {
				const runs = (await api("GET", "/api/memories/curation/runs")).runs;
				return runs.length > runsBefore ? runs : null;
			}, 15_000);
			await expect(card.getByTestId("curation-run-item").first()).toBeVisible();

			// 暂停 → 已暂停（UI + API），恢复 → 已开启
			await card.getByTestId("curation-pause-switch").click();
			await expect(card.getByTestId("curation-pause-label")).toHaveText("已暂停");
			await pollUntil(async () => {
				const s = await api("GET", "/api/memories/curation/status");
				return s?.status?.paused === true ? s : null;
			});
			await card.getByTestId("curation-pause-switch").click();
			await expect(card.getByTestId("curation-pause-label")).toHaveText("已开启");
			await pollUntil(async () => {
				const s = await api("GET", "/api/memories/curation/status");
				return s?.status?.paused === false ? s : null;
			});

			// 只读提示词：展开后摘要提示词文本非空，且整个提示词区无任何编辑控件
			await card.getByTestId("curation-prompts-toggle").click();
			const summaryPrompt = card.getByTestId("curation-prompt-summary");
			await expect(summaryPrompt).toBeVisible();
			expect((await summaryPrompt.textContent())!.length).toBeGreaterThan(20);
			await expect(card.getByTestId("curation-prompt-extraction")).toHaveCount(0);
			await expect(card.getByTestId("curation-prompt-consolidation")).toHaveCount(0);
			expect(
				await card
					.getByTestId("curation-prompts")
					.locator("input, textarea, select, [contenteditable]")
					.count(),
			).toBe(0);

			// 无删除入口：可交互控件（按钮/菜单项）无「删除/移除」文案、无 curation-delete* testid
			// （提示词只读正文含「删除」二字，文本级匹配会误中，故限定控件元素）
			expect(
				await card
					.locator("button, [role='button'], [role='menuitem'], a")
					.filter({ hasText: /删除|移除/ })
					.count(),
			).toBe(0);
			expect(await card.locator('[data-testid^="curation-delete"]').count()).toBe(0);

			// 接口层兜底：DELETE 内置任务及其子路径一律 405（先于 /:id 捕获）
			for (const path of ["/api/memories/curation", "/api/memories/curation/prompts"]) {
				const res = await fetch(`${BASE}${path}`, { method: "DELETE" });
				expect(res.status).toBe(405);
				const body: any = await res.json();
				expect(body.code).toBe("memory.curation.builtinUndeletable");
			}
		});

		test("记忆页全局：画像摘要显示、用户备注写入、手工添加锁定知识且内容保留", async ({
			page,
		}) => {
			await openMemorySection(page);

			// 画像面板：自动正文显示「v2」（beforeAll 模拟整理改写后），非空态
			const panel = page.getByTestId("profile-summary-panel");
			await expect(panel).toBeVisible({ timeout: 10_000 });
			await expect(panel).toContainText(PROFILE_V2);
			await expect(page.getByTestId("profile-summary-empty")).toHaveCount(0);
			// 摘要创建/更新时间展示（memory:docs 带 profileCreatedAt/profileUpdatedAt）
			const profileTimes = page.getByTestId("profile-summary-times");
			await expect(profileTimes).toBeVisible();
			await expect(profileTimes).toContainText("创建于");
			await expect(profileTimes).toContainText("更新于");

			// 用户备注（我的补充）写入 → API 回读一致
			// 2026-12-25：展示态没有输入框，先点「编辑」进入编辑态
			await expect(page.getByTestId("profile-notes-input")).toHaveCount(0);
			await page.getByTestId("profile-notes-edit").click();
			await page.getByTestId("profile-notes-input").fill(NOTES_GLOBAL);
			await page.getByTestId("profile-notes-save").click();
			await pollUntil(async () => {
				const d = await api("GET", "/api/memories/docs");
				return d?.docs?.global?.notes === NOTES_GLOBAL ? d : null;
			});
				// 保存成功回展示态（输入框消失，备注以纯文本展示）；失败文案不出现
			await expect(page.getByTestId("profile-notes-input")).toHaveCount(0);
			await expect(page.getByTestId("profile-notes-error")).toHaveCount(0);
			await expect(page.getByTestId("profile-notes-display")).toHaveText(NOTES_GLOBAL);

			// 2026-12-25：字数口径 = 「还可写多少字」（随输入递减）；超过 800 字禁保存并标红
			await page.getByTestId("profile-notes-edit").click();
			const meter = page.getByTestId("profile-notes-meter");
			await expect(meter).toContainText(`已用 ${NOTES_GLOBAL.length} / 800`);
			await expect(meter).toHaveAttribute("data-over", "false");
			await page.getByTestId("profile-notes-input").fill("字".repeat(801));
			await expect(meter).toHaveAttribute("data-over", "true");
			await expect(meter).toContainText("超过上限");
			await expect(page.getByTestId("profile-notes-save")).toBeDisabled();
			await page.getByTestId("profile-notes-input").fill(NOTES_GLOBAL);
			await expect(page.getByTestId("profile-notes-save")).toBeEnabled();
			// 取消退出编辑态 → 展示态（不保存草稿）
			await page.getByTestId("profile-notes-cancel").click();
			await expect(page.getByTestId("profile-notes-input")).toHaveCount(0);
			await expect(page.getByTestId("profile-notes-display")).toHaveText(NOTES_GLOBAL);

			// 手工添加知识 → 卡片出现「已锁定」徽标；saved 列表卡片不带 sourceType 徽标
			await page.getByTestId("memory-add-button").click();
			await page.getByTestId("memory-add-textarea").fill(KNOW_TEXT);
			await page.getByTestId("memory-add-save").click();
			const newCard = page
				.locator('[data-testid^="memory-card-"]')
				.filter({ hasText: KNOW_ANCHOR });
			await expect(newCard).toBeVisible({ timeout: 10_000 });
			await expect(newCard.getByTestId("memory-locked-badge")).toHaveText("已锁定");
			expect(await newCard.getByTestId("memory-sourcetype-badge").count()).toBe(0);

			// 整理后内容保留（API/DB 断言模拟：真实模型整理在 E2E 不可用，见文件头）
			// - 列表 API：条目在、locked=true、未失效（列表条目正文字段名为 text）
			const row = await pollUntil(async () => {
				const data = await api("GET", "/api/memories?limit=50&scope=global&tab=active");
				const hit = (data?.entries ?? []).find(
					(e: any) => typeof e?.text === "string" && e.text.includes(KNOW_ANCHOR),
				);
				return hit && hit.locked === true && !hit.invalidated ? hit : null;
			});
			expect(row.text).toBe(KNOW_TEXT);
			// - DB 直读：origin=user + locked=1 + invalidated_at NULL
			const dbRow = db
				.prepare(
					"SELECT origin, locked, invalidated_at FROM memories WHERE content LIKE ?",
				)
				.get(`%${KNOW_ANCHOR}%`) as any;
			expect(dbRow.origin).toBe("user");
			expect(dbRow.locked).toBe(1);
			expect(dbRow.invalidated_at).toBeNull();
			// - 备注：模拟整理后仍保持用户原文（notes 永不被整理器改写）
			const docs = await api("GET", "/api/memories/docs");
			expect(docs.docs.global.notes).toBe(NOTES_GLOBAL);
		});

		test("记忆页项目作用域：项目近期记忆/备注 + 时间线（仅旧 execution 零散记录，只读）", async ({
			page,
		}) => {
			await openMemorySection(page);

			// 切到项目作用域 → 项目近期记忆 + 项目备注（beforeAll 种入）
			await switchScope(page, `memory-scope-option-project-${PROJECT_UI_ID}`);
			const projectPanel = page.getByTestId("project-memory-panel");
			await expect(projectPanel).toBeVisible({ timeout: 10_000 });
			await expect(projectPanel).toContainText("项目近期记忆");
			await expect(projectPanel).toContainText(PROJECT_SUMMARY);
			await expect(projectPanel).toContainText(NOTES_PROJECT);
			// 项目摘要创建/更新时间展示
			const projectTimes = page.getByTestId("project-summary-times");
			await expect(projectTimes).toBeVisible();
			await expect(projectTimes).toContainText("创建于");
			await expect(projectTimes).toContainText("更新于");

			// 时间线 tab：只列旧 execution 零散记录（历史 memory_sessions 不再进入时间线），无任何编辑控件
			await page.getByTestId("tab-时间线").click();
			const timeline = page.getByTestId("timeline-panel");
			await expect(timeline).toBeVisible({ timeout: 10_000 });
			const execItem = page.getByTestId("timeline-item-execution-e2e-curation-exec-1");
			await expect(execItem).toContainText(EXEC_TEXT);
			await expect(execItem.getByTestId("timeline-item-type")).toHaveText("执行记录");
			await expect(page.getByTestId("timeline-item-session-e2e-curation-sess-proj")).toHaveCount(0);
			expect(await timeline.locator("input, textarea, button").count()).toBe(0);

			// REST 同源：全局时间线（不带 projectId）仅旧 execution 行，按时间倒序
			const tl = await api("GET", "/api/memories/timeline");
			const ids = (tl.items ?? []).map((i: any) => `${i.itemType}:${i.id}`);
			expect(ids).toContain("execution:e2e-curation-exec-1");
			expect(ids.some((id: string) => id.startsWith("session:"))).toBe(false);
			const updatetimes = (tl.items ?? []).map((i: any) => i.updatedAt as number);
			expect([...updatetimes].sort((a, b) => b - a)).toEqual(updatetimes);
			expect(tl.hasMore).toBe(false);
		});

		test("混合搜索：知识+会话双通道命中、来源徽标、语义开关切换重查、作用域收窄", async ({
			page,
		}) => {
			await openMemorySection(page);

			// 全局作用域搜「猎户座」（会话通道是 LIKE 子串匹配，必须用两行共有的子串）：
			// 锁定知识（知识通道，正文含「蓝色猎户座」）+ 会话B（会话通道，摘要含「猎户座腰带」）同屏
			await page.getByTestId("memory-search").fill("猎户座");
			await expect(page.getByTestId("memory-search-results")).toBeVisible({
				timeout: 10_000,
			});
			await expect(page.getByTestId("memory-search-total")).toBeVisible();
			// 「蓝色猎户座」只出现在知识条目正文（会话B摘要只含「猎户座」）→ 单命中即知识行
			const knowledgeHit = page
				.locator('[data-testid^="memory-card-"]')
				.filter({ hasText: KNOW_ANCHOR });
			await expect(knowledgeHit).toHaveCount(1, { timeout: 10_000 });
			await expect(knowledgeHit.first().getByTestId("memory-sourcetype-badge")).toHaveText(
				"知识",
			);
			const sessionHit = page
				.locator('[data-testid^="memory-card-"]')
				.filter({ hasText: "会话B摘要" });
			await expect(sessionHit).toHaveCount(1);
			await expect(sessionHit.getByTestId("memory-sourcetype-badge")).toHaveText("会话");
			await expect(knowledgeHit.getByTestId("memory-sourcetype-badge")).toHaveText("知识");

			// REST 与页面同源：/api/memories/search 同查询返回同一混合结果（来源+时间字段）
			const rest = await api(
				"GET",
				`/api/memories/search?q=${encodeURIComponent("猎户座")}&scope=global`,
			);
			const types = new Set((rest.results ?? []).map((h: any) => h.sourceType));
			expect(types.has("knowledge")).toBe(true);
			expect(types.has("session")).toBe(true);
			for (const h of rest.results ?? []) {
				// updatedAt 序列化为 ISO 字符串（列表/检索读面统一）；可解析且非空即视为带时间
				const ts = typeof h.updatedAt === "number" ? h.updatedAt : Date.parse(h.updatedAt);
				expect(Number.isFinite(ts)).toBe(true);
			}

			// 语义开关：关 → PUT config 落库、检索重跑（零向量降级词法，会话命中仍在）→ 开复位
			await page
				.getByTestId("semantic-toggle")
				.locator('[data-testid="toggle-on"]')
				.click();
			await pollUntil(async () => {
				const c = await api("GET", "/api/memories/config");
				return c?.config?.semanticEnabled === false ? c : null;
			});
			await expect(sessionHit).toBeVisible();
			await page
				.getByTestId("semantic-toggle")
				.locator('[data-testid="toggle-off"]')
				.click();
			await pollUntil(async () => {
				const c = await api("GET", "/api/memories/config");
				return c?.config?.semanticEnabled !== false ? c : null;
			});

			// 项目作用域收窄：搜「天狼星」只命中项目会话A，全局会话B 不出现
			await switchScope(page, `memory-scope-option-project-${PROJECT_UI_ID}`);
			await page.getByTestId("memory-search").fill("天狼星");
			await expect(
				page.locator('[data-testid^="memory-card-"]').filter({ hasText: "会话A摘要" }),
			).toBeVisible({ timeout: 10_000 });
			await expect(page.getByText("会话B摘要")).toHaveCount(0);
		});

		test("修订回滚：改写后的画像经 UI 回滚恢复上一版，锁定知识幸存且回滚记一版", async ({
			page,
		}) => {
			// 回滚入口在自动化面板内置卡片（侧栏点击选中后在右侧展示）
			await page.goto("/");
			await page.getByTestId("sidebar-tab-automation").click();
			await page.getByTestId("automation-builtin-curation").click();
			const card = page.getByTestId("curation-task-card");
			await expect(card).toBeVisible({ timeout: 10_000 });
			// 修订历史放在弹窗里：点按钮打开后才显示条目
			await expect(card.getByTestId("curation-revision-item")).toHaveCount(0);
			await card.getByTestId("curation-revisions-btn").click();
			const revisionsModal = page.getByTestId("curation-revisions-modal");
			await expect(revisionsModal).toBeVisible({ timeout: 10_000 });

			// 快照种子：仅 beforeAll 那一版（运行/整理不产修订——E2E 无候选）
			const revisions = (await api("GET", "/api/memories/curation/revisions")).revisions;
			expect(revisions).toHaveLength(1);
			expect(revisions[0].id).toBe(REVISION_ID);
				await expect(revisionsModal.getByTestId("curation-revision-item")).toHaveCount(1);
			// 2026-12-23：kind 显示中文（不再是 consolidation 英文）；展开看修订前 / 修订后
			await expect(revisionsModal.getByTestId("curation-revision-item").first()).toContainText("手动删除");
			await expect(revisionsModal.getByTestId("curation-revision-item").first()).not.toContainText("手动编辑");
			await revisionsModal.getByTestId(`curation-revision-expand-${REVISION_ID}`).click();
			const diff = revisionsModal.getByTestId(`curation-revision-diff-${REVISION_ID}`);
			await expect(diff).toBeVisible({ timeout: 10_000 });
			await expect(diff).toContainText("修订前");
			await expect(diff).toContainText("修订后");
			await expect(diff).toContainText(PROFILE_V1); // 修订前 = 快照（v1）
			await expect(diff).toContainText(PROFILE_V2); // 修订后 = 当前库（模拟整理改写后）
			await revisionsModal.getByTestId(`curation-revision-expand-${REVISION_ID}`).click();
			await expect(diff).toHaveCount(0);
			await revisionsModal.getByTestId("curation-revisions-close").click();
			await expect(revisionsModal).toHaveCount(0);

			// 运行历史每条有「查看产出」，弹窗显示重新生成的摘要（原料条数 / 前后 / 已截断）+ 失败组 + 窗口内无条目
			await card.getByTestId(`curation-run-detail-${RUN_DETAIL_ID}`).click();
			const runDetail = page.getByTestId("curation-run-detail-modal");
			await expect(runDetail).toBeVisible({ timeout: 10_000 });
			await expect(runDetail).toContainText("原料 5 条");
			await expect(runDetail).toContainText("已截断");
			await expect(runDetail).toContainText(PROFILE_V1);
			await expect(runDetail).toContainText(RUN_DETAIL_PROFILE_AFTER);
			await expect(runDetail).toContainText("飞马座");
			await expect(runDetail).toContainText("窗口内无条目");
			// 2026-12-24：无变动跳过的组单独一段（label 列表）
			const skippedSection = runDetail.getByTestId("curation-run-detail-skipped");
			await expect(skippedSection).toBeVisible();
			await expect(runDetail).toContainText("无变动，跳过");
			await expect(skippedSection).toContainText("e2e-project");
			await runDetail.getByRole("button", { name: "关闭" }).click();
			await expect(runDetail).toHaveCount(0);

			await card.getByTestId("curation-revisions-btn").click();
			await expect(revisionsModal).toBeVisible({ timeout: 10_000 });
			await expect(revisionsModal.getByTestId("curation-revision-item")).toHaveCount(1);

			// UI 点回滚 → 修订列表刷新为 2（回滚本身记一版）→ 画像恢复 v1
			await revisionsModal.getByTestId(`curation-rollback-${REVISION_ID}`).click();
			await expect(revisionsModal.getByTestId("curation-revision-item")).toHaveCount(2, {
				timeout: 10_000,
			});
			await pollUntil(async () => {
				const d = await api("GET", "/api/memories/docs");
				return d?.docs?.global?.profile === PROFILE_V1 ? d : null;
			});

			// 记忆页确认：画像面板显示恢复后的 v1；锁定知识在回滚后原地幸存（locked 不动）
			await openMemorySection(page);
			await expect(page.getByTestId("profile-summary-panel")).toContainText(PROFILE_V1, {
				timeout: 10_000,
			});
			const lockedCard = page
				.locator('[data-testid^="memory-card-"]')
				.filter({ hasText: KNOW_ANCHOR });
			await expect(lockedCard).toBeVisible({ timeout: 10_000 });
			await expect(lockedCard.getByTestId("memory-locked-badge")).toBeVisible();
		});

		test("删除自动摘要：确认后只删除、不触发重新生成（正文清空显示空态），备注不受影响，经修订历史可回滚找回", async ({
			page,
		}) => {
			await openMemorySection(page);
			await expect(page.getByTestId("profile-summary-panel")).toContainText(PROFILE_V1, { timeout: 10_000 });
			// 2026-12-24：只删除、不触发重建 → 确认框 → 正文清空显示空态（无「正在重新生成」）→ 经修订历史回滚找回
			const runsBefore = (await api("GET", "/api/memories/curation/runs")).runs.length;
			const delBtn = page.getByTestId("profile-summary-reset");
			await expect(delBtn).toBeVisible();
			await expect(delBtn).toHaveText("删除");
			await delBtn.click();
			await expect(page.getByTestId("confirm-dialog")).toBeVisible();
			await page.getByTestId("confirm-ok").click();
			await expect(page.getByTestId("profile-summary-empty")).toBeVisible({ timeout: 10_000 });
			await expect(page.getByTestId("profile-summary-reset")).toHaveCount(0);
			await pollUntil(async () => {
				const d = await api("GET", "/api/memories/docs");
				return d?.docs?.global?.profile === "" ? d : null;
			});
			// 不触发重建：删除前后运行记录数不变（没有 new 的整理运行）
			const runsAfterDelete = (await api("GET", "/api/memories/curation/runs")).runs as unknown[];
			expect(runsAfterDelete.length).toBe(runsBefore);
			// 备注不受影响
			const afterReset = await api("GET", "/api/memories/docs");
			expect(afterReset.docs.global.notes).toBe(NOTES_GLOBAL);
			// 回滚找回（删前那版 = 最新一条 manual 修订）
			const revs = (await api("GET", "/api/memories/curation/revisions")).revisions;
			expect(revs[0].kind).toBe("manual");
			await api("POST", `/api/memories/curation/revisions/${revs[0].id}/rollback`);
			await openMemorySection(page); // 刷新后重开设置→记忆（reload 会关掉设置弹窗）
			await expect(page.getByTestId("profile-summary-panel")).toContainText(PROFILE_V1, { timeout: 10_000 });
		});

		test("修订历史分页：每页 20 条，页脚显示总数与页码，上一页/下一页翻页（REST offset/limit/total）", async ({
			page,
		}) => {
			// 种 21 条修订（同一份空快照；created_at 取未来时间，确保排在 beforeAll 种子与前序用例产生的修订之前）→ 至少 2 页
			const snap = JSON.stringify({ docs: [], knowledge: [], sources: [] });
			const base = Date.now() + 10_000;
			const insert = db!.prepare(
				`INSERT INTO memory_revisions (id, created_at, kind, run_id, model, prompt_version, snapshot)
				 VALUES (?, ?, 'consolidation', NULL, NULL, NULL, ?)`,
			);
			const ids: string[] = [];
			for (let i = 0; i < 21; i++) {
				const id = `e2e-rev-page-${i}`;
				insert.run(id, base + i, snap);
				ids.push(id);
			}
			// REST：第一页 20 条（最新在前）+ total 总数；第二页为余数
			const p1 = await api("GET", "/api/memories/curation/revisions?offset=0&limit=20");
			expect(p1.total).toBeGreaterThanOrEqual(22);
			expect(p1.limit).toBe(20);
			expect(p1.offset).toBe(0);
			expect(p1.revisions).toHaveLength(20);
			expect(p1.revisions[0].id).toBe(ids[20]);
			const p2 = await api("GET", "/api/memories/curation/revisions?offset=20&limit=20");
			expect(p2.revisions).toHaveLength(p1.total - 20);
			expect(p2.total).toBe(p1.total);

			// UI：打开修订历史 → 20 条 + 页脚「共 N 条 · 第 1 / M 页」+ 首页上一页禁用 → 下一页 → 第 2 页
			await page.goto("/");
			await page.getByTestId("sidebar-tab-automation").click();
			await page.getByTestId("automation-builtin-curation").click();
			await page.getByTestId("curation-task-card").getByTestId("curation-revisions-btn").click();
			const modal = page.getByTestId("curation-revisions-modal");
			await expect(modal.getByTestId("curation-revision-item")).toHaveCount(20, { timeout: 10_000 });
			const pages = Math.ceil(p1.total / 20);
			const info = modal.getByTestId("curation-revisions-page-info");
			await expect(info).toContainText(`共 ${p1.total} 条`);
			await expect(info).toContainText(`第 1 / ${pages} 页`);
			await expect(modal.getByTestId("curation-revisions-prev")).toBeDisabled();
			await modal.getByTestId("curation-revisions-next").click();
			await expect(info).toContainText(`第 2 / ${pages} 页`);
			await expect(modal.getByTestId("curation-revisions-prev")).toBeEnabled();
			await expect(modal.getByTestId("curation-revision-item")).toHaveCount(p1.total - 20);
			// 清理本用例种子
			db!.prepare("DELETE FROM memory_revisions WHERE id LIKE 'e2e-rev-page-%'").run();
		});

		test.afterAll(async () => {
			// —— 清理全部测试数据（接口复位 + DB 删行），截图本 spec 从未产生 ——
			try {
				await api("PUT", "/api/memories/curation/model", { model: null });
			} catch { /* 已复位 */ }
			try {
				await api("POST", "/api/memories/curation/pause", { paused: false });
			} catch { /* 已复位 */ }
			try {
				await api("PUT", "/api/memories/config", { semanticEnabled: true });
			} catch { /* 已复位 */ }
			try {
				await api("PUT", "/api/memories/docs/notes", {
					scope: "global",
					content: "",
				});
				await api("PUT", "/api/memories/docs/notes", {
					scope: "project",
					projectId: PROJECT_UI_ID,
					content: "",
				});
			} catch { /* 备注行可能不存在 */ }

			if (db) {
				try {
					// UI 添加的锁定知识走接口删（连带 FTS/来源由 dao 维护）；拿不到 id 时 DB 兜底
					const row = db
						.prepare("SELECT id FROM memories WHERE content LIKE ?")
						.get(`%${KNOW_ANCHOR}%`) as { id: string } | null;
					if (row) {
						await api(
							"DELETE",
							`/api/memories/${encodeURIComponent(row.id)}`,
						).catch(() => {});
					}
					db.prepare("DELETE FROM memory_sessions WHERE session_id LIKE 'e2e-curation-sess-%'").run();
					db.prepare("DELETE FROM memories WHERE id = 'e2e-curation-exec-1'").run();
					db.prepare("DELETE FROM memory_docs WHERE doc_key = 'global:profile' OR doc_key = 'global:notes' OR doc_key LIKE 'project:%'").run();
					db.prepare("DELETE FROM memory_revisions").run();
					db.prepare("DELETE FROM memory_runs").run();
					db.prepare(
						"UPDATE memory_task_state SET paused = 0, curation_model = NULL, last_error = NULL, consecutive_failures = 0",
					).run();
				} catch (e) {
					// 清理失败不掩盖测试结果：隔离目录每轮 globalSetup 整体重建
					console.warn("[memory-curation e2e] DB 清理警告:", e);
				}
				db.close();
				db = undefined as unknown as DatabaseSync;
			}
		});
	});
