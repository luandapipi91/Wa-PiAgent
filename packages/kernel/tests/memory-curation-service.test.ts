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

test("默认开启：新库 paused=false，getStatus 暴露只读提示词；存量空模型固化为首个 provider 首模型（不再跟随最近交互模型）", async () => {
  const h = await makeHarness();
  const st = await h.svc.getStatus();
  expect(st.paused).toBe(false);
  expect(st.prompts.version.length).toBeGreaterThan(0);
  expect(st.prompts.extraction.length).toBeGreaterThan(50);
  expect(st.prompts.consolidation.length).toBeGreaterThan(50);
  // 「跟随默认」已移除：curationModel 为空 → 固化为第一个 provider 的首个模型并落库
  expect(st.model).toBe("Prov/m1");
  expect(st.resolvedModel).toBe("Prov/m1");
  expect(h.store.getTaskState().curationModel).toBe("Prov/m1");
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

test("setModel：指定模型生效；传 null / 空串拒绝（memory.curation.modelRequired）且原配置不变；无 provider 时 model 为 null", async () => {
  const h = await makeHarness();
  await h.svc.setModel("p/m");
  const st = await h.svc.getStatus();
  expect(st.model).toBe("p/m");
  expect(st.resolvedModel).toBe("p/m");

  // 模型必选：清空回「跟随默认」不再允许
  await expect(h.svc.setModel(null)).rejects.toThrow("memory.curation.modelRequired");
  await expect(h.svc.setModel("")).rejects.toThrow("memory.curation.modelRequired");
  expect(h.store.getTaskState().curationModel).toBe("p/m");

  // 无任何 provider/模型 → 无法固化，model / resolvedModel 为 null（run 时失败）
  const h3 = await makeHarness({ providers: [] });
  const st3 = await h3.svc.getStatus();
  expect(st3.model).toBeNull();
  expect(st3.resolvedModel).toBeNull();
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

// ---- 10. getStatus 模型固化 / 解析缓存（任务 9：轮询不重算）----

function makeCacheHarness(loadProviders: () => Promise<unknown[]>, nowRef: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "wa-pi-curation-svc-cache-"));
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  const svc = new MemoryCurationService({
    db,
    projectStore: new ProjectStore(join(dir, "projects.json")),
    modelRunner: makeFakeRunner(),
    loadProviders: loadProviders as never,
    readSessionTranscript: async () => null,
    now: nowRef,
  });
  return { dir, svc };
}

test("getStatus：存量空模型首次读取即固化并落库，之后不再读 providers；无 provider 时解析结果按 TTL 缓存", async () => {
  let now = BASE_NOW;
  const PROVIDER = {
    id: "p1",
    name: "Prov",
    baseUrl: "https://x/v1",
    apiKey: "k",
    api: "openai-completions",
    models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
  };
  let providerLoads = 0;
  const h1 = makeCacheHarness(async () => {
    providerLoads++;
    return [PROVIDER];
  }, () => now);
  // 首次：解析一次并固化 → 推过 TTL（默认 30s）也不再读 providers
  const st1 = await h1.svc.getStatus();
  expect(st1.model).toBe("Prov/m1");
  expect(providerLoads).toBe(1);
  now += 31 * 1000;
  expect((await h1.svc.getStatus()).model).toBe("Prov/m1");
  expect(providerLoads).toBe(1);
  // 指定模型 → 不走解析（loadProviders 不被调用）
  await h1.svc.setModel("p1/m2");
  const st2 = await h1.svc.getStatus();
  expect(providerLoads).toBe(1);
  expect(st2.model).toBe("p1/m2");
  expect(st2.resolvedModel).toBe("p1/m2");
  rmSync(h1.dir, { recursive: true, force: true });

  // 无 provider：无法固化，解析结果（null）按 TTL 缓存——TTL 内轮询不重算，推过 TTL 重算
  let loads2 = 0;
  const h2 = makeCacheHarness(async () => {
    loads2++;
    return [];
  }, () => now);
  await h2.svc.getStatus();
  await h2.svc.getStatus();
  await h2.svc.getStatus();
  expect(loads2).toBe(1);
  now += 31 * 1000;
  const st3 = await h2.svc.getStatus();
  expect(loads2).toBe(2);
  expect(st3.model).toBeNull();
  expect(st3.resolvedModel).toBeNull();
  rmSync(h2.dir, { recursive: true, force: true });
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

// ---- 2026-12-23 后续改进：运行产出明细落库 ----

/** 本次夹具项目（cwd = h.dir）在记忆登记表里的 id */
async function registryIdOf(h: Awaited<ReturnType<typeof makeHarness>>): Promise<string> {
  const { resolveProjectKey } = await import("../src/memory/projects");
  return resolveProjectKey(h.db, h.dir, { defaultWorkspaceDir: h.dir })!;
}

test("运行记录 detail：提取会话清单（含一句话摘要）+ 画像前后落库，listRuns 可读", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  h.store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "旧画像", model: null, promptVersion: null });
  h.fake.extractionResponses.push(
    JSON.stringify({ raw_memory: "记忆", session_summary: "做了记忆整理改进", keywords: ["k"], profile_hints: ["偏好先预研"] }),
  );
  h.fake.consolidationResponses.push(
    JSON.stringify({ profile: { content: "新画像", sources: ["s1"] }, project_summaries: [], knowledge_ops: [] }),
  );

  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("ok");
  expect(r.detail).not.toBeNull();
  const rid = await registryIdOf(h);
  expect(r.detail!.extractedSessions).toEqual([{ sessionId: "s1", title: "会话 s1", projectId: rid, summary: "做了记忆整理改进" }]);
  expect(r.detail!.profile).toEqual({ before: "旧画像", after: "新画像" });
  expect(r.detail!.knowledge.added).toEqual([]);
  expect(r.detail!.held).toBeNull();

  const listed = h.svc.listRuns();
  expect(listed[0].id).toBe(r.id);
  expect(listed[0].detail).toEqual(r.detail);
});

test("合并输入携带画像线索与当前项目摘要（编排层组装）", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  h.fake.extractionResponses.push(
    JSON.stringify({ raw_memory: "记忆", session_summary: "摘要", keywords: ["k"], profile_hints: ["偏好先预研再定方案"] }),
  );
  h.fake.consolidationResponses.push(JSON.stringify({ profile: null, project_summaries: [], knowledge_ops: [] }));
  await h.svc.runNow("manual");
  const consolidationCall = h.fake.calls.find((c) => c.system === CONSOLIDATION_PROMPT)!;
  expect(consolidationCall.user).toContain("画像线索");
  expect(consolidationCall.user).toContain("偏好先预研再定方案");
  expect(consolidationCall.user).toContain("当前项目摘要（自动正文");
});

