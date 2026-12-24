// 统一混合检索（任务 7）测试：searchCuratedMemory = 知识/画像条目（searchHybrid）
// + 会话摘要（memory_sessions）双通道。
//
// 覆盖：
// - 双通道同时命中、sourceType 区分；
// - 默认范围（全局 + 当前项目 projectScope，不跨项目）；
// - 归档 / 失效知识默认不返回；archivedOnly / includeArchived / includeInvalidated 兼容开关；
// - semanticEnabled:false 仍按词法命中；全库零向量视为语义不可用（降级词法，确定性）；
// - kinds 白名单（工具层默认排除旧执行流水）；
// - offset/limit 翻页与 hasMore 口径、totalMatched 真实命中总数；
// - 使用信号：会话命中记 usage_count 弱使用，知识命中走 dao 的 touchHits；
// - MemoryStore.search 复用同一服务且结果带 sourceType（在 memory-store.test.ts）。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/memory/schema";
import { MemoryDao } from "../src/memory/dao";
import { CurationStore } from "../src/memory/curation/store";
import { searchCuratedMemory } from "../src/memory/curation/search";
import {
  loadVectorExtension,
  initVectorColumn,
  refreshQuantizedIndex,
} from "../src/memory/vector-ext";
import { indexPendingMemories } from "../src/memory/vector-index";
import {
  probeModelAvailability,
  registerModelGateFailure,
} from "./helpers/model-gate";

// 模型可用性门：只有「断言依赖语义通道真的产出候选」的用例挂门（与
// memory-tools.test.ts / memory-hybrid-search.test.ts 同款三态约定）。
const gate = await probeModelAvailability();
registerModelGateFailure(gate, "memory-curation-search.test");
const modelUnavailable = gate.status !== "available";

if (modelUnavailable) {
  console.warn(
    `[memory-curation-search.test] ${gate.detail}\n` +
      "  词法/过滤/翻页用例不依赖模型，照常执行。",
  );
}

const NOW = 1_700_000_000_000;

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  return db;
}

function seedKnowledge(
  db: Database,
  opts: {
    content: string;
    projectId?: string | null;
    scope?: "global" | "project";
  },
): string {
  const dao = new MemoryDao(db);
  const scope = opts.scope ?? (opts.projectId ? "project" : "global");
  return dao.insert({
    kind: "knowledge",
    target: "memory",
    scope,
    projectId: scope === "project" ? (opts.projectId ?? null) : null,
    content: opts.content,
    source: "test",
  }).id;
}

function seedSession(
  db: Database,
  opts: {
    sessionId: string;
    projectId?: string | null;
    summary: string;
    status?: "pending" | "extracted" | "failed" | "skipped" | "polluted" | "pruned";
    rawMemory?: string;
    updatedAt?: number;
  },
): string {
  db.run(
    `INSERT INTO memory_sessions (session_id, source_type, source_ref, project_id, status, raw_memory, session_summary, keywords, usage_count, created_at, updated_at)
     VALUES (?, 'session', '', ?, ?, ?, ?, '', 0, ?, ?)`,
    [opts.sessionId, opts.projectId ?? null, opts.status ?? "extracted", opts.rawMemory ?? "", opts.summary, opts.updatedAt ?? NOW, opts.updatedAt ?? NOW],
  );
  return opts.sessionId;
}

function sessionUsage(db: Database, sessionId: string): number {
  return (
    db.query("SELECT usage_count AS n FROM memory_sessions WHERE session_id = ?").get(sessionId) as {
      n: number;
    }
  ).n;
}

// ===== 双通道与默认过滤 =====

/** 统一入口的简写：db 固定第一个参数，减少用例样板 */
function search(db: Database, input: Omit<Parameters<typeof searchCuratedMemory>[0], "db">) {
  return searchCuratedMemory({ db, ...input });
}

