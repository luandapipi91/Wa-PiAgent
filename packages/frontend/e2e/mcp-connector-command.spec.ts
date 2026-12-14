// 「连接器」命令（@use-mcp）E2E：REST 注入真 stdio MCP fixture 服务器（codemode 曝光，
// 即新默认档，顺带覆盖）→ 主聊天 / 菜单 →「连接器」→ 弹窗（useMcpStore 缓存）→
// 勾选 fixture 服务器 → 确认 → 输入框插入 @use-mcp chip → 发送 → kernel 收到的
// 消息原文含完整 token（kernel 不解析/改写消息，计划全局约束）。
//
// 文件名说明：计划原定 mcp-connector.spec.ts，但该名已被既有「内置 MCP 端到端」
// spec（迁移分支任务 13/14）占用，改用 mcp-connector-command.spec.ts 避免覆盖。
//
// fixture 注入法照 agent-mcp-tools.spec.ts：POST /api/mcp 注册 `bun poc-mcp-server.mjs`。
// E2E kernel 跑在隔离 WA_PI_DIR（~/.wa-pi-e2e），注入写的是隔离目录的 mcp.json，
// 不碰用户真实配置；afterAll 删服务器 + 软删会话，globalTeardown 整目录兜底。
//
// 弹窗只消费 useMcpStore 缓存（弹窗内严禁发请求，规格 §5）：主聊天不会自动加载
// MCP 清单，真实用户路径是先进过设置页 MCP tab——用例先开设置页触发一次
// GET /api/mcp，等后台探测把 fixture 卡片点成 connected，再回主聊天操作。
import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { E2E_WS_PORT } from "../playwright.config";
import {
  createProject,
  ensureProvider,
  saveProvider,
  selectModel,
  selectThinking,
  setUiPrefs,
} from "./helpers";

const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const FIXTURE = join(process.cwd(), "e2e", "fixtures", "poc-mcp-server.mjs");
// fixture 服务器名（token 合法字符集 [A-Za-z0-9_-]）：出现在弹窗列表项 testid 与 chip token 里
const SERVER = "e2e-connector";
// pi 把 server 名 sanitize（- → _）：工具枚举名 mcp__e2e_connector__*
const TOOL_PREFIX = "mcp__e2e_connector__";
const TOKEN = `@use-mcp(${SERVER})`;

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

