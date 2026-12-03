// 后台任务 E2E（第四层）：真实浏览器 + 真实前端链路 + 真实 kernel。
//
// 验证路径：
// 1. 会话顶栏入口（btn-background-tasks）无运行中任务时不渲染角标；SSE 注入 running →
//    内联卡片（bg-task-card-<toolCallId>）实时变「运行中」、角标 1；「详情」弹窗（bg-detail）
//    含命令全文与「输出实时写入」提示；面板（bg-panel）停止任务发出 POST .../cancel；
//    注入 cancelled → 卡片「已取消」、角标消失。
// 2. 注入 success（exitCode 0、writeBack sent）→ 卡片显示尾部输出与「查看输出」；
//    详情弹窗退出码 0、回写「已送达」；「清除已结束」发出 clear-finished 后列表空态。
//
// 状态构造：SSE 帧注入（window.__PI_E2E_EVENT__，与真实 SSE 同一条 dispatch 主路径）；
// 消息历史经 page.route 在真实响应基础上追加 background_run 的 toolCall/toolResult
// （route.fetch 放行真实请求拿真实响应，保持响应形状一致再 fulfill）；
// background-tasks 接口按 kernel 真实形状伪造（GET {tasks}、cancel {task}、clear-finished {removed}）。
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createProject, saveProvider, setUiPrefs, selectModel } from "./helpers";

const INPUT = '[data-testid="composer-input"] [role="textbox"]';
const TOOLCALL_ID = "tc-bg";
const TASK_ID = "bg-e2e";
const COMMAND = "npm test";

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
	await selectModel(page, { label: "E2E Queue/model-a" });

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

/** 构造一条后台任务记录（必填字段齐、可 patch），形状与 kernel BackgroundTaskRecord 一致 */
function taskRecord(sessionId: string, patch: Record<string, unknown> = {}) {
	return {
		id: TASK_ID,
		sessionId,
		projectId: "e2e-bg-proj",
		kind: "shell",
		command: COMMAND,
		cwd: "/tmp",
		status: "running",
		startedAt: new Date().toISOString(),
		outputFilePath: "/tmp/bg-e2e.log",
		toolCallId: TOOLCALL_ID,
		...patch,
	};
}

/** 拦截会话消息接口：先放行真实请求拿到真实响应，再追加 background_run 的
 *  toolCall（assistant）与 toolResult（details.taskId 是卡片读 store 的钥匙）。 */
async function routeMessagesWithBackgroundCall(page: Page) {
	await page.route("**/api/sessions/*/messages", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as {
			messages: any[];
			isActive: boolean;
			thinkingSince: number | null;
		};
		body.messages.push(
			{
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: TOOLCALL_ID,
							name: "background_run",
							arguments: { command: COMMAND },
						},
					],
					stopReason: "tool_use",
					timestamp: Date.now(),
				},
				agentName: "dev",
			},
			{
				message: {
					role: "toolResult",
					toolCallId: TOOLCALL_ID,
					toolName: "background_run",
					content: [{ type: "text", text: `已在后台启动任务 ${TASK_ID}` }],
					details: { taskId: TASK_ID },
					isError: false,
					timestamp: Date.now(),
				},
				agentName: "dev",
			},
		);
		await route.fulfill({
			status: response.status(),
			contentType: response.headers()["content-type"] ?? "application/json",
			body: JSON.stringify(body),
		});
	});
}

/** 伪造后台任务 REST（形状与 kernel 路由一致）：GET 空列表 / cancel 返回取消态 / clear-finished 记录调用 */
async function routeBackgroundTasksApi(
	page: Page,
	sessionId: string,
	hooks: {
		onCancel?: (path: string) => void;
		onClearFinished?: (path: string) => void;
	} = {},
) {
	const pathOf = (url: string) => new URL(url).pathname;
	await page.route("**/api/sessions/*/background-tasks", (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ tasks: [] }),
		}),
	);
	await page.route("**/api/sessions/*/background-tasks/*/cancel", async (route) => {
		hooks.onCancel?.(pathOf(route.request().url()));
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				task: taskRecord(sessionId, {
					status: "cancelled",
					cancelledBy: "user",
					finishedAt: new Date().toISOString(),
				}),
			}),
		});
	});
	await page.route(
		"**/api/sessions/*/background-tasks/clear-finished",
		async (route) => {
			hooks.onClearFinished?.(pathOf(route.request().url()));
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ removed: 1 }),
			});
		},
	);
}

/** 重新打开会话（重载后内存选中态丢失，从最近会话列表点回，触发重新拉取消息/任务） */
async function reopenSession(page: Page, sessionId: string) {
	await page.goto("/");
	await expect(page.getByTestId("new-session-pane")).toBeVisible({
		timeout: 10_000,
	});
	await page.getByTestId(`session-${sessionId}`).click();
	await expect(page.getByTestId("session-view")).toBeVisible({
		timeout: 15_000,
	});
	// 卡片出现 = 伪造的消息历史已被前端渲染（toolCall/toolResult → background 段）
	const card = page.getByTestId(`bg-task-card-${TOOLCALL_ID}`);
	await expect(card).toBeVisible({ timeout: 10_000 });
	return card;
}

