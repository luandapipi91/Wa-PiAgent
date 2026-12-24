// 整理存储层（CurationStore）单测。
// 造库方式同 migration-v4 测试：:memory: 库 + SCHEMA_SQL 全新建库（含 v4 六张新表），
// 不走迁移路径——本层只依赖表结构，不依赖存量数据。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/memory/schema";
import { bigram } from "../src/memory/bigram";
import { CurationStore } from "../src/memory/curation/store";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  return db;
}

/** 手写一条 knowledge 记忆（只填必要列，其余吃表默认值） */
function insertKnowledge(
  db: Database,
  id: string,
  content: string,
  opts: { updatedAt?: number; projectId?: string | null } = {},
): void {
  db.run(
    `INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source, created_at, updated_at)
     VALUES (?, 'knowledge', 'memory', 'project', ?, ?, '知识', '', 'agent', ?, ?)`,
    [id, opts.projectId ?? "proj-1", content, opts.updatedAt ?? 100, opts.updatedAt ?? 100],
  );
}

test("upsertDoc：同一 docKey 两次写入 revision 递增，getDoc 返回最新内容", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const r1 = store.upsertDoc({
      docKey: "global:profile",
      scope: "global",
      projectId: null,
      content: "第一版画像",
      model: "m1",
      promptVersion: "p1",
    });
    expect(r1.revision).toBe(1);

    const r2 = store.upsertDoc({
      docKey: "global:profile",
      scope: "global",
      projectId: null,
      content: "第二版画像",
      model: "m2",
      promptVersion: "p2",
    });
    expect(r2.revision).toBe(2);

    const doc = store.getDoc("global:profile");
    expect(doc).not.toBeNull();
    expect(doc!.content).toBe("第二版画像");
    expect(doc!.model).toBe("m2");
    expect(doc!.promptVersion).toBe("p2");
    expect(doc!.revision).toBe(2);
    expect(doc!.scope).toBe("global");
    expect(doc!.projectId).toBeNull();
    expect(doc!.updatedAt).toBeGreaterThan(0);

    // 未命中返回 null
    expect(store.getDoc("nope")).toBeNull();
  } finally {
    db.close();
  }
});

test("listDocs：global 与 project 各取各的，不串范围", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "g", model: null, promptVersion: null });
    store.upsertDoc({ docKey: "project:proj-1:summary", scope: "project", projectId: "proj-1", content: "p", model: null, promptVersion: null });

    expect(store.listDocs("global", null).map((d) => d.docKey)).toEqual(["global:profile"]);
    expect(store.listDocs("project", "proj-1").map((d) => d.docKey)).toEqual(["project:proj-1:summary"]);
    expect(store.listDocs("project", "proj-2")).toEqual([]);
  } finally {
    db.close();
  }
});

test("listRevisions 分页：offset/limit 按时间倒序切片，countRevisions 返回总数；无参仍返回全部", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = store.createRevision(i % 2 ? "manual" : "consolidation");
      // createRevision 用 Date.now，同毫秒会并列：改成严格递增保证分页边界确定
      db.run("UPDATE memory_revisions SET created_at = ? WHERE id = ?", [1_700_000_000_000 + i, id]);
      ids.push(id);
    }
    expect(store.countRevisions()).toBe(25);
    // 无参：全部，最新在前（内部前后对比用全量定位下一版）
    const all = store.listRevisions();
    expect(all).toHaveLength(25);
    expect(all[0].id).toBe(ids[24]);
    // 第一页 20 条：最新 20 条
    const p1 = store.listRevisions({ offset: 0, limit: 20 });
    expect(p1).toHaveLength(20);
    expect(p1[0].id).toBe(ids[24]);
    expect(p1[19].id).toBe(ids[5]);
    // 第二页：剩下 5 条
    expect(store.listRevisions({ offset: 20, limit: 20 }).map((r) => r.id)).toEqual([
      ids[4],
      ids[3],
      ids[2],
      ids[1],
      ids[0],
    ]);
    // 越界页 → 空
    expect(store.listRevisions({ offset: 100, limit: 20 })).toEqual([]);
  } finally {
    db.close();
  }
});

