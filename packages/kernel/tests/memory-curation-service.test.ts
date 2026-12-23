// 内置记忆整理任务服务（MemoryCurationService）单测。
// 全注入 fake（fake model runner / fake transcript 读取 / 真实 ProjectStore 临时文件），
// 不碰真实模型与网络。造库方式同 memory-curation-store.test.ts：
// :memory: 库 + SCHEMA_SQL 全新建库。
//
// 钉住的行为契约（任务 8 简报）：
// - 默认开启（paused=false）+ 只读提示词暴露；
// - 暂停时 timer/startup 跳过不调模型；manual 仍可跑（受单飞锁）；恢复后补跑积压；
// - curationModel 设置 / 清空的解析顺序（configured > lastInteractive > 首个 provider 首模型）；
// - 连续 3 次运行失败自动暂停 + lastError；
// - 提取失败的会话由编排层写 status='failed' + error（下一轮退避跳过）；
// - interactive 标志组装：scheduler 来源不得作为画像重写来源；
// - 单飞：并发 runNow 第二次 skipped，模型调用不重入；
// - 成功运行：memory_runs 一条 ok、lastSuccessAt 更新、revision 产生。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";
import { MemoryCurationService } from "../src/memory/curation/service";
import { EXTRACTION_IDLE_MS } from "../src/memory/curation/constants";
import { EXTRACTION_PROMPT, CONSOLIDATION_PROMPT } from "../src/memory/curation/prompts";
import { ProjectStore } from "../src/project-store";
import type { CurationModelRequest } from "../src/memory/curation/model";

const HOUR = 60 * 60 * 1000;
/** 固定基准时刻（不取 Date.now()，避免与本机时钟耦合） */
const BASE_NOW = 1_800_000_000_000;
/** 失败退避（EXTRACT_RETRY_BACKOFF_MS=30min）的推进步长 */
const BACKOFF_STEP = 31 * 60 * 1000;

type TranscriptMeta = { content: string; source: "interactive" | "scheduler" | "im"; projectId: string };

const DEFAULT_EXTRACTION = JSON.stringify({
  raw_memory: "用户偏好 bun 测试，项目结论：整理管线可用",
  session_summary: "完成了会话工作，结果正常，无遗留",
  keywords: ["测试", "记忆", "整理"],
});
const DEFAULT_CONSOLIDATION = JSON.stringify({
  profile: null,
  project_summaries: [],
  knowledge_ops: [],
});

/** 可编程 fake runner：按 system 分派提取/合并响应队列；默认回合法 JSON */
function makeFakeRunner() {
  const calls: CurationModelRequest[] = [];
  let concurrent = 0;
  const state = {
    calls,
    extractionResponses: [] as Array<string | Error>,
    consolidationResponses: [] as Array<string | Error>,
    maxConcurrent: 0,
    async run(req: CurationModelRequest): Promise<{ text: string; tokensIn: number; tokensOut: number }> {
      calls.push(req);
      concurrent++;
      state.maxConcurrent = Math.max(state.maxConcurrent, concurrent);
      try {
        const isExtraction = req.system === EXTRACTION_PROMPT;
        const queue = isExtraction ? state.extractionResponses : state.consolidationResponses;
        const item: string | Error =
          queue.length > 0
            ? queue.shift()!
            : isExtraction
              ? DEFAULT_EXTRACTION
              : DEFAULT_CONSOLIDATION;
        if (item instanceof Error) throw item;
        return { text: item, tokensIn: 100, tokensOut: 50 };
      } finally {
        concurrent--;
      }
    },
  };
  return state;
}

