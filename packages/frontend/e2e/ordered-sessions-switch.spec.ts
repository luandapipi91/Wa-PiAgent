// 切换会话重排 E2E（第四层）：真实浏览器 + 真实 kernel。
//
// 需求：切换会话时，最新激活的会话位置不变，其他会话按 lastActivity 倒序重排。
// 数据准备复用 ask-stale.spec 模式：直接往 projects.json 写入 4 条会话（lastActivity
// 递减排好初始顺序），发送消息刷新最旧会话的 lastActivity（稳定顺序不变），再切换到
// 中间位置会话，验证「激活会话保持原索引、其余会话围绕它重排」。
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";
import { saveProvider, setUiPrefs, selectModel } from "./helpers";

const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const PREFIX = "s-e2e-order-";
const NEWEST = `${PREFIX}newest`;
const SECOND = `${PREFIX}second`;
const THIRD = `${PREFIX}third`;
const OLDEST = `${PREFIX}oldest`;
const ALL_IDS = [NEWEST, SECOND, THIRD, OLDEST];

function seedSessions() {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	const baseTs = Date.now() - 60 * 60_000;
	const defs = [
		{ id: NEWEST, title: "排序-最新", lastActivity: baseTs + 4000 },
		{ id: SECOND, title: "排序-次新", lastActivity: baseTs + 3000 },
		{ id: THIRD, title: "排序-第三", lastActivity: baseTs + 2000 },
		{ id: OLDEST, title: "排序-最旧", lastActivity: baseTs + 1000 },
	];
	mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
	for (const d of defs) {
		const file = join(E2E_WA_PI_DIR, "sessions", `${d.id}.jsonl`);
		writeFileSync(
			file,
			JSON.stringify({ type: "session", version: 3, id: `uuid-${d.id}` }) + "\n",
			"utf8",
		);
		if (!data.sessions.some((s: any) => s.id === d.id)) {
			data.sessions.push({
				id: d.id,
				projectId: "e2e-proj-1",
				primaryAgent: "dev",
				title: d.title,
				createdAt: 1,
				lastActivity: d.lastActivity,
				piSessionFile: file,
			});
		}
	}
	writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
}

test.describe.serial("切换会话重排", () => {
	test.beforeAll(async () => {
		await saveProvider({
			id: "e2e-order-provider",
			name: "E2E Order",
			slug: "e2e-order",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test.afterAll(async () => {
		for (const id of ALL_IDS) {
			await fetch(`${BASE}/api/sessions/${id}`, { method: "DELETE" }).catch(
				() => {},
			);
		}
	});

	test("切换会话：新激活会话保持原位置，其他会话按最近活跃重排", async ({
		page,
	}) => {
		test.setTimeout(90_000);
		seedSessions();
		await setUiPrefs(page, "zh");
		// 拦截 prompt：touchSession 是前端发请求前的乐观更新，不需要真跑 pi
		await page.route("**/api/agents/*/*/prompt", (route) =>
			route.fulfill({
				contentType: "application/json",
				body: JSON.stringify({ ok: true }),
			}),
		);

		await page.goto("/");
		const rows = page.locator(`[data-testid^="session-${PREFIX}"]`);
		await expect(rows).toHaveCount(4, { timeout: 10_000 });
		const order = () =>
			rows.evaluateAll((els, prefix) =>
				els.map((el) =>
					el.getAttribute("data-testid")!.slice((prefix as string).length),
				),
			`session-${PREFIX}`);
		expect(await order()).toEqual(["newest", "second", "third", "oldest"]);

		// 打开最旧会话（原位索引 3），发一条消息刷新其 lastActivity
		await page.getByTestId(`session-${OLDEST}`).click();
		await expect(page.getByTestId("session-view")).toBeVisible({
			timeout: 10_000,
		});
		await selectModel(page, { label: "E2E Order/model-a" });
		await page.locator('[data-testid="composer-input"] [role="textbox"]').click();
		await page.keyboard.type("刷新活跃时间");
		await page.getByTestId("composer-send").click();
		// 发消息只刷新 lastActivity，不触发重排：稳定顺序仍为初始顺序
		await expect
			.poll(order, { timeout: 5_000 })
			.toEqual(["newest", "second", "third", "oldest"]);

		// 切换到第三（原位索引 2）：它保持索引 2；其余按 lastActivity 倒序：
		// oldest(刚刷新) → newest → second，结果 [oldest, newest, third, second]
		await page.getByTestId(`session-${THIRD}`).click();
		await expect
			.poll(order, { timeout: 5_000 })
			.toEqual(["oldest", "newest", "third", "second"]);
	});
});