test("createRevision/restoreRevision：恢复文档与知识字段，notes 不被回滚覆盖，快照外新增行被清理", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    insertKnowledge(db, "k1", "项目用 bun 测试");
    store.setSources("k1", [{ type: "session", id: "s1" }]);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "画像 v1", model: null, promptVersion: null });

    const revId = store.createRevision("consolidation", { runId: "run-1", model: "glm-5", promptVersion: "v1" });

    // 破坏现场：改文档、写用户备注、改知识内容并标归档、新增知识行（非 locked + locked=1）、新增来源
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "画像 v2", model: "m2", promptVersion: "p2" });
    store.upsertDoc({ docKey: "global:notes", scope: "global", projectId: null, content: "用户手写备注", model: null, promptVersion: null });
    db.run("UPDATE memories SET content='被改过的知识', archived=1, updated_at=200 WHERE id='k1'");
    // 模拟回滚前内容已被嵌入：写入假 embedding/embed_meta，回滚后必须清空（防旧内容向量残留错配）
    db.run("UPDATE memories SET embedding=x'0011', embed_meta='{\"fingerprint\":\"stale\"}' WHERE id='k1'");
    db.run(
      `INSERT INTO memories (id, kind, target, scope, project_id, content, title, source, created_at, updated_at)
       VALUES ('k2','knowledge','memory','project','proj-1','快照后新增','新知识','agent',200,200)`,
    );
    // 用户手写（locked=1）知识：快照之后新建，不在任何快照里，回滚永不删除
    db.run(
      `INSERT INTO memories (id, kind, target, scope, project_id, content, title, source, created_at, updated_at, locked)
       VALUES ('k3','knowledge','memory','project','proj-1','用户手写知识','手写','agent',300,300,1)`,
    );
    // FTS 同步是写侧职责：手写 SQL 补一条 FTS 行，才能验证回滚不碰幸存行的 FTS
    db.run("INSERT INTO memories_fts (body, memory_id) VALUES (?, 'k3')", [bigram("手写 用户手写知识 ")]);
    store.setSources("k3", [{ type: "session", id: "s7" }]);
    store.setSources("k1", [
      { type: "session", id: "s1" },
      { type: "doc", id: "d9" },
    ]);

    store.restoreRevision(revId);

    // 文档恢复到快照内容
    const doc = store.getDoc("global:profile")!;
    expect(doc.content).toBe("画像 v1");
    expect(doc.model).toBeNull();
    // 用户备注永不被回滚覆盖：保持当前值
    expect(store.getDoc("global:notes")!.content).toBe("用户手写备注");
    // 知识字段恢复（content 回旧值、archived 归零）
    const k1 = db.query("SELECT content, archived, updated_at FROM memories WHERE id='k1'").get() as {
      content: string;
      archived: number;
      updated_at: number;
    };
    expect(k1.content).toBe("项目用 bun 测试");
    expect(k1.archived).toBe(0);
    expect(k1.updated_at).toBe(100);
    // 回滚恢复旧正文后向量已失效：embedding/embed_meta 被置 NULL，后台重算才会重新触发
    const k1Emb = db.query("SELECT embedding, embed_meta FROM memories WHERE id='k1'").get() as {
      embedding: unknown;
      embed_meta: unknown;
    };
    expect(k1Emb.embedding).toBeNull();
    expect(k1Emb.embed_meta).toBeNull();
    // 快照之后新增的行：非 locked 行被清理；locked=1 用户新建行幸存（k1 恢复 + k3 幸存 = 2）
    const n = db.query("SELECT COUNT(*) AS n FROM memories WHERE kind='knowledge'").get() as { n: number };
    expect(n.n).toBe(2);
    // locked=1 用户手写行：内容、锁标记、FTS、来源关联全部原样保留
    const k3 = db.query("SELECT content, locked FROM memories WHERE id='k3'").get() as {
      content: string;
      locked: number;
    };
    expect(k3.content).toBe("用户手写知识");
    expect(k3.locked).toBe(1);
    const k3Fts = db.query("SELECT body FROM memories_fts WHERE memory_id='k3'").get() as { body: string };
    expect(k3Fts.body).toBe(bigram("手写 用户手写知识 "));
    expect(store.getSources("k3")).toEqual([{ type: "session", id: "s7" }]);
    // FTS 与恢复后的正文同步（dao 层硬约束：改写 content/title/tags 必须同步 FTS）
    const fts = db.query("SELECT body FROM memories_fts WHERE memory_id='k1'").get() as { body: string };
    expect(fts.body).toBe(bigram("知识 项目用 bun 测试 "));
    // sources 恢复成快照时的关联
    expect(store.getSources("k1")).toEqual([{ type: "session", id: "s1" }]);
    // listRevisions 回读修订元数据（不含 snapshot）
    const revs = store.listRevisions();
    expect(revs).toHaveLength(1);
    expect(revs[0].id).toBe(revId);
    expect(revs[0].kind).toBe("consolidation");
    expect(revs[0].runId).toBe("run-1");
    expect(revs[0].model).toBe("glm-5");
    expect(revs[0].promptVersion).toBe("v1");
    expect(typeof revs[0].createdAt).toBe("number");

    // 快照中有而当前缺失的行：restore 时整行补插
    db.run("DELETE FROM memories WHERE id='k1'");
    store.restoreRevision(revId);
    const back = db.query("SELECT content, kind, scope FROM memories WHERE id='k1'").get() as {
      content: string;
      kind: string;
      scope: string;
    };
    expect(back.content).toBe("项目用 bun 测试");
    expect(back.kind).toBe("knowledge");
    expect(back.scope).toBe("project");
    // 第二次回滚：locked=1 行依然幸存，不被两次回滚中的任何一次抹掉
    const n2 = db.query("SELECT COUNT(*) AS n FROM memories WHERE kind='knowledge'").get() as { n: number };
    expect(n2.n).toBe(2);
    expect(store.getSources("k3")).toEqual([{ type: "session", id: "s7" }]);
  } finally {
    db.close();
  }
});

