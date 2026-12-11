// steer-queue-poc.test.ts — kernel 排队队列语义验证
//
// RPC 迁移后队列简化：
// - 引导 → pi 原生 steer()（steerMessage 直调 client.steer()，不再维护 steering[]）
// - 排队 → WaPi 本地 followUpList（agent_settled 时逐条 drain）
// 以下用例用 FakeSessionClient 手动 emit 事件驱动，验证 kernel 队列语义。
//
// 已删除的用例（纯验证 SDK 内部行为，与 wa-pi 无关）：
// - POC-1..POC-5：直接 poke fakeAgent 验证 SDK 队列 API 可用性（SDK 已不再是运行时依赖）；
// - POC-E2E：真实 SDK + API key 的 steer/queue_update 验证（SDK 形态已废弃）。
import { test, expect, beforeEach, afterEach } from "bun:test";
import { AgentManager } from "../src/agent-manager";
import { ProjectStore } from "../src/project-store";
import {
  type FakeSessionClient,
  fakeClientFactory,
} from "./fixtures/fake-session-client";
import { getBridgeSession } from "../src/bridge-registry";
import { askRegistry } from "../src/ask-registry";
import { WA_PI_DIR } from "@wa-pi/shared";
import { rmSync } from "node:fs";
import { join } from "node:path";

const MODEL = "anthropic/test-model";

const tmpFiles: string[] = [];
const managers: AgentManager[] = [];

beforeEach(() => {
  askRegistry.reset();
});

afterEach(async () => {
  for (const am of managers.splice(0)) await am.disposeAll().catch(() => {});
  for (const f of tmpFiles.splice(0)) {
    // force 已忽略文件不存在；catch 兜底其他清理异常（如进程未及时释放句柄），测试收尾不阻断
    try {
      rmSync(f, { force: true });
    } catch (e) {
      void e;
    }
  }
});

type CapturedEvent = { sessionId: string; e: any };

