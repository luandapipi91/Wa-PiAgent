// 消息内附件 chip（「附件:文件名」）点击打开：发送出去之后，点击附件 → 文件预览、点击图片 → 媒体画廊。
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createProject, saveProvider, setUiPrefs, selectModel } from "./helpers";

// 1x1 PNG（最小合法图片，避免依赖外部素材）
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test.describe.serial("消息内附件 chip 点击打开", () => {
  test.beforeEach(async ({ page }) => {
    const projectName = `e2e-chip-open-${randomUUID().slice(0, 8)}`;
    // 无供应商时首启会弹 onboarding 向导遮挡点击：seed + 预置 ui-prefs 都须在首个 goto 之前
    await saveProvider({
      id: "e2e-chip-open-provider",
      name: "E2E ChipOpen",
      slug: "e2e-chip-open",
      baseUrl: "http://localhost:9999/v1",
      apiKey: "sk-e2e",
      api: "openai-completions",
      models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
    });
    await setUiPrefs(page, "zh");
    await page.goto("/");
    await createProject(projectName, `/tmp/${projectName}`);
  });

  /** 新建会话并带附件发送第一条消息（真实用户路径：附件 chip 随后出现在消息气泡里） */
  async function enterSessionWithAttachment(
    page: import("@playwright/test").Page,
    text: string,
    filePath: string,
    /** 发送前的钩子（如拦截缩略图请求） */
    beforeSend?: () => Promise<void>,
  ): Promise<void> {
    await page.goto("/");
    await expect(page.getByTestId("new-session-pane")).toBeVisible({ timeout: 5000 });
    // 必须先选择模型，否则发送按钮被禁用
    await selectModel(page, { label: "E2E ChipOpen/model-a" });
    const textbox = page.locator('[data-testid="composer-input"] [role="textbox"]');
    await textbox.fill(text);
    await page.setInputFiles(
      '[data-testid="composer-input"] input[type="file"]',
      filePath,
    );
    await expect(
      page.getByTestId("attachment-list").getByTestId("attachment-chip"),
    ).toHaveCount(1);

    const sendBtn = page.getByTestId("composer-send");
    await expect(sendBtn).toBeEnabled({ timeout: 5000 });
    await beforeSend?.();
    await sendBtn.click();
    await expect(page.getByTestId("session-view")).toBeVisible({ timeout: 5000 });
  }

  test("文件附件：发送后点击消息内 chip → 弹出文件预览并显示内容", async ({ page }) => {
    const tmpDir = join(process.env.HOME || "/tmp", ".wa-pi-e2e-chip-open");
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
    const tmpPath = join(tmpDir, "e2e-chip-open.txt");
    writeFileSync(tmpPath, "这是 E2E 附件点击内容", "utf8");

    try {
      await enterSessionWithAttachment(page, "看看这个附件", tmpPath);

      // 消息里的附件 chip（乐观占位即出现；pi 回声后由正文尾段重建，同一渲染路径）
      const chip = page
        .locator('[data-testid="session-view"] .chip-attachment')
        .first();
      await expect(chip).toBeVisible({ timeout: 10_000 });
      await expect(chip).toHaveText("附件:e2e-chip-open.txt");
      await chip.click();

      // 点击 → 全局文件预览弹窗，内容可见
      const modal = page.getByTestId("file-preview-modal");
      await expect(modal).toBeVisible({ timeout: 10_000 });
      await expect(modal).toContainText("这是 E2E 附件点击内容");
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
  });

  test("图片附件：发送后点击消息内 chip → 弹出媒体画廊", async ({ page }) => {
    const tmpDir = join(process.env.HOME || "/tmp", ".wa-pi-e2e-chip-open");
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
    const tmpPath = join(tmpDir, "e2e-chip-open.png");
    writeFileSync(tmpPath, Buffer.from(PNG_BASE64, "base64"));

    try {
      await enterSessionWithAttachment(page, "看看这张图", tmpPath);

      const chip = page
        .locator('[data-testid="session-view"] .chip-attachment')
        .first();
      await expect(chip).toBeVisible({ timeout: 10_000 });
      await expect(chip).toHaveText("图片1");
      // 缩略图真实加载（不是裂图占位）
      await expect
        .poll(() =>
          chip
            .locator("img.chip-attachment-thumb")
            .evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0);

      // 缩略图与正文文字竖直居中：chip 垂直中心与正文文字垂直中心相差 ≤ 3px
      // （baseline 对齐时 32px 高的 chip 会把正文顶到底部，差 ≈10px）
      const centerDiff = async () =>
        await chip.evaluate((el) => {
          const p = el.closest("p");
          const tn = p
            ? Array.from(p.childNodes).find(
                (n) => n.nodeType === 3 && (n.textContent ?? "").trim(),
              )
            : null;
          if (!tn) return 999;
          const rg = document.createRange();
          rg.selectNodeContents(tn);
          const tb = rg.getBoundingClientRect();
          const cb = el.getBoundingClientRect();
          return Math.abs((cb.top + cb.bottom) / 2 - (tb.top + tb.bottom) / 2);
        });
      await expect.poll(centerDiff, { timeout: 10_000 }).toBeLessThanOrEqual(3);

      await chip.click();

      // 点击 → 媒体画廊（图片预览）弹窗，头部显示文件名（单媒体不渲染 i/N 计数）
      const modal = page.getByTestId("media-preview-modal");
      await expect(modal).toBeVisible({ timeout: 10_000 });
      await expect(modal).toContainText("e2e-chip-open.png");
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
  });

  test("图片附件文件缺失（缩略图 404）→ 显示默认占位，不出现破图", async ({ page }) => {
    const tmpDir = join(process.env.HOME || "/tmp", ".wa-pi-e2e-chip-open");
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
    const tmpPath = join(tmpDir, "e2e-chip-missing.png");
    writeFileSync(tmpPath, Buffer.from(PNG_BASE64, "base64"));

    try {
      // 模拟文件被删：气泡里的缩略图请求全部 404（必须在发送前拦截，占位消息一发出就会请求）
      await enterSessionWithAttachment(page, "看看这张图", tmpPath, async () => {
        await page.route("**/file?path=*e2e-chip-missing.png*", (r) =>
          r.fulfill({ status: 404, body: "" }),
        );
      });

      const chip = page
        .locator('[data-testid="session-view"] .chip-attachment')
        .first();
      await expect(chip).toBeVisible({ timeout: 10_000 });
      await expect(chip).toHaveText("图片1");
      // 缩略图换为默认占位：命中 broken 类（CSS mask 画图标），不再是浏览器破图
      await expect(chip.locator("img.chip-attachment-thumb")).toHaveClass(
        /chip-attachment-thumb-broken/,
        { timeout: 10_000 },
      );
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
  });
});