test("held 运行：提案与原因落库到 detail.held，文档未被改动", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  const rid = await registryIdOf(h);
  for (const kid of ["ka", "kb"]) {
    h.db.run(
      `INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source, created_at, updated_at, origin, locked)
        VALUES (?, 'knowledge', 'memory', 'project', ?, '旧', ?, '[]', 'agent', 1, 1, 'auto', 0)`,
      [kid, rid, `知识${kid}`],
    );
  }
  h.fake.extractionResponses.push(JSON.stringify({ raw_memory: "记忆", session_summary: "摘要", keywords: ["k"] }));
  h.fake.consolidationResponses.push(
    JSON.stringify({
      profile: { content: "不应落库的画像", sources: ["s1"] },
      project_summaries: [],
      knowledge_ops: [
        { op: "invalidate", id: "ka", reason: "过时" },
        { op: "invalidate", id: "kb", reason: "过时" },
      ],
    }),
  );
  const r = await h.svc.runNow("manual");
  expect(r.status).toBe("held");
  expect(r.detail!.held).not.toBeNull();
  expect(r.detail!.held!.reason).toContain("改动过大已暂缓");
  expect((r.detail!.held!.proposal as any).knowledgeOps).toHaveLength(2);
  expect(r.detail!.profile).toBeNull();
  expect(h.store.getDoc("global:profile")).toBeNull();
  const raw = h.db.query("SELECT status, detail FROM memory_runs WHERE id = ?").get(r.id) as { status: string; detail: string };
  expect(raw.status).toBe("held");
  expect(JSON.parse(raw.detail).held.reason).toContain("改动过大已暂缓");
});

// ---- 2026-12-23 后续改进：修订前后对比 ----

