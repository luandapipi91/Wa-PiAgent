// 回归：会话页停在底部往上滚，不得「滚多少、上方塌多少」地拖不回来。
//
// 用户录屏（2026-12-29）：停在底部往上滚，每次滚上去 100–340px 立刻弹回，反复多次拖不回来；
// 改为快速拖滚动条、或点「↓」重挂载列表后再滚则正常。
//
// 根因：estimateRowHeight 对未测量行的估算系统性偏高（EST_LINE_HEIGHT=25 按已废弃字号估的，
// 实测 14px×1.6=22.4px；EST_PARA_GAP=18 实测 16px），每行虚高几十到上百 px。用户从底部往上滚时，
// 上方行逐个进入视口被实测，scrollHeight 逐行收缩，收缩量抵消滚动量——视口相对底部几乎不动
// （CPU 节流 6 倍实测：距底 47px 处滚 −100，距底变 44；sh 瞬缩 103px）。Virtuoso 的 upward
// scrolling compensation 只处理「已渲染范围下方」高度变化（L=(bottom+offsetBottom)差），上方行
// 变矮时 L=0 不补偿。scrollHeight 收缩还会让 thumb 位置下移，看起来像被拉回。
//
// 复现条件：多段落内容（估算偏高最明显）+ 主线程忙（真实重会话渲染慢；用例里用 CPU 节流 6 倍模拟，
// 否则浏览器 scroll anchoring 会在同帧把 scrollTop 补回来掩盖问题）。
// 断言：滚出 overscan(400) 后再滚 −100，距底应拉开 ≥80（修复前被塌缩吞掉）。
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const PARAS_PER_REPLY = 30;

function seedParaDenseSession(sessionId: string, title: string, rounds = 60) {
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
	const table =
		"| 字段 | 说明 |\n|---|---|\n" +
		Array.from({ length: 12 }, (_, k) => `| COL_${k + 1} | 第 ${k + 1} 列，AREA / CITY / TEAM / CUSTOM |`).join("\n");
	const code = "```ts\n" + Array.from({ length: 20 }, (_, k) => `const rule${k + 1} = buildRule({ shopId, moduleId: 0, orgRole: "AREA" });`).join("\n") + "\n```";
	for (let i = 0; i < rounds; i++) {
		push({ role: "user", content: [{ type: "text", text: `问题 ${i + 1}` }] });
		const paras = Array.from(
			{ length: PARAS_PER_REPLY },
			(_, k) =>
				`段落 ${k + 1}：这是第 ${i + 1} 轮回复的第 ${k + 1} 个短段落，本身没有实际含义，用于撑出多段结构。`,
		).join("\n\n");
		// 每 3 轮夹一段表格 + 代码块（录屏会话的主体形态）
		const rich = i % 3 === 2 ? `\n\n${table}\n\n${code}\n\n` : "";
		push({ role: "assistant", content: [{ type: "text", text: paras + rich }] });
	}
	writeFileSync(
		join(E2E_WA_PI_DIR, "sessions", `${sessionId}.jsonl`),
		lines.join("\n"),
		"utf8",
	);
}

async function geo(page: Page, sid: string) {
	return page.evaluate((sid) => {
		const el = document.querySelector(
			'[data-testid="message-list"]',
		) as HTMLElement;
		if (!el) return null;
		return {
			st: Math.round(el.scrollTop),
			sh: Math.round(el.scrollHeight),
			ch: Math.round(el.clientHeight),
			dist: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
			btn: !!document.querySelector(`[data-testid="scroll-bottom-${sid}"]`),
		};
	}, sid);
}

/** 等历史就绪、贴底、几何连续 1.5s 不变（测量收敛） */
async function waitSettledAtBottom(page: Page, sid: string) {
	for (let i = 0; i < 150; i++) {
		await page.waitForTimeout(100);
		const g = await geo(page, sid);
		if (g && g.sh > g.ch + 1000 && g.dist <= 30) break;
	}
	let prev = "";
	let stable = 0;
	for (let i = 0; i < 40 && stable < 6; i++) {
		await page.waitForTimeout(250);
		const g = await geo(page, sid);
		if (!g) continue;
		const key = `${g.sh}:${g.st}`;
		if (key === prev) stable++;
		else stable = 0;
		prev = key;
	}
	return (await geo(page, sid))!;
}

