// 文件树多选「无父子同选」E2E（第四层验证）：真实浏览器 + 真实 kernel 复现事故场景——
// 普通点击文件夹展开（同时选中它）→ Ctrl+点击两个子文件 → 右键「分享所选」→ 弹层只列 2 个文件；
// 再 Ctrl+点击文件夹 → 只剩文件夹高亮。
// 只验证到弹层列出待分享文件，不点「生成分享链接」（不触发真实部署）。
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const SEL_DIR = join(E2E_WA_PI_DIR, "e2e-project", "e2e-sel-dir");
mkdirSync(SEL_DIR, { recursive: true });
writeFileSync(join(SEL_DIR, "a.html"), "<html>a</html>");
writeFileSync(join(SEL_DIR, "b.html"), "<html>b</html>");

test.describe
	.serial("文件树多选：无父子同选", () => {
		test.beforeAll(async () => {
			// 预置假 provider：规避首启 onboarding 向导弹窗拦截点击
			await saveProvider({
				id: "e2e-sel-inv",
				name: "E2E Sel Invariant",
				slug: "e2e_sel_inv",
				baseUrl: "http://localhost:9999/v1",
				apiKey: "sk-e2e",
				api: "openai-completions",
				models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
			});
		});

		test("点击文件夹展开后 Ctrl+点击子文件：文件夹退出选中，分享所选只列 2 个文件", async ({
			page,
		}) => {
			test.setTimeout(60_000);
			await setUiPrefs(page, "zh");
			// 分享配置假 token：让分享弹层正常显示待分享列表（不点生成）
			await page.route("**/api/settings/share", (route) =>
				route.fulfill({
					json: { share: { hasToken: true, channel: "edgeone" } },
				}),
			);
			await page.goto("/");
			await expect(page.getByTestId("new-session-pane")).toBeVisible({
				timeout: 10_000,
			});
			await page.getByTestId("project-select").selectOption("e2e-proj-1");
			await page.getByTestId("btn-new-session-explorer").click();
			await expect(page.getByTestId("new-session-explorer-aside")).toBeVisible({
				timeout: 5000,
			});

			const dir = page.locator(".ep-node", { hasText: "e2e-sel-dir" }).first();
			const a = page.locator(".ep-node", { hasText: "a.html" }).first();
			const b = page.locator(".ep-node", { hasText: "b.html" }).first();

			// 普通点击文件夹：展开 + 选中
			await dir.click();
			await expect(a).toBeVisible({ timeout: 10_000 });
			await expect(dir).toHaveAttribute("data-selected", "true");

			// Ctrl+点击 a：文件夹退出（最后选中胜出）
			await a.click({ modifiers: ["Control"] });
			await expect(dir).toHaveAttribute("data-selected", "false");
			await expect(a).toHaveAttribute("data-selected", "true");

			// Ctrl+点击 b：两个文件选中，文件夹仍退出
			await b.click({ modifiers: ["Control"] });
			await expect(a).toHaveAttribute("data-selected", "true");
			await expect(b).toHaveAttribute("data-selected", "true");
			await expect(dir).toHaveAttribute("data-selected", "false");

			// 右键「分享所选」：弹层只列 2 个文件，不含文件夹
			await b.click({ button: "right" });
			await page.getByTestId("ep-ctx-share-multi").click();
			await expect(page.getByTestId("share-result-modal")).toBeVisible();
			const files = page.getByTestId("share-files");
			await expect(files).toContainText("2 个文件");
			await expect(files).toContainText("a.html");
			await expect(files).toContainText("b.html");
			await expect(files).not.toContainText("e2e-sel-dir");
			await page.getByTestId("share-close").click();
			await expect(page.getByTestId("share-result-modal")).toHaveCount(0);

			// 再 Ctrl+点击文件夹：子孙退出，只剩文件夹高亮
			await dir.click({ modifiers: ["Control"] });
			await expect(dir).toHaveAttribute("data-selected", "true");
			await expect(a).toHaveAttribute("data-selected", "false");
			await expect(b).toHaveAttribute("data-selected", "false");
		});
	});
