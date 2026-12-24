// Phase 1 会话提取（extract.ts）、只读提示词（prompts.ts）与整理模型解析（model.ts）单测。
// TDD：本文件先于实现编写（任务简报步骤 1）。造库方式同 memory-curation-store.test.ts：
// :memory: 库 + SCHEMA_SQL 全新建库，不走迁移路径——只依赖表结构，不依赖存量数据。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import type { ModelProvider } from "@wa-pi/shared";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";
import type { MemorySessionRecord } from "../src/memory/curation/types";
import { EXTRACTION_IDLE_MS, EXTRACT_RETRY_BACKOFF_MS } from "../src/memory/curation/constants";
import {
  CURATION_PROMPT_VERSION,
  EXTRACTION_PROMPT,
  CONSOLIDATION_PROMPT,
  getReadonlyPrompts,
} from "../src/memory/curation/prompts";
import {
  resolveCurationModel,
  type CurationModelRequest,
  type CurationModelResult,
  type CurationModelRunner,
} from "../src/memory/curation/model";
import {
  selectExtractionCandidates,
  parseExtractionOutput,
  extractSession,
  redactSecrets,
  sessionCursor,
  type SessionCandidate,
} from "../src/memory/curation/extract";

// ---- 测试夹具 ----

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  return db;
}

/** fake runner：原样返回预设文本，并记录收到的请求供断言 */
function fakeRunner(reply: string): CurationModelRunner & { requests: CurationModelRequest[] } {
  const requests: CurationModelRequest[] = [];
  return {
    requests,
    async run(req: CurationModelRequest): Promise<CurationModelResult> {
      requests.push(req);
      return { text: reply, tokensIn: 10, tokensOut: 5 };
    },
  };
}

/** 构造候选会话（缺省：本地交互会话、首次提取、无已有行） */
function cand(overrides: Partial<SessionCandidate> = {}): SessionCandidate {
  return {
    sessionId: "s1",
    source: "interactive",
    projectId: "proj-1",
    sourceType: "session",
    sourceRef: "msg-100",
    projectKey: "proj-1",
    content: "会话内容 A",
    extractedThrough: null,
    existing: null,
    ...overrides,
  };
}

