// 生命周期治理测试：来源删除传播（失效/恢复）、保留清扫、使用信号、会话钩子装饰。
// 造库方式同 memory-curation-store.test.ts：:memory: 库 + SCHEMA_SQL 全新建库，不走迁移路径。
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/memory/schema";
import { CurationStore } from "../src/memory/curation/store";
import {
  invalidateUnsupportedKnowledge,
  restoreSupportedKnowledge,
  runRetentionSweep,
  recordMemoryUsage,
} from "../src/memory/curation/retention";
import { createMemoryAwareProjectStore } from "../src/memory/curation/project-hooks";
import { ProjectStore } from "../src/project-store";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(SCHEMA_SQL);
  return db;
}

/** 用整理器入口造一条自动知识（origin='auto'、locked=0）并挂来源会话 */
function makeAutoKnowledge(store: CurationStore, sources: string[]): string {
  const id = store.insertKnowledge({
    scope: "project",
    projectId: "proj-1",
    title: "自动知识",
    content: "自动整理出的结论",
    tags: [],
    now: NOW - 10 * DAY,
  });
  store.setSources(id, sources.map((sid) => ({ type: "session", id: sid })));
  return id;
}

/** 手写一条用户锁定知识（origin='user'、locked=1），模拟用户显式「记住 X」 */
function makeUserLockedKnowledge(db: Database, id: string, sources: string[]): void {
  db.run(
    `INSERT INTO memories (id, kind, target, scope, project_id, content, title, tags, source,
                           created_at, updated_at, origin, locked)
     VALUES (?, 'knowledge', 'memory', 'project', 'proj-1', ?, ?, '', 'user', ?, ?, 'user', 1)`,
    [id, id, id, NOW - 10 * DAY, NOW - 10 * DAY],
  );
  if (sources.length > 0) {
    const tx = db.transaction(() => {
      for (const sid of sources) {
        db.run("INSERT INTO memory_sources (memory_id, source_type, source_id) VALUES (?, 'session', ?)", [id, sid]);
      }
    });
    tx();
  }
}

/** 直读 memories 行的生命周期字段（CurationStore.getKnowledge 不暴露 reason/archived） */
function lifecycleOf(db: Database, id: string): {
  invalidatedAt: number | null;
  invalidatedReason: string | null;
  archived: number;
} {
  const r = db
    .query("SELECT invalidated_at, invalidated_reason, IFNULL(archived, 0) AS archived FROM memories WHERE id = ?")
    .get(id) as { invalidated_at: number | null; invalidated_reason: string | null; archived: number };
  return { invalidatedAt: r.invalidated_at, invalidatedReason: r.invalidated_reason, archived: r.archived };
}

function makeSession(
  store: CurationStore,
  sessionId: string,
  opts: { status?: "pending" | "extracted"; updatedAt?: number; lastUsedAt?: number | null } = {},
): void {
  store.upsertSession({
    sessionId,
    sourceType: "session",
    sourceRef: "",
    projectId: "proj-1",
    status: opts.status ?? "extracted",
    rawMemory: "",
    sessionSummary: "摘要",
    keywords: "[]",
    extractedThrough: null,
    usageCount: 0,
    lastUsedAt: opts.lastUsedAt ?? null,
    model: null,
    promptVersion: null,
    error: null,
    createdAt: opts.updatedAt ?? NOW - 31 * DAY,
    updatedAt: opts.updatedAt ?? NOW - 31 * DAY,
  });
}

// ---- 来源删除传播 ----

test("自动知识软删部分来源不失效；全部来源被删立即失效且 reason=source_deleted", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const k1 = makeAutoKnowledge(store, ["sess-a", "sess-b"]);

    // 只删一个来源：还有一个来源在，不失效
    expect(invalidateUnsupportedKnowledge(store, ["sess-a"], NOW)).toBe(0);
    expect(lifecycleOf(db, k1).invalidatedAt).toBeNull();

    // 全部来源都被删：立即失效
    expect(invalidateUnsupportedKnowledge(store, ["sess-a", "sess-b"], NOW)).toBe(1);
    const lc = lifecycleOf(db, k1);
    expect(lc.invalidatedAt).toBe(NOW);
    expect(lc.invalidatedReason).toBe("source_deleted");

    // 幂等：已失效的不再计数
    expect(invalidateUnsupportedKnowledge(store, ["sess-a", "sess-b"], NOW)).toBe(0);
  } finally {
    db.close();
  }
});

