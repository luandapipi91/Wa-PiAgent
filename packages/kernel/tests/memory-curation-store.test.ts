// 整理存储层（CurationStore）单测。
// 2026-12-24 方案：修订快照与回滚只涉及 memory_docs（摘要文档），永不触碰 memories 零散条目。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  return db;
}

function insertMemory(db: Database, id: string, kind: string, content: string, extra: { updatedAt?: number; projectId?: string } = {}): void {
  db.run(
    `INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source, created_at, updated_at, origin, locked)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', 'agent', ?, ?, 'auto', 0)`,
    [id, kind, kind === "profile" ? "user" : "memory", kind === "profile" ? "global" : "project", kind === "profile" ? null : (extra.projectId ?? "proj-1"), content, `标题-${id}`, extra.updatedAt ?? 100, extra.updatedAt ?? 100],
  );
}

test("upsertDoc：同一 docKey 两次写入 revision 递增，getDoc 返回最新内容", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const r1 = store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "第一版画像", model: "m1", promptVersion: "p1" });
    expect(r1.revision).toBe(1);
    const r2 = store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "第二版画像", model: "m2", promptVersion: "p2" });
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
      db.run("UPDATE memory_revisions SET created_at = ? WHERE id = ?", [1_700_000_000_000 + i, id]);
      ids.push(id);
    }
    expect(store.countRevisions()).toBe(25);
    const all = store.listRevisions();
    expect(all).toHaveLength(25);
    expect(all[0].id).toBe(ids[24]);
    const p1 = store.listRevisions({ offset: 0, limit: 20 });
    expect(p1).toHaveLength(20);
    expect(p1[0].id).toBe(ids[24]);
    expect(p1[19].id).toBe(ids[5]);
    expect(store.listRevisions({ offset: 20, limit: 20 }).map((r) => r.id)).toEqual([ids[4], ids[3], ids[2], ids[1], ids[0]]);
    expect(store.listRevisions({ offset: 100, limit: 20 })).toEqual([]);
  } finally {
    db.close();
  }
});

test("回滚只恢复 docs：快照后新写的零散条目一条不少、正文不改", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "A", model: null, promptVersion: null });
    store.upsertDoc({ docKey: "global:notes", scope: "global", projectId: null, content: "用户备注", model: null, promptVersion: null });
    const rev = store.createRevision("consolidation");
    // 快照之后：画像改 B + agent 新写 3 条零散条目
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "B", model: null, promptVersion: null });
    insertMemory(db, "k1", "knowledge", "零散知识一");
    insertMemory(db, "e1", "execution", "执行流水一");
    insertMemory(db, "p1", "profile", "用户画像条目一");
    store.restoreRevision(rev);
    expect(store.getDoc("global:profile")!.content).toBe("A");
    expect(store.getDoc("global:notes")!.content).toBe("用户备注");
    const rows = db.query("SELECT id, content FROM memories ORDER BY id").all() as Array<{ id: string; content: string }>;
    expect(rows).toEqual([
      { id: "e1", content: "执行流水一" },
      { id: "k1", content: "零散知识一" },
      { id: "p1", content: "用户画像条目一" },
    ]);
  } finally {
    db.close();
  }
});

test("旧格式快照（含 knowledge/sources 键）仍可回滚，只取 docs", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    insertMemory(db, "k1", "knowledge", "原有零散条目");
    const snapshot = JSON.stringify({
      docs: [{ doc_key: "global:profile", scope: "global", project_id: null, content: "旧快照画像", updated_at: 1, revision: 1, model: null, prompt_version: null }],
      knowledge: [{ id: "ghost", title: "旧知识", content: "不应恢复", target: "memory", scope: "global", project_id: null, tags: "", source: "agent", created_at: 1, updated_at: 1, archived: 0, archived_at: null, origin: "auto", locked: 0, invalidated_at: null, invalidated_reason: null }],
      sources: [{ memory_id: "ghost", source_type: "session", source_id: "s1" }],
    });
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('legacy-rev', 1, 'consolidation', ?)", [snapshot]);
    store.restoreRevision("legacy-rev");
    expect(store.getDoc("global:profile")!.content).toBe("旧快照画像");
    // 旧快照里的 knowledge 不会被补插，现有零散条目不变
    const ids = (db.query("SELECT id FROM memories ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toEqual(["k1"]);
    expect(store.readRevisionSnapshot("legacy-rev").docs[0].content).toBe("旧快照画像");
  } finally {
    db.close();
  }
});

