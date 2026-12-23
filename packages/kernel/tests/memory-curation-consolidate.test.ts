// Phase 2 合并整理（consolidate）单测：守卫、事务落库与回滚（规格 4.4.3）。
// 造库方式同 curation-store 测试：:memory: 库 + SCHEMA_SQL 全新建库（含 v4 六张新表），
// 不走迁移路径——本层只依赖表结构，不依赖存量数据。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/memory/schema";
import { bigram } from "../src/memory/bigram";
import { CurationStore } from "../src/memory/curation/store";
import {
  KNOWLEDGE_CONTENT_MAX_CHARS,
  PROFILE_MAX_CHARS,
} from "../src/memory/curation/constants";
import { CONSOLIDATION_PROMPT } from "../src/memory/curation/prompts";
import type {
  CurationModelRequest,
  CurationModelResult,
  CurationModelRunner,
} from "../src/memory/curation/model";
import { consolidate, parseConsolidationOutput } from "../src/memory/curation/consolidate";
import type { ConsolidationContext } from "../src/memory/curation/consolidate";

// ---- 夹具 ----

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

/** 手写一条 knowledge 记忆并同步 FTS（locked / 已失效 / scope 可选） */
function insertKnowledge(
  db: Database,
  id: string,
  content: string,
  opts: { projectId?: string; locked?: boolean; invalidated?: boolean; scope?: "project" | "global" } = {},
): void {
  const scope = opts.scope ?? "project";
  const projectId = scope === "global" ? null : (opts.projectId ?? "proj-1");
  const title = `知识${id}`;
  db.run(
    `INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source,
                           created_at, updated_at, origin, locked, invalidated_at, invalidated_reason)
     VALUES (?, 'knowledge', 'memory', ?, ?, ?, ?, '["旧"]', 'agent', 100, 100, 'auto', ?, ?, ?)`,
    [
      id,
      scope,
      projectId,
      content,
      title,
      opts.locked ? 1 : 0,
      opts.invalidated ? 900 : null,
      opts.invalidated ? "旧失效" : null,
    ],
  );
  db.run("INSERT INTO memories_fts (body, memory_id) VALUES (?, ?)", [
    bigram(`${title} ${content} ["旧"]`),
    id,
  ]);
}

/** 写一条已提取的会话行（合并的合法来源） */
function seedSession(store: CurationStore, sessionId: string, projectId: string): void {
  store.upsertSession({
    sessionId,
    sourceType: "session",
    sourceRef: `ref-${sessionId}`,
    projectId,
    status: "extracted",
    rawMemory: "raw",
    sessionSummary: "sum",
    keywords: '["k"]',
    extractedThrough: "cur",
    usageCount: 0,
    lastUsedAt: null,
    model: "m",
    promptVersion: "p",
    error: null,
    createdAt: 1,
    updatedAt: 2,
  });
}

/** 合法合并计划：add/update/invalidate + 画像与项目摘要重写，全部引用 interactive 来源 s1 */
const LEGAL_PLAN = JSON.stringify({
  profile: { content: "新画像：偏好中文回复", sources: ["s1"] },
  project_summaries: [{ projectId: "proj-1", content: "项目一摘要", sources: ["s1"] }],
  knowledge_ops: [
    { op: "add", projectId: "proj-1", title: "新知识", content: "测试用 bun 跑", tags: ["测试"], sources: ["s1"] },
    { op: "update", id: "k1", title: "更新后的 k1", content: "更新后的内容", tags: ["工具"], sources: ["s1"] },
    { op: "invalidate", id: "k2", reason: "已被取代", replacedBy: "新知识" },
  ],
});

