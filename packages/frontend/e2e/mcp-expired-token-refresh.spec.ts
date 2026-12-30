// MCP 过期 access token 自动刷新 E2E（2026-12-30）：
// 真实隔离 kernel + 真浏览器：预置「access token 已过期、refresh_token 仍有效」的 mcp-auth.json，
// 打开 MCP 设置页 → 卡片自动刷新并显示「已连接」（不是「需登录」）；刷新只发生一次。
import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";
import { ensureProvider, setUiPrefs } from "./helpers";

const SERVER_NAME = "e2e_expired"; // 不含 '-'：mcp-auth 键里的命名空间把 '-' 换成 '_'
const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const AUTH_PATH = join(E2E_WA_PI_DIR, "mcp-auth.json");

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`REST ${method} ${path} 失败(${res.status}): ${data?.error ?? JSON.stringify(data)}`);
  }
  return data;
}

async function navigateToMcp(page: Page) {
  await expect(page.getByTestId("settings-btn")).toBeVisible({ timeout: 8000 });
  await page.getByTestId("settings-btn").click();
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await page.getByTestId("settings-nav-mcp").click();
  await expect(page.getByTestId("mcp-page")).toBeVisible();
}

/** 本地 mock：/oauth/token 换新令牌 + /mcp 只认新令牌的 MCP server */
function startMock(): Promise<{
  server: Server;
  url: string;
  tokenCalls: () => number;
  close: () => Promise<void>;
}> {
  let tokenCalls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (url === "/oauth/token") {
        tokenCalls++;
        const params = new URLSearchParams(body);
        const ok = params.get("grant_type") === "refresh_token" && params.get("refresh_token") === "r-old";
        res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify(ok ? { access_token: "a-new", expires_in: 7200 } : { error: "invalid_grant" }));
        return;
      }
      if (url === "/mcp") {
        if (req.headers["authorization"] !== "Bearer a-new") {
          res.writeHead(401);
          res.end("unauthorized");
          return;
        }
        const msg = JSON.parse(body || "{}") as { id?: number; method?: string };
        const reply = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        };
        if (msg.method === "initialize") {
          return reply({
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "e2e-mock", version: "1" },
          });
        }
        if (msg.method === "tools/list") return reply({ tools: [{ name: "t1" }] });
        return reply({});
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        url: `http://127.0.0.1:${port}/mcp`,
        tokenCalls: () => tokenCalls,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test.describe.serial("MCP 过期 access token 自动刷新", () => {
  let mock: Awaited<ReturnType<typeof startMock>>;
  let authBackup: string | null = null;
  let url = "";

  test.beforeAll(async () => {
    await ensureProvider();
    mock = await startMock();
    url = mock.url;
    // 预置凭据：access token 已过期（a-old），refresh_token 仍有效（r-old）
    const auth = existsSync(AUTH_PATH) ? JSON.parse(readFileSync(AUTH_PATH, "utf8")) : {};
    authBackup = existsSync(AUTH_PATH) ? readFileSync(AUTH_PATH, "utf8") : null;
    auth[`mcp__${SERVER_NAME}|${url}`] = {
      serverUrl: url,
      discovery: {
        authorizationServerUrl: url.replace(/\/mcp$/, ""),
        authorizationServerMetadata: {
          token_endpoint: url.replace(/\/mcp$/, "/oauth/token"),
          token_endpoint_auth_methods_supported: ["none"],
        },
        resourceMetadata: { resource: url },
      },
      clientInformation: { client_id: "e2e-client", token_endpoint_auth_method: "none" },
      tokens: { access_token: "a-old", refresh_token: "r-old", token_type: "Bearer", expires_in: 7200 },
      tokensExpireAt: Date.now() - 60_000,
    };
    writeFileSync(AUTH_PATH, JSON.stringify(auth, null, 2));
  });

  test.beforeEach(async ({ page }) => {
    await setUiPrefs(page, "zh");
  });

  test.afterAll(async () => {
    await api("DELETE", `/api/mcp/${SERVER_NAME}`).catch(() => {});
    if (authBackup === null) rmSync(AUTH_PATH, { force: true });
    else writeFileSync(AUTH_PATH, authBackup);
    await mock?.close();
  });

  test("打开 MCP 设置页：过期 access token 自动刷新 → 卡片「已连接」，不是「需登录」", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await api("POST", "/api/mcp", {
      config: { name: SERVER_NAME, type: "http", url, enabled: true },
    });

    await page.goto("/");
    await navigateToMcp(page);

    // 卡片从探测结果变成 connected（刷新成功）
    const badge = page.getByTestId(`mcp-state-${SERVER_NAME}`);
    await expect(badge).toBeVisible({ timeout: 30_000 });
    await expect(badge).toHaveAttribute("data-state", "connected", { timeout: 30_000 });
    await expect(badge).toContainText("已连接");

    // 不是「需登录」：无需登录提示、无登录按钮
    await expect(page.getByTestId(`mcp-needs-auth-${SERVER_NAME}`)).toHaveCount(0);
    await expect(page.getByTestId(`mcp-login-${SERVER_NAME}`)).toHaveCount(0);

    // 刷新只发生 1 次（应用启动/列表探测/页面探测并发由 single-flight + 锁兜住）
    expect(mock.tokenCalls()).toBe(1);

    // 再进页面仍已连接，且不会重复刷新
    await page.reload();
    await navigateToMcp(page);
    await expect(page.getByTestId(`mcp-state-${SERVER_NAME}`)).toHaveAttribute(
      "data-state",
      "connected",
      { timeout: 30_000 },
    );
    expect(mock.tokenCalls()).toBe(1);
  });
});