test.describe("连接器命令（@use-mcp）全流程", () => {
  let sessionId: string | null = null;

  test.beforeAll(async () => {
    // beforeAll 沿用默认 30s 钩子超时，先延长到覆盖下方 120s 的轮询
    test.setTimeout(180_000);
    // 预置假 provider 规避首启 onboarding 向导（modal overlay 拦截点击）
    await ensureProvider();
    // 注入 fixture MCP 服务器：真 stdio MCP（echo/ping），codemode 曝光（新默认档）
    await api("POST", "/api/mcp", {
      config: { name: SERVER, command: "bun", args: [FIXTURE], exposure: "codemode" },
    });
    // 等 pi 真连上：GET /api/mcp 只回配置骨架（stale=true，状态走后台探测的 SSE mcp:probe
    // 广播，REST 轮询拿不到 state），故改照 agent-mcp-tools.spec.ts 轮询工具枚举——
    // fixture 的 echo 出现在 kernel 工具清单里即证明 pi 已真连上该服务器
    await expect
      .poll(
        async () => {
          const { tools } = await api("GET", "/api/agents/tools");
          const names = (tools ?? []).map((t: any) => t.name);
          return (
            names.includes(`${TOOL_PREFIX}echo`) && names.includes(`${TOOL_PREFIX}ping`)
          );
        },
        { timeout: 120_000 },
      )
      .toBe(true);
  });

  test.afterAll(async () => {
    // 会话软删（归档）；MCP 服务器删除即清理临时 mcp.json 条目
    if (sessionId) {
      await api("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`).catch(() => {});
    }
    await api("DELETE", `/api/mcp/${encodeURIComponent(SERVER)}`).catch(() => {});
  });

  test("/ 菜单 → 连接器弹窗 → 勾选 fixture 服务器 → chip → 发送 → 消息原文含 @use-mcp(", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    // 1. 项目 + 假 provider（模型请求会失败，不影响消息落盘与断言）
    const project = await createProject("e2e-mcp-connector", "/tmp/e2e-mcp-connector");
    await saveProvider({
      id: "e2e-mcpconn-provider",
      name: "E2E McpConn",
      slug: "e2e-mcpconn",
      baseUrl: "http://localhost:9999/v1",
      apiKey: "sk-e2e",
      api: "openai-completions",
      models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
    });

    // 2. 打开主聊天（新建会话直接可用：命令不因 isNewSession 禁用）
    await setUiPrefs(page, "zh");
    await page.goto("/");
    await page.getByTestId("project-select").selectOption(project.id);
    await selectModel(page, { label: "E2E McpConn/model-a" });
    await selectThinking(page, "disabled");

    // 3. 预热 useMcpStore 缓存：开设置页 MCP tab 触发一次 GET /api/mcp——骨架先渲染卡片，
    //    后台探测逐台经 SSE mcp:probe 亮灯；等 fixture 卡片的连接徽章翻成 connected
    //    （弹窗与卡片消费同一份 store，徽章就绪即弹窗可列出该服务器）
    await page.getByTestId("settings-btn").click();
    await page.getByTestId("settings-nav-mcp").click();
    const stateBadge = page.getByTestId(`mcp-state-${SERVER}`);
    await expect(stateBadge).toBeVisible({ timeout: 30_000 });
    await expect(stateBadge).toHaveAttribute("data-state", "connected", {
      timeout: 30_000,
    });
    await page.getByTestId("settings-close").click();

    // 4. 输入 / → 菜单点「连接器」→ 弹窗列出 fixture 服务器
    const textbox = page.locator('[data-testid="composer-input"] [role="textbox"]');
    await textbox.fill("/");
    const menu = page.getByTestId("quick-invoke-menu");
    await expect(menu).toBeVisible({ timeout: 5000 });
    await menu.getByText("连接器", { exact: true }).click();
    const dialog = page.getByTestId("mcp-picker-dialog");
    await expect(dialog).toBeVisible({ timeout: 5000 });
    const item = dialog.getByTestId(`mcp-picker-item-${SERVER}`);
    await expect(item).toBeVisible({ timeout: 5000 });
    await page.screenshot({ path: "/tmp/mcp-connector-e2e-dialog.png" });

    // 5. 勾选 → 确认 → 输入框出现 @use-mcp chip（data-token 保留原文）
    await item.click();
    await dialog.getByTestId("mcp-picker-ok").click();
    const chip = page.locator('[data-testid="composer-input"] .chip-mcp');
    await expect(chip).toBeVisible({ timeout: 3000 });
    await expect(chip).toHaveAttribute("data-token", TOKEN);
    await page.screenshot({ path: "/tmp/mcp-connector-e2e-chip.png" });

    // 6. 发送 → 会话回显 chip；展开不吞 token（expandTokens 白名单外原样保留）
    await textbox.pressSequentially("连接器任务：请列出可用工具");
    await page.getByTestId("composer-send").click();
    const echoChip = page.locator('[data-testid="session-view"] .chip-mcp').first();
    await expect(echoChip).toBeVisible({ timeout: 8000 });
    await expect(echoChip).toHaveAttribute("data-token", TOKEN);
    await page.screenshot({ path: "/tmp/mcp-connector-e2e-sent.png" });

    // 7. REST 侧硬证据：会话标题（首条消息前 20 字）含 @use-mcp(，
    //    且落盘消息原文含完整 token（kernel 不改写消息）
    await expect
      .poll(
        async () => {
          const data = await api("GET", "/api/projects");
          const s = (data.sessions ?? []).find(
            (x: any) =>
              x.projectId === project.id &&
              String(x.title ?? "").includes("@use-mcp("),
          );
          if (!s) return false;
          sessionId = s.id;
          const msgs = await api("GET", `/api/sessions/${s.id}/messages`);
          return JSON.stringify(msgs.messages ?? []).includes(TOKEN);
        },
        { timeout: 30_000 },
      )
      .toBe(true);
  });
});