test.describe.serial("后台任务", () => {
	test.beforeAll(async () => {
		// 预置 provider：规避首启 onboarding 向导拦截点击
		await saveProvider({
			id: "e2e-queue-provider",
			name: "E2E Queue",
			slug: "e2e_queue",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test("入口无角标 → 注入 running → 卡片运行中 + 角标 1 → 面板停止 → 注入 cancelled → 更新", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		const slug = randomUUID().slice(0, 8);
		const sessionId = await openSession(page, `e2e-bg-a-${slug}`);

		await routeMessagesWithBackgroundCall(page);
		let cancelPath = "";
		await routeBackgroundTasksApi(page, sessionId, {
			onCancel: (p) => {
				cancelPath = p;
			},
		});

		const card = await reopenSession(page, sessionId);

		// 1. 入口存在且无角标（store 无任务）
		await expect(page.getByTestId("btn-background-tasks")).toBeVisible();
		await expect(page.getByTestId("bg-badge")).toHaveCount(0);

		// 2. SSE 注入 running
		await emit(page, {
			type: "background-task:changed",
			sessionId,
			task: taskRecord(sessionId),
		});

		// 3. 卡片显示命令与「运行中」，角标 1（卡片内查询用 locator 链限定）
		await expect(card).toContainText(COMMAND);
		await expect(card).toContainText("运行中");
		// 运行中：卡片提供查看输出（日志实时写入）、不提供停止；按钮区靠右
		await expect(card.getByTestId("bg-task-open-output")).toBeVisible();
		await expect(card.getByTestId("bg-task-stop")).toHaveCount(0);
		await expect(page.getByTestId("bg-badge")).toHaveText("1");

		// 3b. 详情弹窗：命令全文 + 输出实时写入提示；ESC 关闭
		await card.getByTestId("bg-task-detail").click();
		const detail = page.getByTestId("bg-detail");
		await expect(detail).toBeVisible();
		await expect(detail).toContainText(COMMAND);
		await expect(detail).toContainText("输出实时写入");
		await page.keyboard.press("Escape");
		await expect(detail).toHaveCount(0);

		// 4. 面板 1 行 → 点「停止」→ 前端发出 cancel 请求
		await page.getByTestId("btn-background-tasks").click();
		const panel = page.getByTestId("bg-panel");
		await expect(panel).toBeVisible();
		await expect(panel.getByTestId("bg-panel-row")).toHaveCount(1);
		await panel.getByTestId("bg-panel-stop").click();
		await expect
			.poll(() => cancelPath, { timeout: 10_000 })
			.toContain(`/background-tasks/${TASK_ID}/cancel`);

		// 5. 注入 cancelled → 卡片「已取消」，角标消失（运行中归零）
		await emit(page, {
			type: "background-task:changed",
			sessionId,
			task: taskRecord(sessionId, {
				status: "cancelled",
				cancelledBy: "user",
				finishedAt: new Date().toISOString(),
			}),
		});
		await expect(card).toContainText("已取消");
		await expect(page.getByTestId("bg-badge")).toHaveCount(0);
	});

	test("注入 success（exitCode 0、writeBack sent）→ 卡片显示尾部输出与查看输出；点「详情」→ bg-detail-exitcode 文本 0、bg-detail-writeback 含「已送达」；清除已结束 → 请求 clear-finished → 列表空态", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		const slug = randomUUID().slice(0, 8);
		const sessionId = await openSession(page, `e2e-bg-b-${slug}`);

		await routeMessagesWithBackgroundCall(page);
		let clearPath = "";
		await routeBackgroundTasksApi(page, sessionId, {
			onClearFinished: (p) => {
				clearPath = p;
			},
		});

		const card = await reopenSession(page, sessionId);

		// 注入 success（终态 → 卡片默认折叠，后续先展开再断言展开区）
		await emit(page, {
			type: "background-task:changed",
			sessionId,
			task: taskRecord(sessionId, {
				status: "success",
				exitCode: 0,
				finishedAt: new Date().toISOString(),
				outputTail: ["177 pass", "0 fail"],
				writeBack: { status: "sent", at: new Date().toISOString() },
			}),
		});
		await expect(card).toContainText("成功");

		await card.getByTestId(`bg-task-card-${TOOLCALL_ID}-header`).click();
		await expect(card.getByTestId("bg-task-output-tail")).toContainText(
			"177 pass",
		);
		await expect(card.getByTestId("bg-task-open-output")).toBeVisible();

		// 详情弹窗：退出码 0、回写「已送达」
		await card.getByTestId("bg-task-detail").click();
		const detail = page.getByTestId("bg-detail");
		await expect(detail).toBeVisible();
		await expect(detail.getByTestId("bg-detail-exitcode")).toHaveText("0");
		await expect(detail.getByTestId("bg-detail-writeback")).toContainText(
			"已送达",
		);
		await page.keyboard.press("Escape");
		await expect(detail).toHaveCount(0);

		// 面板清除已结束 → 发出 clear-finished → 列表对账后空态
		await page.getByTestId("btn-background-tasks").click();
		const panel = page.getByTestId("bg-panel");
		await expect(panel).toBeVisible();
		await expect(panel.getByTestId("bg-panel-row")).toHaveCount(1);
		await panel.getByTestId("bg-panel-clear").click();
		await expect
			.poll(() => clearPath, { timeout: 10_000 })
			.toContain("/background-tasks/clear-finished");
		await expect(panel.getByTestId("bg-panel-empty")).toBeVisible();
	});
});