function makeCtx(
  db: Database,
  runner: CurationModelRunner,
  overrides: Partial<ConsolidationContext> = {},
): ConsolidationContext {
  return {
    store: new CurationStore(db),
    model: runner,
    modelId: "glm-5",
    promptVersion: "v1",
    now: 5000,
    projects: [{ projectId: "proj-1", projectName: "项目一", existingKnowledge: [], userNotes: "" }],
    globalProfile: { content: "旧画像", userNotes: "" },
    newExtractions: [
      {
        sessionId: "s1",
        sourceType: "session",
        projectId: "proj-1",
        projectKey: "proj-1",
        rawMemory: "raw",
        sessionSummary: "sum",
        keywords: '["k"]',
        interactive: true,
      },
    ],
    deletedSessionIds: [],
    ...overrides,
  };
}

/** 记忆内容快照（回滚前后对比：知识行 + 文档 + 来源关联） */
function memorySnapshot(db: Database): string {
  return JSON.stringify(
    ["memories", "memory_docs", "memory_sources"].map((t) =>
      db.query(`SELECT * FROM ${t} ORDER BY rowid`).all(),
    ),
  );
}

/** 全库快照（failed / held 时必须与之前完全一致：不落任何表） */
function dbSnapshot(db: Database): string {
  return JSON.stringify(
    ["memories", "memory_docs", "memory_sources", "memory_task_state", "memory_sessions", "memory_revisions", "memory_runs"].map(
      (t) => db.query(`SELECT * FROM ${t} ORDER BY rowid`).all(),
    ),
  );
}

// ---- 用例 ----

test("合法合并：add/update/invalidate + 画像与项目摘要重写 → ok，落库、来源、修订、任务状态正确", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k1", "旧知识一");
    insertKnowledge(db, "k2", "旧知识二");
    insertKnowledge(db, "k3", "旁观知识三"); // 凑活跃数，避免触发 30% 失效阈值
    insertKnowledge(db, "k4", "旁观知识四");
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");

    const runner = fakeRunner(LEGAL_PLAN);
    const outcome = await consolidate(makeCtx(db, runner));
    expect(outcome.status).toBe("ok");
    expect(outcome.revisionId).toBeTruthy();

    // add：新知识行（kind/target/scope/project/origin/locked 逐项核对）
    const added = db.query(`SELECT * FROM memories WHERE title = '新知识'`).get() as Record<string, unknown>;
    expect(added).toBeTruthy();
    expect(added.kind).toBe("knowledge");
    expect(added.target).toBe("memory");
    expect(added.scope).toBe("project");
    expect(added.project_id).toBe("proj-1");
    expect(added.origin).toBe("auto");
    expect(added.locked).toBe(0);
    expect(store.getSources(added.id as string)).toEqual([{ type: "session", id: "s1" }]);
    // FTS 同步：新行可被检索
    expect(db.query("SELECT memory_id FROM memories_fts WHERE memory_id = ?").get(added.id as string)).toBeTruthy();

    // update：k1 改写且未失效
    const k1 = db.query(`SELECT * FROM memories WHERE id = 'k1'`).get() as Record<string, unknown>;
    expect(k1.content).toBe("更新后的内容");
    expect(k1.invalidated_at).toBeNull();

    // invalidate：k2 失效并记录原因
    const k2 = db.query(`SELECT * FROM memories WHERE id = 'k2'`).get() as Record<string, unknown>;
    expect(k2.invalidated_at).toBe(5000);
    expect(k2.invalidated_reason).toBe("已被取代");

    // 文档更新：画像 + 项目摘要（记录模型与提示词版本）
    const profile = store.getDoc("global:profile")!;
    expect(profile.content).toBe("新画像：偏好中文回复");
    expect(profile.model).toBe("glm-5");
    expect(profile.promptVersion).toBe("v1");
    const summary = store.getDoc("project:proj-1:summary")!;
    expect(summary.content).toBe("项目一摘要");
    expect(summary.scope).toBe("project");
    expect(summary.projectId).toBe("proj-1");

    // 修订快照
    const revs = store.listRevisions();
    expect(revs).toHaveLength(1);
    expect(revs[0].id).toBe(outcome.revisionId!);
    expect(revs[0].kind).toBe("consolidation");

    // 任务状态：cursor / success 落库
    const task = store.getTaskState();
    expect(task.lastSuccessAt).toBe(5000);
    expect(task.consolidationCursor).not.toBeNull();

    // system 用只读合并提示词
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0].system).toBe(CONSOLIDATION_PROMPT);
    expect(runner.requests[0].model).toBe("glm-5");
  } finally {
    db.close();
  }
});