/** 构造已有 memory_sessions 行（缺省：已提取、游标对准"会话内容 A"） */
function makeExisting(overrides: Partial<MemorySessionRecord> = {}): MemorySessionRecord {
  return {
    sessionId: "s1",
    sourceType: "session",
    sourceRef: "msg-100",
    projectId: "proj-1",
    status: "extracted",
    rawMemory: "旧记忆",
    sessionSummary: "旧摘要",
    keywords: '["旧"]',
    extractedThrough: sessionCursor("会话内容 A"),
    usageCount: 0,
    lastUsedAt: null,
    model: "m",
    promptVersion: "p",
    error: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

/** 符合严格 schema 的模型输出（带 profile_hints） */
const GOOD_JSON = JSON.stringify({
  raw_memory: "决定采用 SQLite FTS5 做检索。",
  session_summary: "完成了检索方案选型，遗留性能验证。",
  keywords: ["检索", "FTS5"],
  profile_hints: ["偏好简洁方案"],
});

const OTHER_JSON = JSON.stringify({
  raw_memory: "补充教训：大表建 FTS 索引要先降级重建。",
  session_summary: "续聊完成了性能验证。",
  keywords: ["FTS5", "性能"],
});

// ---- resolveCurationModel：两种分支（「跟随最近交互模型」已移除：模型必选） ----

const PROVIDERS: ModelProvider[] = [
  {
    id: "p1",
    name: "My DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "k",
    api: "openai-completions",
    slug: "deepseek",
    models: [{ id: "deepseek-chat", contextWindow: 128000, maxTokens: 4096 }],
  },
];

test("resolveCurationModel：configured 非空原样返回，优先级最高", () => {
  expect(resolveCurationModel({ configured: "openai/gpt-4o", providers: PROVIDERS })).toBe("openai/gpt-4o");
});

test("resolveCurationModel：configured 为空 → 第一个 provider 的 slug/首个模型；slug 缺失回退 name", () => {
  expect(resolveCurationModel({ configured: null, providers: PROVIDERS })).toBe("deepseek/deepseek-chat");
  const noSlug: ModelProvider[] = [{ ...PROVIDERS[0], slug: undefined }];
  expect(resolveCurationModel({ configured: null, providers: noSlug })).toBe("My DeepSeek/deepseek-chat");
});

test("resolveCurationModel：无可用 provider/模型 → 抛 no-provider", () => {
  expect(() => resolveCurationModel({ configured: null, providers: [] })).toThrow("no-provider");
  expect(() =>
    resolveCurationModel({ configured: null, providers: [{ ...PROVIDERS[0], models: [] }] }),
  ).toThrow("no-provider");
});

// ---- getReadonlyPrompts：冻结、无 setter、取值稳定 ----

test("getReadonlyPrompts：返回冻结对象，两次取值一致，属性不可写", () => {
  const p1 = getReadonlyPrompts();
  const p2 = getReadonlyPrompts();
  expect(Object.isFrozen(p1)).toBe(true);
  expect(p1).toEqual(p2);
  expect(p1.version).toBe(CURATION_PROMPT_VERSION);
  expect(p1.version).toBe("2026-12-24.1");
  expect(p1.extraction).toBe(EXTRACTION_PROMPT);
  expect(p1.consolidation).toBe(CONSOLIDATION_PROMPT);
  // 严格模式下对冻结对象赋值抛 TypeError：对象上没有任何可写 setter
  expect(() => {
    (p1 as { version: string }).version = "hacked";
  }).toThrow();
  // 提示词是内核代码常量：内容非空且提及严格 JSON 要求
  expect(EXTRACTION_PROMPT.length).toBeGreaterThan(50);
  expect(CONSOLIDATION_PROMPT.length).toBeGreaterThan(50);
  expect(EXTRACTION_PROMPT).toContain("raw_memory");
  expect(CONSOLIDATION_PROMPT).toContain("knowledge_ops");
});

// ---- selectExtractionCandidates：来源/游标/退避筛选 ----

test("候选筛选：IM 会话排除，interactive 与 scheduler 均保留", () => {
  const im = cand({ sessionId: "im-1", source: "im" });
  const interactive = cand({ sessionId: "s-i", source: "interactive" });
  const scheduler = cand({ sessionId: "s-s", source: "scheduler" });
  const picked = selectExtractionCandidates([im, interactive, scheduler], Date.now());
  expect(picked.map((c) => c.sessionId)).toEqual(["s-i", "s-s"]);
});

test("候选筛选：同游标已提取跳过，续聊新游标重新进入", () => {
  const sameCursor = cand({
    sessionId: "s-same",
    existing: makeExisting({ sessionId: "s-same" }),
  });
  const newCursor = cand({
    sessionId: "s-new",
    content: "会话内容 A + 新增讨论",
    existing: makeExisting({ sessionId: "s-new" }),
  });
  const noRow = cand({ sessionId: "s-fresh" });
  const picked = selectExtractionCandidates([sameCursor, newCursor, noRow], Date.now());
  expect(picked.map((c) => c.sessionId)).toEqual(["s-new", "s-fresh"]);
});

test("候选筛选：failed 未过退避跳过，过了退避间隔允许重试；间隔可由调用方传入", () => {
  const now = 1_000_000_000;
  const recentFail = cand({
    sessionId: "s-f1",
    existing: makeExisting({ sessionId: "s-f1", status: "failed", error: "boom", updatedAt: now - 5 * 60 * 1000 }),
  });
  const oldFail = cand({
    sessionId: "s-f2",
    existing: makeExisting({ sessionId: "s-f2", status: "failed", error: "boom", updatedAt: now - (EXTRACT_RETRY_BACKOFF_MS + 60_000) }),
  });
  // 默认退避间隔：5 分钟前的失败跳过，超过退避间隔的保留
  expect(selectExtractionCandidates([recentFail, oldFail], now).map((c) => c.sessionId)).toEqual(["s-f2"]);

  // 调用方自定义更短的退避间隔：5 分钟前的失败在 10 分钟间隔下仍跳过，
  // 11 分钟前的保留
  const f1 = cand({
    sessionId: "s-g1",
    existing: makeExisting({ sessionId: "s-g1", status: "failed", updatedAt: now - 5 * 60 * 1000 }),
  });
  const f2 = cand({
    sessionId: "s-g2",
    existing: makeExisting({ sessionId: "s-g2", status: "failed", updatedAt: now - 11 * 60 * 1000 }),
  });
  expect(selectExtractionCandidates([f1, f2], now, 10 * 60 * 1000).map((c) => c.sessionId)).toEqual(["s-g2"]);
});

test("候选筛选：无闲置阈值输入时不做闲置过滤（默认 idleMs 只服务 failed 退避）", () => {
  // pending/无行候选始终保留；EXTRACTION_IDLE_MS 作为闲置阈值由扫描层使用，
  // 传入与否不改变本函数对无 existing 候选的判断
  const fresh = cand({ sessionId: "s-fresh" });
  expect(selectExtractionCandidates([fresh], Date.now(), EXTRACTION_IDLE_MS)).toEqual([fresh]);
});

// ---- parseExtractionOutput：scheduler 丢弃 profileHints，interactive 保留 ----

test("parseExtractionOutput：interactive 保留 profile_hints；scheduler/IM 丢弃", () => {
  const asInteractive = parseExtractionOutput(GOOD_JSON, { interactive: true });
  expect(asInteractive.rawMemory).toBe("决定采用 SQLite FTS5 做检索。");
  expect(asInteractive.sessionSummary).toBe("完成了检索方案选型，遗留性能验证。");
  expect(asInteractive.keywords).toEqual(["检索", "FTS5"]);
  expect(asInteractive.profileHints).toEqual(["偏好简洁方案"]);

  const asScheduler = parseExtractionOutput(GOOD_JSON, { interactive: false });
  expect(asScheduler.profileHints).toBeUndefined();
});

// ---- extractSession：正常 JSON → ok 且落库、增量追加、无重复行 ----

test("extractSession：正常 JSON → ok，会话行落库，字段与游标正确", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const runner = fakeRunner(GOOD_JSON);
    const c = cand({ content: "讨论了 sk-secret12345678 这个密钥的用法" });
    const r = await extractSession({ candidate: c, model: runner, modelId: "deepseek/deepseek-chat", store, now: 5000 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.record.status).toBe("extracted");
    expect(r.record.rawMemory).toBe("决定采用 SQLite FTS5 做检索。");
    expect(r.record.sessionSummary).toBe("完成了检索方案选型，遗留性能验证。");
    expect(r.record.keywords).toBe(JSON.stringify(["检索", "FTS5"]));
    expect(r.record.sourceType).toBe("session");
    expect(r.record.projectId).toBe("proj-1");
    expect(r.record.model).toBe("deepseek/deepseek-chat");
    expect(r.record.promptVersion).toBe(CURATION_PROMPT_VERSION);
    expect(r.record.error).toBeNull();
    expect(r.record.extractedThrough).toBe(sessionCursor(c.content));

    // 落库：同一主键一行
    const row = store.getSession("s1");
    expect(row).not.toBeNull();
    expect(row!.rawMemory).toBe("决定采用 SQLite FTS5 做检索。");

    // 调用参数：system 是只读提取提示词；user 已脱敏
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0].system).toBe(EXTRACTION_PROMPT);
    expect(runner.requests[0].model).toBe("deepseek/deepseek-chat");
    expect(runner.requests[0].user).not.toContain("sk-secret12345678");
    expect(runner.requests[0].user).toContain("sk-***");
  } finally {
    db.close();
  }
});