test("restoreRevision：修订不存在或快照损坏时抛错", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    expect(() => store.restoreRevision("no-such-id")).toThrow();
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('bad', 1, 'manual', '{not-json')");
    expect(() => store.restoreRevision("bad")).toThrow(/损坏/);
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('bad2', 1, 'manual', '{\"knowledge\":[]}')");
    expect(() => store.restoreRevision("bad2")).toThrow(/损坏/);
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
    const again = store.getTaskState();
    expect(again.paused).toBe(true);
    expect(again.curationModel).toBe("glm-5");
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

test("startRun/finishRun：落库并回读（进行中 running → 终态 ok）", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const run = store.startRun("timer", "glm-5", "v1");
    expect(run.trigger).toBe("timer");
    expect(run.model).toBe("glm-5");
    expect(run.promptVersion).toBe("v1");
    expect(run.finishedAt).toBeNull();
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
    store.finishRun(run.id, { status: "ok", finishedAt: 123, sessionsProcessed: 3, tokensIn: 10, tokensOut: 20, revisionId: "rev-1" });
    const row2 = db.query("SELECT status, finished_at, sessions_processed, tokens_in, tokens_out, revision_id FROM memory_runs WHERE id=?").get(run.id) as {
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

test("finishRun 写 detail JSON 列；listRuns 返回解析后的 detail；无 detail 的历史运行为 null；旧格式 detail 解析为 null", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const legacy = store.startRun("timer", "m", "v");
    store.finishRun(legacy.id, { status: "ok", finishedAt: 1 });
    const oldFormat = store.startRun("timer", "m", "v");
    store.finishRun(oldFormat.id, {
      status: "ok",
      finishedAt: 2,
      detail: { extractedSessions: [], profile: null, projectSummaries: [], knowledge: { added: [], updated: [], invalidated: [], merged: [] }, held: null, rejectedOps: [] } as never,
    });
    const r1 = store.startRun("manual", "m", "v");
    const detail = {
      summaries: [
        { docKey: "global:profile", scope: "global" as const, projectId: null, label: "全局", entryCount: 2, before: "旧", after: "新", clipped: false, droppedCount: 0 },
      ],
      failed: [],
      windowEmpty: ["project:p2:summary"],
      skipped: [],
    };
    store.finishRun(r1.id, { status: "ok", finishedAt: 3, detail });
    const runs = store.listRuns();
    expect(runs.find((r) => r.id === legacy.id)!.detail).toBeNull();
    expect(runs.find((r) => r.id === oldFormat.id)!.detail).toBeNull();
    expect(runs.find((r) => r.id === r1.id)!.detail).toEqual(detail);
    const raw = db.query("SELECT detail FROM memory_runs WHERE id = ?").get(r1.id) as { detail: string | null };
    expect(JSON.parse(raw.detail!)).toEqual(detail);
  } finally {
    db.close();
  }
});

test("readRevisionSnapshot：按 id 读快照（只含 docs）；不存在抛错", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "画像A", model: "m", promptVersion: "v" });
    const rev = store.createRevision("consolidation", { model: "m", promptVersion: "v" });
    const snap = store.readRevisionSnapshot(rev);
    expect(snap.docs.map((d) => d.doc_key)).toEqual(["global:profile"]);
    expect(snap.docs[0].content).toBe("画像A");
    expect(Object.keys(snap)).toEqual(["docs"]);
    expect(() => store.readRevisionSnapshot("nope")).toThrow("修订不存在");
  } finally {
    db.close();
  }
});