test("编造来源 id → failed，全库快照前后一致", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k1", "旧知识");
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "add", projectId: "proj-1", title: "新知识", content: "内容", tags: [], sources: ["s-ghost"] },
      ],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("s-ghost");
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("add 的 projectId 与来源会话项目不一致 → failed", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "add", projectId: "proj-2", title: "跨项目知识", content: "内容", tags: [], sources: ["s1"] },
      ],
    });
    const ctx = makeCtx(db, fakeRunner(plan));
    // proj-2 本身是合法项目（存在性校验能过），但 s1 属 proj-1 → 违反"与来源项目一致"
    ctx.projects.push({ projectId: "proj-2", projectName: "项目二", existingKnowledge: [], userNotes: "" });
    const outcome = await consolidate(ctx);
    expect(outcome.status).toBe("failed");
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("project_summaries 引用范围外项目（往别的项目塞摘要）→ failed", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [{ projectId: "proj-other", content: "不该存在的摘要", sources: ["s1"] }],
      knowledge_ops: [],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("failed");
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("locked=1 条目被 update / invalidate → 均拒绝且条目原样", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k3", "用户锁定知识", { locked: true });
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const mk = (kind: "update" | "invalidate"): string =>
      JSON.stringify({
        profile: null,
        project_summaries: [],
        knowledge_ops: [
          kind === "update"
            ? { op: "update", id: "k3", content: "改写锁定条目", sources: ["s1"] }
            : { op: "invalidate", id: "k3", reason: "失效锁定条目" },
        ],
      });
    const o1 = await consolidate(makeCtx(db, fakeRunner(mk("update"))));
    expect(o1.status).toBe("failed");
    const o2 = await consolidate(makeCtx(db, fakeRunner(mk("invalidate"))));
    expect(o2.status).toBe("failed");
    const k3 = db.query(`SELECT * FROM memories WHERE id = 'k3'`).get() as Record<string, unknown>;
    expect(k3.content).toBe("用户锁定知识");
    expect(k3.invalidated_at).toBeNull();
  } finally {
    db.close();
  }
});

test("画像正文超过 PROFILE_MAX_CHARS → 拒绝", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: { content: "长".repeat(PROFILE_MAX_CHARS + 1), sources: ["s1"] },
      project_summaries: [],
      knowledge_ops: [],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain(String(PROFILE_MAX_CHARS));
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("画像引用非 interactive / 未标记 interactive 的来源 → 拒绝", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const plan = JSON.stringify({
      profile: { content: "画像内容", sources: ["s1"] },
      project_summaries: [],
      knowledge_ops: [],
    });
    // interactive: false（调度器等非本地交互来源）
    const ctx1 = makeCtx(db, fakeRunner(plan));
    ctx1.newExtractions[0].interactive = false;
    expect((await consolidate(ctx1)).status).toBe("failed");
    // interactive 字段缺省（T8 未标记时默认不可引用）
    const ctx2 = makeCtx(db, fakeRunner(plan));
    delete ctx2.newExtractions[0].interactive;
    expect((await consolidate(ctx2)).status).toBe("failed");
  } finally {
    db.close();
  }
});