test("extractSession：续聊增量 → rawMemory 追加不替换，同一会话无重复行，user 带已有摘要", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    // 首次提取
    const first = await extractSession({
      candidate: cand({ sessionId: "s-cont", content: "会话内容 A" }),
      model: fakeRunner(GOOD_JSON),
      modelId: "m1",
      store,
      now: 5000,
    });
    expect(first.ok).toBe(true);

    // 续聊：游标变化，携带已有行（首次产物）
    const existing = store.getSession("s-cont")!;
    const runner2 = fakeRunner(OTHER_JSON);
    const second = await extractSession({
      candidate: cand({
        sessionId: "s-cont",
        content: "会话内容 A + 新增讨论",
        extractedThrough: existing.extractedThrough,
        existing,
      }),
      model: runner2,
      modelId: "m1",
      store,
      now: 9000,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    // 增量追加：旧 rawMemory + "\n" + 新增量
    expect(second.record.rawMemory).toBe("决定采用 SQLite FTS5 做检索。\n补充教训：大表建 FTS 索引要先降级重建。");
    // summary 替换为最新值
    expect(second.record.sessionSummary).toBe("续聊完成了性能验证。");
    expect(second.record.updatedAt).toBe(9000);
    expect(second.record.createdAt).toBe(5000);
    expect(second.record.extractedThrough).toBe(sessionCursor("会话内容 A + 新增讨论"));

    // 无重复行：仍然只有一条 s-cont
    const rows = store.listSessions();
    expect(rows).toHaveLength(1);
    expect(rows[0].sessionId).toBe("s-cont");

    // user 输入包含已有 session_summary 作为续聊上下文
    expect(runner2.requests[0].user).toContain("完成了检索方案选型，遗留性能验证。");
    expect(runner2.requests[0].user).toContain("会话内容 A + 新增讨论");
  } finally {
    db.close();
  }
});

test("extractSession：scheduler 来源正常提取（profileHints 不致命）， legacy_execution 来源照常落库", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const r = await extractSession({
      candidate: cand({
        sessionId: "sched-1",
        source: "scheduler",
        sourceType: "legacy_execution",
        sourceRef: "mem-legacy-1",
      }),
      model: fakeRunner(GOOD_JSON),
      modelId: "m1",
      store,
      now: 5000,
    });
    expect(r.ok).toBe(true);
    const row = store.getSession("sched-1");
    expect(row).not.toBeNull();
    expect(row!.sourceType).toBe("legacy_execution");
    expect(row!.status).toBe("extracted");
  } finally {
    db.close();
  }
});

