// 后台任务真实输出 E2E（第四层）：真实内核 spawn + 真实 Git Bash + 真实 SSE + 真实面板。
//
// 覆盖 2026-12-04 用户反馈「后台任务结束后显示失败、查看输出为空」：日志 fd 曾用追加模式打开，
// Git Bash（MSYS2）对这种句柄 write() 报 EBADF——bash 内建 / coreutils 输出丢失且退出码 1（假失败）。
//
// 流程：beforeAll 起本地假 OpenAI 兼容服务（移植自 at-delegation-attach-excerpt.spec）：
//   - 种子回合（含 SEED_MARK、带 tools）：末尾消息是 tool 结果 → 回最终正文；否则流式回
//     「正文 + background_run 工具调用」，命令把三种写入方放进同一条
//     （bun 原生 exe 重定向到文件 → echo 打退出码 → tail 摘要）
//   - 其余（含任务结束后的回写注入）→ 短正文
// 浏览器打开会话 → 内联卡片变「成功」→ 面板行 data-status=success → 点行打开详情，输出尾部含
// 「full exit=0」与「native-out」；REST 列表与盘上 .log 同步断言。
// 截图清理：本 spec 不落盘任何截图；临时项目目录在隔离 WA_PI_DIR 内随 globalTeardown 删除。
import { test, expect, type Page } from "@playwright/test";
import {
	createServer,
	type Server,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WS_PORT, E2E_WA_PI_DIR } from "../playwright.config";
import {
	createProject,
	saveProvider,
	createSessionViaPrompt,
	setUiPrefs,
	selectModel,
	getAgentConfig,
} from "./helpers";

const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const MODEL_ID = "e2e-bg-real/direct-model";
const SEED_MARK = "BG-REAL-SEED-MARK";
const TOOL_CALL_ID = "call_e2e_bg_real";
const INTERMEDIATE = "先在后台跑一遍";
const FINAL = "种子回合完成";
// 三种写入方：bun（原生 exe）输出进文件 → echo（bash 内建）打退出码 → tail（coreutils）摘要
const COMMAND = `bun -e "console.log('native-out')" > inner.log 2>&1; echo "full exit=$?"; tail -n 1 inner.log`;

let llmServer: Server | null = null;
/** 假服务收到的请求（原始体 + 解析体），用例里断言「工具调用 → 工具结果回来」两步都真实发生 */
const llmRequests: { raw: string; lastRole: string; hasTools: boolean }[] = [];
/** 工具调用只发一次：任务结束后的结果回写会再触发一轮同标记的请求，若再次发工具调用会循环启动任务 */
let toolCallIssued = false;

