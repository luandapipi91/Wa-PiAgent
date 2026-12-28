// 畸形 ask 参数防御 E2E（第四层）：真实浏览器 + 真实隔离 kernel。
//
// 背景（2026-12-28 整页崩溃）：模型一轮异常输出 5200 个空参 ask_user_question
// （arguments={}，撞上输出 token 上限 stopReason=length）。前端 selectPendingAsks
// 把无回执的 ask 调用一律当待回答提问渲染，AskFormCard 调 initDrafts → 对
// params.questions 直接 forEach → TypeError → React ErrorBoundary 整页「应用发生错误」。
//
// 本 spec 覆盖三层修复：
// 1) 真实内核历史回读（readSessionHistory）：已落盘的 5200 个空参调用被收敛为一条
//    可读提示（不再送前端几千个工具块），页面正常打开、无卡片、输入框不被阻塞；
// 2) 原始畸形消息绕过内核直接进前端（page.route 注入）：不崩、不渲染卡片、不阻塞输入；
// 3) 混合消息：空参调用被忽略，旁边的合法提问卡片照常渲染。
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const SESSION_BURST = "s-e2e-ask-malformed-001"; // 真实 JSONL（走内核 readSessionHistory）
const SESSION_RAW = "s-e2e-ask-malformed-002"; // 前端直收原始畸形消息（mock /messages）
const SESSION_MIXED = "s-e2e-ask-malformed-003"; // 混合：合法 + 畸形
const VALID_TOOLCALL_ID = "tc-e2e-mixed-valid";

const validAsk = {
	questions: [
		{
			question: "畸形参数旁边的正常提问？",
			header: "混合",
			options: [
				{ label: "选项甲", description: "a" },
				{ label: "选项乙", description: "b" },
			],
		},
	],
};

function seedSession(id: string, title: string) {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	if (!data.sessions.some((s: any) => s.id === id)) {
		data.sessions.push({
			id,
			projectId: "e2e-proj-1",
			primaryAgent: "dev",
			title,
			createdAt: 1,
			lastActivity: 1,
			piSessionFile: join(E2E_WA_PI_DIR, "sessions", `${id}.jsonl`),
		});
		writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
	}
	mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
	return join(E2E_WA_PI_DIR, "sessions", `${id}.jsonl`);
}

