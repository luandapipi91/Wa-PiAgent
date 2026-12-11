// 回归：首条消息很长的会话，停在底部向上滚动时
//   ① 突然翻到最顶部（滚轮连滚第 19 格，视口从第 33 行直接跳到第 0 行）
//   ② 滚不上去、被反复拽回底部（触控板向上甩，距底部 338px → 46px）
// 根因：虚拟滚动库对未测量过的行按「前一个已测量行」的高度估算。首行很长时，后面所有
// 未测量的行都被按它的高度估算，滚动条被撑到真实高度的几十倍（实测 125 万 px vs 3 万 px）；
// 向上滚动时这些行逐个被真实高度替换，列表高度骤减 → 视口被钳回底部 → 补偿后可视范围又
// 触碰下一个被高估的行 → 连锁塌缩。塌缩把视口钳到底部时，还会误触发「被动离底 → 拉回底部」。
// 修复：按内容估算每行高度（见 MessageList.estimateRowHeight），经 heightEstimates 传入，
// 未测量行不再继承离群行高度；估算值与真实值接近，上滚时内容总高（≈滚动条滑块尺寸）稳定。
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

// 首条消息 600 段（约 2.5 万 px），其后 30 轮短消息——估算总高约为真实高度的 40 倍
function seedLongFirstMessageSession(sessionId: string, title: string) {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	if (!data.sessions.some((s: any) => s.id === sessionId)) {
		data.sessions.push({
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
	const text = (prefix: string, lines: number) =>
		Array.from(
			{ length: lines },
			(_, i) => `${prefix} 第 ${i + 1} 段：这是一段用于撑高消息高度的占位文字，本身没有实际含义。`,
		).join("\n\n");
	const msgs: Array<{ role: string; lines: number }> = [
		{ role: "user", lines: 600 },
		...Array.from({ length: 30 }, () => [
			{ role: "user", lines: 1 },
			{ role: "assistant", lines: 1 },
		]).flat(),
	];
	const lines: string[] = [
		JSON.stringify({ type: "session", version: 3, id: `uuid-${sessionId}` }),
	];
	let id = 1;
	let parentId: string | null = null;
	msgs.forEach((m, i) => {
		const mid = `m${id++}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: mid,
				parentId,
				message: {
					role: m.role,
					content: [{ type: "text", text: text(`消息${i}`, m.lines) }],
					timestamp: i + 1,
				},
			}),
		);
		parentId = mid;
	});
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${sessionId}.jsonl`),
		lines.join("\n"),
		"utf8",
	);
}

// 用户真正看到的位置：视口顶部第一行是第几行；以及距底部的距离
async function visual(page: import("@playwright/test").Page) {
	return page.evaluate(() => {
		const el = document.querySelector(
			'[data-testid="message-list"]',
		) as HTMLElement;
		const top = el.getBoundingClientRect().top;
		let row = -1;
		for (const it of Array.from(el.querySelectorAll("[data-index]"))) {
			if ((it as HTMLElement).getBoundingClientRect().bottom > top) {
				row = Number(it.getAttribute("data-index"));
				break;
			}
		}
		return {
			row,
			dist: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
			sh: Math.round(el.scrollHeight),
		};
	});
}

async function waitAtBottom(page: import("@playwright/test").Page) {
	await page.locator('[data-testid="message-list"]').waitFor({ timeout: 15_000 });
	let prev = -1;
	let stableSince = Date.now();
	for (let i = 0; i < 150; i++) {
		const v = await visual(page);
		if (v.sh !== prev) {
			prev = v.sh;
			stableSince = Date.now();
		} else if (Date.now() - stableSince > 800 && v.dist <= 24) {
			return v;
		}
		await page.waitForTimeout(100);
	}
	throw new Error(`未在底部稳定：${JSON.stringify(await visual(page))}`);
}

async function openSession(page: import("@playwright/test").Page, sid: string) {
	await setUiPrefs(page, "zh");
	await saveProvider({
		id: "e2e-send-scroll-provider",
		name: "E2E SendScroll",
		slug: "e2e-send-scroll",
		baseUrl: "http://localhost:9999/v1",
		apiKey: "sk-e2e",
		api: "openai-completions",
		models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
	});
	seedLongFirstMessageSession(sid, `E2E长首行上滚-${sid}`);
	await page.goto("/");
	await page.getByTestId(`session-${sid}`).click();
	await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 10_000 });
	const start = await waitAtBottom(page);
	const box = await page.locator('[data-testid="message-list"]').boundingBox();
	if (!box) throw new Error("找不到消息列表");
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	return start;
}

// 长历史种子：80 轮 [user 1 段, assistant 3 段]，无离群长行——用于验证「大量普通未测量行」
// 的估算准确性（估算 vs 真实的偏差会直接表现为上滚时滚动条滑块尺寸变化）。
function seedLongHistorySession(sessionId: string, title: string) {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	if (!data.sessions.some((s: any) => s.id === sessionId)) {
		data.sessions.push({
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
	const text = (prefix: string, lines: number) =>
		Array.from(
			{ length: lines },
			(_, i) => `${prefix} 第 ${i + 1} 段：这是一段用于撑高消息高度的占位文字，本身没有实际含义。`,
		).join("\n\n");
	const msgs: Array<{ role: string; lines: number }> = [];
	for (let i = 0; i < 80; i++) {
		msgs.push({ role: "user", lines: 1 });
		msgs.push({ role: "assistant", lines: 3 });
	}
	const lines: string[] = [
		JSON.stringify({ type: "session", version: 3, id: `uuid-${sessionId}` }),
	];
	let id = 1;
	let parentId: string | null = null;
	msgs.forEach((m, i) => {
		const mid = `m${id++}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: mid,
				parentId,
				message: {
					role: m.role,
					content: [{ type: "text", text: text(`消息${i}`, m.lines) }],
					timestamp: i + 1,
				},
			}),
		);
		parentId = mid;
	});
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${sessionId}.jsonl`),
		lines.join("\n"),
		"utf8",
	);
}

test.describe("长首行会话在底部向上滚动", () => {
	test("滚轮连滚向上：视口逐行上移，不会突然翻到最顶部", async ({ page }) => {
		test.setTimeout(120_000);
		const start = await openSession(page, "s-e2e-scrollup-outlier");
		// 滚动条长度应与真实高度同量级（修复前估算总高约 125 万 px）
		expect(start.sh).toBeLessThan(80_000);

		const rows: number[] = [];
		for (let i = 0; i < 24; i++) {
			await page.mouse.wheel(0, -100);
			await page.waitForTimeout(50);
			rows.push((await visual(page)).row);
		}
		// 修复前：第 19 格视口从第 33 行直接跳到第 0 行
		expect(Math.min(...rows)).toBeGreaterThan(15);
		// 单格（100px）最多上移几行，不允许出现量级跳跃
		for (let i = 1; i < rows.length; i++) {
			expect(rows[i]).toBeGreaterThanOrEqual(rows[i - 1] - 5);
		}
	});

	test("触控板向上甩动：离开底部后不会被拽回", async ({ page }) => {
		test.setTimeout(120_000);
		await openSession(page, "s-e2e-scrollup-outlier-flick");
		// 逐 scroll 事件记录「距底部距离」
		await page.evaluate(() => {
			const w = window as any;
			w.__scrollLog = [];
			const el = document.querySelector(
				'[data-testid="message-list"]',
			) as HTMLElement;
			el.addEventListener(
				"scroll",
				() => {
					w.__scrollLog.push(
						Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
					);
				},
				{ passive: true },
			);
		});
		// 一次向上甩动的惯性衰减序列，连续 3 次
		const flick = [-40, -90, -160, -240, -300, -320, -300, -250, -190, -130, -80, -45, -20, -8];
		for (let round = 0; round < 3; round++) {
			for (const dy of flick) {
				await page.mouse.wheel(0, dy);
				await page.waitForTimeout(16);
			}
			await page.waitForTimeout(700);
		}
		const dists: number[] = await page.evaluate(
			() => (window as any).__scrollLog as number[],
		);
		expect(dists.length).toBeGreaterThan(10);
		// 修复前：距底 338px 被拽回 46px，一秒内两次
		let farthest = 0;
		for (const d of dists) {
			if (farthest > 300) {
				expect(d).toBeGreaterThanOrEqual(farthest - 60);
			}
			farthest = Math.max(farthest, d);
		}
		expect(farthest).toBeGreaterThan(300);
	});
	// 长历史会话（大量普通未测量行）：上滚时行逐个被真实测量，内容总高（≈滚动条滑块
	// 尺寸）应基本稳定。未估算前未测量行统一按默认高度，实测总高变化 11.2%
	// （滑块 0.91% ↔ 0.81%，肉眼可见抖动）；按内容估算后收敛到 <3%。
	test("长历史会话上滚：滚动条尺寸（内容总高）变化幅度收敛", async ({ page }) => {
		test.setTimeout(120_000);
		const sid = "s-e2e-scrollup-scrollbar";
		seedLongHistorySession(sid, `E2E滚动条稳定-${sid}`);
		await setUiPrefs(page, "zh");
		await saveProvider({
			id: "e2e-send-scroll-provider",
			name: "E2E SendScroll",
			slug: "e2e-send-scroll",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
		await page.goto("/");
		await page.getByTestId(`session-${sid}`).click();
		await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 10_000 });
		const start = await waitAtBottom(page);
		// 记录上滚过程中的内容总高（滑块尺寸 ∝ 视口高度 / 内容总高）
		await page.evaluate(() => {
			const w = window as any;
			w.__shLog = [];
			const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
			el.addEventListener("scroll", () => {
				w.__shLog.push(Math.round(el.scrollHeight));
			}, { passive: true });
		});
		const box = await page.locator('[data-testid="message-list"]').boundingBox();
		if (!box) throw new Error("找不到消息列表");
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		for (let i = 0; i < 60; i++) {
			await page.mouse.wheel(0, -100);
			await page.waitForTimeout(40);
		}
		await page.waitForTimeout(400);
		const shs: number[] = await page.evaluate(() => (window as any).__shLog);
		expect(shs.length).toBeGreaterThan(10);
		const min = Math.min(...shs);
		const max = Math.max(...shs);
		// 实测估算后 max/min ≈ 1.02~1.03，未估算时 >1.10
		expect(max / min).toBeLessThan(1.06);
		// 初始贴底时的总高也应在同一量级（估算从挂载起就接近真实）
		expect(start.sh / min).toBeLessThan(1.06);
	});
});
