// 迟到校准响应竞态 E2E（第四层）：修复「会话结束仍显示思考中」的回归验证
//
// 复现的竞态（历史 bug：hlk 会话卡「思考中」1806s 只能手点停止）：
//   1. 用户切走再切回运行中的会话 → SessionView 发起 /messages 校准（requestedAt=T1）
//   2. 响应在途时会话结束（agent_end 到达）→ 前端正确翻回 idle，finalizedAt=T2
//   3. 迟到的校准响应（快照生成于结束前：isActive=true、thinkingSince=旧值）被应用
//      → 已结束会话被重新置 thinking，且此后无任何事件可清 → 永久卡「思考中」
//
// 修复：calibrateStatus 丢弃 requestedAt 早于 finalizedAt 的响应。
// 本 spec 用 route 闸门 hold 住校准请求，在终态（abort 合成 agent_end）之后放行
// 过期快照，断言前端保持 idle——守卫生效即通过。
//
// 状态制造说明：kernel 侧 isActive 由 pi 进程 busy 状态决定，seed 的死会话恒为 false，
// 故用 route fulfill 合成 isActive=true 快照模拟「运行中」——它与真实过期快照
// （T1 时刻 kernel 确实在跑）形态完全一致；终态则走真实 kernel abort（等价用户点停止）。
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { saveProvider, setUiPrefs } from "./helpers";

const SID_A = "s-e2e-calib-race-a";
const SID_B = "s-e2e-calib-race-b";
const PROJ_ID = "e2e-proj-1";

/** seed 两个会话（A 被测、B 供切换），消息文件给 A 一条历史让校准响应形态真实 */
function seedSessions() {
  const projPath = join(E2E_WA_PI_DIR, "projects.json");
  const data = JSON.parse(readFileSync(projPath, "utf8"));
  for (const sid of [SID_A, SID_B]) {
    if (!data.sessions.some((s: any) => s.id === sid)) {
      data.sessions.push({
        id: sid,
        projectId: PROJ_ID,
        primaryAgent: "dev",
        title: sid === SID_A ? "E2E校准竞态A" : "E2E校准竞态B",
        createdAt: 1,
        lastActivity: 1,
        piSessionFile: join(E2E_WA_PI_DIR, "sessions", `${sid}.jsonl`),
      });
    }
  }
  writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
  mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
  const line = (id: string, parentId: string | null, role: string, text: string) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      message: { role, content: [{ type: "text", text }], timestamp: 1 },
    });
  writeFileSync(
    join(E2E_WA_PI_DIR, "sessions", `${SID_A}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id: "e2e-calib-race-uuid" }),
      line("m1", null, "user", "竞态E2E问题"),
      line("m2", "m1", "assistant", "竞态E2E回答"),
    ].join("\n"),
    "utf8",
  );
}

test("迟到校准响应不把已结束会话重新置思考中（防乱序守卫）", async ({ page }) => {
  test.setTimeout(90_000);
  seedSessions();
  await saveProvider({
    id: "e2e-calib-race-provider",
    name: "E2E CalibRace",
    slug: "e2e-calib-race",
    baseUrl: "http://localhost:9999/v1",
    apiKey: "sk-e2e",
    api: "openai-completions",
    models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
  });
  await setUiPrefs(page, "zh");

  // 会话 A 的 /messages 闸门：首放合成「运行中」快照，其后请求 hold 待测试放行
  let releaseA: ((body: unknown) => void) | null = null;
  let heldCount = 0;
  await page.route(`**/api/sessions/${SID_A}/messages`, async (route) => {
    heldCount++;
    if (heldCount === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          messages: [
            {
              message: {
                role: "user",
                content: [{ type: "text", text: "竞态E2E问题" }],
                timestamp: 1,
              },
              agentName: "dev",
              sessionId: SID_A,
            },
            {
              message: {
                role: "assistant",
                content: [{ type: "text", text: "竞态E2E回答" }],
                timestamp: 2,
              },
              agentName: "dev",
              sessionId: SID_A,
            },
          ],
          isActive: true,
          thinkingSince: Date.now(),
        }),
      });
      return;
    }
    // 后续校准请求：hold（此刻前端已记录 requestedAt——正是守卫比对的时钟）
    const body = await new Promise<unknown>((resolve) => {
      releaseA = resolve;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
  // 会话 B 的校准请求直通
  await page.route(`**/api/sessions/${SID_B}/messages`, (route) => route.continue());

  await page.goto("/");
  await page.getByTestId(`session-${SID_A}`).click();

  // #1 合成快照 → thinking：状态条与停止按钮可见
  const queuePanel = page.getByTestId("queue-panel");
  await expect(queuePanel).toBeVisible({ timeout: 15_000 });
  const stopBtn = page.getByTestId("btn-stop");
  await expect(stopBtn).toBeVisible();

  // 切到 B 再切回 A → 触发第二次校准（被闸门 hold，requestedAt 已在前端记录）
  await page.getByTestId(`session-${SID_B}`).click();
  await expect(page.getByTestId(`session-${SID_B}`)).toHaveClass(/active|selected/, { timeout: 10_000 }).catch(() => {
    // 选中态 class 名不定，切换成功的可靠信号是 B 的校准直通放行后页面渲染——直接继续
  });
  await page.getByTestId(`session-${SID_A}`).click();
  // 轮询等待 #2 被 hold（闸门拿到 resolver 即请求已发出）
  for (let i = 0; i < 50 && !releaseA; i++) await page.waitForTimeout(100);
  expect(releaseA).toBeTruthy();

  // 终态：kernel abort（等价用户点停止）→ 合成 agent_end → 前端翻 idle + finalizedAt
  await page.evaluate(async (sid) => {
    await fetch(`/api/agents/e2e-proj-1/${sid}/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentName: "dev" }),
    });
  }, SID_A);
  await expect(stopBtn).toBeHidden({ timeout: 15_000 });
  await expect(queuePanel).toBeHidden();

  // 放行过期快照（快照生成于结束前：isActive=true、thinkingSince 为 10 分钟前的旧值）
  releaseA!({
    messages: [],
    isActive: true,
    thinkingSince: Date.now() - 600_000,
  });

  // 守卫断言（修复点）：过期响应被丢弃，会话保持 idle——停止按钮不得重新出现
  await page.waitForTimeout(500);
  await expect(stopBtn).toBeHidden();
  await expect(queuePanel).toBeHidden();
});