/** 测试夹具：内存库 + 临时 projects.json + fake runner + 可推进时钟 */
async function makeHarness(opts?: {
  lastInteractive?: string | null;
  providers?: Array<{ id: string; name: string; baseUrl: string; apiKey: string; api: string; models: Array<{ id: string; contextWindow: number; maxTokens: number }> }>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "wa-pi-curation-svc-"));
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  const store = new CurationStore(db);
  const projectStore = new ProjectStore(join(dir, "projects.json"));
  const fake = makeFakeRunner();
  const transcripts = new Map<string, TranscriptMeta>();
  let now = BASE_NOW;
  const svc = new MemoryCurationService({
    db,
    projectStore,
    modelRunner: fake,
    loadProviders: async () =>
      (opts?.providers ?? [
        {
          id: "p1",
          name: "Prov",
          baseUrl: "https://x/v1",
          apiKey: "k",
          api: "openai-completions",
          models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
        },
      ]) as never[],
    getLastInteractiveModel: () => (opts?.lastInteractive !== undefined ? opts.lastInteractive : "li/last"),
    readSessionTranscript: async (sessionId: string) => transcripts.get(sessionId) ?? null,
    now: () => now,
    scanIntervalMs: HOUR,
    startupDelayMs: 1000,
  });
  return {
    dir,
    db,
    store,
    svc,
    fake,
    transcripts,
    projectStore,
    advance: (ms: number) => {
      now += ms;
    },
    nowRef: () => now,
  };
}

type FixtureSession = {
  id: string;
  projectId?: string;
  source?: "im" | "scheduler";
  deletedAt?: number;
  placeholder?: boolean;
  lastActivity?: number;
};

/** 写 projects.json 夹具 + 注册 transcript 元数据 */
function seedSessions(
  h: Awaited<ReturnType<typeof makeHarness>>,
  sessions: FixtureSession[],
  opts: { content?: string } = {},
): void {
  const idlePast = BASE_NOW - EXTRACTION_IDLE_MS - HOUR; // 默认已闲置 7h（> 6h 阈值）
  writeFileSync(
    join(h.dir, "projects.json"),
    JSON.stringify({
      projects: [{ id: "proj-1", name: "项目一", cwd: h.dir, createdAt: BASE_NOW }],
      sessions: sessions.map((s) => ({
        id: s.id,
        projectId: s.projectId ?? "proj-1",
        primaryAgent: "main",
        title: `会话 ${s.id}`,
        createdAt: BASE_NOW - 10 * HOUR,
        lastActivity: s.lastActivity ?? idlePast,
        piSessionFile: join(h.dir, `${s.id}.jsonl`),
        ...(s.source ? { source: s.source } : {}),
        ...(s.deletedAt ? { deletedAt: s.deletedAt } : {}),
        ...(s.placeholder ? { placeholder: true } : {}),
      })),
    }),
  );
  for (const s of sessions) {
    h.transcripts.set(s.id, {
      content: opts.content ?? `交互会话内容 ${s.id}`,
      source: s.source ?? "interactive",
      projectId: s.projectId ?? "proj-1",
    });
  }
}

// ---- 1. 默认开启 + 只读提示词 ----

test("默认开启：新库 paused=false，getStatus 暴露只读提示词与解析模型", async () => {
  const h = await makeHarness();
  const st = await h.svc.getStatus();
  expect(st.paused).toBe(false);
  expect(st.model).toBeNull();
  expect(st.prompts.version.length).toBeGreaterThan(0);
  expect(st.prompts.extraction.length).toBeGreaterThan(50);
  expect(st.prompts.consolidation.length).toBeGreaterThan(50);
  // curationModel 为空 → 解析回退 lastInteractiveModel
  expect(st.resolvedModel).toBe("li/last");
  expect(st.lastScanAt).toBeNull();
  expect(st.consecutiveFailures).toBe(0);
});

// ---- 2. 暂停跳过 / manual 可跑 / 恢复补跑 ----

