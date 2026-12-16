// 回归：长回合（150+ 步）结束时整轮折叠后的视口位置。
//
// 根因（2026-12-15 排查，Virtuoso 4.18.12 调试日志取证）：末行从上万 px 瞬间折叠成几百 px 时，
// react-virtuoso 内部的「Upward scrolling compensation」把这次缩短当成「视口上方的内容变短」，
// 执行 scrollBy(-(缩短量 - clamp量))——只要上次滚动方向是 up 且不在程序滚动中就触发，不看是否贴底。
// 结果：用户停在长回合中部 → 视口被甩到几千 px 外的历史区；停在回合顶部/历史深处 → 直接甩到列表顶；
// 贴底时取决于行高缓存更新是否落在折叠补偿 scrollToEnd 的 scrollingInProgress 窗口内（竞态，不在窗口内就甩到顶）。
// 这笔内部 scrollBy 还会被 handleScrollerScroll 当成用户上翻（无输入标记、maxScrollTop 未减小）→ 浮钮出现、跟随关闭。
//
// 修复：回合结束（status thinking→idle）在 useLayoutEffect 里同步处理——
//   - 用户贴底（stickBottom）：换 key 重挂载列表（与点浮钮/发送同语义），行高缓存从零重建，补偿量恒为 0；
//   - 用户已上翻阅读：锚定首个可见行（index + 行内偏移）做一次 scrollToIndex，既保住阅读位置，
//     又让 Virtuoso 的 scrollingInProgress 覆盖随后的行高缓存更新，压掉那笔误补偿。
// 另：回合结束后 followOutput 传字面 false，关闭 Virtuoso 内置的「内容增长即回底」自动滚动
//（它只看 followOutput !== false，不受我们的 stickBottom 控制；idle 期的跟随由我们自己的贴底逻辑负责）。
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { ensureProvider, setUiPrefs } from "./helpers";

const STEPS = 160;
const FINAL_TEXT =
	"已完成浏览器实测。结论如下：\n\n一、切换已确认生效\n\n二、浏览器实测结果\n\n| 场景 | 结果 |\n|---|---|\n| 登录 | 成功 |\n| 查询 | 失败 |";

function seed(sid: string, turns = 60) {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	if (!data.sessions.some((s: any) => s.id === sid)) {
		data.sessions.push({
			id: sid,
			projectId: "e2e-proj-1",
			primaryAgent: "dev",
			title: `E2E回合结束折叠-${sid}`,
			createdAt: 1,
			lastActivity: 1,
			piSessionFile: join(E2E_WA_PI_DIR, "sessions", `${sid}.jsonl`),
		});
		writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
	}
	mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
	const lines: string[] = [
		JSON.stringify({ type: "session", version: 3, id: `uuid-${sid}` }),
	];
	let id = 1;
	let parentId: string | null = null;
	const push = (role: string, text: string, ts: number) => {
		const mid = `m${id++}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: mid,
				parentId,
				message: { role, content: [{ type: "text", text }], timestamp: ts },
			}),
		);
		parentId = mid;
	};
	// 长短不一的历史轮（默认 60 轮：折叠后上方仍有大段可上翻内容；1000 步场景只用 3 轮）
	for (let i = 0; i < turns; i++) {
		push("user", `问题 ${i + 1}：请分析一下这个模块的实现思路并给出改进建议。`, i * 2 + 1);
		push(
			"assistant",
			`回答 ${i + 1}：` +
				"这是一段中等长度的回复，用来在上方铺垫一些可上翻的内容。".repeat(1 + (i % 5)) +
				(i % 3 === 0 ? "\n\n第二段：补充说明。" : ""),
			i * 2 + 2,
		);
	}
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${sid}.jsonl`),
		lines.join("\n"),
		"utf8",
	);
}

const snap = (page: Page, sid: string) =>
	page.evaluate((sid) => {
		const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
		return {
			st: Math.round(el.scrollTop),
			sh: Math.round(el.scrollHeight),
			dist: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
			btn: !!document.querySelector(`[data-testid="scroll-bottom-${sid}"]`),
		};
	}, sid);

