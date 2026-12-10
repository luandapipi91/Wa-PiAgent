// ⌘K 会话正文搜索 E2E（第四层）：真实内核 + 真实索引库，
// 验证「按正文找到会话 → 回车 → 跳到那条消息并高亮」。
//
// 素材准备沿用 session-history.spec 的既有先例：直接写 projects.json 会话记录 + 会话 JSONL
// （假 provider 环境下 pi 进程不一定落盘，不能依赖 createSessionViaPrompt 产生正文），
// 再用 POST /api/trash/sessions/restore 触发一次索引增量同步（restore 后会 notify 该会话）。
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";
import { createProject, saveProvider, setUiPrefs } from "./helpers";

const PROJECT_NAME = "e2e-session-content";
const PROJECT_CWD = join(E2E_WA_PI_DIR, PROJECT_NAME);
/** 唯一口令（带时间戳，避免与历史索引内容撞车） */
const PHRASE = "E2E正文口令" + Date.now();
const SESSION_ID = "s-e2e-content-" + Math.random().toString(36).slice(2);
const SESSION_FILE = join(E2E_WA_PI_DIR, "sessions", `${SESSION_ID}.jsonl`);
const ALL_PLACEHOLDER = "搜索会话、文件、命令、技能";

mkdirSync(PROJECT_CWD, { recursive: true });
mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });

/** 写一条会话记录 + 会话 JSONL（用户口令 + 一条助手回复） */
function seedSession(projectId: string): void {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8")) as {
		sessions: any[];
	};
	if (!data.sessions.some((s: any) => s.id === SESSION_ID)) {
		data.sessions.push({
			id: SESSION_ID,
			projectId,
			primaryAgent: "dev",
			title: PHRASE,
			createdAt: Date.now(),
			lastActivity: Date.now(),
			piSessionFile: SESSION_FILE,
		});
		writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
	}
	const line = (
		id: string,
		parentId: string | null,
		role: "user" | "assistant",
		text: string,
		ts: number,
	) =>
		JSON.stringify({
			type: "message",
			id,
			parentId,
			timestamp: new Date(ts).toISOString(),
			message: {
				role,
				content: role === "user" ? text : [{ type: "text", text }],
				...(role === "assistant"
					? { model: "e2e", stopReason: "stop" }
					: {}),
				timestamp: ts,
			},
		});
	writeFileSync(
		SESSION_FILE,
		`${[
			JSON.stringify({ type: "session", version: 3, id: SESSION_ID }),
			line("m1", null, "user", PHRASE, 1),
			line("m2", "m1", "assistant", "收到，这是 E2E 回复", 2),
		].join("\n")}\n`,
		"utf8",
	);
}

/** 让 kernel 对该会话做一次增量同步（restore 成功后 ws-server 会调 notify） */
async function triggerIndexSync(): Promise<void> {
	const res = await fetch(
		`http://127.0.0.1:${E2E_WS_PORT}/api/trash/sessions/restore`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sessionIds: [SESSION_ID] }),
		},
	);
	if (!res.ok) throw new Error(`restore 触发索引失败: ${res.status}`);
}

/** 直接调 kernel 的会话正文搜索接口，直到命中该会话 */
async function waitForIndexHit(): Promise<any> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		const res = await fetch(
			`http://127.0.0.1:${E2E_WS_PORT}/api/sessions/search`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ q: "E2E正文口令" }),
			},
		);
		if (!res.ok) throw new Error(`search 失败: ${res.status}`);
		const body = (await res.json()) as { ready: boolean; results: any[] };
		const hit = body.results.find((x: any) => x.sessionId === SESSION_ID);
		if (hit) return hit;
		if (Date.now() > deadline) {
			throw new Error(
				`索引应在 20 秒内收录会话正文（ready=${body.ready}, results=${body.results.length}）`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

test.describe.serial("⌘K 会话正文搜索与跳转", () => {
	let projectId = "";

	// 假 provider 规避首启 onboarding 向导（modal-overlay 拦截点击），与 explorer.spec 同款
	test.beforeAll(async () => {
		await saveProvider({
			id: "e2e-content-provider",
			name: "E2E Content",
			slug: "e2e_content",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
		const project = await createProject(PROJECT_NAME, PROJECT_CWD);
		projectId = project.id;
	});

	test("按正文找到会话并跳到那条消息", async ({ page }) => {
		test.setTimeout(120_000);
		await setUiPrefs(page, "zh");
		seedSession(projectId);

		// 1) 触发一次索引同步并等收录
		await triggerIndexSync();
		const hit = await waitForIndexHit();
		expect(hit.entryId).toBe("m1");

		// 2) 打开应用；先预热目标会话一次（历史进 store，面板跳转时消息已就绪，
		//    不依赖首次加载落在 5 秒跳转兜底窗口内）
		await page.goto("/");
		await expect(page.getByTestId("new-session-pane")).toBeVisible({
			timeout: 10_000,
		});
		await page.evaluate((sid) => {
			window.dispatchEvent(
				new CustomEvent("wa-pi:open-session", { detail: { sessionId: sid } }),
			);
		}, SESSION_ID);
		await expect(page.getByText(PHRASE).first()).toBeVisible({
			timeout: 15_000,
		});
		await expect(page.getByTestId("session-view")).toBeVisible({
			timeout: 10_000,
		});

		// 用 code 形式发键：Playwright 把 "Control+K" 解析成 key="K"，产品按 e.key==="k" 判定
		await page.keyboard.press("Control+KeyK");
		const input = page.getByPlaceholder(ALL_PLACEHOLDER);
		await expect(input).toBeVisible({ timeout: 5000 });
		await input.fill("E2E正文口令");

		// 3) 等正文命中行（片段里有 <mark> 高亮；不能按「正文」文字判断——
		//    口令本身含「正文」二字，标题行会误命中）→ 回车
		const overlay = page.getByTestId("command-palette-overlay");
		const contentRow = overlay
			.getByRole("option")
			.filter({ has: page.locator("mark") });
		await expect(contentRow.first()).toBeVisible({ timeout: 20_000 });
		await input.press("Enter");
		await expect(overlay).toHaveCount(0);

		// 4) 跳转命中：消息行短暂高亮（约 1.5 秒消退，必须直接捕捉高亮态）
		const flashedRow = page.locator('.jump-flash[data-entry-id="m1"]');
		await expect(flashedRow).toBeVisible({ timeout: 15_000 });
		await expect(flashedRow).toContainText(PHRASE);
	});
});