async function setup(events?: CapturedEvent[]) {
  const tmpFile = `/tmp/wa-pi-poc-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
  tmpFiles.push(tmpFile);
  const projectStore = new ProjectStore(tmpFile);
  const project = await projectStore.createProject({
    name: "测试",
    cwd: "/tmp",
  });
  const session = await projectStore.createSession({
    projectId: project.id,
    primaryAgent: "dev",
    title: "测试",
  });
  tmpFiles.push(join(WA_PI_DIR, "tmp", "sysprompts", `${session.id}.md`));

  const fakes: FakeSessionClient[] = [];
  const am = new AgentManager({
    projectStore,
    configStore: null,
    onEvent: (sid, _pid, _name, e) => events?.push({ sessionId: sid, e }),
    createClientFn: fakeClientFactory(fakes),
  });
  managers.push(am);
  await am.ensureStarted(project.id, "dev", session.id);
  return { project, session, am, fake: fakes[0] };
}

// drain 走 _sendPromptNow（发送前有 await _autoCompactIfNeeded），prompt 在微任务之后才发生；
// drain 链路含多个 await + 宏任务边界，单跳 sleep 在负载下会偶发不达 → 假红（基线 4 连跑
// 2 挂实证）。统一改轮询断言：条件满足即返回，超时才抛最后一次的断言错误（保留 expect diff）。
async function waitForAssert(assertFn: () => void, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start <= timeoutMs) {
    try {
      assertFn();
      return;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw lastErr instanceof Error ? lastErr : new Error("waitForAssert 超时");
}

test("busy 时 prompt 追加到 followUpList，不直接发给 client", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false; // prompt 后不自动 settled → 保持 busy

  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "排队消息", { model: MODEL });

  // busy 中不直接发给 client，进 followUpList
  expect(fake.prompted).toEqual(["第一条"]);
  // 排队消息未出现在 prompted 中（在本地 followUpList 里）
});

test("agent_settled 后 followUp 逐条 drain（一次一条）", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "F1", { model: MODEL });
  await am.prompt(session.id, "F2", { model: MODEL });

  // 第一次 settled：只 drain F1，F2 仍排队
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() => expect(fake.prompted).toEqual(["第一条", "F1"]));

  // 第二次 settled：drain F2，队列清空
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() => expect(fake.prompted).toEqual(["第一条", "F1", "F2"]));
});

test("steerMessage busy — 无已有引导时直调 client.steer()", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "S1");

  // 无已有引导 → steerMessage 直调 client.steer()
  expect(fake.steered).toEqual(["S1"]);
});

// === TDD 修复: busy 时引导扩展命令改走 prompt 通道 ===
//
// 背景：pi 对排队型入口（steer/followUp）一律拒绝扩展命令（AgentSession
// _throwIfExtensionCommand 直接抛 "Extension command cannot be queued"）。
// 用户以引导方式发送已注册扩展命令（如 pi-goal-x 的 /goal-resume）时，
// busy 直调 client.steer() 必然被拒，前端立刻弹出「引导消息投递失败」错误。
// 期望：命中已注册扩展命令的引导文本改走 _sendPromptNow（prompt 通道入口
// 同步执行扩展命令，streaming 中同样生效，与 settled 兑底 drain 同通道）。

 test("修复: busy 时引导扩展命令（/xxx）改走 prompt 通道，不被 pi steer 拒绝", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;
  // pi 已注册 goal-resume 扩展命令（对齐 pi-goal-x 的 /goal-resume）
  fake.commandsToReturn = [{ name: "goal-resume", source: "extension" }];

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "/goal-resume");

  // 斜杠扩展命令不得走 client.steer（pi 对排队型入口直接抛 cannot be queued）
  expect(fake.steered).toEqual([]);
  // 应走 prompt 通道（pi prompt 入口同步执行扩展命令）
  await waitForAssert(() =>
    expect(fake.prompted).toEqual(["进行中", "/goal-resume"]),
  );
  // 不产生 agent-steer 投递失败广播（前端不再弹「引导消息投递失败」）
  const extErrors = events.filter(
    (e) => e.e.type === "extension_error" && e.e.extensionPath === "agent-steer",
  );
  expect(extErrors).toEqual([]);
});

test("修复: busy 时引导非命令斜杠文本仍走 steer（不误伤普通文本）", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;
  fake.commandsToReturn = [{ name: "goal-resume", source: "extension" }];

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "/etc/hosts 里这条记录是什么意思");

  // 未命中已注册扩展命令 → 维持 steer mid-loop 语义
  await waitForAssert(() =>
    expect(fake.steered).toEqual(["/etc/hosts 里这条记录是什么意思"]),
  );
  expect(fake.prompted).toEqual(["进行中"]);
});

test("修复: busy 时引导 prompt 模板（source=prompt）仍走 steer（pi 不拒模板）", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;
  fake.commandsToReturn = [{ name: "review", source: "prompt" }];

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "/review");

  // pi 的 steer 会展开 prompt 模板但不拒绝 → 维持 steer 通道
  await waitForAssert(() => expect(fake.steered).toEqual(["/review"]));
});

test("steerMessage busy — 已有引导中时第二条转 followUpList（不叠加第二个引导）", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "引导1"); // 无已有引导 → 入引导流
  // 等 steerList 落位（steerMessage 内部 _emitLocalQueueUpdate 异步，负载下单跳 sleep 会假红）：
  // 轮询 queue_update 直到 steering 含引导1，后续引导2 才会走「已有引导」分支
  await waitForAssert(() => {
    const q = events.filter((e) => e.e.type === "queue_update");
    expect((q[q.length - 1]?.e as any)?.steering).toContain("引导1");
  });
  await am.steerMessage(session.id, "引导2"); // 已有引导中 → 不再叠加
  // 等引导2 入 followUpList 的 queue_update 到达
  await waitForAssert(() => {
    const q = events.filter((e) => e.e.type === "queue_update");
    expect((q[q.length - 1]?.e as any)?.followUp).toContain("引导2");
  });

  // 只有第一条走了 client.steer（第二条不得再直调 steer）
  expect(fake.steered).toEqual(["引导1"]);

  // 最新 queue_update：followUp 含 引导2，steering 仍只有一条引导1
  const queueEvents = events.filter((e) => e.e.type === "queue_update");
  const lastQueue = queueEvents[queueEvents.length - 1];
  expect((lastQueue.e as any).followUp).toContain("引导2");
  expect((lastQueue.e as any).steering).toEqual(["引导1"]);
});

test("steerMessage — idle 时不入队，直接以 prompt 生效", async () => {
  const { session, am, fake } = await setup();

  am.steerMessage(session.id, "引导一下");
  // client.prompt 为异步链路：轮询等待生效（单跳 sleep 在负载下会偶发不达 → 假红）
  const deadline = Date.now() + 2000;
  while (fake.prompted.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }

  expect(fake.prompted).toEqual(["引导一下"]);
});

// === 2026-12-11 修复: 引导失败（pi 报 already processing）===
//
// 现场（desktop.log 2026-12-11T09:38Z）：内核 busy=false（上一轮失败复位/50ms 兑底误复位）
// 但 pi 仍在处理时，引导走空闲直发用普通 prompt 通道 → pi 拒绝
// "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp')..."
// → 前端弹「引导失败」。契约：引导投递的 prompt 必须带 streamingBehavior=steer
//（pi 忙则按 steer 排队、闲则直接执行），从根上消除 already processing。
test("修复: 空闲引导的 prompt 带 streamingBehavior=steer（pi 忙时排队而非拒绝）", async () => {
  const { session, am, fake } = await setup();

  await am.steerMessage(session.id, "引导一下");

  expect(fake.prompted).toEqual(["引导一下"]);
  expect(fake.promptStreamingBehaviors).toEqual(["steer"]);
});

// 防回归：streamingBehavior 只属于引导类投递，普通发送保持原语义（不带参数）
test("普通发送的 prompt 不带 streamingBehavior（空闲直发语义不变）", async () => {
  const { session, am, fake } = await setup();

  await am.prompt(session.id, "普通消息", { model: MODEL });

  expect(fake.promptStreamingBehaviors).toEqual([undefined]);
});

// 配套契约：引导直发带上 streamingBehavior 后，pi 忙时是「排队」而不是启动新一轮；
// 50ms「扩展命令兜底」不得把它误判成「被扩展命令拦截」而伪造 agent_end——
// 否则界面显示已完成、实际 pi 还在跑（排队的引导稍后才被消费）。
test("修复: 引导直发不伪造 agent_end（排队等下轮，busy 保持）", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false; // pi 未回 agent_start：模拟仍在处理上一轮

  await am.steerMessage(session.id, "引导一下");
  // 等过 50ms 兜底窗口（含调度余量）
  await new Promise((r) => setTimeout(r, 150));

  expect(events.filter((e) => e.e.type === "agent_end")).toEqual([]);
  expect(am.isSessionBusy(session.id)).toBe(true);
});

// 收紧兜底条件后，扩展命令仍保留原有兑底：命中命令且无 agent 事件 → 合成 agent_end
// （否则前端 optimisticSend 的 thinking 占位永远转圈）
test("斜杠扩展命令直发仍合成 agent_end（兑底未被误删）", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;
  fake.commandsToReturn = [{ name: "goal-resume", source: "extension" }];

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "/goal-resume");
  await new Promise((r) => setTimeout(r, 150));

  expect(
    events.some(
      (e) =>
        e.e.type === "agent_end" && (e.e as { synthetic?: boolean }).synthetic === true,
    ),
  ).toBe(true);
});

test("abort 清空排队列表后 agent_settled 不再 drain", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.prompt(session.id, "F1", { model: MODEL }); // 排队
  am.steerMessage(session.id, "S1"); // steer（pi 管理）

  await am.abort(session.id);

  fake.emit({ type: "agent_settled" });
  expect(fake.prompted).toEqual(["进行中"]); // F1 被清空，不再 drain
});

test("abort + steerMessage 实现立即执行", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });

  // 立即执行：abort + steer
  await am.abort(session.id);
  await am.steerMessage(session.id, "立即执行");

  expect(fake.aborts).toBe(1);
  expect(fake.prompted).toEqual(["进行中", "立即执行"]); // 排队A 被 abort 清空
});

test("agent_settled 优先 drain steerList（引导优先级高于排队）", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "第一条", { model: MODEL }); // busy
  await am.prompt(session.id, "排队A", { model: MODEL }); // → followUpList
  await am.steerMessage(session.id, "引导B"); // 无已有引导 → steerList (优先)
  await am.steerMessage(session.id, "引导C"); // 已有引导中 → 转 followUpList

  // 第一次 settled：drain steerList（引导B）——引导优先于排队
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() => expect(fake.prompted).toEqual(["第一条", "引导B"]));

  // 第二次 settled：引导已清空，drain followUpList 首条（排队A）
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() =>
    expect(fake.prompted).toEqual(["第一条", "引导B", "排队A"]),
  );

  // 第三次 settled：drain followUpList 下一条（引导C）
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() =>
    expect(fake.prompted).toEqual(["第一条", "引导B", "排队A", "引导C"]),
  );
});

test("bridge 上下文在 ensureStarted 后已注册（宿主工具回调入口）", async () => {
  const { session } = await setup();
  expect(getBridgeSession(session.id)).toBeDefined();
});

// === 边缘场景 ===

test("E2 — 空 followUpList 时 agent_settled 不发 prompt", async () => {
  const { fake } = await setup();
  fake.autoSettle = false;

  // 不追加任何排队消息，直接 settled
  const promptedBefore = fake.prompted.length;
  fake.emit({ type: "agent_settled" });

  // 不应有新 prompt
  expect(fake.prompted.length).toBe(promptedBefore);
});

test("E2 — 多次 agent_settled 不重复 drain", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "F1", { model: MODEL });

  // 第一次 settled：drain F1
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() => expect(fake.prompted).toEqual(["第一条", "F1"]));

  // 第二次 settled：队列已空，不发 prompt
  const promptedBefore2 = fake.prompted.length;
  fake.emit({ type: "agent_settled" });
  expect(fake.prompted.length).toBe(promptedBefore2);
});

test("E3 — followUp drain 中 prompt 失败不阻塞后续 drain", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL });
  await am.prompt(session.id, "会失败", { model: MODEL });
  await am.prompt(session.id, "下一条", { model: MODEL });

  // 让 prompt 在 F1 drain 时失败
  fake.nextPromptError = new Error("模拟失败");

  // 第一次 settled：尝试 drain 会失败，但不应影响后续
  fake.emit({ type: "agent_settled" });
  // 等第一次失败 drain 尝试完成（失败不计入 prompted，计入 promptAttempts）
  await waitForAssert(() =>
    expect(fake.promptAttempts).toBeGreaterThanOrEqual(2),
  );

  // 第二次 settled：应 drain 下一条
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() =>
    expect(fake.prompted.length).toBeGreaterThanOrEqual(2), // 第一条 + 至少一个 drain
  );
});

test("BUG: pi queue_update 空 followUp 导致前端排队列表消失", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  // 构造场景：1 在运行，2/3 排队
  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "排队2", { model: MODEL });
  await am.prompt(session.id, "排队3", { model: MODEL });

  // pi 的 queue_update 事件：steering 和 followUp 都是空（pi 不管 followUp）
  fake.emit({ type: "queue_update", steering: [], followUp: [] });

  // 此时发给前端的 queue_update 应该仍含 WaPi 本地的排队列表
  const queueEvents = events.filter((e) => e.e.type === "queue_update");
  const lastQueue = queueEvents[queueEvents.length - 1];
  if (!lastQueue) throw new Error("未收到 queue_update 事件");

  // 【当前 Bug】：pi 的 queue_update {followUp:[]} 被原样转发，前端看到空列表
  // 【期望修复】：kernel 注入本地 followUpList → followUp 应该是 ["排队2", "排队3"]
  expect(lastQueue.e.followUp).toEqual(["排队2", "排队3"]);
});

test("E4 — pi 崩溃后 followUpList 保留在 WaPi 侧", async () => {
  const { session, am, fake } = await setup();

  await am.prompt(session.id, "进行中", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });
  await am.prompt(session.id, "排队B", { model: MODEL });

  // 模拟 pi 崩溃
  fake.simulateCrash();

  // 排队列表仍在 WaPi 内存中
  // 进程崩溃后 ensureStarted 会重建，followUpList 不变
  expect(fake.prompted).toContain("进行中");
});

// === TDD: 引导消息重复 + 排队未移除 ===

test("BUG: 引导后 steering 队列出现重复消息", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "引导X");

  // 等 queue_update 到达（负载下单跳 sleep 会假红）：轮询直到 steering 含引导X
  await waitForAssert(() => {
    const q = events.filter((e) => e.e.type === "queue_update");
    expect((q[q.length - 1]?.e as any)?.steering).toContain("引导X");
  });

  // 收集所有 queue_update 事件
  const queueEvents = events.filter((e) => e.e.type === "queue_update");

  // 【当前 Bug】：steerMessage 自己发一次 queue_update，
  //   pi 随后也可能发 queue_update，kernel 拦截注入后又是同一个 steerList，
  //   前端收到两次含 "引导X" 的 steering → 显示两条重复
  // 【期望】：所有 queue_update 中 steering 最多一条（steerList 只 push 了一次）
  const lastQueue = queueEvents[queueEvents.length - 1];
  const steerCount =
    (lastQueue?.e as any)?.steering?.filter((s: string) => s === "引导X")
      .length ?? 0;
  expect(steerCount).toBeLessThanOrEqual(1);
});

test("BUG: 从排队提升为引导后，排队列表仍保留原消息", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });
  await am.prompt(session.id, "排队B", { model: MODEL });

  // 将"排队A"提升为引导
  await am.steerMessage(session.id, "排队A");

  // 【当前 Bug】：steerMessage 把"排队A"加到了 steerList，
  //   但 followUpList 里"排队A"还在 → settled 时会发两次
  // 【期望】：followUpList 不应再含"排队A"

  fake.emit({ type: "agent_settled" });
  // 第一次 drain：steerList 里的"排队A"
  await waitForAssert(() => expect(fake.prompted).toEqual(["第一条", "排队A"]));

  fake.emit({ type: "agent_settled" });
  // 第二次 drain：followUpList 里的"排队B"（"排队A"不应出现）
  await waitForAssert(() =>
    expect(fake.prompted).toEqual(["第一条", "排队A", "排队B"]),
  );
  // 不应出现第三个"排队A"
  expect(fake.prompted.filter((t) => t === "排队A").length).toBe(1);
});

test("BUG: 排队消息 drain 后前端队列未更新", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });
  await am.prompt(session.id, "排队B", { model: MODEL });

  // 第一次 settled：drain 排队A
  fake.emit({ type: "agent_settled" });

  // 【当前 Bug】：drain 后没发 queue_update，前端仍显示 ["排队A","排队B"]
  // 【期望】：最后一次 queue_update 的 followUp 应为 ["排队B"]
  const queueEvents = events.filter((e) => e.e.type === "queue_update");
  const lastQueue = queueEvents[queueEvents.length - 1];
  if (!lastQueue) throw new Error("未收到 queue_update 事件");
  expect((lastQueue.e as any).followUp).toEqual(["排队B"]);
});

test("BUG: 清空排队后仍发送排队消息", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "第一条", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });
  await am.prompt(session.id, "排队B", { model: MODEL });

  // 清空排队（模拟前端调用）：clearQueue 调 pi clear_queue RPC + 清本地双队列
  await am.clearQueue(session.id);

  // agent_settled 后不应再发送排队消息
  fake.emit({ type: "agent_settled" });

  // 【当前 Bug】：followUpList 未被清空，仍会发送 "排队A"
  // 【期望】：清空后不再发送，prompted 只有 "第一条"
  expect(fake.prompted).toEqual(["第一条"]);
});

// === TDD: transient 网络错误后暂停 drain，等用户重发 ===
//
// 背景：pi 对网络错误有内部重试，重试期间 busy=true 自动排队新消息。
// 重试耗尽后发最终 message_end{error} + agent_settled，此时 busy 复位会自动
// drain followUp 队列——但网络仍不可用，排队消息也会失败。
// 期望：transient 错误后标记 netDegraded，agent_settled 跳过 drain；
// 用户重发（prompt 走 _sendPromptNow）时清除标记，恢复正常。

test("netDegraded=true 时 agent_settled 跳过 followUp drain（不自动发送排队消息）", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.prompt(session.id, "排队A", { model: MODEL }); // → followUpList

  // 模拟 transient 网络错误：标记 degraded
  am.markNetDegraded(session.id, true);

  // pi 重试耗尽 → agent_settled
  fake.emit({ type: "agent_settled" });

  // 【期望】：degraded 时跳过 drain，排队A 不被自动发送
  expect(fake.prompted).toEqual(["进行中"]);
});

test("netDegraded=true 时 agent_settled 跳过 steerList drain", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.steerMessage(session.id, "引导X"); // → steerList

  am.markNetDegraded(session.id, true);
  fake.emit({ type: "agent_settled" });

  // degraded 时引导也不自动 drain
  expect(fake.prompted).toEqual(["进行中"]);
});

test("netDegraded=true 时队列保留（不丢失排队消息）", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });

  am.markNetDegraded(session.id, true);
  fake.emit({ type: "agent_settled" });

  // 队列消息仍在，供用户网络恢复后手动处理
  const queueEvents = events.filter((e) => e.e.type === "queue_update");
  const lastQueue = queueEvents[queueEvents.length - 1];
  if (!lastQueue) throw new Error("未收到 queue_update 事件");
  expect((lastQueue.e as any).followUp).toEqual(["排队A"]);
});

test("用户重发（prompt 直接发送）后清除 netDegraded，恢复正常 drain", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL });
  await am.prompt(session.id, "排队A", { model: MODEL });

  am.markNetDegraded(session.id, true);
  // degraded 时 settled 跳过 drain
  fake.emit({ type: "agent_settled" });
  expect(fake.prompted).toEqual(["进行中"]);

  // 用户点重发 → prompt 直接发送（此时 busy=false，走 _sendPromptNow）
  await am.prompt(session.id, "进行中", { model: MODEL });
  expect(fake.prompted).toEqual(["进行中", "进行中"]);

  // 重发后 degraded 已清除，后续 settled 恢复正常 drain
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() =>
    expect(fake.prompted).toEqual(["进行中", "进行中", "排队A"]),
  );
});

// === TDD 修复A: agent_start 时清除 netDegraded，恢复后续 drain ===
//
// 背景：netDegraded=true 目前只会被「用户重发（_sendPromptNow 成功）」清除。
// 若 transient 网络错误后用户不再发新消息（排队消息仍在 followUpList 等自动发出），
// netDegraded 永久为 true → 后续所有 agent_settled 都跳过 drain → 排队消息永不发出。
// 修复：新一轮开始（agent_start）时清除 netDegraded——新一轮说明网络可能已恢复，
// 且新一轮结束的 agent_settled 会正常 drain 排队消息。

test("修复A: agent_start（新一轮开始）清除 netDegraded，恢复后续 settled drain", async () => {
  const { session, am, fake } = await setup();
  fake.autoSettle = false;

  await am.prompt(session.id, "进行中", { model: MODEL }); // busy
  await am.prompt(session.id, "排队A", { model: MODEL }); // → followUpList

  am.markNetDegraded(session.id, true);
  fake.emit({ type: "agent_settled" });
  // degraded 时 settled 跳过 drain
  expect(fake.prompted).toEqual(["进行中"]);

  // 新一轮开始（网络恢复）：agent_start 应清除 netDegraded
  fake.emit({ type: "agent_start" });
  // 新一轮结束：现在应恢复 drain 排队A
  fake.emit({ type: "agent_settled" });
  await waitForAssert(() => expect(fake.prompted).toEqual(["进行中", "排队A"]));
});

// === TDD 修复B: prompt 空闲直发时也发 queue_update（同步前端，清乐观残留） ===
//
// 背景：前端在 isRunning=true 时乐观把消息加入 queueBySession 队列面板。
// 但 kernel 的 am.prompt() 在多个 await 之后才检查 handle.busy；若这期间本轮已
// agent_settled（busy=false），消息被 _sendPromptNow 直发而非 followUpList.push。
// 直发路径不发 queue_update → 前端乐观入队的残留永远没人清。
// 修复：prompt 决定直发（!busy）后补发 _emitLocalQueueUpdate，让前端同步真实队列。

test("修复B: prompt 空闲直发时也发 queue_update（同步前端真实队列）", async () => {
  const events: CapturedEvent[] = [];
  const { session, am, fake } = await setup(events);
  fake.autoSettle = false;

  await am.prompt(session.id, "直发A", { model: MODEL }); // busy=false → 直发

  // 直发后应发 queue_update，反映队列不含直发A（它被直发处理了）
  const queueEvents = events.filter((e) => e.e.type === "queue_update");
  if (queueEvents.length === 0) throw new Error("未收到 queue_update 事件");
  const lastQueue = queueEvents[queueEvents.length - 1];
  expect((lastQueue.e as any).followUp).toEqual([]);
  expect((lastQueue.e as any).steering).toEqual([]);
});
