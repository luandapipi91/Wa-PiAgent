// @ 智能体直达委派 E2E（Layer 4，任务 15）
//
// 六个用例：
//   ① 全流程：空框 @ → 选择器 → 选 Explore → 弹窗填任务 → 确认 → 卡片 + 锁定占位
//      → 点托盘「+」卡片加第二张 → 发送 → 卡片执行中 → 两行完成 → 主智能体回复 → reload 后卡片与回复仍在
//   ② 有内容时 @ 也弹列表：不选即普通文本；选中 → 文字保留 + 卡片（无阻断提示）
//   ③ 执行中点停止：卡片中断态（历史权威行）、主回合不继续
//   ④ 拖图片到弹窗任务编辑区：chip 出现、子代理请求体携带图片内容
//   ⑤ 文字 + 派遣按钮：输入文字 → 工具栏「派遣」→ 选 Explore → 确认后锁定
//      （contenteditable=false、文字保留）→ 发送 → 卡片消失、编辑器恢复可编辑且文字保留
//      → 卡片完成 + 主回复 → 再点发送为普通消息（prompt 无 delegations）
//   ⑥ 新会话页直达委派：new-session-pane 发送（不走 optimisticSend、只写回滚凭据）
//      → 执行期间（回合未结束）消息列表出现合成的委派卡片（执行中 + 任务行）
//      → 点任务行「详情」开转录弹窗（标题含 Explore）→ 回合结束后卡片变完成态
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
import { E2E_WS_PORT } from "../playwright.config";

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
/** 用例③：对主请求（含委派结果）的小延迟，让 abort 竞速确定性赢过即时回复 */
let holdMainMs = 0;

/** 是否主请求（带委派结果）：在非 system 消息里搜结果标题——系统提示词本身
 *  含「【委派结果】」字样（delegate-mechanism 段），全 body 搜会误判一切请求；
 *  content 兼容字符串与块数组两种形状 */
function isMainRequest(body: any): boolean {
	const msgs: any[] = Array.isArray(body?.messages) ? body.messages : [];
	return msgs.some((m) => {
		if (m?.role === "system") return false;
		const text =
			typeof m?.content === "string"
				? m.content
				: Array.isArray(m?.content)
					? m.content
						.map((c: any) => (typeof c === "string" ? c : (c?.text ?? "")))
						.join("\n")
					: "";
		return text.includes(RESULT_MARKER);
	});
}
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

/** 非流式回复（openai-completions 完整 JSON，同一文本）：裁定 1 要求假服务双形态。
 *  当前 pi-ai 固定 stream:true 不会走这里，分支避免对上游实现细节的隐性耦合 */
function jsonReply(res: ServerResponse, text: string): void {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			id: "chatcmpl-at-del",
			object: "chat.completion",
			created: 1,
			model: "direct-model",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: text },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		}),
	);
}