test("暂停后 timer 返回 skipped 且不调用模型；manual 在暂停时仍可跑；恢复后 timer 补跑积压", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  await h.svc.setPaused(true);

  const skipped = await h.svc.runNow("timer");
  expect(skipped.status).toBe("skipped");
  expect(h.fake.calls.length).toBe(0);

  // manual 允许在暂停时手动跑（处理当时积压）
  const manual = await h.svc.runNow("manual");
  expect(manual.status).toBe("ok");
  expect(h.store.getSession("s1")!.status).toBe("extracted");

  // 暂停期间新积累的会话（恢复后的积压）
  seedSessions(h, [{ id: "s1" }, { id: "s2" }]);
  await h.svc.setPaused(false);
  h.advance(HOUR);
  const timer = await h.svc.runNow("timer");
  expect(timer.status).toBe("ok");
  // s1 同游标已提取不再重跑；s2 是暂停期间积压 → 恢复后补跑
  expect(h.store.getSession("s2")!.status).toBe("extracted");
  const extractCalls = h.fake.calls.filter((c) => c.system === EXTRACTION_PROMPT);
  expect(extractCalls.length).toBe(2); // manual 的 s1 + 恢复后 timer 的 s2
  expect(extractCalls[1]!.user).toContain("交互会话内容 s2");
});

// ---- 3. 模型配置 ----

test("setModel 生效；清空后按 lastInteractive > 首个 provider 首模型 > null 解析", async () => {
  const h = await makeHarness();
  await h.svc.setModel("p/m");
  let st = await h.svc.getStatus();
  expect(st.model).toBe("p/m");
  expect(st.resolvedModel).toBe("p/m");

  await h.svc.setModel(null);
  st = await h.svc.getStatus();
  expect(st.model).toBeNull();
  expect(st.resolvedModel).toBe("li/last");

  // 无最近交互模型 → 第一个 provider 的首个模型（resolveCurationModel 用 slug ?? name）
  const h2 = await makeHarness({ lastInteractive: null });
  expect((await h2.svc.getStatus()).resolvedModel).toBe("Prov/m1");

  // 无 provider 也无交互模型 → resolvedModel 为 null（run 时失败）
  const h3 = await makeHarness({ lastInteractive: null, providers: [] });
  expect((await h3.svc.getStatus()).resolvedModel).toBeNull();
});

// ---- 4. 连续失败自动暂停 + 提取失败写库 ----

test("连续 3 次运行失败：自动 paused=true、lastError 非空；提取失败的会话写 status=failed + error", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);

  h.fake.extractionResponses.push(new Error("boom-1"));
  const r1 = await h.svc.runNow("manual");
  expect(r1.status).toBe("failed");
  // 衔接裁定：编排层把 extractSession 的 {ok:false} 落成 failed 行（下一轮退避跳过）
  const rec1 = h.store.getSession("s1")!;
  expect(rec1.status).toBe("failed");
  expect(rec1.error).toContain("boom-1");
  expect(rec1.updatedAt).toBe(h.nowRef());

  h.advance(BACKOFF_STEP); // 越过会话级退避
  h.fake.extractionResponses.push(new Error("boom-2"));
  const r2 = await h.svc.runNow("manual");
  expect(r2.status).toBe("failed");

  h.advance(BACKOFF_STEP);
  h.fake.extractionResponses.push(new Error("boom-3"));
  const r3 = await h.svc.runNow("manual");
  expect(r3.status).toBe("failed");

  const st = await h.svc.getStatus();
  expect(st.paused).toBe(true);
  expect(st.consecutiveFailures).toBe(3);
  expect(st.lastError).toContain("boom-3");
  // 悬挂运行不应残留（失败行落到终态）
  const running = h.db.query("SELECT COUNT(*) AS n FROM memory_runs WHERE status = 'running'").get() as { n: number };
  expect(running.n).toBe(0);
});

// ---- 5. interactive 标志组装（衔接裁定 2）----

test("scheduler 会话产物引用为画像来源 → 守卫拒绝整次落库（interactive=false 组装）", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "sch-1", source: "scheduler" }]);
  // fake 合并输出试图用 scheduler 会话重写画像
  h.fake.consolidationResponses.push(
    JSON.stringify({ profile: { content: "被污染的画像", sources: ["sch-1"] }, project_summaries: [], knowledge_ops: [] }),
  );
  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("failed");
  // 画像未落库
  expect(h.store.getDoc("global:profile")).toBeNull();
});