test("extractSession：会话摘录超长 → 截断保留头尾 + 截断标记，总长不超上限", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const runner = fakeRunner(GOOD_JSON);
    const long = "HEAD" + "x".repeat(19990) + "TAIL";
    const r = await extractSession({
      candidate: cand({ sessionId: "s-long", content: long }),
      model: runner,
      modelId: "m1",
      store,
      now: 5000,
    });
    expect(r.ok).toBe(true);
    const user = runner.requests[0].user;
    expect(user.length).toBeLessThanOrEqual(12000);
    expect(user).toContain("HEAD");
    expect(user).toContain("TAIL");
    expect(user).toContain("截断");
  } finally {
    db.close();
  }
});

// ---- extractSession：解析失败/空/缺字段 → ok:false 且不落库 ----

test("extractSession：模型输出 not json → ok:false，DB 无该行", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const r = await extractSession({
      candidate: cand({ sessionId: "s-bad", content: "内容" }),
      model: fakeRunner("not json"),
      modelId: "m1",
      store,
      now: 5000,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("JSON");
    expect(store.getSession("s-bad")).toBeNull();
    expect(store.listSessions()).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("extractSession：空输出 / 缺字段 → ok:false 且不落库", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const empty = await extractSession({
      candidate: cand({ sessionId: "s-empty" }),
      model: fakeRunner("   "),
      modelId: "m1",
      store,
    });
    expect(empty.ok).toBe(false);

    const missing = await extractSession({
      candidate: cand({ sessionId: "s-missing" }),
      model: fakeRunner(JSON.stringify({ raw_memory: "只有这一个字段" })),
      modelId: "m1",
      store,
    });
    expect(missing.ok).toBe(false);

    const badTypes = await extractSession({
      candidate: cand({ sessionId: "s-types" }),
      model: fakeRunner(JSON.stringify({ raw_memory: "x", session_summary: "y", keywords: "not-array" })),
      modelId: "m1",
      store,
    });
    expect(badTypes.ok).toBe(false);

    expect(store.listSessions()).toHaveLength(0);
  } finally {
    db.close();
  }
});

// ---- redactSecrets ----

test("redactSecrets：隐藏 sk-… / Bearer … / api_key=… 形态", () => {
  const text = [
    "我的 key 是 sk-abc123def456ghi789 请保密",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.foo.bar",
    "https://api.example.com/v1?api_key=supersecret123&foo=1",
    "正常文本不受影响，比如 tasks 和 marker",
  ].join("\n");
  const out = redactSecrets(text);
  expect(out).toContain("sk-***");
  expect(out).toContain("Bearer ***");
  expect(out).toContain("api_key=***");
  expect(out).not.toContain("abc123def456ghi789");
  expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  expect(out).not.toContain("supersecret123");
  // 无关内容原样保留
  expect(out).toContain("正常文本不受影响");
  expect(out).toContain("foo=1");
});

test("parseExtractionOutput 兼容 Markdown 代码块与 JSON 前后解释文字", () => {
  const body = { raw_memory: "结论", session_summary: "摘要", keywords: ["k"] };
  const fenced = "下面是结果：\n\n```json\n" + JSON.stringify(body) + "\n```\n希望对你有帮助";
  expect(parseExtractionOutput(fenced, { interactive: true }).rawMemory).toBe("结论");
  const prose = "思考过程……\n" + JSON.stringify(body) + "\n以上。";
  expect(parseExtractionOutput(prose, { interactive: false }).sessionSummary).toBe("摘要");
});

// ---- 2026-12-23 后续改进：画像线索接通——提取阶段落库 profile_hints ----

test("extractSession：interactive 的 profile_hints 落库到 profile_hints 列；scheduler 落库为空数组", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const reply = JSON.stringify({
      raw_memory: "记忆",
      session_summary: "摘要",
      keywords: ["k"],
      profile_hints: ["偏好简洁方案", "常用 Windows"],
    });
    const r1 = await extractSession({ candidate: cand(), model: fakeRunner(reply), modelId: "m", store, now: 1 });
    expect(r1.ok).toBe(true);
    expect(store.getSession("s1")?.profileHints).toEqual(["偏好简洁方案", "常用 Windows"]);
    expect((db.query("SELECT profile_hints FROM memory_sessions WHERE session_id='s1'").get() as { profile_hints: string }).profile_hints).toBe(JSON.stringify(["偏好简洁方案", "常用 Windows"]));

    const r2 = await extractSession({ candidate: cand({ sessionId: "s2", source: "scheduler" }), model: fakeRunner(reply), modelId: "m", store, now: 2 });
    expect(r2.ok).toBe(true);
    expect(store.getSession("s2")?.profileHints).toEqual([]);
  } finally {
    db.close();
  }
});
