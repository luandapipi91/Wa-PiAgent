// 新建会话项目选择行 E2E（第四层验证）：「当前项目」label 内联在项目 select 左侧
// （同一 flex 行），旧的独立「将归属项目」行（new-session-project-tag）已删除。
// jsdom 无布局引擎，组件测试只能断言 DOM 契约；真实 flex 同行渲染由本 spec 在
// 真实浏览器里取证（同父容器 + boundingBox 垂直区间重叠）。
import { test, expect } from "@playwright/test";
import { ensureProvider, setUiPrefs } from "./helpers";

test("新会话页：项目行内联「当前项目」label，无独立归属标识行", async ({
	page,
}) => {
	test.setTimeout(60_000);
	// 防「无 provider 首启弹 onboarding 向导」遮挡页面（幂等：kernel 共用时多半已有 provider）
	await ensureProvider();
	await setUiPrefs(page, "zh");
	await page.goto("/");
	await expect(page.getByTestId("app-body")).toBeVisible({ timeout: 10_000 });

	// 进入新会话页：冷启动默认就在新会话页；共用 kernel 已有会话时应用可能恢复
	// 会话视图，此时走侧边栏「最近 → ＋新建会话」兜底入口（不假设刚建的会被选中）
	const pane = page.getByTestId("new-session-pane");
	try {
		await pane.waitFor({ state: "visible", timeout: 5_000 });
	} catch {
		await page.getByTestId("session-scope-recent").click();
		await page.getByTestId("recent-new-session").click();
		await expect(pane).toBeVisible({ timeout: 10_000 });
	}

	const label = page.getByTestId("project-select-label");
	const select = page.getByTestId("project-select");

	// ① label 文案为「当前项目」，且与 project-select 同一父容器（同一 flex 行）
	await expect(label).toHaveText("当前项目");

	// 样式取证：加粗（font-bold = 700）且文字颜色与 select 一致（text-primary）
	const styles = await page.evaluate(() => {
		const l = document.querySelector<HTMLElement>(
			"[data-testid='project-select-label']",
		);
		const s = document.querySelector<HTMLElement>(
			"[data-testid='project-select']",
		);
		return l && s
			? {
					weight: getComputedStyle(l).fontWeight,
					labelColor: getComputedStyle(l).color,
					selectColor: getComputedStyle(s).color,
				}
			: { weight: "", labelColor: "", selectColor: "" };
	});
	expect(Number(styles.weight)).toBeGreaterThanOrEqual(700);
	expect(styles.labelColor).toBe(styles.selectColor);
	const sameParent = await page.evaluate(() => {
		const l = document.querySelector<HTMLElement>(
			"[data-testid='project-select-label']",
		);
		const s = document.querySelector<HTMLElement>(
			"[data-testid='project-select']",
		);
		return !!l && !!s && l.parentElement === s.parentElement;
	});
	expect(sameParent).toBe(true);

	// 布局佐证：两者 boundingBox 垂直区间重叠（真实 flex 引擎下同行渲染）
	const lb = await label.boundingBox();
	const sb = await select.boundingBox();
	expect(lb).not.toBeNull();
	expect(sb).not.toBeNull();
	if (lb && sb) {
		const overlap =
			Math.min(lb.y + lb.height, sb.y + sb.height) - Math.max(lb.y, sb.y);
		expect(overlap).toBeGreaterThan(0);
	}

	// ② 旧的独立「将归属项目」行已删除
	await expect(page.getByTestId("new-session-project-tag")).toHaveCount(0);
});
