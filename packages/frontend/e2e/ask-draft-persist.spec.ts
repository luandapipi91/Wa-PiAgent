// 提问卡片作答草稿 E2E（第四层）：真实浏览器里验证「收起再展开 / 切换「其他」不丢已填内容」。
//
// 背景：展开卡片（AskFormCard）与折叠便签（AskQuickBar）各自持有一份选中状态，
// 收起 = 卸载卡片 → 再展开时从空白重建，卡片里选的选项、填的备注 / 「其他」文字全部丢失；
// 点一下普通选项还会把「其他」里输入的文字清空。
// 修复后：草稿由 AskDock 按 toolCallId 持有，卡片与便签读写同一份；切换「其他」只切 mode，
// 两边输入都保留。本 spec 覆盖：① 收起→便签 chip 同步高亮→展开后选中与备注都在；
// ② 「其他」文字收起再展开仍在；③ 单选题 A→其他→B 只亮 B（不得双选）。
//
// 数据准备同 ask-stale.spec：projects.json 写会话记录，page.route 注入含未回答 ask 的 assistant 消息，
// /asks 固定回 pending（避免真实内核 AskRegistry 无此条目而转失效只读）。
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const SESSION_ID = "s-e2e-ask-draft-001";
const TOOLCALL_ID = "tc-e2e-ask-draft-1";

const askParams = {
	questions: [
		{
			question: "选择存储方案？",
			header: "存储",
			options: [
				{ label: "SQLite", description: "轻量" },
				{ label: "PostgreSQL", description: "生产级" },
			],
		},
	],
};

function seedSession() {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	if (!data.sessions.some((s: any) => s.id === SESSION_ID)) {
		data.sessions.push({
			id: SESSION_ID,
			projectId: "e2e-proj-1",
			primaryAgent: "dev",
			title: "E2E提问草稿不丢",
			createdAt: 1,
			lastActivity: 1,
			piSessionFile: join(E2E_WA_PI_DIR, "sessions", `${SESSION_ID}.jsonl`),
		});
		writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
	}
	mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${SESSION_ID}.jsonl`),
		JSON.stringify({ type: "session", version: 3, id: "e2e-ask-draft-uuid" }) + "\n",
		"utf8",
	);
}

/** 拦截 /messages 注入未回答的 ask；/asks 固定回 pending（卡片保持可作答） */
async function injectPendingAsk(page: Page) {
	await page.route(`**/api/sessions/${SESSION_ID}/messages`, (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				type: "session:messages",
				sessionId: SESSION_ID,
				messages: [
					{
						message: {
							role: "assistant",
							content: [
								{
									type: "toolCall",
									id: TOOLCALL_ID,
									name: "ask_user_question",
									arguments: askParams,
								},
							],
							model: "m",
							stopReason: "tool_use",
							timestamp: 1,
						},
						agentName: "dev",
					},
				],
				isActive: true,
				thinkingSince: null,
			}),
		}),
	);
	await page.route(`**/api/sessions/${SESSION_ID}/asks`, (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				type: "session:asks",
				sessionId: SESSION_ID,
				pending: [TOOLCALL_ID],
			}),
		}),
	);
}

async function openSession(page: Page) {
	await setUiPrefs(page, "zh");
	await page.goto("/");
	const row = page.getByTestId(`session-${SESSION_ID}`);
	await expect(row).toBeVisible({ timeout: 10_000 });
	await row.click();
	await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 10_000 });
	await expect(page.getByTestId(`ask-card-${TOOLCALL_ID}`)).toBeVisible({
		timeout: 10_000,
	});
}

const card = (page: Page) => page.getByTestId(`ask-card-${TOOLCALL_ID}`);
// 选项按钮的可访问名含前导单选图标（「○ PostgreSQL — 生产级」），用非锚定正则匹配
const option = (page: Page, label: string) =>
	card(page).getByRole("button", { name: new RegExp(label) });
const highlighted = (loc: import("@playwright/test").Locator) =>
	expect(loc).toHaveClass(/bg-accent-soft/);
const notHighlighted = (loc: import("@playwright/test").Locator) =>
	expect(loc).not.toHaveClass(/bg-accent-soft/);

test.describe.serial("提问卡片草稿：收起/展开、切换「其他」不丢已填内容", () => {
	test.beforeAll(async () => {
		// 无供应商时 App 会自动弹出 onboarding 向导挡住点击，预置假 provider 规避
		await saveProvider({
			id: "e2e-ask-draft-provider",
			name: "E2E AskDraft",
			slug: "e2e-ask-draft",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test("卡片选 PostgreSQL + 填备注 → 收起：便签 chip 高亮；再展开：选中与备注都在", async ({
		page,
	}) => {
		seedSession();
		await injectPendingAsk(page);
		await openSession(page);

		await option(page, "PostgreSQL").click();
		const notes = card(page).locator("input");
		await notes.fill("要支持迁移");
		await highlighted(option(page, "PostgreSQL"));

		await page.getByRole("button", { name: "收起" }).click();
		const quick = page.getByTestId("ask-quick-bar");
		await expect(quick).toBeVisible();
		// 修复前：便签只有自己的 quickSel，卡片里选的根本不带过来
		await highlighted(quick.getByRole("button", { name: "PostgreSQL" }));
		await notHighlighted(quick.getByRole("button", { name: "SQLite" }));

		await page.getByRole("button", { name: "展开" }).click();
		await expect(card(page)).toBeVisible();
		await highlighted(option(page, "PostgreSQL"));
		await notHighlighted(option(page, "SQLite"));
		await expect(card(page).locator("input")).toHaveValue("要支持迁移");
	});

	test("「其他」里输入文字 → 收起再展开：文字还在、提交可用", async ({ page }) => {
		seedSession();
		await injectPendingAsk(page);
		await openSession(page);

		await card(page).getByRole("button", { name: "其他…" }).click();
		await card(page).locator("textarea").fill("Redis");
		await page.getByRole("button", { name: "收起" }).click();
		// 便签：「其他」模式下 chip 无高亮，但草稿完整 → 可提交
		await notHighlighted(page.getByTestId("ask-quick-bar").getByRole("button", { name: "PostgreSQL" }));
		await expect(page.getByRole("button", { name: "提交" })).toBeEnabled();

		await page.getByRole("button", { name: "展开" }).click();
		await expect(card(page).locator("textarea")).toHaveValue("Redis");
		await expect(page.getByRole("button", { name: "提交" })).toBeEnabled();
	});

	test("单选题：选 SQLite → 点「其他」→ 再点 PostgreSQL：只亮 PostgreSQL（不得双选）", async ({
		page,
	}) => {
		seedSession();
		await injectPendingAsk(page);
		await openSession(page);

		await option(page, "SQLite").click();
		await highlighted(option(page, "SQLite"));
		await card(page).getByRole("button", { name: "其他…" }).click();
		await notHighlighted(option(page, "SQLite"));
		await option(page, "PostgreSQL").click();
		await highlighted(option(page, "PostgreSQL"));
		await notHighlighted(option(page, "SQLite"));
		await expect(page.getByRole("button", { name: "提交" })).toBeEnabled();
	});
});