test("知识 + 会话双通道同时命中，sourceType 区分且字段齐全", async () => {
  const db = makeDb();
  const kId = seedKnowledge(db, { projectId: "proj-1", content: "部署演练质量检查清单" });
  const sId = seedSession(db, {
    sessionId: "sess-1",
    projectId: "proj-1",
    summary: "会话摘要：质量检查与上线演练",
  });

  const res = await search(db, { query: "质量检查", projectScope: "proj-1", limit: 10 });
  const sources = res.hits.map((h) => h.sourceType).sort();
  expect(sources).toEqual(["knowledge", "session"]);
  expect(res.hits.find((h) => h.sourceType === "knowledge")!.id).toBe(kId);
  expect(res.hits.find((h) => h.sourceType === "session")!.id).toBe(sId);

  // 字段契约：id/title/snippet/content/projectId/scope/updatedAt/score/archived
  for (const h of res.hits) {
    expect(typeof h.id).toBe("string");
    expect(typeof h.title).toBe("string");
    expect(h.snippet.length).toBeGreaterThan(0);
    expect(h.content!.length).toBeGreaterThan(0);
    expect(h.projectId).toBe("proj-1");
    expect(h.scope).toBe("project");
    expect(typeof h.updatedAt).toBe("number");
    expect(h.score).toBeGreaterThan(0);
    expect(h.archived).toBe(false);
  }
  // totalMatched 是两通道真实命中总数（各 1 条）
  expect(res.totalMatched).toBe(2);
  expect(res.hasMore).toBe(false);

  // 使用信号：会话命中记弱使用；知识命中由 dao 的 touchHits 记账
  // memory_sessions 为历史只读表：命中会话不再写 usage_count
  expect(sessionUsage(db, "sess-1")).toBe(0);
  expect(new MemoryDao(db).getById(kId)!.useCount).toBe(1);
  db.close();
});

test("scope=global 时忽略同时传入的 projectId（当前打开项目不干扰全局检索）", async () => {
  const db = makeDb();
  const kId = seedKnowledge(db, { content: "全局知识锚点蓝鲸" });
  const sId = seedSession(db, { sessionId: "sess-g", projectId: null, summary: "全局会话摘要蓝鲸" });
  seedKnowledge(db, { projectId: "proj-1", content: "项目知识蓝鲸" });
  const res = await search(db, { query: "蓝鲸", scope: "global", projectId: "proj-1", limit: 10 });
  expect(res.hits.map((h) => h.sourceType).sort()).toEqual(["knowledge", "session"]);
  expect(res.hits.find((h) => h.sourceType === "knowledge")!.id).toBe(kId);
  expect(res.hits.find((h) => h.sourceType === "session")!.id).toBe(sId);
});

test("默认范围不跨项目：别的项目知识与会话不返回（projectScope 收窄）", async () => {
  const db = makeDb();
  seedKnowledge(db, { projectId: "proj-1", content: "本项目质量检查条目" });
  seedKnowledge(db, { projectId: "proj-2", content: "别项目质量检查条目" });
  seedSession(db, { sessionId: "s-1", projectId: "proj-1", summary: "本项目质量检查会话" });
  seedSession(db, { sessionId: "s-2", projectId: "proj-2", summary: "别项目质量检查会话" });

  const res = await search(db, { query: "质量检查", projectScope: "proj-1", limit: 10 });
  expect(res.hits.every((h) => h.projectId === "proj-1")).toBe(true);
  expect(res.hits.map((h) => h.id).sort()).toEqual(["s-1"].concat([res.hits.find((h) => h.sourceType === "knowledge")!.id]).sort());
  expect(res.totalMatched).toBe(2);
  db.close();
});

test("失效（invalidated_at）与归档知识默认不返回；pending 会话不返回", async () => {
  const db = makeDb();
  const store = new CurationStore(db);
  const active = seedKnowledge(db, { projectId: "proj-1", content: "存活的质量检查条目" });
  const archived = seedKnowledge(db, { projectId: "proj-1", content: "归档的质量检查条目" });
  const invalidated = seedKnowledge(db, { projectId: "proj-1", content: "失效的质量检查条目" });
  new MemoryDao(db).archive(archived);
  db.run("UPDATE memories SET invalidated_at = ?, invalidated_reason = ?, updated_at = ? WHERE id = ?", [NOW, "已被新结论取代", NOW, invalidated]);
  seedSession(db, { sessionId: "s-pending", projectId: "proj-1", summary: "待提取质量检查", status: "pending" });
  seedSession(db, { sessionId: "s-ok", projectId: "proj-1", summary: "已提取质量检查会话" });

  const res = await search(db, { query: "质量检查", projectScope: "proj-1", limit: 10 });
  const ids = res.hits.map((h) => h.id);
  expect(ids).toContain(active);
  expect(ids).toContain("s-ok");
  expect(ids).not.toContain(archived);
  expect(ids).not.toContain(invalidated);
  expect(ids).not.toContain("s-pending");
  db.close();
});

// ===== UI 兼容开关（archivedOnly / includeArchived / includeInvalidated）=====

