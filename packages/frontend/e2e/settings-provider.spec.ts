import { test, expect } from "@playwright/test";
import { createProject, ensureProvider, setUiPrefs } from "./helpers";
import { join } from "node:path";
import { rm, writeFile } from "node:fs/promises";
import { E2E_WA_PI_DIR } from "../playwright.config";

test.describe.serial("设置页供应商管理", () => {

  // 防无 provider 首启 onboarding 向导遮挡点击（与 about-no-kernel-version.spec 同款）：
  // global-setup 不 seed providers，隔离数据目录下单独跑本文件时必须有 provider。
  test.beforeAll(async () => {
    await ensureProvider();
  });

  test("打开设置页", async ({ page }) => {
    // headless 默认 navigator=en-US，显式锁定中文界面（「模型管理」等文案断言依赖）
    await setUiPrefs(page, "zh");
    await page.goto("/");
    // 先建项目让 sidebar 显示（复用 app-flow 的模式）
    await createProject("e2e-settings", "/tmp/e2e-settings");

    await page.goto("/");
    await expect(page.getByTestId("settings-btn")).toBeVisible({ timeout: 5000 });
    await page.getByTestId("settings-btn").click();
    await expect(page.getByTestId("settings-modal")).toBeVisible();
    await expect(page.getByText("模型管理")).toBeVisible();
  });

  test("添加供应商完整流程", async ({ page }) => {
    // headless 默认 navigator=en-US，显式锁定中文界面（「模型管理」等文案断言依赖）
    await setUiPrefs(page, "zh");
    await page.goto("/");
    // 确保有项目（serial 共享 kernel，可能上一步已建）
    await createProject("e2e-settings", "/tmp/e2e-settings");

    await page.goto("/");
    await page.getByTestId("settings-btn").click();
    // 设置弹窗默认停在「通用」分区（settings store activeSection 初始值），
    // 供应商操作需先切到「模型管理」
    await page.getByRole("button", { name: "模型管理" }).click();
    await page.getByTestId("add-provider-btn").click();

    // 填表单
    await page.getByTestId("field-name").fill("E2E Test Provider");
    await page.getByTestId("field-baseUrl").fill("https://api.e2e-test.com/v1");
    await page.getByTestId("field-apiKey").fill("sk-e2e-test");
    // tag 录入模型 id
    await page.getByTestId("tag-input-field").fill("e2e-model-1|");
    await expect(page.locator('[data-testid="tag-input"]').getByText("e2e-model-1")).toBeVisible();

    // 保存
    await page.getByTestId("provider-save-btn").click();
    // 等待 form modal 关闭
    await expect(page.getByTestId("provider-form-modal")).not.toBeVisible({ timeout: 3000 });
    // 卡片出现（不断言总数：全套 spec 共享 kernel，其他 spec 预置的 provider 卡片同在列表）
    const card = page.locator('[data-testid^="provider-card-"]', { hasText: "E2E Test Provider" });
    await expect(card).toBeVisible({ timeout: 5000 });
    await expect(card.getByText("e2e-model-1")).toBeVisible();
  });

  test("删除供应商流程", async ({ page }) => {
    // headless 默认 navigator=en-US，显式锁定中文界面（「模型管理」等文案断言依赖）
    await setUiPrefs(page, "zh");
    await page.goto("/");
    await createProject("e2e-settings", "/tmp/e2e-settings");

    await page.goto("/");
    await page.getByTestId("settings-btn").click();
    // 切到「模型管理」分区（默认「通用」，见上）
    await page.getByRole("button", { name: "模型管理" }).click();

    // 删除上一步添加的那张卡片（按名称作用域，避免误删其他 spec 预置的 provider）
    const card = page.locator('[data-testid^="provider-card-"]', { hasText: "E2E Test Provider" });
    await expect(card).toBeVisible({ timeout: 5000 });
    await card.locator('[data-testid^="provider-delete-"]').click();

    // ConfirmDialog
    await expect(page.getByTestId("confirm-dialog")).toBeVisible();
    await page.getByTestId("confirm-ok").click();

    // 该卡片消失
    await expect(card).toHaveCount(0, { timeout: 5000 });
  });

  test("快捷选择预设填充表单并保存", async ({ page }) => {
    // headless 默认 navigator=en-US，显式锁定中文界面（「模型管理」等文案断言依赖）
    await setUiPrefs(page, "zh");
    await page.goto("/");
    await createProject("e2e-settings", "/tmp/e2e-settings");

    await page.goto("/");
    await page.getByTestId("settings-btn").click();
    // 切到「模型管理」分区（默认「通用」，见上）
    await page.getByRole("button", { name: "模型管理" }).click();
    await page.getByTestId("add-provider-btn").click();

    // 等待预设列表加载（聚焦搜索框出下拉，至少一个预设项）
    await page.getByTestId("preset-search").focus();
    await expect(page.getByTestId("preset-option").first()).toBeVisible({ timeout: 10000 });

    // 搜索并选 DeepSeek 预设 → 名称/Base URL 自动填入
    await page.getByTestId("preset-search").fill("deepseek");
    await page.locator('[data-testid="preset-option"][data-key="deepseek"]').click();
    await expect(page.getByTestId("field-name")).toHaveValue(/\S+/);  // 名称从 SDK 获取，不为空即可
    // 改成唯一名：共享 kernel 里其他 spec（chat-blocks）也注入过 deepseek-v4-flash 模型的
    // DeepSeek 卡片，按模型名定位会 strict 冲突
    await page.getByTestId("field-name").fill("E2E Preset Provider");

    // 选预设后模型列表清空，需经「模型快捷搜索」下拉逐个添加
    // （deepseek 目录当前只有 deepseek-flash / deepseek-v4-pro；旧名 deepseek-v4-flash 已不存在，
    //   远程目录与 pi-ai 内置数据同口径）
    await page.getByTestId("tag-input-field").focus();
    await page.getByTestId("tag-input-field").fill("deepseek-flash");
    await page.locator('[data-testid="model-quick-option"]', { hasText: "deepseek-flash" }).first().click();
    await expect(page.locator('[data-testid="tag-input"]').getByText("deepseek-flash")).toBeVisible();

    // 补 apiKey 后保存
    await page.getByTestId("field-apiKey").fill("sk-e2e-preset");
    await page.getByTestId("provider-save-btn").click();
    await expect(page.getByTestId("provider-form-modal")).not.toBeVisible({ timeout: 3000 });
    // 本次新增的卡片出现（按唯一 provider 名作用域，不断言总数：全套 spec 共享 kernel 的
    // provider 列表，chat-blocks 也注入过含 deepseek-v4-flash 模型的卡片，按模型名定位会 strict 冲突）
    const card = page.locator('[data-testid^="provider-card-"]', { hasText: "E2E Preset Provider" });
    await expect(card).toBeVisible({ timeout: 5000 });

    // 自我清理：删除本次新增的供应商，避免污染后续用例
    await card.locator('[data-testid^="provider-delete-"]').click();
    await expect(page.getByTestId("confirm-dialog")).toBeVisible();
    await page.getByTestId("confirm-ok").click();
  });

  // 回归：远程模型目录覆盖层里混着 classifier 条目（只有 contextWindow、没有 maxTokens）。
  // 旧实现把它们一路塞进预设列表，点「模型 ID」下拉时 `m.maxTokens.toLocaleString()`
  // 读 undefined，整页被 ErrorBoundary 刷成「应用发生错误」。这里用真实数据形状复现用户操作路径。
  test("模型快捷下拉：目录混入缺 maxTokens 的 classifier 条目不崩", async ({ page }) => {
    const storePath = join(E2E_WA_PI_DIR, "models-store.json");
    // lastModified 用当前时间：覆盖层只在「比内置目录新」时才生效
    await writeFile(
      storePath,
      JSON.stringify({
        "opencode-go": {
          models: [
            { id: "e2e-classifier-model", type: "classifier", contextWindow: 64000 },
          ],
          checkedAt: Date.now(),
          lastModified: Date.now(),
        },
      }),
    );

    try {
      // 独立跑本用例时目录里还没有 provider，首启会弹 onboarding 向导挡住设置按钮
      await ensureProvider();
      await setUiPrefs(page, "zh");
      await page.goto("/");
      await createProject("e2e-settings", "/tmp/e2e-settings");

      await page.goto("/");
      await page.getByTestId("settings-btn").click();
      await page.getByRole("button", { name: "模型管理" }).click();
      await page.getByTestId("add-provider-btn").click();

      // 选 OpenCode Go 预设
      await page.getByTestId("preset-search").focus();
      await expect(page.getByTestId("preset-option").first()).toBeVisible({
        timeout: 10000,
      });
      await page.getByTestId("preset-search").fill("opencode");
      await page
        .locator('[data-testid="preset-option"][data-key="opencode-go"]')
        .click();

      // 点「模型 ID」输入框 → 快捷下拉渲染整个预设模型表（以前这里抛 TypeError 白屏）
      await page.getByTestId("tag-input-field").focus();
      const dropdown = page.getByTestId("model-quick-dropdown");
      await expect(dropdown).toBeVisible({ timeout: 5000 });
      // 页面没被 ErrorBoundary 换成错误页
      await expect(page.getByText("应用发生错误")).toHaveCount(0);
      // 非 chat 条目已在内核侧过滤，不再出现在预设下拉里
      await expect(dropdown.getByText("e2e-classifier-model")).toHaveCount(0);
    } finally {
      // 共享 kernel：用完立即清掉覆盖层，避免污染其他 spec
      await rm(storePath, { force: true });
    }
  });

  test("预设搜索：仅支持账号登录的供应商（Google AI Ultra / OpenAI Codex）不再出现", async ({ page }) => {
    await setUiPrefs(page, "zh");
    await page.goto("/");
    await createProject("e2e-presets-oauth", "/tmp/e2e-presets-oauth");

    await page.goto("/");
    await page.getByTestId("settings-btn").click();
    await page.getByRole("button", { name: "模型管理" }).click();
    await page.getByTestId("add-provider-btn").click();

    await page.getByTestId("preset-search").focus();
    await expect(page.getByTestId("preset-option").first()).toBeVisible({ timeout: 10000 });
    // "google" 同时匹配 Google 与 Google AI Ultra plan 的名字：前者在、Ultra 不在
    await page.getByTestId("preset-search").fill("google");
    await expect(page.locator('[data-testid="preset-option"][data-key="google"]')).toBeVisible();
    await expect(page.locator('[data-testid="preset-option"][data-key="google-ai-ultra"]')).toHaveCount(0);
    // "openai" 同时匹配 OpenAI 与 OpenAI Codex：前者在、Codex 不在
    await page.getByTestId("preset-search").fill("openai");
    await expect(page.locator('[data-testid="preset-option"][data-key="openai"]')).toBeVisible();
    await expect(page.locator('[data-testid="preset-option"][data-key="openai-codex"]')).toHaveCount(0);
  });
});