/** 注入长回合的过程步骤（thinking + toolCall + toolResult），保持 status=thinking */
async function injectSteps(page: Page, sid: string, steps = STEPS) {
	await page.evaluate(
		async ({ sid, steps }) => {
			// @ts-expect-error — vite 运行时解析 /src/* 别名
			const { useSessionStore } = await import("/src/store/session.ts");
			const h = useSessionStore.getState().handleSDKEvent;
			h(sid, { event: { type: "agent_start" }, agentName: "dev" } as any);
			// 每帧注入多步：1000 步时把 React 对该行的重渲染次数从 1000 降到 200
			const stepsPerTick = steps > 200 ? 5 : 1;
			for (let i = 0; i < steps; i++) {
				const now = Date.now();
				h(sid, { event: { type: "message_start", message: { role: "assistant", content: [], model: "m", timestamp: now } }, agentName: "dev" } as any);
				const stepMsg: any = {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: `思考第 ${i + 1} 步` },
						{ type: "toolCall", id: `tc_${i}`, name: "bash", arguments: { command: `echo "step ${i + 1}"; netstat -ano | findstr ${9300 + i}` } },
					],
					model: "m",
					stopReason: "toolUse",
					timestamp: now,
				};
				h(sid, { event: { type: "message_end", message: stepMsg }, agentName: "dev" } as any);
				const resultMsg: any = {
					role: "toolResult",
					content: [{ type: "text", text: `step ${i + 1} ok` }],
					toolCallId: `tc_${i}`,
					toolName: "bash",
					isError: false,
					timestamp: now,
				};
				h(sid, { event: { type: "message_end", message: resultMsg }, agentName: "dev" } as any);
				if ((i + 1) % stepsPerTick === 0) await new Promise((r) => setTimeout(r, 10));
			}
		},
		{ sid, steps },
	);
}

/** 结束回合：可选尾段文本（慢速流式，让贴底跟随先稳定），然后 agent_end → 整轮折叠 */
async function finishTurn(page: Page, sid: string, withText = true) {
	await page.evaluate(
		async ({ sid, withText, finalText }) => {
			// @ts-expect-error — vite 运行时解析 /src/* 别名
			const { useSessionStore } = await import("/src/store/session.ts");
			const h = useSessionStore.getState().handleSDKEvent;
			const now = Date.now();
			if (withText) {
				h(sid, { event: { type: "message_start", message: { role: "assistant", content: [], model: "m", timestamp: now } }, agentName: "dev" } as any);
				for (let k = 0; k < finalText.length; k += 12) {
					h(sid, { event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: finalText.slice(k, k + 12) } }, agentName: "dev" } as any);
					await new Promise((r) => setTimeout(r, 50));
				}
				const finalMsg: any = { role: "assistant", content: [{ type: "text", text: finalText }], model: "m", stopReason: "end_turn", timestamp: now };
				h(sid, { event: { type: "message_end", message: finalMsg }, agentName: "dev" } as any);
			} else {
				await new Promise((r) => setTimeout(r, 300));
			}
			await new Promise((r) => setTimeout(r, 500));
			h(sid, { event: { type: "agent_end", willRetry: false }, agentName: "dev" } as any);
		},
		{ sid, withText, finalText: FINAL_TEXT },
	);
}

async function openSession(page: Page, sid: string, turns = 60) {
	await ensureProvider();
	seed(sid, turns);
	await setUiPrefs(page, "zh");
	await page.goto("/");
	await page.getByTestId(`session-${sid}`).click();
	await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 10_000 });
	await expect(page.getByText(`回答 ${turns}：`).first()).toBeVisible({ timeout: 15_000 });
	await expect
		.poll(async () => (await snap(page, sid)).dist, { timeout: 15_000 })
		.toBeLessThanOrEqual(40);
}