test("恢复来源撤销 source_deleted 失效；其它原因失效的知识不被恢复", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const k1 = makeAutoKnowledge(store, ["sess-a", "sess-b"]);
    invalidateUnsupportedKnowledge(store, ["sess-a", "sess-b"], NOW);
    expect(lifecycleOf(db, k1).invalidatedReason).toBe("source_deleted");

    // 恢复其中一个来源即重新生效
    expect(restoreSupportedKnowledge(store, ["sess-a"], NOW)).toBe(1);
    expect(lifecycleOf(db, k1).invalidatedAt).toBeNull();
    expect(lifecycleOf(db, k1).invalidatedReason).toBeNull();

    // 其它原因失效：恢复来源不撤销
    const k2 = makeAutoKnowledge(store, ["sess-c"]);
    store.invalidateKnowledge(k2, "merged", NOW);
    expect(restoreSupportedKnowledge(store, ["sess-c"], NOW)).toBe(0);
    expect(lifecycleOf(db, k2).invalidatedReason).toBe("merged");
  } finally {
    db.close();
  }
});

test("locked 用户知识即使来源全删也不失效", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    makeUserLockedKnowledge(db, "k-user", ["sess-u"]);
    makeUserLockedKnowledge(db, "k-locked-auto", ["sess-u2"]);
    db.run("UPDATE memories SET origin = 'auto' WHERE id = 'k-locked-auto'");

    expect(invalidateUnsupportedKnowledge(store, ["sess-u", "sess-u2"], NOW)).toBe(0);
    expect(lifecycleOf(db, "k-user").invalidatedAt).toBeNull();
    expect(lifecycleOf(db, "k-locked-auto").invalidatedAt).toBeNull();
  } finally {
    db.close();
  }
});

// ---- 保留清扫 ----

test("runRetentionSweep：31 天未用的 extracted 会话摘要 pruned；91 天未用自动知识归档；锁定与已失效知识不动", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);

    // 会话摘要：31 天未更新且近 30 天无使用 → pruned
    makeSession(store, "s-stale", { updatedAt: NOW - 31 * DAY, lastUsedAt: NOW - 40 * DAY });
    // 近 30 天用过的：不剪
    makeSession(store, "s-recent-use", { updatedAt: NOW - 31 * DAY, lastUsedAt: NOW - 5 * DAY });
    // 非 extracted 状态：不剪
    makeSession(store, "s-pending", { status: "pending", updatedAt: NOW - 31 * DAY });
    // 31 天内更新过：不剪
    makeSession(store, "s-fresh", { updatedAt: NOW - 10 * DAY });

    // 91 天无任何使用信号的自动知识 → 归档（独立来源，不参与上方的失效传播）
    const kOld = makeAutoKnowledge(store, ["sess-old"]);
    db.run("UPDATE memories SET created_at = ?, updated_at = ?, last_used_at = NULL WHERE id = ?", [
      NOW - 91 * DAY,
      NOW - 91 * DAY,
      kOld,
    ]);
    // 用户锁定知识：91 天也不归档
    makeUserLockedKnowledge(db, "k-user", ["sess-u"]);
    db.run("UPDATE memories SET created_at = ?, updated_at = ?, last_used_at = NULL WHERE id = 'k-user'", [
      NOW - 91 * DAY,
      NOW - 91 * DAY,
    ]);
    // 已失效的自动知识：不在归档候选内
    const kInvalid = makeAutoKnowledge(store, ["sess-a", "sess-b"]);
    db.run("UPDATE memories SET created_at = ?, updated_at = ?, last_used_at = NULL WHERE id = ?", [
      NOW - 91 * DAY,
      NOW - 91 * DAY,
      kInvalid,
    ]);
    invalidateUnsupportedKnowledge(store, ["sess-a", "sess-b"], NOW);

    const r = runRetentionSweep(store, NOW);
    expect(r.prunedRaw).toBe(1);
    expect(r.archivedKnowledge).toBe(1);

    const q = db.query("SELECT status FROM memory_sessions WHERE session_id = ?");
    expect((q.get("s-stale") as { status: string }).status).toBe("pruned");
    expect((q.get("s-recent-use") as { status: string }).status).toBe("extracted");
    expect((q.get("s-pending") as { status: string }).status).toBe("pending");
    expect((q.get("s-fresh") as { status: string }).status).toBe("extracted");

    expect(lifecycleOf(db, kOld).archived).toBe(1);
    expect(lifecycleOf(db, "k-user").archived).toBe(0);
    expect(lifecycleOf(db, kInvalid).archived).toBe(0);
    expect(lifecycleOf(db, kInvalid).invalidatedReason).toBe("source_deleted");
  } finally {
    db.close();
  }
});

// ---- 使用信号 ----

test("recordMemoryUsage：knowledge use_count+1、session usage_count+1，last_used_at 更新", () => {
  const db = makeDb();
  try {
    const store = new CurationStore(db);
    const k = makeAutoKnowledge(store, ["sess-a"]);
    makeSession(store, "s1", { updatedAt: NOW, lastUsedAt: null });

    recordMemoryUsage(db, k, "knowledge", NOW);
    recordMemoryUsage(db, k, "knowledge", NOW + 1000);
    const km = db
      .query("SELECT use_count, last_used_at FROM memories WHERE id = ?")
      .get(k) as { use_count: number; last_used_at: number };
    expect(km.use_count).toBe(2);
    expect(km.last_used_at).toBe(NOW + 1000);

    recordMemoryUsage(db, "s1", "session", NOW);
    const sm = db
      .query("SELECT usage_count, last_used_at FROM memory_sessions WHERE session_id = ?")
      .get("s1") as { usage_count: number; last_used_at: number };
    expect(sm.usage_count).toBe(1);
    expect(sm.last_used_at).toBe(NOW);
  } finally {
    db.close();
  }
});

