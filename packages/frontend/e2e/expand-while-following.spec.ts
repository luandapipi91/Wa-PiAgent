// 回归：对话停在底部跟随 AI 输出时，手动展开/收起长思考卡（执行记录同基座）后仍自动到底。
//
// 用户反馈：「对话在最底部时会跟着自动往下滚，但思考过程/执行记录过长、展开之后就不会
// 自动到底部了，卡在一半」。
// 根因（E2E 取证）：MessageList 的 200ms 跟随 interval 与 toggleViewport 的锚点回位抢视口——
// 展开后 interval 先把视口拽到新底部，锚点回位再把它拉回点击处（-增长量）；这次程序化回落
// 落在 pointerdown 后 350ms 的「用户输入」窗口内，被 handleScrollerScroll 判成用户上翻 →
// stickBottom=false → interval/followOutput 全停，后续流式内容全在视口下方。
// 收起路径：内容收缩把 scrollTop clamp 到新底部（st === max），同样被当成用户上翻。
//
// 修复：① 跟随中（stickBottom && autoScrollActive）togglePreservingViewport 只执行状态切换，
//        不接管视口（MessageList 注册 follow guard）；② handleScrollerScroll 的「用户上翻」
//        判定排除「事件后仍贴底」的回落（clamp 不是上翻）。
//
// 会话种子同 collapse-viewport.spec.ts；流式用 store 注入模拟（status=thinking + streaming
// 合并进末行），不依赖真实模型，输出完全确定。
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const LINE = "思考流式占位行：这是一段用于撑高思考卡的文本，逐行追加模拟流式输出。\n";

function seedSession(sessionId: string, title: string) {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8")) as {
		sessions: Array<{ id: string }>;
	};
	if (!data.sessions.some((s) => s.id === sessionId)) {
		(data as any).sessions.push({
			id: sessionId,
			projectId: "e2e-proj-1",
			primaryAgent: "dev",
			title,
			createdAt: 1,
			lastActivity: 1,
			piSessionFile: join(E2E_WA_PI_DIR, "sessions", `${sessionId}.jsonl`),
		});
		writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
	}
	mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
	const lines: string[] = [
		JSON.stringify({ type: "session", version: 3, id: `uuid-${sessionId}` }),
	];
	let n = 1;
	let parentId: string | null = null;
	const push = (message: Record<string, unknown>) => {
		const mid = `m${n++}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: mid,
				parentId,
				message: { timestamp: n, ...message },
			}),
		);
		parentId = mid;
	};
	// 几轮普通问答保证列表可滚动；末轮 assistant 已定稿（流式块随后合并进这一行）
	for (let i = 0; i < 6; i++) {
		push({ role: "user", content: [{ type: "text", text: `问题 ${i + 1}` }] });
		push({ role: "assistant", content: [{ type: "text", text: `回答 ${i + 1}：普通长度的回复。` }] });
	}
	push({ role: "user", content: [{ type: "text", text: "继续分析" }] });
	push({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "第一段思考（已完成）。" },
			{ type: "text", text: "先看一下代码。" },
		],
	});
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${sessionId}.jsonl`),
		lines.join("\n"),
		"utf8",
	);
}

/** 注入 thinking 流式（status=thinking + streaming 合并进末行）：lines 为当前思考文本行数 */
function setStreamingThinking(page: Page, sid: string, lines: number) {
	return page.evaluate(
		async ({ sid, text }) => {
			// @ts-expect-error — vite 运行时解析 /src/*
			const { useSessionStore } = await import("/src/store/session.ts");
			const st = useSessionStore.getState() as any;
			useSessionStore.setState({
				statusBySession: { ...st.statusBySession, [sid]: "thinking" },
				streamingBySession: {
					...st.streamingBySession,
					[sid]: {
						message: {
							role: "assistant",
							timestamp: 999999,
							content: [{ type: "thinking", thinking: text }],
						},
					},
				},
			});
		},
		{ sid, text: LINE.repeat(lines) },
	);
}

/** 滚动容器几何：离底距离 + 浮钮是否出现（浮钮出现 = stickBottom 已置 false） */
function metrics(page: Page, sid: string) {
	return page.evaluate((sid) => {
		const el = document.querySelector(
			'[data-testid="message-list"]',
		) as HTMLElement;
		return {
			dist: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
			st: Math.round(el.scrollTop),
			sh: Math.round(el.scrollHeight),
			btn: !!document.querySelector(`[data-testid="scroll-bottom-${sid}"]`),
		};
	}, sid);
}

/** 等到跟随把视口贴回底部（interval 200ms 一拍，留 1s 余量） */
async function expectFollowing(page: Page, sid: string, label: string) {
	await expect
		.poll(async () => (await metrics(page, sid)).dist, {
			message: `${label}：视口应跟随到贴底`,
			timeout: 1500,
		})
		.toBeLessThanOrEqual(20);
	const m = await metrics(page, sid);
	expect(m.btn, `${label}：贴底跟随时不应出现「回到底部」浮钮`).toBe(false);
}

test.describe("贴底跟随中手动展开/收起长思考卡", () => {
	test.beforeEach(async ({ page }) => {
		await setUiPrefs(page, "zh");
	});
	test.setTimeout(120_000);

	test("展开 → 内容继续增长 → 仍自动到底；收起 → 继续增长 → 仍自动到底", async ({
		page,
	}) => {
		const sid = "s-e2e-expand-while-following";
		await saveProvider({
			id: "e2e-send-scroll-provider",
			name: "E2E SendScroll",
			slug: "e2e-send-scroll",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
		seedSession(sid, "E2E跟随中展开");
		await page.goto("/");
		await page.getByTestId(`session-${sid}`).click();
		await expect(page.getByTestId("message-list")).toBeVisible({
			timeout: 30_000,
		});
		await page.waitForTimeout(1000);

		// AI 开始思考：思考卡折叠态（默认偏好），视口贴底跟随
		await setStreamingThinking(page, sid, 60);
		await expectFollowing(page, sid, "注入流式后");
		const header = page.getByTestId("thinking-panel-header").last();
		await expect(header).toBeVisible({ timeout: 10_000 });
		expect(await page.getByTestId("thinking-panel-body").count()).toBe(0);

		// 真实点击展开（pointerdown 会标记用户输入——正是触发误判的路径）
		await header.click();
		await expect(page.getByTestId("thinking-panel-body").last()).toBeVisible();
		// 展开后卡身很高：修复前锚点回位把视口拉回点击处并关掉跟随，视口停在半截
		await page.waitForTimeout(1500);
		await expectFollowing(page, sid, "展开后");

		// 流式继续：思考文本逐段变长
		for (let i = 80; i <= 140; i += 20) {
			await setStreamingThinking(page, sid, i);
			await page.waitForTimeout(350);
			await expectFollowing(page, sid, `展开后增长到 ${i} 行`);
		}

		// 再点一次收起：内容收缩把 scrollTop clamp 到新底部，同样不能当成用户上翻
		await header.click();
		await expect(page.getByTestId("thinking-panel-body")).toHaveCount(0);
		await page.waitForTimeout(1500);
		await expectFollowing(page, sid, "收起后");

		for (let i = 160; i <= 200; i += 20) {
			await setStreamingThinking(page, sid, i);
			await page.waitForTimeout(350);
			await expectFollowing(page, sid, `收起后增长到 ${i} 行`);
		}
	});
});
