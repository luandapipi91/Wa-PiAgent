// @ 委派「附带最近对话」E2E（Layer 4）
//
// 一个用例，覆盖 2026-12-04 用户反馈：附带给子代理的父会话摘录夹着「调用 bash ×1」工具统计行、
// 长回合的最终回复被截掉，和聊天里「复制」按钮复制到的内容对不上。
//
// 流程：内核侧经 prompt 建会话——假服务对种子回合先回「正文 + bash 工具调用」，工具结果回来后回
// 最终回复，种出真实形态的一轮（assistant: text+toolCall → toolResult → assistant: text）。
// 浏览器里打开该会话 → @ → Explore → 弹窗打开「附带」开关 → 只读预览的助手行是正文首行
// （不是「调用 …」）→ 确认发送 → 断言假服务收到的子代理请求体：摘录不含工具统计行、含轮末最终回复、
// 正文段按空行拼接（与复制按钮 fullText 同口径）→ 主智能体回复 DIRECT-OK 收尾。
//
// 不依赖真模型：beforeAll 起本地假 OpenAI 兼容服务（移植自 at-delegation.spec），按请求特征分流：
//   - 非系统消息含「【委派结果】」（主智能体带委派结果）→ DIRECT-OK
//   - 含 SUBAGENT-TASK-MARK（子代理任务）→ SUBAGENT-OK
//   - 含 SEED-MARK 且带 tools（种子回合）：末尾消息是 tool 结果 → FINAL-REPLY-REPORT；否则 →
//     流式回「INTERMEDIATE-NOTE」正文 + bash 工具调用
//   - 其余 → SEED-REPLY
// 截图清理：本 spec 不落盘任何截图/临时文件。
// 第二个用例覆盖「附带记录里的图片」：经内核接口发一张图（附件落项目 .wa-pi/uploads）→ 假服务回 IMAGE-REPLY → 开附带预览，
// 用户轮按气泡同款渲染缩略图（真实加载 naturalWidth > 0）→ 子代理请求体只含图片的 path: 路径、不含 image 数据块
// （用户决定：不发图片数据，子代理需要时自己 read）。
import { test, expect } from "@playwright/test";
import {
	createServer,
	type Server,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { E2E_WS_PORT } from "../playwright.config";
import {
	createProject,
	saveProvider,
	createSessionViaPrompt,
	setUiPrefs,
	selectModel,
} from "./helpers";

const MODEL_ID = "e2e-at-excerpt/direct-model";
const EXPLORE_ITEM = "探索子智能体";
const RESULT_MARKER = "【委派结果】";
const SEED_MARK = "EXCERPT-SEED-MARK";
const SUBAGENT_MARK = "EXCERPT-SUBAGENT-TASK";
const IMAGE_MARK = "EXCERPT-IMAGE-MARK";
const INTERMEDIATE = "INTERMEDIATE-NOTE-先看现场";
const FINAL = "FINAL-REPLY-REPORT-实现已完成";
const IMAGE_REPLY = "IMAGE-REPLY-看到了截图";
// 1x1 PNG（最小合法图片，与 composer-image-attachments.spec 同款）
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

type LlmRequest = { raw: string; body: any };
const llmRequests: LlmRequest[] = [];
let llmServer: Server | null = null;

/** 经内核 REST 发一条带图片附件的 prompt（与前端发送同一请求体形状：attachments = AttachmentRef[]） */
async function promptWithImage(
	projectId: string,
	sessionId: string,
	text: string,
	image: { path: string; size: number },
): Promise<void> {
	const res = await fetch(
		`http://127.0.0.1:${E2E_WS_PORT}/api/agents/${projectId}/${sessionId}/prompt`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				agentName: "研发",
				text,
				model: MODEL_ID,
				attachments: [
					{ kind: "image", name: "shot.png", path: image.path, size: image.size },
				],
			}),
		},
	);
	if (!res.ok) {
		throw new Error(`promptWithImage(${res.status}): ${await res.text()}`);
	}
}