// ---- 会话钩子（createMemoryAwareProjectStore）----

function makeProjectStore(tmpDir: string, sessions: Array<{ id: string }>): ProjectStore {
  writeFileSync(
    join(tmpDir, "projects.json"),
    JSON.stringify({
      projects: [],
      sessions: sessions.map((s) => ({
        id: s.id,
        projectId: "proj-1",
        primaryAgent: "pi",
        title: s.id,
        createdAt: NOW,
        lastActivity: NOW,
        piSessionFile: "",
      })),
    }),
  );
  return new ProjectStore(join(tmpDir, "projects.json"), async () => tmpDir);
}

test("钩子：deleteSession 传播失效、restoreSession 撤销失效、permanentlyDeleteSessions 透传", async () => {
  const db = makeDb();
  const tmpDir = mkdtempSync(join(tmpdir(), "wa-pi-hooks-"));
  try {
    const store = new CurationStore(db);
    const k1 = makeAutoKnowledge(store, ["sess-x"]);
    const base = makeProjectStore(tmpDir, [{ id: "sess-x" }, { id: "sess-y" }]);
    const wrapped = createMemoryAwareProjectStore(base, db);

    // 装饰对象仍是 ProjectStore（Proxy 透传原型链），未装饰方法正常委托
    expect(wrapped instanceof ProjectStore).toBe(true);
    expect((await wrapped.load()).sessions.map((s) => s.id)).toEqual(["sess-x", "sess-y"]);

    // 软删会话：projects.json 软删生效 + 知识立即失效
    await wrapped.deleteSession("sess-x");
    const afterDelete = JSON.parse(readFileSync(join(tmpDir, "projects.json"), "utf8")) as {
      sessions: Array<{ id: string; deletedAt?: number }>;
    };
    expect(afterDelete.sessions.find((s) => s.id === "sess-x")?.deletedAt).not.toBeUndefined();
    expect(lifecycleOf(db, k1).invalidatedReason).toBe("source_deleted");

    // 恢复会话：deletedAt 清空 + 知识恢复有效
    await wrapped.restoreSession("sess-x");
    const afterRestore = JSON.parse(readFileSync(join(tmpDir, "projects.json"), "utf8")) as {
      sessions: Array<{ id: string; deletedAt?: number }>;
    };
    expect(afterRestore.sessions.find((s) => s.id === "sess-x")?.deletedAt).toBeUndefined();
    expect(lifecycleOf(db, k1).invalidatedAt).toBeNull();

    // 彻底删除：透传 base（记录物理移除），不额外恢复、不抛错
    await wrapped.permanentlyDeleteSessions(["sess-y"]);
    const afterPurge = JSON.parse(readFileSync(join(tmpDir, "projects.json"), "utf8")) as {
      sessions: Array<{ id: string }>;
    };
    expect(afterPurge.sessions.map((s) => s.id)).toEqual(["sess-x"]);
    expect(lifecycleOf(db, k1).invalidatedAt).toBeNull();
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("钩子降级：记忆库故障时传播失败只告警，删除/恢复主流程不受阻", async () => {
  const db = makeDb();
  const tmpDir = mkdtempSync(join(tmpdir(), "wa-pi-hooks-degrade-"));
  try {
    const store = new CurationStore(db);
    makeAutoKnowledge(store, ["sess-x"]);
    const base = makeProjectStore(tmpDir, [{ id: "sess-x" }]);
    const wrapped = createMemoryAwareProjectStore(base, db);

    // 模拟记忆库故障：关闭连接后传播段必抛（记忆库损坏/busy/磁盘故障的等价场景）
    db.close();

    // 删除：base 侧成功，传播失败不应抛回调用方
    await wrapped.deleteSession("sess-x");
    const afterDelete = JSON.parse(readFileSync(join(tmpDir, "projects.json"), "utf8")) as {
      sessions: Array<{ id: string; deletedAt?: number }>;
    };
    expect(afterDelete.sessions.find((s) => s.id === "sess-x")?.deletedAt).not.toBeUndefined();

    // 恢复：同理不抛，且 deletedAt 清空
    await wrapped.restoreSession("sess-x");
    const afterRestore = JSON.parse(readFileSync(join(tmpDir, "projects.json"), "utf8")) as {
      sessions: Array<{ id: string; deletedAt?: number }>;
    };
    expect(afterRestore.sessions.find((s) => s.id === "sess-x")?.deletedAt).toBeUndefined();
  } finally {
    try {
      db.close();
    } catch {
      // 已在用例内关闭：二次 close 忽略
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