test("一次 invalidate 超过活跃知识 30%（4 条失 2 条）→ held 且无任何落库", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k1", "一");
    insertKnowledge(db, "k2", "二");
    insertKnowledge(db, "k3", "三");
    insertKnowledge(db, "k4", "四");
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "invalidate", id: "k1", reason: "过时" },
        { op: "invalidate", id: "k2", reason: "过时" },
      ],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("held");
    expect(outcome.proposal).toBeTruthy();
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("一次 add 超过 100 条 → held", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const ops = Array.from({ length: 101 }, (_, i) => ({
      op: "add",
      projectId: "proj-1",
      title: `条目${i}`,
      content: `结论${i}`,
      tags: [],
      sources: ["s1"],
    }));
    const plan = JSON.stringify({ profile: null, project_summaries: [], knowledge_ops: ops });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("held");
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("知识正文超过 KNOWLEDGE_CONTENT_MAX_CHARS → 按上限截断而非整次失败", async () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "add", projectId: "proj-1", title: "长文条目", content: "长".repeat(KNOWLEDGE_CONTENT_MAX_CHARS + 1), tags: [], sources: ["s1"] },
      ],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("ok");
    const saved = db.query("SELECT content FROM memories WHERE kind='knowledge' ORDER BY created_at DESC LIMIT 1").get() as { content: string };
    expect(saved.content.length).toBeLessThanOrEqual(KNOWLEDGE_CONTENT_MAX_CHARS);
    expect(saved.content.endsWith("…") || saved.content.length <= KNOWLEDGE_CONTENT_MAX_CHARS).toBe(true);
  } finally {
    db.close();
  }
});

test("update 目标不存在 / 目标已失效 → 拒绝", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k5", "已失效知识", { invalidated: true });
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const mk = (id: string): string =>
      JSON.stringify({
        profile: null,
        project_summaries: [],
        knowledge_ops: [{ op: "update", id, content: "改写", sources: ["s1"] }],
      });
    expect((await consolidate(makeCtx(db, fakeRunner(mk("nope"))))).status).toBe("failed");
    expect((await consolidate(makeCtx(db, fakeRunner(mk("k5"))))).status).toBe("failed");
  } finally {
    db.close();
  }
});

test("merge：两近重复条目合并为新行，旧行失效且来源合并去重", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k1", "重复知识一");
    insertKnowledge(db, "k2", "重复知识二");
    insertKnowledge(db, "k3", "旁观知识三"); // 凑活跃数，避免触发 30% 失效阈值
    insertKnowledge(db, "k4", "旁观知识四");
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    seedSession(store, "s2", "proj-1");
    store.setSources("k1", [{ type: "session", id: "s1" }]);
    store.setSources("k2", [{ type: "session", id: "s2" }]);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "merge", sourceIds: ["k1", "k2"], title: "合并后的知识", content: "合并内容", sources: ["s1"] },
      ],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("ok");

    const merged = db.query(`SELECT * FROM memories WHERE title = '合并后的知识'`).get() as Record<string, unknown>;
    expect(merged).toBeTruthy();
    expect(merged.project_id).toBe("proj-1");
    // 新行来源 = 旧行来源 ∪ 本次来源（s1 去重）
    const srcs = store.getSources(merged.id as string).map((s) => s.id).sort();
    expect(srcs).toEqual(["s1", "s2"]);
    // 旧行失效，原因指向新行
    const k1 = db.query(`SELECT * FROM memories WHERE id = 'k1'`).get() as Record<string, unknown>;
    expect(k1.invalidated_at).toBe(5000);
    expect(String(k1.invalidated_reason)).toContain(merged.id as string);
    const k2 = db.query(`SELECT * FROM memories WHERE id = 'k2'`).get() as Record<string, unknown>;
    expect(k2.invalidated_at).toBe(5000);
  } finally {
    db.close();
  }
});