test("restoreRevision：修订不存在或快照损坏时抛错", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    expect(() => store.restoreRevision("no-such-id")).toThrow();

    // 手工插一条坏快照
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('bad', 1, 'manual', '{not-json')");
    expect(() => store.restoreRevision("bad")).toThrow(/损坏/);
  } finally {
    db.close();
  }
});

test("getTaskState 默认 paused=false / curationModel=null；updateTaskState 持久化且只动 patch 字段", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const def = store.getTaskState();
    expect(def.paused).toBe(false);
    expect(def.curationModel).toBeNull();
    expect(def.consecutiveFailures).toBe(0);
    expect(def.lastScanAt).toBeNull();

    const next = store.updateTaskState({ paused: true, curationModel: "glm-5" });
    expect(next.paused).toBe(true);
    expect(next.curationModel).toBe("glm-5");

    // 从库里重读，确认持久化
    const again = store.getTaskState();
    expect(again.paused).toBe(true);
    expect(again.curationModel).toBe("glm-5");

    // 部分 patch 不影响其他字段
    store.updateTaskState({ lastError: "boom", consecutiveFailures: 2 });
    const s3 = store.getTaskState();
    expect(s3.paused).toBe(true);
    expect(s3.curationModel).toBe("glm-5");
    expect(s3.lastError).toBe("boom");
    expect(s3.consecutiveFailures).toBe(2);
  } finally {
    db.close();
  }
});

test("upsertSession：冲突时更新 summary/extractedThrough，不新增行，created_at 保留", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const base = {
      sessionId: "s1",
      sourceType: "session" as const,
      sourceRef: "ref-1",
      projectId: null,
      status: "extracted" as const,
      rawMemory: "raw",
      sessionSummary: "v1",
      keywords: "k",
      extractedThrough: null,
      usageCount: 0,
      lastUsedAt: null,
      model: "m",
      promptVersion: "p",
      error: null,
      createdAt: 100,
      updatedAt: 100,
    };
    store.upsertSession(base);
    store.upsertSession({ ...base, sessionSummary: "v2", extractedThrough: "run-9", updatedAt: 200 });

    const cnt = db.query("SELECT COUNT(*) AS n FROM memory_sessions").get() as { n: number };
    expect(cnt.n).toBe(1);

    const s = store.getSession("s1")!;
    expect(s.sessionSummary).toBe("v2");
    expect(s.extractedThrough).toBe("run-9");
    expect(s.createdAt).toBe(100); // 首次创建时间不被覆盖
    expect(s.updatedAt).toBe(200);
    expect(store.getSession("missing")).toBeNull();

    // listSessions 按 status 过滤 + limit
    store.upsertSession({ ...base, sessionId: "s2", status: "failed", error: "x" });
    expect(store.listSessions({ status: "extracted" }).map((r) => r.sessionId)).toEqual(["s1"]);
    expect(store.listSessions({ status: "failed" }).map((r) => r.sessionId)).toEqual(["s2"]);
    expect(store.listSessions().length).toBe(2);
    expect(store.listSessions({ limit: 1 }).length).toBe(1);
  } finally {
    db.close();
  }
});

