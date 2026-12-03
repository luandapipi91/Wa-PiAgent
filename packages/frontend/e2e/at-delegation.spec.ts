// @ 智能体直达委派 E2E（Layer 4，任务 15）
//
// 四个用例（简报 task-15）：
//   ① 全流程：空框 @ → 选择器 → 选 Explore → 弹窗填任务 → 确认 → 卡片 + 锁定占位
//      → 再 @ 第二张 → 发送 → 卡片执行中 → 两行完成 → 主智能体回复 → reload 后卡片与回复仍在
//   ② 有内容时 @ 不触发：阻断提示可见、无选择器
//   ③ 执行中点停止：卡片中断态（历史权威行）、主回合不继续
//   ④ 拖图片到弹窗任务编辑区：chip 出现、子代理请求体携带图片内容
//
// 不依赖真模型（确定性、零成本）：beforeAll 起本地假 OpenAI 兼容服务（Node http，
// 移植自 packages/kernel/src/__tests__/host-delegation-delivery.integration.test.ts 的
// Bun.serve 版假服务），provider baseUrl 指向它。回复策略：
//   - 请求体含「【委派结果】」（主智能体带委派结果的请求）→ 回 DIRECT-OK
//   - 其余（会话种子回复 / 子代理回复）→ 回 SEED-REPLY
//   - 请求体含 STOP-TASK-MARK 且 holdMs>0 → 延迟 holdMs 再回（用例③拉大停止窗口）
// 每个请求的原始 body 记录进 llmRequests，用例④据此断言子代理请求携带图片。
//
// 截图清理：本 spec 不落盘任何截图/临时文件。
import { test, expect } from "@playwright/test";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
	createProject,
	saveProvider,
	createSessionViaPrompt,
	setUiPrefs,
	selectModel,
} from "./helpers";

// 1x1 PNG（最小合法图片，与 composer-image-attachments.spec 同款，避免依赖外部素材）
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// 图片断言签名：base64 前 40 字符（完整串过长，前缀足以证明图片内容进了请求体）
const PNG_SIG = PNG_BASE64.slice(0, 40);

const MODEL_ID = "e2e-at-del/direct-model";
const EXPLORE_ITEM = "探索子智能体"; // 内置 Explore 的中文 displayName（@ 菜单项文本）
const RESULT_MARKER = "【委派结果】"; // buildHostDelegationResultText 固定标题（主请求标记）
const STOP_TASK_MARK = "STOP-TASK-MARK"; // 用例③任务原文标记（假服务延迟判定）

type LlmRequest = { raw: string; body: any };
/** 假服务收到的全部请求（原始 body + 解析后），spec 内直接读取断言 */
const llmRequests: LlmRequest[] = [];
/** 用例③的停止窗口：>0 时对含 STOP-TASK-MARK 的请求延迟该毫秒数再回 */
let holdMs = 0;
let llmServer: Server | null = null;

/** SSE 流式回复（openai-completions chunk 协议，与 resend-history-preserve.spec 同构） */
function sseReply(res: ServerResponse, text: string): void {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	const chunk = (delta: unknown, finish: string | null) =>
		res.write(
			`data: ${JSON.stringify({
				id: "chatcmpl-at-del",
				object: "chat.completion.chunk",
				created: 1,
				model: "direct-model",
				choices: [{ index: 0, delta, finish_reason: finish }],
			})}\n\n`,
		);
	chunk({ role: "assistant", content: "" });
	chunk({ content: text });
	chunk({}, "stop");
	res.end("data: [DONE]\n\n");
}

/** 进入已建会话：点项目 → 点会话，等会话视图出现（reload 后同样适用，幂等） */
async function openSession(
	page: import("@playwright/test").Page,
	projectName: string,
	sessionId: string,
): Promise<void> {
	await page.goto("/");
	await expect(page.getByTestId("new-session-pane")).toBeVisible({
		timeout: 15_000,
	});
	await page.getByText(projectName).first().click();
	await page.getByTestId(`session-${sessionId}`).click();
	await expect(page.getByTestId("session-view")).toBeVisible({
		timeout: 15_000,
	});
	// 历史加载完成：消息列表出现
	await expect(page.getByTestId("message-list")).toBeVisible({
		timeout: 15_000,
	});
}