/** 写一份真实 pi 会话 JSONL：user → assistant(5200 个空参 ask 调用, stopReason=length) → 5200 条错误回执。 */
function seedBurstJsonl(file: string) {
	const N = 5200;
	const lines: string[] = [
		JSON.stringify({ type: "session", version: 3, id: "e2e-ask-malformed-burst" }),
	];
	let parent: string | null = null;
	const add = (message: any) => {
		const id = `e${lines.length}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId: parent,
				timestamp: new Date(1_700_000_000_000 + lines.length * 1000).toISOString(),
				message,
			}),
		);
		parent = id;
	};
	add({ role: "user", content: [{ type: "text", text: "review 前端改动" }], timestamp: 1 });
	add({
		role: "assistant",
		content: Array.from({ length: N }, (_, i) => ({
			type: "toolCall",
			id: `bad-ask-${i}`,
			name: "ask_user_question",
			arguments: {},
		})),
		model: "glm-5.3-flash",
		stopReason: "length",
		timestamp: 2,
	});
	for (let i = 0; i < N; i++) {
		add({
			role: "toolResult",
			toolCallId: `bad-ask-${i}`,
			toolName: "ask_user_question",
			content: [
				{
					type: "text",
					text: `Tool call "ask_user_question" was not executed: the response hit the output token limit`,
				},
			],
			isError: true,
			timestamp: 3,
		});
	}
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
}

async function mockMessages(page: Page, sessionId: string, messages: any[]) {
	await page.route(`**/api/sessions/${sessionId}/messages`, (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				type: "session:messages",
				sessionId,
				messages,
				isActive: false,
				thinkingSince: null,
			}),
		}),
	);
}

async function openSession(page: Page, sessionId: string) {
	await setUiPrefs(page, "zh");
	await page.goto("/");
	const row = page.getByTestId(`session-${sessionId}`);
	await expect(row).toBeVisible({ timeout: 10_000 });
	await row.click();
	await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 10_000 });
}

const composerTextbox = (page: Page) =>
	page.locator('[data-testid="composer-input"] [role="textbox"]');

test.describe.serial("畸形 ask 参数防御（整页崩溃回归）", () => {
	test.beforeAll(async () => {
		await saveProvider({
			id: "e2e-ask-malformed-provider",
			name: "E2E AskMalformed",
			slug: "e2e-ask-malformed",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test("真实内核历史回读：5200 个空参 ask 调用被收敛，页面不崩、无卡片、输入框可用", async ({
		page,
	}) => {
		const file = seedSession(SESSION_BURST, "E2E畸形提问-内核收敛");
		seedBurstJsonl(file);

		await openSession(page, SESSION_BURST);

		// 收敛后的提示文本可见（说明 5200 个调用已被忽略）
		await expect(page.getByText(/5200 个工具调用/)).toBeVisible({
			timeout: 10_000,
		});
		// 没有整页错误、没有提问卡片
		await expect(page.getByText("应用发生错误")).toHaveCount(0);
		await expect(page.locator('[data-testid^="ask-card-"]')).toHaveCount(0);
		await expect(page.getByTestId(`ask-dock-${SESSION_BURST}`)).toHaveCount(0);
		// 输入框未被阻塞（contenteditable=true 且可真实输入）
		const textbox = composerTextbox(page);
		await expect(textbox).toHaveAttribute("contenteditable", "true");
		await textbox.click();
		await page.keyboard.type("页面仍可输入");
		await expect(textbox).toHaveText(/页面仍可输入/);
	});

	test("原始畸形消息直达前端（200 个空参调用）：不崩、不渲染卡片、不阻塞输入", async ({
		page,
	}) => {
		seedSession(SESSION_RAW, "E2E畸形提问-原始消息");
		await mockMessages(page, SESSION_RAW, [
			{
				message: {
					role: "assistant",
					content: Array.from({ length: 200 }, (_, i) => ({
						type: "toolCall",
						id: `raw-bad-${i}`,
						name: "ask_user_question",
						arguments: {},
					})),
					model: "m",
					stopReason: "length",
					timestamp: 1,
				},
				agentName: "dev",
			},
		]);

		await openSession(page, SESSION_RAW);
		await page.waitForTimeout(300);

		await expect(page.getByText("应用发生错误")).toHaveCount(0);
		await expect(page.locator('[data-testid^="ask-card-"]')).toHaveCount(0);
		await expect(page.getByTestId(`ask-dock-${SESSION_RAW}`)).toHaveCount(0);
		const textbox = composerTextbox(page);
		await expect(textbox).toHaveAttribute("contenteditable", "true");
	});

	test("混合：空参调用被忽略，旁边的合法提问卡片照常渲染", async ({ page }) => {
		seedSession(SESSION_MIXED, "E2E畸形提问-混合");
		await mockMessages(page, SESSION_MIXED, [
			{
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "mix-bad-a", name: "ask_user_question", arguments: {} },
						{ type: "toolCall", id: "mix-bad-b", name: "ask_user_question", arguments: { questions: "oops" } },
						{ type: "toolCall", id: VALID_TOOLCALL_ID, name: "ask_user_question", arguments: validAsk },
					],
					model: "m",
					stopReason: "tool_use",
					timestamp: 2,
				},
				agentName: "dev",
			},
		]);
		await page.route(`**/api/sessions/${SESSION_MIXED}/asks`, (route) =>
			route.fulfill({
				contentType: "application/json",
				body: JSON.stringify({
					type: "session:asks",
					sessionId: SESSION_MIXED,
					pending: [VALID_TOOLCALL_ID],
					states: [{ toolCallId: VALID_TOOLCALL_ID, state: "pending" }],
				}),
			}),
		);

		await openSession(page, SESSION_MIXED);
		await expect(
			page.getByRole("button", { name: /选项甲/ }),
		).toBeVisible({ timeout: 10_000 });
		await expect(page.locator('[data-testid^="ask-card-"]')).toHaveCount(1);
		await expect(page.getByTestId(`ask-card-${VALID_TOOLCALL_ID}`)).toBeVisible();
		await expect(page.getByText("应用发生错误")).toHaveCount(0);
	});
});