test("getRevisionDiff：修订前=该修订快照，修订后=更晚一版快照；最新修订的修订后=当前库；docsChanged 与 knowledgeChanges 按 id 比对", async () => {
  const h = await makeHarness();
  const store = h.store;
  // R1：画像「A」、知识 k1
  store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "A", model: null, promptVersion: null });
  const k1 = store.insertKnowledge({ scope: "project", projectId: "p", title: "k1", content: "c1", tags: [], now: 1 });
  const r1 = store.createRevision("consolidation");
  // 变更：画像 A→B，k1 改写，新增 k2
  store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "B", model: null, promptVersion: null });
  store.rewriteKnowledge(k1, { content: "c1-upd" }, 2);
  const k2 = store.insertKnowledge({ scope: "project", projectId: "p", title: "k2", content: "c2", tags: [], now: 2 });
  const r2 = store.createRevision("consolidation");
  // 再变更：k2 失效（未拍快照 → 当前库）
  store.invalidateKnowledge(k2, "过时", 3);

  // R1 的前后：前 = R1 快照（A / k1 原文），后 = R2 快照（B / k1 改写 / k2 新增）
  const d1 = await h.svc.getRevisionDiff(r1);
  expect(d1.id).toBe(r1);
  expect(d1.kind).toBe("consolidation");
  expect(d1.before.docs.find((d) => d.docKey === "global:profile")!.content).toBe("A");
  expect(d1.after.docs.find((d) => d.docKey === "global:profile")!.content).toBe("B");
  expect(d1.docsChanged).toEqual(["global:profile"]);
  expect(d1.knowledgeChanges.added.map((k) => k.id)).toEqual([k2]);
  expect(d1.knowledgeChanges.updated.map((k) => k.id)).toEqual([k1]);
  expect(d1.knowledgeChanges.invalidated).toEqual([]);
  expect(d1.knowledgeChanges.removed).toEqual([]);

  // R2（最新）的前后：前 = R2 快照，后 = 当前库（k2 已失效）
  const d2 = await h.svc.getRevisionDiff(r2);
  expect(d2.after.knowledge.find((k) => k.id === k2)!.invalidatedAt).not.toBeNull();
  expect(d2.before.knowledge.find((k) => k.id === k2)!.invalidatedAt).toBeNull();
  expect(d2.knowledgeChanges.invalidated.map((k) => k.id)).toEqual([k2]);
  expect(d2.docsChanged).toEqual([]);

  await expect(h.svc.getRevisionDiff("nope")).rejects.toThrow("修订不存在");
});

// ---- 2026-12-23 后续改进：用户备注字数上限（NOTES_MAX_CHARS=800，全局/项目各算） ----

test("setNotes：超过 800 字符拒绝（memory.notes.tooLong）且不落库；恰好 800 正常；全局与项目各自独立计算", async () => {
  const h = await makeHarness();
  seedSessions(h, []); // 写 projects.json 让 proj-1 可解析
  const rid = await registryIdOf(h);
  await expect(h.svc.setNotes("global", undefined, "字".repeat(801))).rejects.toMatchObject({ code: "memory.notes.tooLong" });
  expect(h.store.getDoc("global:notes")).toBeNull();
  await h.svc.setNotes("global", undefined, "字".repeat(800));
  expect(h.store.getDoc("global:notes")!.content).toHaveLength(800);
  // 项目备注独立：全局已满 800 不影响项目
  await expect(h.svc.setNotes("project", "proj-1", "字".repeat(801))).rejects.toMatchObject({ code: "memory.notes.tooLong" });
  await h.svc.setNotes("project", "proj-1", "项目".repeat(400));
  expect(h.store.getDoc(`project:${rid}:notes`)!.content).toHaveLength(800);
  void rid;
});

// ---- 2026-12-23 后续改进：前端状态与后端同步——status 暴露 running ----

test("getStatus 暴露 running：运行中为 true（含定时/启动触发的后台运行），结束后为 false", async () => {
  const h = await makeHarness();
  seedSessions(h, [{ id: "s1" }]);
  expect((await h.svc.getStatus()).running).toBe(false);

  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const orig = h.fake.run.bind(h.fake);
  h.fake.run = async (req) => {
    await gate;
    return orig(req);
  };

  // 模拟后台定时触发（前端不知道的那条路径）：运行中 status.running 必须为 true
  const p = h.svc.runNow("timer");
  await new Promise((r) => setTimeout(r, 20));
  expect((await h.svc.getStatus()).running).toBe(true);
  release();
  await p;
  expect((await h.svc.getStatus()).running).toBe(false);
});

// ---- 2026-12-23 后续改进：删除自动摘要并重新生成 ----

