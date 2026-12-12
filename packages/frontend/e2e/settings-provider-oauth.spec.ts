import { test, expect } from "@playwright/test";
import { createProject, deleteAllProviders, ensureProvider, saveProvider, setUiPrefs } from "./helpers";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";

/**
 * OAuth 账号登录链路（不触网部分）：
 * 保存一个 auth=oauth 的供应商 → 卡片显示「未登录」+ 登录主按钮 →
 * 点登录 → 登录弹窗出现（等内核推 phase 事件）→ 取消 → 弹窗关闭。
 *
 * 真实授权（浏览器/配对码）依赖外部账号，E2E 不覆盖；
 * 凭证写入与 token 使用由 kernel 单测与接口测试覆盖。
 *
 * 另外覆盖两个纯界面闭环：
 * - 选择登录方式后旧选项立刻消失（不然再点会得到「会话不存在」，界面像卡死）；
 * - 已登录状态下点登出，卡片立刻回到「登录」按钮（可再次授权）。
 *   登录态直接用隔离目录的 auth.json 造，不触网。
 */

/** 隔离 WA_PI_DIR 里的凭证文件：写/清它即可伪造「已登录」 */
const AUTH_JSON = join(E2E_WA_PI_DIR, "auth.json");
let authBackup: string | undefined;

const RADIUS_PROVIDER = {
	id: "e2e-radius",
	name: "Radius",
	slug: "radius",
	baseUrl: "https://radius.pi.dev/v1",
	apiKey: "",
	api: "pi-messages",
	auth: "oauth",
	models: [{ id: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 131072 }],
};

async function openProviderSettings(page: import("@playwright/test").Page) {
	await page.goto("/");
	await expect(page.getByTestId("settings-btn")).toBeVisible({ timeout: 5000 });
	await page.getByTestId("settings-btn").click();
	await page.getByRole("button", { name: "模型管理" }).click();
}

