// 停止按钮三态 E2E：停止 → 「停止中…」→ 3 秒仍未停止 → 「强行停止」→ 发强杀请求。
//
// 背景（2026-12-05）：pi 冷启动 preflight 实测 20-45s，期间 abort RPC 不应答；内核原 5s
// 超时直接 SIGKILL，在途 prompt 以「进程已退出」失败 → 前端误报「agent 启动失败」。
// 改为：内核 abort() 不再自动超时强杀；前端停止后 3 秒还没停才给「强行停止」入口，
// 由用户显式决定是否杀进程。
//
// 状态构造：SSE 帧注入 agent_start 把前端置于「运行中」（与 queue-immediate.spec 同一范式，
// 不用挂住的假 provider）。/abort 路由拦住不响应 = 模拟「停不下来」；/force-stop 路由
// 拦住并计数。内核侧 forceStop 的真实语义由 kernel agent-manager 单测与路由测试覆盖。
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createProject, saveProvider, setUiPrefs, selectModel } from "./helpers";

const INPUT = '[data-testid="composer-input"] [role="textbox"]';

/** 注入一帧 SSE 事件（与 kernel 广播同构） */
async function emit(page: Page, event: Record<string, unknown>) {
	await page.evaluate((e) => {
		const fn = (window as any).__PI_E2E_EVENT__;
		if (!fn) throw new Error("__PI_E2E_EVENT__ 未挂载（非 dev 环境？）");
		fn(e);
	}, event);
}

/** 建项目 → 建会话（真实 REST）→ 打开该会话，返回 sessionId */
async function openSession(page: Page, projectName: string): Promise<string> {
	const project = await createProject(projectName, `/tmp/${projectName}`);
	await setUiPrefs(page, "zh");
	await page.goto("/");
	await expect(page.getByTestId("new-session-pane")).toBeVisible({
		timeout: 10_000,
	});
	await page.getByTestId("project-select").selectOption(project.id);
	await selectModel(page, { label: "E2E ForceStop/model-a" });

	// 用一条消息建出会话（provider 指向不可达端口 → 立刻失败结束，不会长跑）
	const first = `建会话-${randomUUID().slice(0, 8)}`;
	await page.locator(INPUT).fill(first);
	await page.getByTestId("composer-send").click();
	await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 15_000 });

	const sessionId = await page
		.locator("[data-testid^='msg-']")
		.first()
		.getAttribute("data-testid")
		.then((v) => v!.replace(/^msg-/, "").replace(/-\d+$/, ""));
	if (!sessionId) throw new Error("未能解析当前会话 id");
	return sessionId;
}

test.describe.serial("停止 → 强行停止", () => {
	test.beforeAll(async () => {
		// 预置 provider：规避首启 onboarding 向导拦截点击
		await saveProvider({
			id: "e2e-force-stop-provider",
			name: "E2E ForceStop",
			slug: "e2e_force_stop",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test("停止中… 3 秒未停 → 按钮变「强行停止」→ 点击发出 /force-stop", async ({ page }) => {
		test.setTimeout(120_000);
		const slug = randomUUID().slice(0, 8);
		const sessionId = await openSession(page, `e2e-force-stop-${slug}`);

		// /abort 拦住不响应：模拟 pi 迟迟不应答（冷启动 preflight 很慢 / agent loop 卡死）
		let abortCalls = 0;
		await page.route("**/api/agents/**/abort", () => {
			abortCalls++;
			// 不 fulfill：请求挂起，会话保持「运行中」
		});
		let forceStopCalls = 0;
		let forceStopBody = "";
		await page.route("**/api/agents/**/force-stop", async (route) => {
			forceStopCalls++;
			forceStopBody = route.request().postData() ?? "";
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ ok: true }),
			});
		});

		// 运行中（注入 agent_start）→ 出现「停止」
		await emit(page, {
			type: "sdk:event",
			sessionId,
			event: { type: "agent_start" },
		});
		const btn = page.getByTestId("btn-stop");
		await expect(btn).toBeVisible({ timeout: 10_000 });
		await expect(btn).toHaveAttribute("data-state", "idle");
		await expect(btn).toHaveText("停止");

		// ★ 第一次点：停止中…（禁用），只发 /abort
		await btn.click();
		await expect(btn).toHaveAttribute("data-state", "stopping");
		await expect(btn).toHaveText("停止中…");
		await expect(btn).toBeDisabled();
		await expect.poll(() => abortCalls, { timeout: 10_000 }).toBe(1);
		expect(forceStopCalls).toBe(0);

		// ★ 3 秒后仍未停 → 「强行停止」且可点（内核不再自动杀，等用户决定）
		await expect(btn).toHaveAttribute("data-state", "force", { timeout: 10_000 });
		await expect(btn).toHaveText("强行停止");
		await expect(btn).toBeEnabled();
		expect(forceStopCalls).toBe(0);

		// ★ 再点：发出 /force-stop（带 agentName）
		await btn.click();
		await expect.poll(() => forceStopCalls, { timeout: 10_000 }).toBe(1);
		expect(forceStopBody).toContain("agentName");

		// 模拟内核强杀结算（合成 agent_end）：按钮随运行态结束而消失
		await emit(page, {
			type: "sdk:event",
			sessionId,
			event: { type: "agent_end", synthetic: true },
		});
		await emit(page, {
			type: "sdk:event",
			sessionId,
			event: { type: "agent_settled" },
		});
		await expect(btn).toBeHidden({ timeout: 10_000 });
	});
});
