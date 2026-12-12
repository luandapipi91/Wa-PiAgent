// 回归：展开某轮 → 点「滚动到底部」→ 再用滚轮上翻
// 修复前：展开态是 MessageRow 的行内 state，行滚出渲染范围被 Virtuoso unmount 后丢失、
// 折回折叠态，而行高缓存仍是展开时的高度。上翻时该行重新挂载、真实高度远小于缓存，
// 列表总高骤减（实测 8264 → 5987，塌 2277px）→ 视口被拽走（clamp 到贴底 / 重置到列表头）。
// 修复：展开态提升到 MessageList 按行 key 保存（expandedByRow），行重新挂载仍是展开态，
// 高度与缓存一致，上翻过程总高稳定。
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
			content: [
				{ type: "thinking", thinking: `第 ${i + 1} 轮思考：先看代码再看测试，确认行为一致。` },
				...Array.from({ length: 6 }, (_, k) => ({
					type: "toolCall",
					id: `t${i}${k}`,
					name: k % 2 ? "read" : "bash",
					arguments: k % 2 ? { path: "src/a.ts" } : { command: "echo hi" },
				})),
				...Array.from({ length: 6 }, (_, k) => ({
					type: "text",
					text: `第 ${i + 1} 轮第 ${k + 1} 段回答：${"这是一段用于撑高展开后行高的占位正文。".repeat(8)}`,
				})),
			],
			model: "model-a",
			stopReason: "end_turn",
			timestamp: i * 2 + 2,
		});
		// 工具结果：让过程卡片真实渲染（无结果的 toolCall 不进 processSegs，展开看不到内容）
		for (let k = 0; k < 6; k++) {
			push({
				role: "toolResult",
				toolCallId: `t${i}${k}`,
				content: [{ type: "text", text: `工具输出 ${k}：${"占位输出行。".repeat(20)}` }],
				timestamp: i * 2 + 3,
			});
		}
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

test("展开一轮 → 点滚动到底部 → 上翻不被拽走、展开态保持", async ({ page }) => {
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
	// 关键：展开态仍在列表层 → 总高不应塌缩（修复前 sh 从 8264 掉到 5987）
	expect(afterBottom.sh).toBeGreaterThan(expanded.sh - 20);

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
	// 总高全程稳定（修复前会骤减 2000+px）
	const last = await snap(page);
	expect(last.sh).toBeGreaterThan(expanded.sh - 20);

	// 展开的行重新回到视口时，aria-expanded 仍为 true
	const reopened = await page.evaluate((idx) => {
		const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
		const rowEl = el.querySelector(`[data-index="${idx}"]`);
		if (!rowEl) return null;
		const b = rowEl.querySelector('[data-testid="turn-summary"]');
		return b?.getAttribute("aria-expanded") ?? null;
	}, expandedIdx);
	expect(reopened === null || reopened === "true").toBe(true);
});