test.describe.serial("供应商账号登录（OAuth）", () => {
	test.beforeAll(async () => {
		authBackup = existsSync(AUTH_JSON) ? readFileSync(AUTH_JSON, "utf8") : undefined;
		rmSync(AUTH_JSON, { force: true });
		await ensureProvider();
	});

	test("oauth 供应商：未登录态 + 登录弹窗可开可关", async ({ page }) => {
		await setUiPrefs(page, "zh");
		await deleteAllProviders();
		// 必须补一个普通 provider：删光后首启 onboarding 向导会弹出并挡住设置按钮
		await ensureProvider();
		await createProject("e2e-oauth", "/tmp/e2e-oauth");

		// 直接打 kernel REST 造数据：oauth 接入方式、无 API Key、pi-messages 协议
		await saveProvider(RADIUS_PROVIDER);

		await openProviderSettings(page);

		const card = page.getByTestId("provider-card-e2e-radius");
		await expect(card).toBeVisible({ timeout: 5000 });
		await expect(page.getByTestId("provider-auth-badge-e2e-radius")).toContainText("账号登录");
		await expect(page.getByTestId("provider-auth-badge-e2e-radius")).toContainText("未登录");

		// 点击登录 → 内核受理 → 弹窗出现（内核会推 prompt 事件要求选择登录方式）
		await page.getByTestId("provider-login-e2e-radius").click();
		await expect(page.getByTestId("provider-login-modal")).toBeVisible({ timeout: 10_000 });

		// 取消 → 弹窗关闭（内核 abort 后推 error，会话清理）
		await page.getByTestId("provider-login-cancel").click();
		await expect(page.getByTestId("provider-login-modal")).toBeHidden({ timeout: 5000 });
	});

	test("选择登录方式：内核文案原样透传，点选后旧选项立刻消失", async ({ page }) => {
		await setUiPrefs(page, "zh");
		await saveProvider(RADIUS_PROVIDER);
		await openProviderSettings(page);

		await page.getByTestId("provider-login-e2e-radius").click();
		const browserOption = page.getByTestId("provider-login-option-browser");
		await expect(browserOption).toBeVisible({ timeout: 15_000 });
		// 选项文案来自内核/pi 上游，按原文显示（不做前端硬译）
		await expect(browserOption).toContainText("Sign in with browser");

		await browserOption.click();
		// 作答后选项立即从界面消失：旧 prompt 已被内核消费，留着只会点出 400
		await expect(page.getByTestId("provider-login-option-browser")).toHaveCount(0, {
			timeout: 5000,
		});
		await expect(page.getByTestId("provider-login-option-device-code")).toHaveCount(0);

		await page.getByTestId("provider-login-cancel").click();
		await expect(page.getByTestId("provider-login-modal")).toBeHidden({ timeout: 5000 });
	});

	test("已登录 → 登出：卡片回到「登录」按钮，可再次授权", async ({ page }) => {
		// 伪造 radius 的 OAuth 凭证（隔离目录，不碰真实账号）
		writeFileSync(
			AUTH_JSON,
			JSON.stringify({
				radius: {
					type: "oauth",
					access: "e2e-access",
					refresh: "e2e-refresh",
					expires: Date.now() + 86_400_000,
				},
			}),
		);
		await setUiPrefs(page, "zh");
		await saveProvider(RADIUS_PROVIDER);
		await openProviderSettings(page);

		const card = page.getByTestId("provider-card-e2e-radius");
		await expect(page.getByTestId("provider-auth-badge-e2e-radius")).toContainText("已登录", {
			timeout: 8000,
		});
		await expect(page.getByTestId("provider-logout-e2e-radius")).toBeVisible();

		await page.getByTestId("provider-logout-e2e-radius").click();
		await page
			.getByTestId("confirm-dialog")
			.getByRole("button", { name: "登出" })
			.click();

		// 登出回包后卡片必须回到未登录 + 登录按钮（否则用户没法重新授权）
		await expect(page.getByTestId("provider-login-e2e-radius")).toBeVisible({ timeout: 8000 });
		await expect(page.getByTestId("provider-auth-badge-e2e-radius")).toContainText("未登录");
		await expect(card.getByTestId("provider-logout-e2e-radius")).toHaveCount(0);
	});

	test("新建供应商：表单内可直接登录，取消后不落库", async ({ page }) => {
		await setUiPrefs(page, "zh");
		await deleteAllProviders();
		await ensureProvider();
		await createProject("e2e-oauth-new", "/tmp/e2e-oauth-new");
		await openProviderSettings(page);

		await page.getByTestId("add-provider-btn").click();
		await expect(page.getByTestId("provider-form-modal")).toBeVisible();

		// 选 Radius 预设（supportsOAuth）+ 账号登录 → 登录按钮出现
		await page.getByTestId("preset-search").click();
		await page.locator('[data-testid="preset-option"][data-key="radius"]').click();
		await page.getByTestId("field-authKind-oauth").click();

		const loginBtn = page.getByTestId("provider-form-login-btn");
		await expect(loginBtn).toBeVisible({ timeout: 5000 });
		await loginBtn.click();
		await expect(page.getByTestId("provider-login-modal")).toBeVisible({ timeout: 15_000 });

		await page.getByTestId("provider-login-cancel").click();
		await expect(page.getByTestId("provider-login-modal")).toBeHidden({ timeout: 5000 });

		// 关闭表单：供应商列表不新增（未保存不落库）
		await page.getByTestId("provider-form-modal-close").click();
		await expect(page.getByTestId("provider-form-modal")).toBeHidden();
		await expect(
			page.locator('[data-testid^="provider-card-"]').filter({ hasText: "Radius" }),
		).toHaveCount(0);
	});


	test.afterAll(async () => {
		rmSync(AUTH_JSON, { force: true });
		if (authBackup !== undefined) writeFileSync(AUTH_JSON, authBackup);
		await deleteAllProviders();
		await ensureProvider();
	});
});
