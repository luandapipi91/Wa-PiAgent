// 回归：展开某轮 → 点「滚动到底部」→ 再用滚轮上翻
// 修复前：行被 Virtuoso unmount 后，行高缓存保留的是「卸载那一刻的高度」（展开态），
// 而重新挂载时行已折回折叠态（行内 state 随之丢失）。两者错位：上翻时行逐个被真实测量，
// 列表总高骤减（实测 8264 → 5987，塌 2277px，一次上翻被拽回 2040px）→ 视口被拽走
// （clamp 到贴底 / 重置到列表头）。
// 修复：任何「回到最新」的动作（浮钮 / 发送消息）都先把列表换 key 重挂载，让 Virtuoso
// 清空行高缓存、按当前形态（全部折叠）+ heightEstimates 重算。跳到末尾时所有行本来就要
// 经历卸载/重挂，是校正缓存的正确时机；之后上滚全程总高不变。代价是行展开态随之归位
// （与直接跳到末尾的视觉结果一致）。
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

// 30 轮，每轮 assistant 带 thinking + toolCall + text（真实会话的典型形状）——
// 折叠成 TurnSummary 一行，展开态会显著长高（约 800px），用来放大缓存/实际不一致的后果。
function seedExpandableSession(sessionId: string, rounds = 30) {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8"));
	if (!data.sessions.some((s: any) => s.id === sessionId)) {
		data.sessions.push({
			id: sessionId,
			projectId: "e2e-proj-1",
			primaryAgent: "dev",
			title: `E2E展开保持-${sessionId}`,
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
	let id = 1;
	let parentId: string | null = null;
	const push = (message: unknown) => {
		const mid = `m${id++}`;
		lines.push(JSON.stringify({ type: "message", id: mid, parentId, message }));
		parentId = mid;
	};
	for (let i = 0; i < rounds; i++) {
		push({
			role: "user",
			content: [{ type: "text", text: `第 ${i + 1} 轮问题：这是一段用于撑高的占位提问。` }],
			timestamp: i * 2 + 1,
		});
		push({
			role: "assistant",
			// 正文与工具调用交替：折叠态只显示最后一段正文，展开态全量渲染——
			// 这是展开行显著变高的来源（连续多个 text block 会被合并成一段，没有差异）
			content: [
				{ type: "thinking", thinking: `第 ${i + 1} 轮思考：先看代码再看测试。` },
				...Array.from({ length: 8 }, (_, k) => [
					{
						type: "text",
						text: `第 ${i + 1} 轮第 ${k + 1} 段：${"这是一段用于撑高展开后行高的占位正文。".repeat(3)}`,
					},
					{
						type: "toolCall",
						id: `t${i}_${k}`,
						name: "bash",
						arguments: { command: `cat log${k}` },
					},
				]).flat(),
			],
			model: "model-a",
			stopReason: "end_turn",
			timestamp: i * 2 + 2,
		});
		// 工具结果：让过程卡片真实渲染（无结果的 toolCall 不进 processSegs，展开看不到内容）
		for (let k = 0; k < 8; k++) {
			push({
				role: "toolResult",
				toolCallId: `t${i}_${k}`,
				content: [{ type: "text", text: `工具输出 ${k}：${"占位输出行。".repeat(10)}` }],
				timestamp: i * 2 + 3,
			});
		}
		// 工具结果：让过程卡片真实渲染（无结果的 toolCall 不进 processSegs，展开看不到内容）
		push({
			role: "toolResult",
			toolCallId: `t${i}`,
			content: [{ type: "text", text: `工具输出 ${i}：${"占位输出行。".repeat(20)}` }],
			timestamp: i * 2 + 3,
		});
	}
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${sessionId}.jsonl`),
		lines.join("\n"),
		"utf8",
	);
}

const snap = (page: import("@playwright/test").Page) =>
	page.evaluate(() => {
		const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
		const top = el.getBoundingClientRect().top;
		let row = -1;
		for (const it of Array.from(el.querySelectorAll("[data-index]"))) {
			if ((it as HTMLElement).getBoundingClientRect().bottom > top) {
				row = Number(it.getAttribute("data-index"));
				break;
			}
		}
		const summaries = Array.from(
			el.querySelectorAll('[data-testid="turn-summary"]'),
		).map((b) => ({
			idx: Number(
				(b.closest("[data-index]") as HTMLElement)?.getAttribute("data-index"),
			),
			open: b.getAttribute("aria-expanded") === "true",
		}));
		return {
			st: Math.round(el.scrollTop),
			sh: Math.round(el.scrollHeight),
			dist: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
			row,
			summaries,
		};
	});

test("展开一轮 → 点滚动到底部 → 行高重算 → 上翻不被拽走", async ({ page }) => {
	test.setTimeout(180_000);
	const sid = "s-e2e-expand-keep";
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
	seedExpandableSession(sid);
	await page.goto("/");
	await page.getByTestId(`session-${sid}`).click();
	await expect(page.getByTestId("message-list")).toBeVisible({ timeout: 30_000 });
	await page.waitForTimeout(1200);

	const box = await page.locator('[data-testid="message-list"]').boundingBox();
	if (!box) throw new Error("找不到消息列表");
	const center = { x: box.x + box.width / 2, y: box.y + box.height * 0.4 };
	const backToCenter = async () => {
		// 点按钮会把光标留在按钮上，后续 wheel 会打在按钮而不是列表上
		await page.mouse.move(center.x, center.y);
		await page.waitForTimeout(80);
	};
	await backToCenter();

	// 先上翻，让历史轮进入视口且浮钮出现
	for (let i = 0; i < 3; i++) {
		await page.mouse.wheel(0, -120);
		await page.waitForTimeout(120);
	}
	const before = await snap(page);

	// 展开视口内第一个折叠的「本轮过程」
	const summary = page
		.locator('[data-testid="turn-summary"][aria-expanded="false"]')
		.first();
	await expect(summary).toBeVisible({ timeout: 10_000 });
	const expandedIdx = Number(
		(await summary.evaluate((b) =>
			(b.closest("[data-index]") as HTMLElement)?.getAttribute("data-index"),
		)) as string,
	);
	await summary.click();
	await page.waitForTimeout(2000);
	const expanded = await snap(page);
	console.log("before", JSON.stringify(before));
	console.log("expandedIdx", expandedIdx, "expanded", JSON.stringify(expanded));
	await backToCenter();
	// 展开让行变高（视口位置由锚点保持，离底后浮钮出现）
	expect(expanded.sh).toBeGreaterThanOrEqual(before.sh);

	// 点「滚动到底部」：视口跳到末尾，展开行被虚拟化卸载
	const btn = page.getByTestId(`scroll-bottom-${sid}`);
	await expect(btn).toBeVisible({ timeout: 10_000 });
	await btn.click();
	await page.waitForTimeout(800);
	const afterBottom = await snap(page);
	await backToCenter();
	// 关键：「回到最新」必须重算行高——展开行已随重挂载归位成折叠态，总高回到折叠量级
	// （修复前缓存仍是展开高度、真实 DOM 已是折叠态，两者错位 2277px）。
	expect(afterBottom.sh).toBeLessThan(expanded.sh - 200);
	expect(afterBottom.sh).toBeGreaterThan(before.sh - 200);
	// 上翻 10 格：每格都应真实上移约 120px，不出现被拽回/跳顶
	const seq: number[] = [];
	const distSeq: number[] = [];
	for (let i = 0; i < 10; i++) {
		await page.mouse.wheel(0, -120);
		await page.waitForTimeout(160);
		const s = await snap(page);
		seq.push(s.st);
		distSeq.push(s.dist);
	}
	for (let i = 1; i < seq.length; i++) {
		const delta = seq[i - 1] - seq[i];
		expect(delta, `第 ${i} 格上翻距离（st ${seq[i - 1]} → ${seq[i]}）`).toBeGreaterThan(70);
		expect(delta).toBeLessThan(400);
	}
	// 上翻全程总高不变（行高已在点浮钮时重算过，不再出现「边滚边塔」）
	const last = await snap(page);
	expect(last.sh).toBeGreaterThan(afterBottom.sh - 120);
	expect(last.sh).toBeLessThan(afterBottom.sh + 120);

	// 展开的行被收起（行内临时状态随重挂载归位）——这是「跳到末尾」的既有视觉结果
	const reopened = await page.evaluate((idx) => {
		const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
		const rowEl = el.querySelector(`[data-index="${idx}"]`);
		if (!rowEl) return null;
		const b = rowEl.querySelector('[data-testid="turn-summary"]');
		return b?.getAttribute("aria-expanded") ?? null;
	}, expandedIdx);
	expect(reopened === null || reopened === "false").toBe(true);
});
