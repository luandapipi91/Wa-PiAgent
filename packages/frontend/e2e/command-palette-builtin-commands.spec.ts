import { test, expect } from "@playwright/test";
import { setUiPrefs } from "./helpers";

// cmd+k 全局命令面板内置命令（2026-12-14）：面板此前缺「连接器」「发送给 IM 联系人」
// 两条（只在 / 菜单里）。修复：面板追加两条命令，经 window 事件
// （wa-pi:open-mcp-picker / wa-pi:open-send-im）让 ComposerInput 打开对应弹窗。
// 本 spec 验证：命令出现、顺序（连接器在系统设置之前）、点击后对应弹窗打开。

test.describe("cmd+k 面板内置命令：连接器 / 发送给 IM 联系人", () => {
  test.beforeEach(async ({ page }) => {
    await setUiPrefs(page, "zh");
    await page.goto("/");
    await expect(page.getByTestId("new-session-pane")).toBeVisible({ timeout: 8000 });
  });

  async function openPalette(page: import("@playwright/test").Page) {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("option", { name: /^连接器/ })).toBeVisible({ timeout: 5000 });
  }

  test("面板列出「连接器」「发送给 IM 联系人」，且连接器排在系统设置之前", async ({ page }) => {
    await openPalette(page);
    await expect(page.getByRole("option", { name: /^发送给 IM 联系人/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /^系统设置/ })).toBeVisible();

    // 与 / 菜单置顶裁决一致：连接器在系统设置之前
    const mcpBox = await page.getByRole("option", { name: /^连接器/ }).boundingBox();
    const settingsBox = await page.getByRole("option", { name: /^系统设置/ }).boundingBox();
    expect(mcpBox!.y).toBeLessThan(settingsBox!.y);
  });

  test("点击「连接器」→ 面板关闭、MCP 连接器弹窗打开", async ({ page }) => {
    await openPalette(page);
    await page.getByRole("option", { name: /^连接器/ }).click();
    await expect(page.getByTestId("mcp-picker-dialog")).toBeVisible({ timeout: 5000 });
    // 面板已关闭：命令行不再可见
    await expect(page.getByRole("option", { name: /^连接器/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("mcp-picker-dialog")).toHaveCount(0);
  });

  test("点击「发送给 IM 联系人」→ 面板关闭、联系人弹窗打开", async ({ page }) => {
    await openPalette(page);
    await page.getByRole("option", { name: /^发送给 IM 联系人/ }).click();
    await expect(page.getByTestId("contact-picker-dialog")).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("option", { name: /^发送给 IM 联系人/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("contact-picker-dialog")).toHaveCount(0);
  });
});