/** 预种一条已提取会话行（updated_at 可控，用于验证 cursor 之外的历史会话也被纳入重生成） */
function seedExtracted(h: Awaited<ReturnType<typeof makeHarness>>, sessionId: string, rid: string, updatedAt: number, raw: string) {
	h.store.upsertSession({
		sessionId,
		sourceType: "session",
		sourceRef: `ref-${sessionId}`,
		projectId: rid,
		status: "extracted",
		rawMemory: raw,
		sessionSummary: `摘要 ${sessionId}`,
		keywords: '["k"]',
		extractedThrough: "cur",
		usageCount: 0,
		lastUsedAt: null,
		model: "m",
		promptVersion: "p",
		error: null,
		createdAt: 1,
		updatedAt,
	});
}

test("resetDoc：删除画像文档 → 行消失、标记待重生成、合并游标清空、记一版 manual 修订；notes 不可删", async () => {
	const h = await makeHarness();
	seedSessions(h, []);
	h.store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "旧拼接稿", model: null, promptVersion: null });
	h.store.upsertDoc({ docKey: "global:notes", scope: "global", projectId: null, content: "我的补充", model: null, promptVersion: null });
	h.store.updateTaskState({ consolidationCursor: "999" });

	await h.svc.resetDoc("global:profile");
	expect(h.store.getDoc("global:profile")).toBeNull();
	expect(h.store.getDoc("global:notes")?.content).toBe("我的补充"); // 用户备注不受影响
	const st = h.store.getTaskState();
	expect(st.regenerateDocs).toEqual(["global:profile"]);
	expect(st.consolidationCursor).toBeNull();
	const revs = h.store.listRevisions();
	expect(revs).toHaveLength(1);
	expect(revs[0].kind).toBe("manual");
	// 修订是「改动前」快照：回滚到它 = 找回删前的画像
	h.store.restoreRevision(revs[0].id);
	expect(h.store.getDoc("global:profile")?.content).toBe("旧拼接稿");

	expect(() => h.svc.resetDoc("global:notes")).toThrow();
	expect(() => h.svc.resetDoc("project:x:notes")).toThrow();
	expect(() => h.svc.resetDoc("memory:whatever")).toThrow();
});

test("resetDoc 后运行：合并纳入游标之前的全部已提取会话（不只增量）、只重写摘要、知识 ops 一律丢弃、成功后清除标记", async () => {
	const h = await makeHarness();
	seedSessions(h, []);
	const rid = await registryIdOf(h);
	// 三条历史会话，updated_at 都早于游标 → 正常增量合并不该纳入
	// 时间戳取当前附近（太旧会被 runRetentionSweep 的 30 天剪除先清掉）；游标比它们都新 → 正常增量合并不纳入
	seedExtracted(h, "old-1", rid, BASE_NOW - 3000, "历史一");
	seedExtracted(h, "old-2", rid, BASE_NOW - 2000, "历史二");
	seedExtracted(h, "old-3", rid, BASE_NOW - 1000, "历史三");
	h.store.updateTaskState({ consolidationCursor: String(BASE_NOW - 500) });
	h.store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "旧", model: null, promptVersion: null });
	await h.svc.resetDoc("global:profile");

	h.fake.consolidationResponses.push(
		JSON.stringify({
			profile: { content: "基于全部历史重写的画像", sources: ["old-1", "old-3"] },
			project_summaries: [],
			// 模型「顺手」加了知识：重新生成摘要时必须被丢弃
			knowledge_ops: [{ op: "add", projectId: rid, title: "不该新增", content: "x", tags: [], sources: ["old-1"] }],
		}),
	);
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	const user = h.fake.calls.find((c) => c.system === CONSOLIDATION_PROMPT)!.user;
	expect(user).toContain("历史一");
	expect(user).toContain("历史二");
	expect(user).toContain("历史三");
	expect(user).toContain("重新生成");
	expect(h.store.getDoc("global:profile")?.content).toBe("基于全部历史重写的画像");
	const added = h.db.query("SELECT COUNT(*) AS n FROM memories WHERE title = '不该新增'").get() as { n: number };
	expect(added.n).toBe(0);
	expect(r.detail!.rejectedOps.some((x) => x.reason.includes("重新生成"))).toBe(true);
	expect(h.store.getTaskState().regenerateDocs).toEqual([]);
	expect(h.store.getTaskState().consolidationCursor).not.toBeNull(); // 成功后游标重新建立
});