test("archivedOnly 只看归档知识且会话通道关闭；includeArchived 归档+活跃+会话", async () => {
  const db = makeDb();
  seedKnowledge(db, { projectId: "proj-1", content: "活跃质量检查条目" });
  const archived = seedKnowledge(db, { projectId: "proj-1", content: "归档质量检查条目" });
  new MemoryDao(db).archive(archived);
  seedSession(db, { sessionId: "s-1", projectId: "proj-1", summary: "质量检查会话" });

  const onlyArchived = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 10,
    archivedOnly: true,
  });
  expect(onlyArchived.hits.map((h) => h.id)).toEqual([archived]);
  expect(onlyArchived.hits.every((h) => h.archived && h.sourceType === "knowledge")).toBe(true);

  const withArchived = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 10,
    includeArchived: true,
  });
  expect(withArchived.hits.map((h) => h.id).sort()).toEqual(
    [archived, "s-1"].concat([withArchived.hits.find((h) => h.sourceType === "knowledge" && !h.archived)!.id]).sort(),
  );
  db.close();
});

test("includeInvalidated 为 UI 展示兼容放行失效条目（默认仍排除）", async () => {
  const db = makeDb();
  const store = new CurationStore(db);
  const invalidated = seedKnowledge(db, { projectId: "proj-1", content: "失效质量检查条目" });
  db.run("UPDATE memories SET invalidated_at = ?, invalidated_reason = ?, updated_at = ? WHERE id = ?", [NOW, "被取代", NOW, invalidated]);

  expect((await search(db, { query: "质量检查", projectScope: "proj-1", limit: 10 })).hits).toHaveLength(0);
  const withInvalidated = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 10,
    includeInvalidated: true,
  });
  expect(withInvalidated.hits.map((h) => h.id)).toEqual([invalidated]);
  db.close();
});

// ===== scope 三形态（工具收窄 / 显式 global / UI 跨域）=====

test("scope=global 只返回全局知识与全局会话；无 scope 无 projectScope 是跨域", async () => {
  const db = makeDb();
  const gK = seedKnowledge(db, { scope: "global", content: "全局质量检查约定" });
  seedKnowledge(db, { projectId: "proj-1", content: "项目质量检查条目" });
  const gS = seedSession(db, { sessionId: "s-global", projectId: null, summary: "全局质量检查纪要" });
  seedSession(db, { sessionId: "s-p1", projectId: "proj-1", summary: "项目质量检查纪要" });

  const globalOnly = await search(db, { query: "质量检查", scope: "global", limit: 10 });
  expect(globalOnly.hits.map((h) => h.id).sort()).toEqual([gK, gS].sort());
  expect(globalOnly.hits.every((h) => h.scope === "global")).toBe(true);

  const projectOnly = await search(db, {
    query: "质量检查",
    scope: "project",
    projectId: "proj-1",
    limit: 10,
  });
  expect(projectOnly.hits.map((h) => h.id).sort()).toEqual(
    [projectOnly.hits.find((h) => h.sourceType === "knowledge")!.id, "s-p1"].sort(),
  );

  // UI 跨域：全局 + 所有项目
  const all = await search(db, { query: "质量检查", limit: 10 });
  expect(all.hits).toHaveLength(4);
  expect(all.totalMatched).toBe(4);
  db.close();
});

// ===== kinds 白名单与 semanticEnabled =====

test("kinds 白名单生效：execution 只出显式检索，默认工具口径排除执行流水", async () => {
  const db = makeDb();
  const kId = seedKnowledge(db, { projectId: "proj-1", content: "质量检查结论" });
  const eId = seedKnowledge(db, {
    projectId: "proj-1",
    content: "质量检查执行流水记录",
  });
  db.run("UPDATE memories SET kind = 'execution' WHERE id = ?", [eId]);

  const knowledgeAndProfile = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 10,
    kinds: ["knowledge", "profile"],
    includeSessions: false,
  });
  expect(knowledgeAndProfile.hits.map((h) => h.id)).toEqual([kId]);

  const executionOnly = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 10,
    kinds: ["execution"],
    includeSessions: false,
  });
  expect(executionOnly.hits.map((h) => h.id)).toEqual([eId]);
  db.close();
});

test("semanticEnabled:false 仍按词法命中知识与会话", async () => {
  const db = makeDb();
  seedKnowledge(db, { projectId: "proj-1", content: "部署演练质量检查清单" });
  seedSession(db, { sessionId: "s-1", projectId: "proj-1", summary: "质量检查与上线演练" });

  const res = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 10,
    semanticEnabled: false,
  });
  expect(res.hits.map((h) => h.sourceType).sort()).toEqual(["knowledge", "session"]);
  db.close();
});