function sseStart(res: ServerResponse) {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	const chunk = (delta: unknown, finish: string | null) =>
		res.write(
			`data: ${JSON.stringify({
				id: "chatcmpletion-bg-real",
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

/** 「正文 + background_run 工具调用」流式回复 */
function sseTextThenBackgroundRun(res: ServerResponse, text: string): void {
	const chunk = sseStart(res);
	chunk({ role: "assistant", content: "" });
	chunk({ content: text });
	chunk({
		tool_calls: [
			{
				index: 0,
				id: TOOL_CALL_ID,
				type: "function",
				function: { name: "background_run", arguments: JSON.stringify({ command: COMMAND }) },
			},
		],
	});
	chunk({}, "tool_calls");
	res.end("data: [DONE]\n\n");
}

test.describe.serial("后台任务真实输出", () => {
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
					/* 坏体按空对象处理 */
				}
				const msgs: any[] = Array.isArray(body?.messages) ? body.messages : [];
				const lastRole = msgs.length ? msgs[msgs.length - 1]?.role : "";
				const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
				llmRequests.push({ raw, lastRole, hasTools });
				if (raw.includes(SEED_MARK) && hasTools && !toolCallIssued && lastRole === "user") {
					toolCallIssued = true;
					return sseTextThenBackgroundRun(res, INTERMEDIATE);
				}
				return sseText(res, lastRole === "tool" ? FINAL : "收到后台结果");
			});
		});
		llmServer.on("clientError", () => {});
		await new Promise<void>((r) => llmServer!.listen(0, "127.0.0.1", () => r()));
		const port = (llmServer.address() as any).port;
		await saveProvider({
			id: "e2e-bg-real-provider",
			name: "E2E BgReal",
			slug: "e2e-bg-real",
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "direct-model", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test.afterAll(async () => {
		await new Promise<void>((r) => llmServer?.close(() => r()));
	});

	test("bash 内建 / coreutils / 原生 exe 的输出都进日志：卡片与面板「成功」，详情与 .log 可见", async ({
		page,
	}: {
		page: Page;
	}) => {
		test.setTimeout(180_000);
		// 前置：研发智能体白名单含 bash → 启动回填 background_run；缺失则本用例无从触发，提前给出可诊断的失败
		const agent = await getAgentConfig("研发");
		expect(
			agent?.tools,
			"研发智能体应含 background_run（白名单含 bash 的存量智能体启动时回填）",
		).toContain("background_run");

		// 项目 cwd 必须真实存在（后台任务 spawn 预检）
		const projectName = `e2e-bg-real-${randomUUID().slice(0, 8)}`;
		const projectCwd = join(E2E_WA_PI_DIR, projectName);
		mkdirSync(projectCwd, { recursive: true });
		const project = await createProject(projectName, projectCwd);
		const sessionId = "s-e2e-bgreal-" + randomUUID().slice(0, 8);
		await createSessionViaPrompt(project.id, {
			agentName: "研发",
			text: `${SEED_MARK} 请在后台跑`,
			model: MODEL_ID,
			sessionId,
		});

		await setUiPrefs(page, "zh");
		await page.goto("/");
		await expect(page.getByTestId("new-session-pane")).toBeVisible({ timeout: 15_000 });
		await page.getByText(projectName).first().click();
		await page.getByTestId(`session-${sessionId}`).click();
		await expect(page.getByTestId("message-list")).toBeVisible({ timeout: 15_000 });
		await selectModel(page, MODEL_ID);

		// 智能体确实走了「工具调用 → 工具结果回来」两步（而不是模型没找到、静默跳过）
		await expect
			.poll(() => llmRequests.some((r) => r.raw.includes(SEED_MARK) && r.lastRole === "tool"), {
				timeout: 60_000,
			})
			.toBe(true);

		// 内联卡片：真实 SSE background-task:changed 驱动 store → 「成功」
		const card = page.getByTestId(`bg-task-card-${TOOL_CALL_ID}`).first();
		await expect(card).toBeVisible({ timeout: 30_000 });
		await expect(card).toContainText("成功", { timeout: 60_000 });

		// REST：终态、输出尾部三种写入方都在、日志文件存在且内容完整
		const list = await (
			await fetch(`${BASE}/api/sessions/${sessionId}/background-tasks`)
		).json();
		const task = list.tasks.find((t: any) => t.command === COMMAND);
		expect(task.status).toBe("success");
		expect(task.exitCode).toBe(0);
		expect(task.outputTail).toEqual(["full exit=0", "native-out"]);
		expect(task.outputFileExists).toBe(true);
		expect(readFileSync(task.outputFilePath, "utf8")).toBe("full exit=0\nnative-out\n");

		// 面板：行 data-status=success、标签「成功」；点行打开详情，退出码与输出尾部可见
		await page.getByTestId("btn-background-tasks").click();
		const panel = page.getByTestId("bg-panel");
		await expect(panel).toBeVisible();
		const row = panel.getByTestId("bg-panel-row").filter({ hasText: "bun -e" });
		await expect(row).toHaveAttribute("data-status", "success");
		await expect(row).toContainText("成功");
		// 行正中是命令文本（点击 = 复制，stopPropagation），点状态标签才能触发行点击开详情
		await row.getByText("成功", { exact: true }).click();
		const detail = page.getByTestId("bg-detail");
		await expect(detail).toBeVisible();
		await expect(detail.getByTestId("bg-detail-exitcode")).toHaveText("0");
		await expect(detail.getByTestId("bg-detail-output-tail")).toContainText(
			"full exit=0",
		);
		await expect(detail.getByTestId("bg-detail-output-tail")).toContainText(
			"native-out",
		);
	});
});