test("startRun/finishRun：落库并回读（进行中 running → 终态 ok）", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const run = store.startRun("timer", "glm-5", "v1");
    expect(run.trigger).toBe("timer");
    expect(run.model).toBe("glm-5");
    expect(run.promptVersion).toBe("v1");
    expect(run.finishedAt).toBeNull();

    // store 不提供 getRun，直接查库回读
    const row = db.query("SELECT * FROM memory_runs WHERE id=?").get(run.id) as {
      trigger: string;
      status: string;
      finished_at: number | null;
      sessions_processed: number;
      prompt_version: string;
    };
    expect(row.trigger).toBe("timer");
    expect(row.status).toBe("running");
    expect(row.finished_at).toBeNull();
    expect(row.sessions_processed).toBe(0);
    expect(row.prompt_version).toBe("v1");

    store.finishRun(run.id, {
      status: "ok",
      finishedAt: 123,
      sessionsProcessed: 3,
      tokensIn: 10,
      tokensOut: 20,
      revisionId: "rev-1",
    });
    const row2 = db
      .query("SELECT status, finished_at, sessions_processed, tokens_in, tokens_out, revision_id FROM memory_runs WHERE id=?")
      .get(run.id) as {
      status: string;
      finished_at: number;
      sessions_processed: number;
      tokens_in: number;
      tokens_out: number;
      revision_id: string;
    };
    expect(row2.status).toBe("ok");
    expect(row2.finished_at).toBe(123);
    expect(row2.sessions_processed).toBe(3);
    expect(row2.tokens_in).toBe(10);
    expect(row2.tokens_out).toBe(20);
    expect(row2.revision_id).toBe("rev-1");
  } finally {
    db.close();
  }
});

test("setSources/getSources：整组替换，互不残留", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.setSources("m1", [
      { type: "session", id: "s1" },
      { type: "doc", id: "d1" },
    ]);
    expect(store.getSources("m1")).toEqual([
      { type: "session", id: "s1" },
      { type: "doc", id: "d1" },
    ]);
    // 整组替换：旧关联清掉
    store.setSources("m1", [{ type: "session", id: "s2" }]);
    expect(store.getSources("m1")).toEqual([{ type: "session", id: "s2" }]);
    // 无关联返回空数组
    expect(store.getSources("m2")).toEqual([]);
    // 重复写入同组幂等（主键冲突忽略）
    store.setSources("m1", [
      { type: "session", id: "s2" },
      { type: "session", id: "s2" },
    ]);
    expect(store.getSources("m1")).toEqual([{ type: "session", id: "s2" }]);
  } finally {
    db.close();
  }
});

// ---- 2026-12-23 后续改进：memory_runs.detail 产出明细列 ----

test("finishRun 写 detail JSON 列；listRuns 返回解析后的 detail；无 detail 的历史运行为 null", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const legacy = store.startRun("timer", "m", "v");
    store.finishRun(legacy.id, { status: "ok", finishedAt: 1 });
    const r1 = store.startRun("manual", "m", "v");
    const detail = {
      summaries: [
        {
          docKey: "global:profile",
          scope: "global" as const,
          projectId: null,
          label: "全局",
          entryCount: 2,
          before: "旧",
          after: "新",
          clipped: false,
          droppedCount: 0,
        },
      ],
      failed: [],
      windowEmpty: ["project:p2:summary"],
    };
    store.finishRun(r1.id, { status: "ok", finishedAt: 2, detail });
    const runs = store.listRuns();
    expect(runs.find((r) => r.id === legacy.id)!.detail).toBeNull();
    expect(runs.find((r) => r.id === r1.id)!.detail).toEqual(detail);
    const raw = db.query("SELECT detail FROM memory_runs WHERE id = ?").get(r1.id) as { detail: string | null };
    expect(JSON.parse(raw.detail!)).toEqual(detail);
  } finally {
    db.close();
  }
});

// ---- 2026-12-23 后续改进：修订快照读取（前后对比用） ----

test("readRevisionSnapshot：按 id 读快照（docs/knowledge/sources）；不存在抛错", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "画像A", model: "m", promptVersion: "v" });
    const rev = store.createRevision("consolidation", { model: "m", promptVersion: "v" });
    const snap = store.readRevisionSnapshot(rev);
    expect(snap.docs.map((d) => d.doc_key)).toEqual(["global:profile"]);
    expect(snap.docs[0].content).toBe("画像A");
    expect(snap.knowledge).toEqual([]);
    expect(snap.sources).toEqual([]);
    expect(() => store.readRevisionSnapshot("nope")).toThrow("修订不存在");
  } finally {
    db.close();
  }
});

test("currentSnapshot：返回当前库整理态，结构与修订快照一致，且不写修订行", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "project:p1:summary", scope: "project", projectId: "p1", content: "摘要", model: null, promptVersion: null });
    const before = (db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number }).n;
    const snap = store.currentSnapshot();
    expect((db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number }).n).toBe(before);
    expect(snap.docs.map((d) => d.doc_key)).toEqual(["project:p1:summary"]);
    expect(Object.keys(snap).sort()).toEqual(["docs", "knowledge", "sources"]);
  } finally {
    db.close();
  }
});