test("全库零向量（回填未跑）语义视为不可用：词法命中照常返回", async () => {
  const db = makeDb();
  seedKnowledge(db, { projectId: "proj-1", content: "发版流程质量检查" });
  seedSession(db, { sessionId: "s-1", projectId: "proj-1", summary: "质量检查会话" });

  // semanticEnabled 不传（默认开）：库里没有任何 embedding，语义通道必然 0 召回，
  // 统一检索不得因此返回空——降级词法，确定性成立（不依赖模型是否可用）。
  const res = await search(db, { query: "质量检查", projectScope: "proj-1", limit: 10 });
  expect(res.hits.map((h) => h.sourceType).sort()).toEqual(["knowledge", "session"]);
  db.close();
});

// ===== 语义通道（模型门）=====

// 自包含夹具：带 embedding 的知识 + 会话摘要，语义相关不同词查询同时命中两类。
async function semanticFixture() {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  loadVectorExtension(db);
  initVectorColumn(db);
  const dao = new MemoryDao(db);
  dao.insert({
    kind: "knowledge",
    target: "memory",
    scope: "project",
    projectId: "proj-1",
    content: "发版流程需要先跑单元测试和四层测试",
    source: "agent",
  });
  await indexPendingMemories(dao);
  refreshQuantizedIndex(db);
  seedSession(db, {
    sessionId: "s-check",
    projectId: "proj-1",
    summary: "上线前质量检查清单演练",
  });
  return db;
}

test.skipIf(modelUnavailable)(
  "语义相关不同词查询：知识（语义）+ 会话（词法）同时命中",
  async () => {
    const db = await semanticFixture();
    // 该查询与知识正文无任何共同 bigram（词法零命中）→ 知识命中只能来自语义通道；
    // 会话摘要含「质量检查」字面 → LIKE 命中。
    const res = await searchCuratedMemory({
      db,
      query: "质量检查",
      projectScope: "proj-1",
      limit: 10,
    });
    const k = res.hits.find((h) => h.sourceType === "knowledge");
    const s = res.hits.find((h) => h.sourceType === "session");
    expect(k!.content).toContain("发版流程需要先跑单元测试");
    // 语义通道融合分数按首位归一，知识侧首位为 1（searchHybrid 契约）
    expect(k!.score).toBe(1);
    expect(s!.id).toBe("s-check");
    db.close();
  },
);

// ===== 翻页与 totalMatched =====

test("offset/limit 翻页：知识在前会话在后，不重不漏，hasMore 按拉满口径", async () => {
  const db = makeDb();
  for (const c of ["质量检查甲", "质量检查乙", "质量检查丙"]) {
    seedKnowledge(db, { projectId: "proj-1", content: c });
  }
  seedSession(db, { sessionId: "s-1", projectId: "proj-1", summary: "质量检查会话一", updatedAt: NOW });
  seedSession(db, { sessionId: "s-2", projectId: "proj-1", summary: "质量检查会话二", updatedAt: NOW + 1 });

  const page1 = await search(db, { query: "质量检查", projectScope: "proj-1", limit: 3 });
  expect(page1.hits.map((h) => h.sourceType)).toEqual(["knowledge", "knowledge", "knowledge"]);
  expect(page1.hasMore).toBe(true);
  expect(page1.totalMatched).toBe(5); // 3 知识 + 2 会话，真实总数

  const page2 = await search(db, {
    query: "质量检查",
    projectScope: "proj-1",
    limit: 3,
    offset: 3,
  });
  expect(page2.hits.map((h) => h.sourceType)).toEqual(["session", "session"]);
  expect(page2.hasMore).toBe(false);
  expect(page2.totalMatched).toBe(5);

  const ids = [...page1.hits, ...page2.hits].map((h) => h.id);
  expect(new Set(ids).size).toBe(5);
  db.close();
});

test("空查询返回空结果", async () => {
  const db = makeDb();
  seedKnowledge(db, { projectId: "proj-1", content: "质量检查条目" });
  for (const q of ["", "   "]) {
    const res = await search(db, { query: q, projectScope: "proj-1", limit: 10 });
    expect(res).toEqual({ hits: [], totalMatched: 0, hasMore: false });
  }
  db.close();
});