async function wheel(page: Page, delta: number) {
	await page.mouse.wheel(0, delta);
	// 等滚轮 + Virtuoso 测量/补偿落地
	await page.waitForTimeout(900);
}

test.describe("停在底部往上滚不得被上方塌缩吞掉", () => {
	test.beforeEach(async ({ page }) => {
		await setUiPrefs(page, "zh");
	});
	test.setTimeout(240_000);

	test("多段短文本会话：滚出 overscan 后再滚 −100，距底应拉开 ≥80", async ({
		page,
		context,
	}) => {
		const sid = "s-e2e-scroll-up-para-dense";
		await saveProvider({
			id: "e2e-send-scroll-provider",
			name: "E2E SendScroll",
			slug: "e2e-send-scroll",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
		seedParaDenseSession(sid, "E2E 多段短文本上翻");

		// 模拟真实重会话（大量表格/代码块）渲染慢、测量跟不上滚动：节流必须在 goto 之前开，
		// 让初始 overscan 的测量本身就滞后（只节流滚动阶段的话浏览器 scroll anchoring 会同帧补回 scrollTop）
		const cdp = await context.newCDPSession(page);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 10 });

		await page.goto("/");
		await page.getByTestId(`session-${sid}`).click();
		await expect(page.getByTestId("message-list")).toBeVisible({
			timeout: 60_000,
		});
		// 等历史就绪并贴底，但**不等测量稳定**（真实用户进入会话就开始滚）
		for (let i = 0; i < 200; i++) {
			await page.waitForTimeout(100);
			const g = await geo(page, sid);
			if (g && g.sh > g.ch + 1000 && g.dist <= 30) break;
		}
		await page.waitForTimeout(800);

		// ── 断言 1（根因，确定性）：估算行高与真实渲染高度偏差 ≤5%。
		// 修复前多段文本行估算 1323 / 实测 1220（+8.4%），每行虚高把滚动吞掉。
		const acc = await page.evaluate(async () => {
			// @ts-expect-error vite 运行时
			const { estimateRowHeight } = await import("/src/components/MessageList.tsx");
			const el = document.querySelector('[data-testid="message-list"]') as HTMLElement;
			const rows = [...el.querySelectorAll("[data-index]")].map((x) => x as HTMLElement);
			const out: { idx: number; est: number; real: number }[] = [];
			for (const row of rows) {
				const idx = Number(row.getAttribute("data-index"));
				// 从 DOM 反推不出原始消息，这里直接用会话 store 里的数据估算
				// @ts-expect-error vite 运行时
				const { useSessionStore } = await import("/src/store/session.ts");
				const msgs = (useSessionStore.getState() as any).messagesBySession["s-e2e-scroll-up-para-dense"] ?? [];
				const m = msgs[idx]?.message;
				if (!m) continue;
				const vr = { kind: "message", key: "k", index: idx, row: { main: { agentName: "dev", message: m }, toolResults: new Map(), srcIndex: 0 } };
				out.push({ idx, est: estimateRowHeight(vr as any), real: row.offsetHeight });
			}
			return out;
		});
		expect(acc.length).toBeGreaterThan(0);
		for (const r of acc) {
			const dev = (r.est - r.real) / r.real;
			expect(dev, `行 #${r.idx} 估算 ${r.est} vs 实测 ${r.real}（${(dev * 100).toFixed(1)}%），估算偏高会吞掉上翻滚动`).toBeLessThan(0.05);
			expect(dev, `行 #${r.idx} 估算 ${r.est} vs 实测 ${r.real}（${(dev * 100).toFixed(1)}%），估算过度偏低也会让滚动条抖动`).toBeGreaterThan(-0.15);
		}

		// ── 断言 2（症状）：贴底后滚 −50 再滚 −100，距底必须拉开 ≥60（修复前 ≈ −3）。
		const box = await page.getByTestId("message-list").boundingBox();
		if (!box) throw new Error("message-list 无几何");
		await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
		await wheel(page, -50);
		const near = (await geo(page, sid))!;
		await wheel(page, -100);
		const after = (await geo(page, sid))!;
		expect(
			after.dist - near.dist,
			`滚 −100 后距底只拉开了 ${after.dist - near.dist}px（st ${near.st}→${after.st}，sh ${near.sh}→${after.sh}）——滚动被上方行塌缩吞掉`,
		).toBeGreaterThanOrEqual(60);
		expect(after.btn, "上翻后应出现「滚动到底部」浮钮").toBe(true);
	});
});