test("resetDoc 项目摘要后运行：画像即使在列表外也不被改写；项目摘要只允许该项目", async () => {
	const h = await makeHarness();
	seedSessions(h, []);
	const rid = await registryIdOf(h);
	seedExtracted(h, "old-1", rid, BASE_NOW - 1000, "历史一");
	h.store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "画像不动", model: null, promptVersion: null });
	h.store.upsertDoc({ docKey: `project:${rid}:summary`, scope: "project", projectId: rid, content: "旧项目摘要", model: null, promptVersion: null });
	await h.svc.resetDoc(`project:${rid}:summary`);

	h.fake.consolidationResponses.push(
		JSON.stringify({
			profile: { content: "试图改画像", sources: ["old-1"] },
			project_summaries: [{ projectId: rid, content: "新项目摘要", sources: ["old-1"] }],
			knowledge_ops: [],
		}),
	);
	const r = await h.svc.runNow("manual");
	// 画像在待重生成列表外 → 该 op 被拒（不落库）；项目摘要允许
	expect(h.store.getDoc("global:profile")?.content).toBe("画像不动");
	expect(h.store.getDoc(`project:${rid}:summary`)?.content).toBe("新项目摘要");
	expect(r.detail!.rejectedOps.some((x) => x.reason.includes("画像"))).toBe(true);
	expect(h.store.getTaskState().regenerateDocs).toEqual([]);
});

test("重新生成时原料超预算：最旧的会话只保留一句话摘要、最新的保留完整 rawMemory，合并输入不超预算", async () => {
	const h = await makeHarness();
	seedSessions(h, []);
	const rid = await registryIdOf(h);
	const { CONSOLIDATION_INPUT_MAX_CHARS } = await import("../src/memory/curation/constants");
	// 60 条 × 2000 字符 = 120k，超过 80k 预算；updated_at 越小越旧
	for (let i = 0; i < 60; i++) {
		seedExtracted(h, `s${String(i).padStart(2, "0")}`, rid, BASE_NOW - 10_000 + i * 10, `R${i}`.padEnd(2000, "x"));
	}
	h.store.updateTaskState({ consolidationCursor: String(BASE_NOW) });
	await h.svc.resetDoc("global:profile");
	h.fake.consolidationResponses.push(JSON.stringify({ profile: null, project_summaries: [], knowledge_ops: [] }));
	const r = await h.svc.runNow("manual");
	expect(r.status).toBe("ok");
	const user = h.fake.calls.find((c) => c.system === CONSOLIDATION_PROMPT)!.user;
	const extractions = JSON.parse(user.split("已提取会话记忆（历史全量，compact JSON；仅 interactive=true 的会话可作为画像来源）：\n")[1].split("\n\n## 本轮")[0]) as Array<{ sessionId: string; rawMemory: string }>;
	expect(extractions).toHaveLength(60);
	const totalRaw = extractions.reduce((n, e) => n + e.rawMemory.length, 0);
	expect(totalRaw).toBeLessThanOrEqual(CONSOLIDATION_INPUT_MAX_CHARS);
	expect(extractions.find((e) => e.sessionId === "s59")!.rawMemory).toHaveLength(2000); // 最新完整
	expect(extractions.find((e) => e.sessionId === "s00")!.rawMemory).toBe("摘要 s00"); // 最旧只剩摘要
});

test("删除摘要后回滚到删前修订：文档恢复，且「待重新生成」标记一并清除（否则下次整理会把找回的版本再重写）", async () => {
	const h = await makeHarness();
	seedSessions(h, []);
	h.store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "删前画像", model: null, promptVersion: null });
	h.store.updateTaskState({ consolidationCursor: "123" });
	await h.svc.resetDoc("global:profile");
	expect(h.store.getTaskState().regenerateDocs).toEqual(["global:profile"]);
	const revId = h.store.listRevisions()[0].id;
	h.svc.rollback(revId);
	expect(h.store.getDoc("global:profile")?.content).toBe("删前画像");
	expect(h.store.getTaskState().regenerateDocs).toEqual([]);
});

test("resetDoc 是事务：写标记失败（事故现场——缺 regenerate_docs 列）→ 抛错，但文档不删、修订不写，不留下半套状态", async () => {
	const h = await makeHarness();
	seedSessions(h, []);
	h.store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "删前画像", model: null, promptVersion: null });
	// 复现 2026-12-24 事故：库已 v7 但没有 regenerate_docs 列
	h.db.exec("ALTER TABLE memory_task_state DROP COLUMN regenerate_docs");
	expect(() => h.svc.resetDoc("global:profile")).toThrow();
	expect(h.store.getDoc("global:profile")?.content).toBe("删前画像"); // 没被删
	expect(h.store.listRevisions()).toHaveLength(0); // 没留修订
});