test("currentSnapshot：返回当前库整理态（只含 docs），且不写修订行", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "project:p1:summary", scope: "project", projectId: "p1", content: "摘要", model: null, promptVersion: null });
    const before = (db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number }).n;
    const snap = store.currentSnapshot();
    expect((db.query("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number }).n).toBe(before);
    expect(snap.docs.map((d) => d.doc_key)).toEqual(["project:p1:summary"]);
    expect(Object.keys(snap)).toEqual(["docs"]);
  } finally {
    db.close();
  }
});

test("upsertDoc 记录 created_at / source_fingerprint：首次写入 created_at=updated_at；再次写入刷新 updated_at 与指纹，created_at 不变", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const r1 = store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "v1", model: "m", promptVersion: "p1", sourceFingerprint: "fp-1" });
    expect(r1.createdAt).toBe(r1.updatedAt);
    expect(r1.sourceFingerprint).toBe("fp-1");
    const r2 = store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "v2", model: "m", promptVersion: "p2", sourceFingerprint: "fp-2" });
    expect(r2.createdAt).toBe(r1.createdAt);
    expect(r2.updatedAt).toBeGreaterThanOrEqual(r1.updatedAt);
    expect(r2.sourceFingerprint).toBe("fp-2");
    // 不带指纹的 upsert（用户备注）指纹为 null
    const note = store.upsertDoc({ docKey: "global:notes", scope: "global", projectId: null, content: "备注", model: null, promptVersion: null });
    expect(note.sourceFingerprint).toBeNull();
  } finally {
    db.close();
  }
});

test("回滚恢复快照里的 created_at 与 source_fingerprint；旧快照缺这两列时回退 updated_at / null", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "v1", model: null, promptVersion: null, sourceFingerprint: "fp-old" });
    const snapId = store.createRevision("consolidation");
    store.upsertDoc({ docKey: "global:profile", scope: "global", projectId: null, content: "v2", model: null, promptVersion: null, sourceFingerprint: "fp-new" });
    store.restoreRevision(snapId);
    const restored = store.getDoc("global:profile")!;
    expect(restored.content).toBe("v1");
    expect(restored.sourceFingerprint).toBe("fp-old");
    expect(restored.createdAt).toBeGreaterThan(0);
    // 旧格式快照（无 created_at / source_fingerprint 字段）
    db.run("DELETE FROM memory_docs");
    db.run("INSERT INTO memory_revisions (id, created_at, kind, snapshot) VALUES ('old-snap', 1, 'consolidation', ?)", [JSON.stringify({ docs: [{ doc_key: "global:profile", scope: "global", project_id: null, content: "旧", updated_at: 123, revision: 1, model: null, prompt_version: null }] })]);
    db.run("DELETE FROM memory_revisions WHERE id != 'old-snap'");
    store.restoreRevision("old-snap");
    const legacy = store.getDoc("global:profile")!;
    expect(legacy.createdAt).toBe(123);
    expect(legacy.sourceFingerprint).toBeNull();
  } finally {
    db.close();
  }
});

test("listRuns：旧 detail（无 skipped 字段）解析补 skipped: []；新 detail 的 skipped 原样保留", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    db.run("INSERT INTO memory_runs (id, trigger, started_at, status, detail) VALUES ('r-old', 'timer', 1, 'ok', ?)", [JSON.stringify({ summaries: [], failed: [], windowEmpty: [] })]);
    db.run("INSERT INTO memory_runs (id, trigger, started_at, status, detail) VALUES ('r-new', 'timer', 2, 'ok', ?)", [JSON.stringify({ summaries: [], failed: [], windowEmpty: [], skipped: [{ docKey: "global:profile", label: "全局" }] })]);
    const runs = store.listRuns(10);
    expect(runs.find((r) => r.id === "r-old")!.detail!.skipped).toEqual([]);
    expect(runs.find((r) => r.id === "r-new")!.detail!.skipped).toEqual([{ docKey: "global:profile", label: "全局" }]);
  } finally {
    db.close();
  }
});
