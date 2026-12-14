// 「连接器」弹窗重开重探 E2E（2026-12-14）：
// 修复前弹窗挂载守卫 `servers.length === 0` 使重开不重探（store 单例永不空）；修复后
// 每次挂载都 load（与管理页 McpPage 对齐）。本 spec 证据链：
// ① 网络监听：第二次打开弹窗时 GET /api/mcp 请求数增加（重探触发，修复前不发）；
// ② fixture 服务器重探后仍为 connected 可选（probe SSE 结论到达并生效；重探期间
//    store 骨架按 serverName 保留旧 state，不闪灰显）。
// fixture 注入法照 mcp-connector-command.spec.ts：真 stdio MCP（bun poc-mcp-server.mjs），
// 写隔离 WA_PI_DIR 的 mcp.json，afterAll 清理，globalTeardown 整目录兜底。
import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { E2E_WS_PORT } from "../playwright.config";
import { ensureProvider, setUiPrefs } from "./helpers";

const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const FIXTURE = join(process.cwd(), "e2e", "fixtures", "poc-mcp-server.mjs");
const SERVER = "e2e-reprobe";

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `REST ${method} ${path} 失败(${res.status}): ${data?.error ?? JSON.stringify(data)}`,
    );
  }
  return data;
}

test.describe("连接器弹窗重开重探", () => {
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    await ensureProvider();
    await api("POST", "/api/mcp", {
      config: { name: SERVER, command: "bun", args: [FIXTURE], exposure: "codemode" },
    });
    // 等 pi 真连上（GET /api/mcp 只回配置骨架，状态走 SSE mcp:probe 广播）：
    // fixture 的 echo 出现在 kernel 工具清单里即证明已连上
    await expect
      .poll(
        async () => {
          const { tools } = await api("GET", "/api/agents/tools");
          return (tools ?? []).some((t: any) => t.name === `mcp__e2e_reprobe__echo`);
        },
        { timeout: 120_000 },
      )
      .toBe(true);
  });

  test.afterAll(async () => {
    await api("DELETE", `/api/mcp/${encodeURIComponent(SERVER)}`).catch(() => {});
  });

  test("cmd+k → 连接器 → 关闭 → 再打开：第二次发出 GET /api/mcp 且 fixture 结论可选", async ({
    page,
  }) => {
    test.setTimeout(120_000);

    // 监听清单请求（精确 pathname === /api/mcp，排除 /api/mcp/test 等子路径）
    const mcpListRequests: string[] = [];
    page.on("request", (req) => {
      try {
        if (new URL(req.url()).pathname === "/api/mcp") mcpListRequests.push(req.url());
      } catch {
        // 非 http(s) URL 忽略
      }
    });

    await setUiPrefs(page, "zh");
    await page.goto("/");
    await expect(page.getByTestId("new-session-pane")).toBeVisible({ timeout: 8000 });

    // 第一次打开弹窗（挂载即 load → kernel 回骨架 + 后台全量重探）
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("option", { name: /^连接器/ }).click();
    await expect(page.getByTestId("mcp-picker-dialog")).toBeVisible({ timeout: 10_000 });
    const item = page.getByTestId(`mcp-picker-item-${SERVER}`);
    await expect(item).toBeVisible({ timeout: 30_000 });
    await expect(item).toBeEnabled(); // connected → 可选
    const firstCount = mcpListRequests.length;
    expect(firstCount).toBeGreaterThanOrEqual(1);

    // 关闭弹窗
    await page.getByTestId("mcp-picker-cancel").click();
    await expect(page.getByTestId("mcp-picker-dialog")).toHaveCount(0);

    // 第二次打开：必须重新发 GET /api/mcp（修复前 servers.length>0 永久成立，不发）
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("option", { name: /^连接器/ }).click();
    await expect(page.getByTestId("mcp-picker-dialog")).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(() => mcpListRequests.length, { timeout: 15_000 })
      .toBeGreaterThan(firstCount);

    // 重探结论到达：fixture 仍为 connected 可选（骨架保留旧结论过渡，probe 覆盖后一致）
    await expect(page.getByTestId(`mcp-picker-item-${SERVER}`)).toBeEnabled({
      timeout: 30_000,
    });
  });
});