/** 非系统消息里含结果标题即主请求（系统提示词本身含该字样，不能全 body 搜） */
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

function sseStart(res: ServerResponse) {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	const chunk = (delta: unknown, finish: string | null) =>
		res.write(
			`data: ${JSON.stringify({
				id: "chatcmpletion-at-excerpt",
				object: "chat.completion.chunk",
				created: 1,
				model: "direct-model",
				choices: [{ index: 0, delta, finish_reason: finish }],
			})}\n\n`,
		);
	return chunk;
}

/** 纯文本流式回复 */
function sseText(res: ServerResponse, text: string): void {
	const chunk = sseStart(res);
	chunk({ role: "assistant", content: "" });
	chunk({ content: text });
	chunk({}, "stop");
	res.end("data: [DONE]\n\n");
}

/** 「正文 + bash 工具调用」流式回复：pi 会生成一条含 text + toolCall 的 assistant 消息 */
function sseTextThenToolCall(res: ServerResponse, text: string): void {
	const chunk = sseStart(res);
	chunk({ role: "assistant", content: "" });
	chunk({ content: text });
	chunk({
		tool_calls: [
			{
				index: 0,
				id: "call_e2e_echo",
				type: "function",
				function: { name: "bash", arguments: JSON.stringify({ command: "echo ok" }) },
			},
		],
	});
	chunk({}, "tool_calls");
	res.end("data: [DONE]\n\n");
}

/** 进入已建会话：点项目 → 点会话 → 等消息列表 */
async function openSession(page: import("@playwright/test").Page, projectName: string, sessionId: string) {
	await page.goto("/");
	await expect(page.getByTestId("new-session-pane")).toBeVisible({ timeout: 15_000 });
	await page.getByText(projectName).first().click();
	await page.getByTestId(`session-${sessionId}`).click();
	await expect(page.getByTestId("message-list")).toBeVisible({ timeout: 15_000 });
}