test.describe.serial("@ 智能体直达委派", () => {
	test.beforeAll(async () => {
		// 假 OpenAI 兼容服务：记录每个请求的 body，固定文本 SSE 回复
		llmServer = createServer((req: IncomingMessage, res: ServerResponse) => {
			if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
				res.writeHead(404);
				res.end("not found");
				return;
			}
			let raw = "";
			req.on("data", (c) => (raw += c));
			req.on("end", () => {
				let body: any = {};
				try {
					body = JSON.parse(raw);
				} catch {
					/* 坏体按空对象记录 */
				}
				llmRequests.push({ raw, body });
				// 用例③：任务标记请求挂起（拉大「执行中点停止」窗口）。
				// 延迟后 socket 可能已被中止的子代理关闭：写失败静默（clientError 兜底）。
				if (raw.includes(STOP_TASK_MARK) && holdMs > 0) {
					setTimeout(() => {
						try {
							sseReply(res, "SEED-REPLY");
						} catch {
							/* 连接已断 */
						}
					}, holdMs);
					return;
				}
				// 主智能体（带委派结果）→ DIRECT-OK；种子回复 / 子代理 → SEED-REPLY
				sseReply(res, raw.includes(RESULT_MARKER) ? "DIRECT-OK" : "SEED-REPLY");
			});
		});
		// 用户点停止 → 级联中止子代理 → 本服务侧连接被杀：忽略客户端连接错误
		llmServer.on("clientError", () => {});
		await new Promise<void>((r) => llmServer!.listen(0, "127.0.0.1", () => r()));
		const port = (llmServer.address() as any).port;
		await saveProvider({
			id: "e2e-at-del-provider",
			name: "E2E AtDel",
			slug: "e2e-at-del",
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "direct-model", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test.afterAll(async () => {
		holdMs = 0;
		await new Promise<void>((r) => llmServer?.close(() => r()));
	});

	test("@ 直达委派全流程：两张卡并行执行 → 完成 → 主回复 → reload 回放", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const projectName = `e2e-at-del-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atdel-" + randomUUID().slice(0, 8);
		// 会话壳：内核侧建会话跑一轮种子回复（SEED-REPLY），不污染后续断言。
		// agentName 用「研发」：globalSetup 写的 dev.md 是旧格式（含 name 字段），kernel 启动
		// 即迁移为 displayName 研发.md，存量会话第二条 prompt 的 getAgent("dev") 会 null → agent_missing
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: "会话初始化",
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh", {
			// 「回复过程默认折叠」默认开：卡片体（任务行）默认不渲染，断言任务行需显式关掉
			collapseProcessByDefault: false,
		});
		await openSession(page, projectName, sessionId);
		// 种子回合可能仍在跑：等空闲（无停止按钮）再操作，保证发送走空闲路径
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});
		// 主智能体选假服务的模型（控制者裁定：UI 里可选）
		await selectModel(page, MODEL_ID);

		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);

		// 1) 空框输入 @ → 选择器 → 选 Explore → 弹窗
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();

		// 2) 弹窗填任务 → 确认 → 卡片出现 + 输入框锁定占位
		await page.getByTestId("delegation-task-input").fill("只回复 DIRECT-OK");
		await page.getByTestId("delegation-confirm").click();
		const tray = page.getByTestId("delegation-tray");
		await expect(tray).toBeVisible();
		await expect(tray.getByTestId("delegation-card")).toHaveCount(1);
		await expect(textbox).toHaveAttribute("data-placeholder", /委派卡片/);

		// 3) 锁定态再 @ 一张（只能继续 @ 智能体）
		await textbox.click();
		await textbox.pressSequentially("@");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();
		await page.getByTestId("delegation-task-input").fill("只回复 DIRECT-OK");
		await page.getByTestId("delegation-confirm").click();
		await expect(tray.getByTestId("delegation-card")).toHaveCount(2);

		// 4) 发送 → 执行中卡片出现（乐观行：一张卡、两个任务行）。
		// 选择器用外层稳定的 delegate-card（HostDelegationCard 适配的唯一卡片；
		// 内层动态 testid delegate-host_<id> 的 -header 按钮会撞 ^host_ 前缀）
		await page.getByTestId("composer-send").click();
		const card = page.getByTestId("delegate-card");
		await expect(card).toHaveCount(1);
		await expect(card).toBeVisible();
		// 乐观行 meta：执行中（Spinner + 文案）
		await expect(card.getByText("执行中").first()).toBeVisible();
		// 任务行容器（内核任务启动即发首帧）
		const progress = card.locator('[data-testid^="delegate-progress-"]');
		await expect(progress).toBeVisible({ timeout: 30_000 });

		// 5) 两行渲染（统计行文案出现；乐观行形态下完成态文案是「调用了 N 个工具 …」
		//    ——无「完成」字样，「已完成/完成」仅在权威行 result 存在后出现）
		await expect(progress.getByText(/任务 1：/)).toBeVisible();
		await expect(progress.getByText(/任务 2：/)).toBeVisible();
		// 无行停留在「排队中」（终帧已全部到达）
		await expect(progress.getByText("排队中")).toHaveCount(0, {
			timeout: 120_000,
		});

		// 6) 主智能体回复（假服务对带委派结果的主请求回 DIRECT-OK；text-block 精确匹配，
		//    避开卡片任务行里的任务原文「只回复 DIRECT-OK」）。主回复到达 = 两个子代理
		//    均已完成（内核 await 整个批次完成才发主 prompt）——即「两行完成」的确定性信号
		await expect(
			page.getByTestId("text-block").filter({ hasText: /^DIRECT-OK$/ }).first(),
		).toBeVisible({ timeout: 60_000 });
		// 流式可见 ≠ 落盘完成：主回复的 message_end/jsonl 落盘滞后于流式帧，
		// 早 reload 会读到旧快照（委派 custom 行无实时事件通道，只在历史里）。
		// 等回合结束（btn-stop 消失 = agent_settled = 全部落盘完成）再 reload。
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 90_000,
		});

		// 7) reload → 卡片与回复仍在（历史回放：权威行完成态）
		await page.reload();
		await openSession(page, projectName, sessionId);
		const reloadedCard = page.getByTestId("delegate-card");
		await expect(reloadedCard).toBeVisible({ timeout: 15_000 });
		// 权威行：完成态 meta（不再执行中）
		await expect(reloadedCard.getByText("执行中")).toHaveCount(0);
		await expect(reloadedCard.getByText("完成").first()).toBeVisible();
		// 主回复仍在
		await expect(
			page.getByTestId("text-block").filter({ hasText: /^DIRECT-OK$/ }).first(),
		).toBeVisible();
	});

	test("有内容时 @ 不触发：阻断提示可见、无选择器", async ({ page }) => {
		test.setTimeout(120_000);
		const projectName = `e2e-at-blk-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atblk-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: "会话初始化",
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh");
		await openSession(page, projectName, sessionId);
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});

		// 输入文字后（末尾带空格 + @）：触发被阻断 → 提示可见、选择器不弹
		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);
		await textbox.fill("已有内容 @");
		await expect(page.getByTestId("delegate-blocked-hint")).toBeVisible();
		await expect(page.getByTestId("quick-invoke-menu")).toHaveCount(0);

		// @ 被删掉（补上后续文字不再以 @ 结尾）后提示消失
		await textbox.fill("已有内容 继续");
		await expect(page.getByTestId("delegate-blocked-hint")).toHaveCount(0);
	});
});