test("interactive 会话产物可作为画像来源重写并落库", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  h.fake.consolidationResponses.push(
    JSON.stringify({ profile: { content: "用户画像正文", sources: ["s1"] }, project_summaries: [], knowledge_ops: [] }),
  );
  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("ok");
  expect(h.store.getDoc("global:profile")?.content).toBe("用户画像正文");
});

// ---- 6. 单飞 ----

test("并发两次 runNow：第二次 skipped，模型调用不重入（单飞）", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }, { id: "s2" }]);

  // 受控放行：首个模型调用挂起，验证入口单飞
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const orig = h.fake.run.bind(h.fake);
  let inFlight = 0;
  let peak = 0;
  h.fake.run = async (req) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await gate;
      return await orig(req);
    } finally {
      inFlight--;
    }
  };

  const p1 = h.svc.runNow("manual");
  await new Promise((r) => setTimeout(r, 20)); // 让 p1 进入第一次模型调用
  const p2 = await h.svc.runNow("manual");
  expect(p2.status).toBe("skipped");
  release();
  const r1 = await p1;
  expect(r1.status).toBe("ok");
  expect(peak).toBe(1);
});

// ---- 7. 成功运行记录 ----

test("成功运行：memory_runs 一条 ok、lastSuccessAt/nextScanAt 更新、revision 产生", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  const before = await h.svc.getStatus();
  expect(before.lastSuccessAt).toBeNull();

  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("ok");
  expect(r.revisionId).toBeTruthy();
  expect(r.model).toBeTruthy();
  expect(r.promptVersion).toBeTruthy();
  expect(r.tokensIn).toBeGreaterThan(0);

  const run = h.db.query("SELECT * FROM memory_runs WHERE id = ?").get(r.id) as any;
  expect(run.status).toBe("ok");
  expect(run.model).toBeTruthy();
  expect(run.prompt_version).toBeTruthy();
  expect(run.sessions_processed).toBe(1);
  expect(run.tokens_in).toBeGreaterThan(0);
  expect(run.revision_id).toBe(r.revisionId);

  const st = await h.svc.getStatus();
  expect(st.lastSuccessAt).toBe(h.nowRef());
  expect(st.consecutiveFailures).toBe(0);
  expect(st.lastError).toBeNull();
  expect(st.lastScanAt).toBe(h.nowRef());
  expect(st.nextScanAt).toBe(h.nowRef() + HOUR);

  const rev = h.db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number };
  expect(rev.n).toBeGreaterThanOrEqual(1);
  expect(h.store.getSession("s1")!.status).toBe("extracted");
});

// ---- 8. IM/删除/占位会话不进候选 ----

test("IM、已删除、占位会话不进入提取候选", async () => {
  const h = await makeHarness();
  seedSessions(h, [
    { id: "s-im", source: "im" },
    { id: "s-del", deletedAt: BASE_NOW - 1000 },
    { id: "s-ph", placeholder: true },
    { id: "s-fresh", lastActivity: BASE_NOW - 1000 }, // 闲置不足 6h
    { id: "s-ok" },
  ]);
  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("ok");
  expect(r.sessionsProcessed).toBe(1);
  const extractReq = h.fake.calls.filter((c) => c.system === EXTRACTION_PROMPT);
  expect(extractReq.length).toBe(1);
  expect(extractReq[0]!.user).toContain("s-ok");
});

// ---- 8b. 软删会话删除传播（规格 4.4.3）----