test("merge 的 sourceIds 跨项目（不同项目行）→ failed 且无落库", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "kA", "项目一知识", { projectId: "proj-1" });
    insertKnowledge(db, "kB", "项目二知识", { projectId: "proj-2" });
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    seedSession(store, "s2", "proj-2");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "merge", sourceIds: ["kA", "kB"], title: "跨界合并", content: "融合内容", sources: ["s1"] },
      ],
    });
    const ctx = makeCtx(db, fakeRunner(plan));
    // proj-2 是合法项目，跨项目污染必须被守卫拒绝而不是静默跟随首行归属
    ctx.projects.push({ projectId: "proj-2", projectName: "项目二", existingKnowledge: [], userNotes: "" });
    const outcome = await consolidate(ctx);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("跨项目");
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("merge 的 sourceIds 含 global 知识行 → failed（全局不能出现 knowledge）", async () => {
  const db = makeDb();
  try {
    // v4 迁移对存量 global 知识标 legacy 保持活跃，merge 命中它不得再生 global knowledge 行
    insertKnowledge(db, "g1", "全局遗留知识", { scope: "global" });
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = dbSnapshot(db);
    const plan = JSON.stringify({
      profile: null,
      project_summaries: [],
      knowledge_ops: [
        { op: "merge", sourceIds: ["g1"], title: "全局合并", content: "融合内容", sources: ["s1"] },
      ],
    });
    const outcome = await consolidate(makeCtx(db, fakeRunner(plan)));
    expect(outcome.status).toBe("failed");
    expect(dbSnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("update / merge 引用跨项目会话来源 → failed", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k1", "项目一知识一");
    insertKnowledge(db, "k2", "项目一知识二");
    insertKnowledge(db, "k3", "旁观知识三");
    insertKnowledge(db, "k4", "旁观知识四");
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    seedSession(store, "s2", "proj-2"); // proj-2 的合法会话，但目标是 proj-1 的知识
    const mk = (kind: "update" | "merge"): string =>
      JSON.stringify({
        profile: null,
        project_summaries: [],
        knowledge_ops: [
          kind === "update"
            ? { op: "update", id: "k1", content: "改写", sources: ["s2"] }
            : { op: "merge", sourceIds: ["k1", "k2"], title: "合并", content: "融合内容", sources: ["s2"] },
        ],
      });
    const o1 = await consolidate(makeCtx(db, fakeRunner(mk("update"))));
    expect(o1.status).toBe("failed");
    expect(o1.error).toContain("不一致");
    const o2 = await consolidate(makeCtx(db, fakeRunner(mk("merge"))));
    expect(o2.status).toBe("failed");
    expect(o2.error).toContain("不一致");
    // 无落库：k1/k2 未被改写或失效
    const k1 = db.query(`SELECT * FROM memories WHERE id = 'k1'`).get() as Record<string, unknown>;
    expect(k1.content).toBe("项目一知识一");
    expect(k1.invalidated_at).toBeNull();
    const k2 = db.query(`SELECT * FROM memories WHERE id = 'k2'`).get() as Record<string, unknown>;
    expect(k2.invalidated_at).toBeNull();
  } finally {
    db.close();
  }
});

test("parseConsolidationOutput：非法 JSON / 空输出 / 未知 op 抛错", () => {
  expect(() => parseConsolidationOutput("这不是 JSON")).toThrow();
  expect(() => parseConsolidationOutput("")).toThrow();
  expect(() => parseConsolidationOutput('{"knowledge_ops":[{"op":"nonsense"}]}')).toThrow();
});

test("合并后 restoreRevision：知识/文档/来源回到合并前", async () => {
  const db = makeDb();
  try {
    insertKnowledge(db, "k1", "旧知识一");
    insertKnowledge(db, "k2", "旧知识二");
    insertKnowledge(db, "k3", "旁观知识三");
    insertKnowledge(db, "k4", "旁观知识四");
    const store = new CurationStore(db);
    seedSession(store, "s1", "proj-1");
    const before = memorySnapshot(db);

    const outcome = await consolidate(makeCtx(db, fakeRunner(LEGAL_PLAN)));
    expect(outcome.status).toBe("ok");
    expect(outcome.revisionId).toBeTruthy();
    // 合并确实改变了库
    expect(memorySnapshot(db)).not.toBe(before);

    store.restoreRevision(outcome.revisionId!);
    expect(memorySnapshot(db)).toBe(before);
  } finally {
    db.close();
  }
});

test("parseConsolidationOutput 兼容代码块包裹与前后解释文字", () => {
  const obj = { profile: null, project_summaries: [], knowledge_ops: [] };
  const text = "整理结果：\n```json\n" + JSON.stringify(obj) + "\n```";
  const parsed = parseConsolidationOutput(text);
  expect(parsed.profile).toBeNull();
  expect(parsed.knowledgeOps).toEqual([]);
});