test.describe("长回合结束折叠后的视口", () => {
	test("A: 用户停在长回合中部 → 折叠后视口留在回合处（不被甩到历史区），之后可正常上翻", async ({ page }) => {
		test.setTimeout(180_000);
		const sid = "s-e2e-turn-end-a";
		await openSession(page, sid);
		await injectSteps(page, sid);
		await page.waitForTimeout(400);
		// 上翻到长回合中部（距底约一半回合高度）
		await page.mouse.move(500, 400);
		await page.mouse.wheel(0, -6000);
		await page.waitForTimeout(600);
		const before = await snap(page, sid);
		expect(before.dist).toBeGreaterThan(3000);

		await finishTurn(page, sid);
		await expect(page.getByText(/个步骤/).first()).toBeVisible({ timeout: 10_000 });
		await page.waitForTimeout(1200);
		const after = await snap(page, sid);
		// 修复前：被 Virtuoso 的误补偿甩到回合上方约 6000px 的历史区（dist 6204）
		expect(after.dist, "折叠后距底").toBeLessThanOrEqual(60);
		expect(after.btn).toBe(true);

		const seq = [];
		for (let i = 0; i < 5; i++) {
			await page.mouse.move(500, 400);
			await page.mouse.wheel(0, -300);
			await page.waitForTimeout(450);
			seq.push((await snap(page, sid)).st);
		}
		for (let i = 1; i < seq.length; i++) {
			expect(seq[i - 1] - seq[i], `第 ${i} 格上翻`).toBeGreaterThan(200);
		}
	});

	test("B: 用户停在历史深处 → 回合结束折叠不改变视口位置", async ({ page }) => {
		test.setTimeout(180_000);
		const sid = "s-e2e-turn-end-b";
		await openSession(page, sid);
		await injectSteps(page, sid);
		await page.waitForTimeout(400);
		const atBottom = await snap(page, sid);
		// 上翻到回合上方的历史区（回合顶部再往上 3000px）
		const turnHeight = await page.evaluate(() => {
			const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
			const items = Array.from(el.querySelectorAll("[data-item-index]"));
			const last = items[items.length - 1] as HTMLElement;
			return Math.round(last.getBoundingClientRect().height);
		});
		// 分段上翻（单次超大 wheel 位移会被浏览器截断）：先到回合顶部，再往上 3000px 进入历史区
		await page.mouse.move(500, 400);
		let remaining = turnHeight + 3000;
		while (remaining > 0) {
			const d = Math.min(remaining, 5000);
			await page.mouse.wheel(0, -d);
			remaining -= d;
			await page.waitForTimeout(250);
		}
		await page.waitForTimeout(600);
		const before = await snap(page, sid);
		expect(atBottom.dist).toBeLessThanOrEqual(40);
		expect(before.dist).toBeGreaterThan(turnHeight + 2000);

		await finishTurn(page, sid);
		// 用户在历史区，折叠后的摘要行不在渲染范围内：按 store 状态等回合结束
		await expect
			.poll(
				() =>
					page.evaluate(async (sid) => {
						// @ts-expect-error — vite 运行时解析 /src/* 别名
						const { useSessionStore } = await import("/src/store/session.ts");
						return (useSessionStore.getState() as any).statusBySession[sid];
					}, sid),
				{ timeout: 10_000 },
			)
			.toBe("idle");
		await page.waitForTimeout(1200);
		const after = await snap(page, sid);
		// 修复前：上次滚动方向为 up，缓存更新触发误补偿，视口直接被甩到列表顶（st=0）
		expect(Math.abs(after.st - before.st), "折叠前后 scrollTop 位移").toBeLessThanOrEqual(4);
	});

	test("C: 用户贴底、回合无尾段文本 → 折叠后仍在底部，浮钮不出现", async ({ page }) => {
		test.setTimeout(180_000);
		const sid = "s-e2e-turn-end-c";
		await openSession(page, sid);
		await injectSteps(page, sid);
		await page.waitForTimeout(400);
		await finishTurn(page, sid, false);
		await expect(page.getByText(/个步骤/).first()).toBeVisible({ timeout: 10_000 });
		await page.waitForTimeout(1200);
		const after = await snap(page, sid);
		// 修复前：行高缓存更新落在 scrollingInProgress 窗口外 → 补偿 -12750 → 甩到列表顶
		expect(after.st, "scrollTop").toBeGreaterThan(1000);
		expect(after.dist).toBeLessThanOrEqual(40);
		expect(after.btn).toBe(false);
	});

	// 1000 步：末行撑到约 8 万 px（每步 thinking + toolCall 约 80px），上方只有 3 轮对话。
	// 注入 1000 步约 10s，加上 2000 张卡片的渲染，整体比 160 步场景重得多。
	test.describe("1000 步长回合", () => {
		const BIG = 1000;
		test("E: 用户贴底 → 结束折叠后仍在底部，浮钮不出现", async ({ page }) => {
			test.setTimeout(300_000);
			const sid = "s-e2e-turn-end-e";
			await openSession(page, sid, 3);
			await injectSteps(page, sid, BIG);
			await page.waitForTimeout(600);
			const grown = await snap(page, sid);
			expect(grown.sh).toBeGreaterThan(60_000);
			expect(grown.dist).toBeLessThanOrEqual(40);

			await finishTurn(page, sid);
			await expect(page.getByText(/个步骤/).first()).toBeVisible({ timeout: 10_000 });
			await page.waitForTimeout(1200);
			const after = await snap(page, sid);
			expect(after.st).toBeGreaterThan(0);
			expect(after.dist).toBeLessThanOrEqual(40);
			expect(after.btn).toBe(false);
			// 折叠后总高回到「3 轮历史 + 折叠行」量级
			expect(after.sh).toBeLessThan(2000);
			// 之后上翻 3 格应真实上移（历史只有 3 轮，到顶即止）
			const seq: number[] = [];
			for (let i = 0; i < 3; i++) {
				await page.mouse.move(500, 400);
				await page.mouse.wheel(0, -200);
				await page.waitForTimeout(450);
				seq.push((await snap(page, sid)).st);
			}
			expect(seq[seq.length - 1]).toBeLessThan(after.st);
		});

		test("F: 用户停在长回合中部 → 结束折叠后留在回合处，之后可正常上翻", async ({ page }) => {
			test.setTimeout(300_000);
			const sid = "s-e2e-turn-end-f";
			await openSession(page, sid, 3);
			await injectSteps(page, sid, BIG);
			await page.waitForTimeout(600);
			// 分段上翻约一半回合高度（单次超大 wheel 位移会被浏览器截断）
			await page.mouse.move(500, 400);
			let remaining = 40_000;
			while (remaining > 0) {
				const d = Math.min(remaining, 5000);
				await page.mouse.wheel(0, -d);
				remaining -= d;
				await page.waitForTimeout(250);
			}
			await page.waitForTimeout(600);
			const before = await snap(page, sid);
			expect(before.dist).toBeGreaterThan(20_000);

			await finishTurn(page, sid);
			await expect(page.getByText(/个步骤/).first()).toBeVisible({ timeout: 10_000 });
			await page.waitForTimeout(1200);
			const after = await snap(page, sid);
			// 修复前：被 Virtuoso 误补偿甩到回合上方数万 px（直接到列表顶）
			expect(after.dist, "折叠后距底").toBeLessThanOrEqual(60);
			expect(after.btn).toBe(true);

			// 上方只有 3 轮历史：折叠后整列表约 800px，可滚动距离仅约 300px。第一格应真实上移，
			// 之后到顶即止（st 单调不增，绝不回弹）
			const seq: number[] = [after.st];
			for (let i = 0; i < 5; i++) {
				await page.mouse.move(500, 400);
				await page.mouse.wheel(0, -300);
				await page.waitForTimeout(450);
				seq.push((await snap(page, sid)).st);
			}
			expect(seq[0] - seq[1], "第 1 格上翻").toBeGreaterThan(200);
			for (let i = 2; i < seq.length; i++) {
				expect(seq[i], `第 ${i} 格不得回弹`).toBeLessThanOrEqual(seq[i - 1]);
			}
		});
	});

	test("D: 回合结束后用户已上翻，迟到的内容增长不把视口拽回底部", async ({ page }) => {
		test.setTimeout(180_000);
		const sid = "s-e2e-turn-end-d";
		await openSession(page, sid);
		await injectSteps(page, sid);
		await page.waitForTimeout(400);
		await finishTurn(page, sid);
		await expect(page.getByText(/个步骤/).first()).toBeVisible({ timeout: 10_000 });
		await page.waitForTimeout(1200);
		await page.mouse.move(500, 400);
		await page.mouse.wheel(0, -400);
		await page.waitForTimeout(600);
		const scrolled = await snap(page, sid);
		expect(scrolled.dist).toBeGreaterThan(300);

		// 迟到事件：压缩提示行插入（内容增长）
		await page.evaluate(
			async ({ sid }) => {
				// @ts-expect-error — vite 运行时解析 /src/* 别名
				const { useSessionStore } = await import("/src/store/session.ts");
				const h = useSessionStore.getState().handleSDKEvent;
				h(sid, { event: { type: "compaction_start" }, agentName: "dev" } as any);
			},
			{ sid },
		);
		await page.waitForTimeout(800);
		const late = await snap(page, sid);
		expect(late.dist, "迟到内容增长后距底").toBeGreaterThan(250);
	});
});