/** 进入已建会话：点项目 → 点会话，等会话视图出现（reload 后同样适用，幂等） */
async function openSession(
	page: import("@playwright/test").Page,
	projectName: string,
	sessionId: string,
	waitMs = 15_000,
): Promise<void> {
	await page.goto("/");
	await expect(page.getByTestId("new-session-pane")).toBeVisible({
		timeout: 15_000,
	});
	await page.getByText(projectName).first().click();
	await page.getByTestId(`session-${sessionId}`).click();
	await expect(page.getByTestId("session-view")).toBeVisible({
		timeout: waitMs,
	});
	// 历史加载完成：消息列表出现
	await expect(page.getByTestId("message-list")).toBeVisible({
		timeout: waitMs,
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
				const main = isMainRequest(body);
				const replyText = main ? "DIRECT-OK" : "SEED-REPLY";
			// 按 stream 字段选形态：false → 完整 JSON，缺省/true → SSE
			const respond = () =>
				body?.stream === false
					? jsonReply(res, replyText)
					: sseReply(res, replyText);
				// 用例③：任务标记请求挂起（拉大「执行中点停止」窗口）。
				// 延迟后 socket 可能已被中止的子代理关闭：写失败静默（clientError 兕底）。
				if (!main && raw.includes(STOP_TASK_MARK) && holdMs > 0) {
					setTimeout(() => {
						try {
							respond();
						} catch {
							/* 连接已断 */
						}
					}, holdMs);
					return;
				}
				// 用例③：主请求小延迟后回 DIRECT-OK——停止的 abort 与主回复竞速，
				// 即时回会让 abort 永远输（真模型下 LLM 请求需数秒，abort 先到）
				if (main && holdMainMs > 0) {
					setTimeout(() => {
						try {
							respond();
						} catch {
							/* 连接已断 */
						}
					}, holdMainMs);
					return;
				}
				respond();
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
			// supportsVision：pi 按模型能力决定是否内联图片；未声明会把附件降级为
			// (image omitted) 文本占位，用例④的请求体断言将落空
			models: [
				{
					id: "direct-model",
					contextWindow: 128000,
					maxTokens: 4096,
					supportsVision: true,
				},
			],
		});
	});

	test.afterAll(async () => {
		holdMs = 0;
		holdMainMs = 0;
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

		// 3) 点托盘「+」卡片加第二张（锁定态编辑器不可编辑，追加入口是 delegation-add-card）
		await page.getByTestId("delegation-add-card").click();
		// 「+」卡片弹出的是带搜索框的选择面板（与主智能体切换器共用）
		const picker = page.getByTestId("delegate-agent-picker");
		await expect(picker).toBeVisible();
		await picker.getByText(EXPLORE_ITEM, { exact: true }).click();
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

		// 6.5) 不刷新时卡片也变完成态（P-F1：agent_settled 静默重拉，权威行替换乐观行）。
		// 审查建议修改 5：此前该断言只在 reload 后（盲区）——若 agent_settled 重拉信号
		// 时序漂移（同会话内卡片永远「执行中」），E2E 不会红。等待上限 15s（重拉在 settle
		// 之后异步完成）。
		// exact: true：权威行任务行完成统计文案本身含「执行中 0」子串（「已完成 调用了…
		// 执行中 0 · 点击查看回复」），子串匹配会误命中；meta 是独立 span 文案，用精确匹配
		// 定位乐观/权威形态的差异（乐观=执行中，权威=完成）。
		await expect(card.getByText("执行中", { exact: true })).toHaveCount(0, {
			timeout: 15_000,
		});
		await expect(card.getByText("完成", { exact: true })).toBeVisible({
			timeout: 15_000,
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

	test("有内容时 @ 也弹列表：不选即普通文本；选中 → 文字保留 + 卡片，全程无阻断提示", async ({
		page,
	}) => {
		test.setTimeout(180_000);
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

		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);
		const menu = page.getByTestId("quick-invoke-menu");

		// 1) 有文字 + 末尾 @：照常弹选择器，不再有阻断提示
		await textbox.fill("已有内容 @");
		await expect(menu).toBeVisible();
		await expect(page.getByTestId("delegate-blocked-hint")).toHaveCount(0);

		// 2) 不选、继续输入（末尾不再是 @ 查询词）→ 列表关闭，文字原样保留为普通文本
		await textbox.fill("已有内容 继续");
		await expect(menu).toHaveCount(0);
		await expect(textbox).toContainText("已有内容 继续");

		// 3) 有文字 + @ 选 Explore：草稿文字保留、末尾 @ 查询词移除，确认后卡片加入并锁定
		await textbox.fill("帮我看看 @");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();
		await page.getByTestId("delegation-task-input").fill("只回复 DIRECT-OK");
		await page.getByTestId("delegation-confirm").click();
		await expect(
			page.getByTestId("delegation-tray").getByTestId("delegation-card"),
		).toHaveCount(1);
		await expect(textbox).toContainText("帮我看看");
		// 末尾 @ 与其查询词不残留在草稿里
		await expect(textbox).not.toContainText("@");
		await expect(page.getByTestId("delegate-blocked-hint")).toHaveCount(0);

		// 4) 删卡片解锁 → 文字仍在（被保留而非清空）
		await page.getByTestId("delegation-card-remove").click();
		await expect(page.getByTestId("delegation-card")).toHaveCount(0);
		await expect(textbox).toHaveAttribute("contenteditable", "true");
		await expect(textbox).toContainText("帮我看看");
	});

	test("文字 + 派遣按钮：发送后文字保留并恢复可编辑，再发为普通消息", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const projectName = `e2e-at-btn-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atbtn-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: "会话初始化",
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		await openSession(page, projectName, sessionId);
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});
		await selectModel(page, MODEL_ID);

		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);

		// 1) 输入文字 → 点工具栏「派遣」→ 列表 → 选 Explore → 弹窗
		await textbox.fill("帮我看看这个");
		await page.getByTestId("composer-delegate-btn").click();
		// 派遣按钮弹出带搜索框的选择面板；顺便验证搜索能过滤
		const menu = page.getByTestId("delegate-agent-picker");
		await expect(menu).toBeVisible();
		await menu.getByTestId("delegate-agent-search").fill("探索");
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();

		// 2) 填任务 → 确认 → 锁定态：编辑器不可编辑（contenteditable=false）且文字仍在
		await page.getByTestId("delegation-task-input").fill("只回复 DIRECT-OK");
		await page.getByTestId("delegation-confirm").click();
		const tray = page.getByTestId("delegation-tray");
		await expect(tray).toBeVisible();
		await expect(tray.getByTestId("delegation-card")).toHaveCount(1);
		await expect(textbox).toHaveAttribute("contenteditable", "false");
		await expect(textbox).toHaveText("帮我看看这个");

		// 3) 发送 → 卡片从托盘消失、编辑器恢复可编辑、文字保留（带卡片发送只触发委托）
		await page.getByTestId("composer-send").click();
		await expect(page.getByTestId("delegation-tray")).toHaveCount(0);
		await expect(textbox).toHaveAttribute("contenteditable", "true");
		await expect(textbox).toHaveText("帮我看看这个");

		// 4) 消息列表卡片执行完成（一张卡一行）+ 主回复
		const card = page.getByTestId("delegate-card");
		await expect(card).toHaveCount(1);
		await expect(card).toBeVisible();
		await expect(card.getByText("执行中").first()).toBeVisible();
		const progress = card.locator('[data-testid^="delegate-progress-"]');
		await expect(progress).toBeVisible({ timeout: 30_000 });
		await expect(progress.getByText("排队中")).toHaveCount(0, {
			timeout: 120_000,
		});
		await expect(
			page
				.getByTestId("text-block")
				.filter({ hasText: /^DIRECT-OK$/ })
				.first(),
		).toBeVisible({ timeout: 60_000 });
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 90_000,
		});
		// 权威行替换乐观行变完成态（exact 匹配避开任务行统计文案里的子串，同用例①）
		await expect(card.getByText("执行中", { exact: true })).toHaveCount(0, {
			timeout: 15_000,
		});
		await expect(card.getByText("完成", { exact: true })).toBeVisible({
			timeout: 15_000,
		});

		// 5) 文字仍在 → 再点发送（无卡片）→ 普通 prompt：text 为用户原文、无 delegations
		const promptPromise = page.waitForRequest(
			(req) => req.method() === "POST" && req.url().includes("/prompt"),
		);
		await page.getByTestId("composer-send").click();
		const promptBody = (await promptPromise).postDataJSON();
		expect(promptBody.text).toBe("帮我看看这个");
		expect(promptBody.delegations).toBeUndefined();
	});

	test("执行中点停止：reload 后卡片中断态、主回合不继续", async ({ page }) => {
		test.setTimeout(150_000);
		const projectName = `e2e-at-stop-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atstop-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: "会话初始化",
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		await openSession(page, projectName, sessionId);
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});
		await selectModel(page, MODEL_ID);

		// 拉大停止窗口：假服务对含 STOP-TASK-MARK 的请求（子代理）延迟后再回；
		// 主请求小延迟让 abort 竞速确定性赢过即时回复
		holdMs = 15_000;
		holdMainMs = 600;
		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await page.getByTestId("delegation-task-input").fill("STOP-TASK-MARK 只回复 STOP-HOLD");
		await page.getByTestId("delegation-confirm").click();
		await page.getByTestId("composer-send").click();

		// 执行中：卡片与停止按钮出现，任务行已开跑（进度帧到达）
		const card = page.getByTestId("delegate-card");
		await expect(card).toBeVisible();
		await expect(page.getByTestId("btn-stop")).toBeVisible({ timeout: 15_000 });
		await expect(
			card.locator('[data-testid^="delegate-progress-"]'),
		).toBeVisible({ timeout: 30_000 });

		// 点停止 → 子代理级联中止 → 主回合不继续
		await page.getByTestId("btn-stop").click();
		holdMs = 0; // 安全网：停止后不再挂起后续请求
		holdMainMs = 0;
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});

		// 中断路径的 custom 行落盘同样滞后于 UI 复位：轮询历史 API 直到
		// wa-pi-delegation 行可见（确定性落盘信号）再 reload
		const apiBase = `http://127.0.0.1:${E2E_WS_PORT}`;
		const deadline = Date.now() + 30_000;
		for (;;) {
			const res = await fetch(
				`${apiBase}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
			);
			const body = (await res.json()) as { messages?: any[] };
			const hasCustom = (body.messages ?? []).some((m) => {
				const inner = m?.message ?? m;
				return inner?.customType === "wa-pi-delegation";
			});
			if (hasCustom) break;
			if (Date.now() > deadline)
				throw new Error("停止后 30s 内历史里未见 wa-pi-delegation 行");
			await new Promise((r) => setTimeout(r, 300));
		}

		// reload（落盘已完成）→ 权威行中断态
		await page.reload();
		await openSession(page, projectName, sessionId);
		const reloadedCard = page.getByTestId("delegate-card");
		await expect(reloadedCard).toBeVisible({ timeout: 15_000 });
		await expect(reloadedCard.getByTestId("interrupted-badge")).toBeVisible();
		await expect(reloadedCard.getByText("已中断").first()).toBeVisible();
		// 主回合不继续：无 DIRECT-OK 主回复（种子回复是 SEED-REPLY，不冲突）
		await expect(
			page.getByTestId("text-block").filter({ hasText: /^DIRECT-OK$/ }),
		).toHaveCount(0);
	});

	test("拖图片到弹窗任务编辑区：chip 出现、子代理请求体携带图片内容", async ({
		page,
	}) => {
		test.setTimeout(150_000);
		const projectName = `e2e-at-img-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atimg-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: "会话初始化",
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		await openSession(page, projectName, sessionId);
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});
		await selectModel(page, MODEL_ID);

		// @ → 选 Explore → 弹窗
		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();

		// 拖一张图片到任务编辑区（真实浏览器 DataTransfer 构造，
		// 与 composer-image-attachments.spec 同模式，走真实上传链路）
		await page.getByTestId("delegation-task-box").evaluate((el, b64) => {
			const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
			const dt = new DataTransfer();
			dt.items.add(new File([bytes], "shot.png", { type: "image/png" }));
			el.dispatchEvent(
				new DragEvent("drop", {
					dataTransfer: dt,
					bubbles: true,
					cancelable: true,
				}),
			);
		}, PNG_BASE64);

		// chip 出现（弹窗打开时页面上唯一的 attachment-list 在弹窗内）
		const chips = page
			.getByTestId("delegation-dialog")
			.getByTestId("attachment-list");
		await expect(chips.getByTestId("attachment-chip")).toHaveCount(1, {
			timeout: 20_000,
		});
		await expect(chips.getByTestId("attachment-chip")).toContainText("图片1");

		// 填任务（唯一标记供子代理请求识别）→ 确认 → 发送
		await page
			.getByTestId("delegation-task-input")
			.fill("IMG-TASK-PNG42 只回复 IMG-DONE");
		await page.getByTestId("delegation-confirm").click();
		await expect(page.getByTestId("delegation-tray")).toBeVisible();
		await page.getByTestId("composer-send").click();

		// 假服务收到子代理请求（含任务标记）后，断言请求体携带图片内容
		// （内核读附件文件转 base64 进多模态 content，原文在 raw body 里）
		await expect
			.poll(
				() =>
					llmRequests.find((r) => r.raw.includes("IMG-TASK-PNG42"))?.raw ??
					"",
				{ timeout: 90_000 },
			)
			.toContain(PNG_SIG);
	});

	test("新会话页直达委派：执行期间合成卡片可见 → 详情弹窗 → 完成态", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const projectName = `e2e-at-new-${randomUUID().slice(0, 8)}`;
		await createProject(projectName, `/tmp/${projectName}`);
		// 不预建会话壳：走「开始新会话」页路径——NewSessionPane 不走 optimisticSend，
		// 只写回滚凭据（hostEchoBySession），卡片行须由进度事件合成（任务 2 修复的路径）

		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		await page.goto("/");
		await expect(page.getByTestId("new-session-pane")).toBeVisible({
			timeout: 15_000,
		});
		await selectModel(page, MODEL_ID);

		// 挂起子代理请求，拉大「回合未结束」的断言窗口（复用用例③的 holdMs 机制）
		holdMs = 8_000;

		// 空框 @ → 选 Explore → 弹窗填任务 → 确认（托盘卡片）
		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();
		await page
			.getByTestId("delegation-task-input")
			.fill(`${STOP_TASK_MARK} 只回复 DIRECT-OK`);
		await page.getByTestId("delegation-confirm").click();
		await expect(
			page.getByTestId("delegation-tray").getByTestId("delegation-card"),
		).toHaveCount(1);

		// 发送 → 乐观建会话并进入会话视图
		await page.getByTestId("composer-send").click();
		await expect(page.getByTestId("session-view")).toBeVisible({
			timeout: 15_000,
		});

		// 回合结束前：合成的委派卡片行可见（修复点：新会话页路径此前无卡片），
		// 主回复未出现、btn-stop 仍在
		const card = page.getByTestId("delegate-card");
		await expect(card).toBeVisible({ timeout: 30_000 });
		await expect(page.getByTestId("btn-stop")).toBeVisible();
		await expect(
			page.getByTestId("text-block").filter({ hasText: /^DIRECT-OK$/ }),
		).toHaveCount(0);
		// 执行中 meta + 任务行（首个进度帧即合成，任务行随之渲染）
		await expect(card.getByText("执行中").first()).toBeVisible();
		const progress = card.locator('[data-testid^="delegate-progress-"]');
		await expect(progress).toBeVisible({ timeout: 30_000 });
		await expect(progress.getByText(/任务 1：/)).toBeVisible();

		// 点任务行「详情」（整行 aria-label=委托详情 Explore）→ 转录弹窗（标题含 Explore）
		await progress.getByRole("button", { name: /委托详情/ }).click();
		const modal = page.getByTestId("subagent-transcript-modal");
		await expect(modal).toBeVisible({ timeout: 15_000 });
		await expect(modal.getByText("委托详情")).toBeVisible();
		await expect(modal.getByTestId("transcript-meta")).toContainText("Explore");
		// 关闭弹窗再等回合结束（弹窗有轮询，关闭避免干扰后续断言）
		await modal.getByRole("button", { name: "关闭" }).click();
		await expect(modal).toHaveCount(0);

		// 回合结束 → 卡片变完成态（复用用例①口径：exact 匹配避开任务行统计文案子串）
		holdMs = 0;
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 90_000,
		});
		await expect(card.getByText("执行中", { exact: true })).toHaveCount(0, {
			timeout: 15_000,
		});
		await expect(card.getByText("完成", { exact: true })).toBeVisible({
			timeout: 15_000,
		});
	});

	// 列宽对齐（回归：手动委派卡片曾裸放在行里铺满整行，比上方正文宽出一截）：
	// 卡片必须套在与 assistant 行同构的 w-[90%] 列内——以所在消息行的内容宽
	// （Virtuoso 行包裹 px-4 的内宽）为基准，卡片宽度 ≈ 90%，左边缘与行内容区齐平。
	test("手动委派卡片自成一轮：行头「代理名 · 时间」+ 卡片在 90% 列内、不铺满整行", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		const projectName = `e2e-at-del-w-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atdelw-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: "会话初始化",
			model: MODEL_ID,
			sessionId,
		});
		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		// 本机负载高时 pi 冷启动可超 15s：本用例放宽等待（其余用例保持默认）
		await openSession(page, projectName, sessionId, 90_000);
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, {
			timeout: 60_000,
		});
		await selectModel(page, MODEL_ID);
		const textbox = page.locator(
			'[data-testid="composer-input"] [contenteditable]',
		);
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();
		await page.getByTestId("delegation-task-input").fill("只回复 DIRECT-OK");
		await page.getByTestId("delegation-confirm").click();
		await page.getByTestId("composer-send").click();
		const card = page.getByTestId("delegate-card");
		await expect(card).toBeVisible();

		// 行头：手动委派自成一轮，卡片上方有「代理名 · 时间」标题行（与 assistant 行同款）
		const head = await card.evaluate((el) => {
			let row: HTMLElement | null = el;
			while (row && !(row.getAttribute("data-testid") ?? "").startsWith("msg-"))
				row = row.parentElement;
			if (!row) throw new Error("未找到消息行");
			const col = row.firstElementChild; // w-[90%] 列
			const header = col?.firstElementChild?.textContent ?? "";
			return { text: header.trim() };
		});
		expect(head.text).toMatch(/^研发 · \d{2}:\d{2}$/);

		// 基准 = 卡片所在消息行的内容宽（ Virtuoso itemContent 包裹 px-4 pb-4 的内宽）
		const geo = await card.evaluate((el) => {
			const cardRect = el.getBoundingClientRect();
			let row: HTMLElement | null = el.parentElement;
			while (row && !/(^|\s)px-4(\s|$)/.test(row.className))
				row = row.parentElement;
			if (!row) throw new Error("未找到 px-4 行包裹");
			const cs = getComputedStyle(row);
			const padL = parseFloat(cs.paddingLeft);
			const rowRect = row.getBoundingClientRect();
			return {
				cardWidth: cardRect.width,
				cardLeft: cardRect.left,
				rowInnerWidth:
					row.clientWidth - padL - parseFloat(cs.paddingRight),
				contentLeft: rowRect.left + padL,
			};
		});
		const ratio = geo.cardWidth / geo.rowInnerWidth;
		// 修复前 = 1（铺满整行）；修复后 ≈ 0.9
		expect(ratio).toBeGreaterThan(0.85);
		expect(ratio).toBeLessThan(0.95);
		expect(Math.abs(geo.cardLeft - geo.contentLeft)).toBeLessThan(2);
	});
});