test("软删会话进入合并删除清单：提示词呈现，模型引用时守卫拒绝", async () => {
  const h = await makeHarness();
  seedSessions(h, [
    { id: "s-del", deletedAt: BASE_NOW - 1000 },
    { id: "s-ok" },
  ]);
  // 模型把已删会话当画像来源引用 → 守卫必须拒绝，运行失败不落库
  h.fake.consolidationResponses.push(
    JSON.stringify({
      profile: { content: "引用已删会话的画像", sources: ["s-del"] },
      project_summaries: [],
      knowledge_ops: [],
    }),
  );
  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("failed");
  expect(r.error).toContain("s-del");

  // 删除清单确实进入合并提示词（模型被明确要求不得再引用已删会话）
  const consReq = h.fake.calls.filter((c) => c.system === CONSOLIDATION_PROMPT);
  expect(consReq.length).toBe(1);
  expect(consReq[0]!.user).toContain("本轮已被删除的会话 id");
  expect(consReq[0]!.user).toContain('"s-del"');

  // 守卫拒绝后不落库：无修订产生
  const rev = h.db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number };
  expect(rev.n).toBe(0);
});

// ---- 9. start/stop 幂等 ----

test("start/stop 可重复调用且 stop 后清理定时器", async () => {
  const h = await makeHarness();
  h.svc.start();
  h.svc.start(); // 二次调用不重复注册
  h.svc.stop();
  h.svc.stop(); // 二次安全
});

// ---- 10. getStatus resolvedModel 短 TTL 缓存（任务 9：轮询不重算）----

test("getStatus resolvedModel 短 TTL 缓存：TTL 内轮询不重算；setModel 清缓存；configured 非空跳过解析", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-pi-curation-svc-cache-"));
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  let providerLoads = 0;
  let now = BASE_NOW;
  const svc = new MemoryCurationService({
    db,
    projectStore: new ProjectStore(join(dir, "projects.json")),
    modelRunner: makeFakeRunner(),
    loadProviders: async () => {
      providerLoads++;
      return [
        {
          id: "p1",
          name: "Prov",
          baseUrl: "https://x/v1",
          apiKey: "k",
          api: "openai-completions",
          models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
        },
      ] as never[];
    },
    getLastInteractiveModel: () => "li/last",
    readSessionTranscript: async () => null,
    now: () => now,
  });
  // TTL 内连续轮询：只解析一次
  await svc.getStatus();
  await svc.getStatus();
  await svc.getStatus();
  expect(providerLoads).toBe(1);
  // 推过 TTL（默认 30s）后重新解析
  now += 31 * 1000;
  const st = await svc.getStatus();
  expect(providerLoads).toBe(2);
  expect(st.resolvedModel).toBe("li/last");
  // 配置了模型 → 不再走解析链（loadProviders 不被调用），resolvedModel 即配置值
  await svc.setModel("p1/m1");
  const st2 = await svc.getStatus();
  expect(providerLoads).toBe(2);
  expect(st2.resolvedModel).toBe("p1/m1");
  expect(st2.model).toBe("p1/m1");
  // 清空模型 → setModel 清缓存：即便 TTL 内也重新解析
  await svc.setModel(null);
  await svc.getStatus();
  expect(providerLoads).toBe(3);
  rmSync(dir, { recursive: true, force: true });
});

test("模型调用失败但带用量：failed 会话与运行记录仍统计已消耗 token", async () => {
  const h = await makeHarness();
  try {
    const { CurationModelCallError } = await import("../src/memory/curation/model");
    seedSessions(h, [{ id: "s-err" }]);
    h.fake.extractionResponses.push(new CurationModelCallError("整理模型返回空输出（模型只返回了思考内容）", 321, 45));
    const run = await h.svc.runNow("manual");
    expect(run.status).toBe("failed");
    expect(run.tokensIn).toBe(321);
    expect(run.tokensOut).toBe(45);
    const row = h.db.query("SELECT tokens_in, tokens_out FROM memory_runs WHERE id=?").get(run.id) as any;
    expect(row.tokens_in).toBe(321);
    expect(row.tokens_out).toBe(45);
  } finally {
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});