test.describe.serial("@ 委派附带最近对话摘录", () => {
	test.beforeAll(async () => {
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
				const msgs: any[] = Array.isArray(body?.messages) ? body.messages : [];
				const lastRole = msgs.length ? msgs[msgs.length - 1]?.role : "";
				const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
				if (isMainRequest(body)) return sseText(res, "DIRECT-OK");
				if (raw.includes(SUBAGENT_MARK)) return sseText(res, "SUBAGENT-OK");
				if (raw.includes(IMAGE_MARK) && lastRole === "user") return sseText(res, IMAGE_REPLY);
				if (raw.includes(SEED_MARK) && hasTools) {
					return lastRole === "tool"
						? sseText(res, FINAL)
						: sseTextThenToolCall(res, INTERMEDIATE);
				}
				return sseText(res, "SEED-REPLY");
			});
		});
		llmServer.on("clientError", () => {});
		await new Promise<void>((r) => llmServer!.listen(0, "127.0.0.1", () => r()));
		const port = (llmServer.address() as any).port;
		await saveProvider({
			id: "e2e-at-excerpt-provider",
			name: "E2E AtExcerpt",
			slug: "e2e-at-excerpt",
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: "sk-e2e",
			api: "openai-completions",
			// supportsVision：图片轮真的走多模态通道（模型能看到图），这样「子代理请求不含 image 块」
			// 才是有鉴别力的断言——通道活着但内核没把历史图片塞进去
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
		await new Promise<void>((r) => llmServer?.close(() => r()));
	});

	test("附带最近 1 轮：弹窗预览与子代理收到的摘录都和「复制」按钮同口径（无工具统计行、含最终回复）", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		// 假服务的请求记录跨用例累积：用例 ① 的子代理请求也含 SUBAGENT_MARK，开头清空避免误命中
		llmRequests.length = 0;
		const projectName = `e2e-at-excerpt-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atexcerpt-" + randomUUID().slice(0, 8);
		// 种子回合：假服务先回正文 + bash 调用，工具结果回来后回最终回复（agentName 研发：见 at-delegation.spec 说明）
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: `${SEED_MARK} 请检查`,
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		await openSession(page, projectName, sessionId);
		// 种子回合可能仍在跑：等空闲（无停止按钮）再操作
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, { timeout: 60_000 });
		await selectModel(page, MODEL_ID);

		// 种子回合确实走了「工具调用 → 最终回复」两步：最终回复正文在消息列表里
		await expect(
			page.getByTestId("text-block").filter({ hasText: FINAL }).first(),
		).toBeVisible({ timeout: 30_000 });
		expect(
			llmRequests.some((r) => r.raw.includes(SEED_MARK) && r.body?.messages?.at(-1)?.role === "tool"),
		).toBe(true);

		const textbox = page.locator('[data-testid="composer-input"] [contenteditable]');
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();

		// 打开「附带最近对话」：预览的助手行是正文首行，不是「调用 bash ×1」
		const toggle = page.getByTestId("delegation-attach-toggle");
		await expect(toggle).toBeEnabled();
		await toggle.check();
		const preview = page.getByTestId("delegation-attach-preview");
		await expect(preview).toBeVisible();
		await expect(preview).toContainText(SEED_MARK);
		await expect(preview).toContainText(INTERMEDIATE);
		await expect(preview).not.toContainText("调用");

		await page.getByTestId("delegation-task-input").fill(`${SUBAGENT_MARK} 只回复 SUBAGENT-OK`);
		await page.getByTestId("delegation-confirm").click();
		await expect(page.getByTestId("delegation-tray")).toBeVisible();
		await page.getByTestId("composer-send").click();

		// 子代理请求体：父会话摘录 = 用户发言 + 助手正文段按空行拼接（与复制按钮 fullText 同口径）
		const subagentReq = () =>
			llmRequests.find((r) => r.raw.includes(SUBAGENT_MARK) && !isMainRequest(r.body))?.body;
		await expect.poll(() => (subagentReq() ? true : false), { timeout: 90_000 }).toBe(true);
		const userTexts: string[] = (subagentReq()?.messages ?? [])
			.filter((m: any) => m?.role === "user")
			.map((m: any) =>
				typeof m?.content === "string"
					? m.content
					: Array.isArray(m?.content)
						? m.content.map((c: any) => (typeof c === "string" ? c : (c?.text ?? ""))).join("\n")
						: "",
			);
		const prompt = userTexts.find((t) => t.includes(SUBAGENT_MARK)) ?? "";
		expect(prompt).toContain("<父会话摘录 轮数=1>");
		expect(prompt).toContain(`【用户】${SEED_MARK} 请检查`);
		expect(prompt).toContain(`【助手】${INTERMEDIATE}\n\n${FINAL}`);
		expect(prompt).not.toContain("调用 bash");
		expect(prompt.endsWith(`${SUBAGENT_MARK} 只回复 SUBAGENT-OK`)).toBe(true);

		// 主智能体回复 = 子代理批次完成，整条链路收尾
		await expect(
			page.getByTestId("text-block").filter({ hasText: /^DIRECT-OK$/ }).first(),
		).toBeVisible({ timeout: 60_000 });
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, { timeout: 90_000 });
	});

	test("附带记录里的图片：预览渲染缩略图；子代理只收到 path: 路径、不含图片数据", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		llmRequests.length = 0;
		const projectName = `e2e-at-excerpt-img-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		const sessionId = "s-e2e-atexcerpt-img-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: `${SEED_MARK} 请检查`,
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh", { collapseProcessByDefault: false });
		await openSession(page, projectName, sessionId);
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, { timeout: 60_000 });
		await selectModel(page, MODEL_ID);
		await expect(
			page.getByTestId("text-block").filter({ hasText: FINAL }).first(),
		).toBeVisible({ timeout: 30_000 });

		// 图片轮经内核接口发送（真实用户顺序：会话已打开、空闲时发图 → 等回复）。附件是落在项目
		// .wa-pi/uploads 下的真实 PNG，与前端上传落点同形。浏览器粘贴发图由
		// composer-image-attachments.spec 覆盖，本用例只验证附带链路。
		const pngBytes = Buffer.from(PNG_BASE64, "base64");
		const pngPath = join(`/tmp/${projectName}`, ".wa-pi", "uploads", "shot.png").replace(/\\/g, "/");
		mkdirSync(dirname(pngPath), { recursive: true });
		writeFileSync(pngPath, pngBytes);
		await promptWithImage(project.id, sessionId, `${IMAGE_MARK} 看这张报错截图`, {
			path: pngPath,
			size: pngBytes.length,
		});
		await expect(
			page.getByTestId("text-block").filter({ hasText: IMAGE_REPLY }).first(),
		).toBeVisible({ timeout: 60_000 });
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, { timeout: 60_000 });
		// 这一轮确实以多模态发出（openai 兼容格式里图片是 image_url + data URL；E2E 已关闭自动缩图）——
		// 通道活着，下面「子代理请求不含图片数据」才是有鉴别力的断言
		expect(
			llmRequests.some(
				(r) => r.raw.includes(IMAGE_MARK) && /data:image\/[a-z]+;base64,/.test(r.raw),
			),
		).toBe(true);

		// @ → Explore → 打开附带：最近一轮的用户行渲染缩略图（真实加载）
		const textbox = page.locator('[data-testid="composer-input"] [contenteditable]');
		await textbox.fill("@");
		const menu = page.getByTestId("quick-invoke-menu");
		await expect(menu).toBeVisible();
		await menu.getByText(EXPLORE_ITEM, { exact: true }).click();
		await expect(page.getByTestId("delegation-dialog")).toBeVisible();
		const toggle = page.getByTestId("delegation-attach-toggle");
		await expect(toggle).toBeEnabled();
		await toggle.check();
		const preview = page.getByTestId("delegation-attach-preview");
		await expect(preview).toBeVisible();
		await expect(preview).toContainText(`${IMAGE_MARK} 看这张报错截图`);
		await expect(preview).not.toContainText("Attachments:");
		const thumb = preview.locator("img");
		await expect(thumb).toHaveCount(1);
		await expect
			.poll(async () => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth), {
				timeout: 15_000,
			})
			.toBeGreaterThan(0);

		// 发送委派：子代理请求体里用户轮文本带 path:…png 路径，但没有 image 内容块
		await page.getByTestId("delegation-task-input").fill(`${SUBAGENT_MARK} 只回复 SUBAGENT-OK`);
		await page.getByTestId("delegation-confirm").click();
		await expect(page.getByTestId("delegation-tray")).toBeVisible();
		await page.getByTestId("composer-send").click();
		await expect(page.getByTestId("delegate-card")).toBeVisible({ timeout: 30_000 });
		const subagentReq = () =>
			llmRequests.find((r) => r.raw.includes(SUBAGENT_MARK) && !isMainRequest(r.body))?.body;
		await expect.poll(() => (subagentReq() ? true : false), { timeout: 90_000 }).toBe(true);
		const userMsg = (subagentReq()?.messages ?? []).find(
			(m: any) =>
				m?.role === "user" &&
				JSON.stringify(m?.content ?? "").includes(SUBAGENT_MARK),
		);
		const parts: any[] = Array.isArray(userMsg?.content)
			? userMsg.content
			: [{ type: "text", text: String(userMsg?.content ?? "") }];
		expect(parts.every((p) => p?.type === "text")).toBe(true);
		const prompt = parts.map((p) => p.text ?? "").join("\n");
		expect(prompt).toContain(`【用户】${IMAGE_MARK} 看这张报错截图`);
		expect(prompt).toMatch(/Attachments:\n\[path:[^\]]+\.png\]/);
		await expect(
			page.getByTestId("text-block").filter({ hasText: /^DIRECT-OK$/ }).first(),
		).toBeVisible({ timeout: 60_000 });
		await expect(page.getByTestId("btn-stop")).toHaveCount(0, { timeout: 90_000 });
	});
});
