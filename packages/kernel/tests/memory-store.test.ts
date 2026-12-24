// MemoryStore（UI 记忆服务）测试：读写全部走 SQLite DAO
//
// 与旧实现的差异（本文件断言的即为新契约）：
// - entry id 是 DAO 的 uuid，不再是 "<relPath>:<rawIndex>"
// - 归档不再是 sidecar JSON，而是 DB 的 archived 标记
// - sourceFile / rawIndex 已废弃，恒为 undefined
import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../src/memory-store";
import { MemoryDao } from "../src/memory/dao";
import { CurationStore } from "../src/memory/curation/store";
import { searchCuratedMemory } from "../src/memory/curation/search";
import { ensureProjectByLabel, listMemoryProjects } from "../src/memory/projects";
import { closeAllMemoryDbs, openMemoryDb } from "../src/memory/db";
import { resetIndexSchedulerForTest, setIndexDebounceMsForTest } from "../src/memory/vector-index";
import { KernelError } from "../src/kernel-error";
import type { ProjectStore } from "../src/project-store";
import type { ArchivedMemory } from "@wa-pi/shared";

let tmpDir: string;

// 每个用例独立临时目录 + 关掉模块级连接缓存：DB 连接被缓存，若复用同一路径
// 而目录被删，后续写入会落进已 unlink 的旧文件（读到的还是老数据）。
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-store-"));
  // 隔离写入后增量回填的 debounce：前一个用例遗留的定时器不能在本用例中途触发、
  // 把本用例的纯词法分页用例变成混合检索（已出现 hasVectorData 中途变 true 的竞态 flake）
  resetIndexSchedulerForTest();
  setIndexDebounceMsForTest(60_000);
});

afterEach(() => {
  resetIndexSchedulerForTest();
  closeAllMemoryDbs();
  rmSync(tmpDir, { recursive: true, force: true });
});

/** 项目登记 id（v2 起 memories.project_id 存的就是它）；label 即项目名（旧 basename） */
function projectKey(label: string): string {
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  return ensureProjectByLabel(dao.db, label);
}

/** 某条记忆归属的项目名（经登记表反查），用于替代旧断言里的字面量 basename */
function projectLabelOf(projectId: string | null | undefined): string | undefined {
  if (!projectId) return undefined;
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  return listMemoryProjects(dao.db).find((p) => p.id === projectId)?.label;
}

/** mock ProjectStore：p1 → cwd，用于 projectId（UI id）到项目名的解析 */
function mockProjectStore(cwd: string): ProjectStore {
  return {
    async load() {
      return {
        projects: [{ id: "p1", name: "test", cwd, createdAt: "" }],
        sessions: [],
      };
    },
  } as unknown as ProjectStore;
}

function makeStore(cwd = "/fake"): MemoryStore {
  return new MemoryStore({
    waPiDir: tmpDir,
    projectStore: mockProjectStore(cwd),
  });
}

/** 直接经 DAO 种数据（覆盖 store.add 写不到的 target/kind 组合） */
function seed(rows: Array<Partial<Parameters<MemoryDao["insert"]>[0]>>): void {
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  for (const r of rows) {
    dao.insert({
      kind: "knowledge",
      target: "memory",
      scope: "global",
      content: "seed",
      source: "test",
      ...r,
    });
  }
}

/** 断言 promise 以指定 KernelError code 失败 */
async function expectKernelCode(
  fn: () => Promise<unknown>,
  code: string,
): Promise<void> {
  let err: unknown;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(KernelError);
  expect((err as KernelError).code).toBe(code);
}

const UUID_RE = /^[0-9a-f-]{36}$/;
const isIso = (s: unknown) =>
  typeof s === "string" && !Number.isNaN(Date.parse(s)) && s.includes("T");

// ===== list =====

test("list 返回全局条目：uuid id、kind、ISO 时间戳，sourceFile/rawIndex 已废弃", async () => {
  const store = makeStore();
  await store.add("global", "项目用 pnpm");

  const { memories, archived } = await store.list();
  expect(archived).toEqual([]);
  expect(memories).toHaveLength(1);

  const entry = memories[0];
  expect(entry.text).toBe("项目用 pnpm");
  expect(entry.id).toMatch(UUID_RE);
  expect(entry.scope).toBe("global");
  expect(entry.kind).toBe("knowledge");
  expect(isIso(entry.createdAt)).toBe(true);
  expect(isIso(entry.updatedAt)).toBe(true);
  expect(entry.projectId).toBeUndefined();
  expect(entry.sourceFile).toBeUndefined();
  expect(entry.rawIndex).toBeUndefined();
});

test("list USER 类条目 kind=profile", async () => {
  seed([
    {
      target: "user",
      kind: "profile",
      scope: "global",
      content: "偏好简洁回答",
    },
    { target: "user", kind: "profile", scope: "global", content: "用中文" },
  ]);

  const { memories } = await makeStore().list();
  const users = memories.filter((m) => m.kind === "profile");
  expect(users).toHaveLength(2);
  expect(users.every((u) => u.kind === "profile" && u.scope === "global")).toBe(
    true,
  );
  expect(users.map((u) => u.text).sort()).toEqual(["偏好简洁回答", "用中文"]);
});

test("list 合并全局与当前项目；不传 projectId 只返回全局", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "全局记忆");
  await store.add("project", "项目记忆", "p1");

  const withProject = await store.list("p1");
  expect(withProject.memories.map((m) => m.text).sort()).toEqual([
    "全局记忆",
    "项目记忆",
  ]);
  const projectEntry = withProject.memories.find((m) => m.scope === "project")!;
  // projectId 列存的是项目名（cwd basename），不是 UI 的 project id
  expect(projectLabelOf(projectEntry.projectId)).toBe("my-app");

  const globalOnly = await store.list();
  expect(globalOnly.memories.every((m) => m.scope === "global")).toBe(true);
  expect(
    globalOnly.memories.find((m) => m.text === "项目记忆"),
  ).toBeUndefined();
});

test("list 空库返回空数组", async () => {
  const { memories, archived } = await makeStore().list();
  expect(memories).toEqual([]);
  expect(archived).toEqual([]);
});

test("list 未知 projectId 时只返回全局，不抛错", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "全局A");
  await store.add("project", "项目A", "p1");

  const { memories } = await store.list("nonexistent-id");
  expect(memories.map((m) => m.text)).toEqual(["全局A"]);
});

test("list 盘根等非法 cwd 的项目名仍可解析（净化后不抛错）", async () => {
  const store = makeStore("H:");
  await store.add("global", "全局A");
  await store.add("project", "项目A", "p1");

  const { memories } = await store.list("p1");
  expect(memories.map((m) => m.text).sort()).toEqual(["全局A", "项目A"].sort());
});

// ===== add =====

test("add 全局记忆后 list 能读到", async () => {
  const store = makeStore();
  await store.add("global", "新全局记忆");
  const { memories } = await store.list();
  expect(
    memories.find((m) => m.text === "新全局记忆" && m.scope === "global"),
  ).toBeTruthy();
});

test("add 项目记忆落到项目作用域，全局读不到", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("project", "新项目记忆", "p1");

  const { memories } = await store.list("p1");
  expect(
    memories.find((m) => m.text === "新项目记忆" && m.scope === "project"),
  ).toBeTruthy();

  const { memories: globalOnly } = await store.list();
  expect(globalOnly.find((m) => m.text === "新项目记忆")).toBeUndefined();
});

test("add 项目记忆缺少 projectId 抛错", async () => {
  const store = makeStore("/repos/my-app");
  await expect(store.add("project", "无项目")).rejects.toThrow();
});

test("add 项目记忆 projectId 不存在 → project.notFound", async () => {
  const store = makeStore("/repos/my-app");
  await expectKernelCode(
    () => store.add("project", "无项目", "nope"),
    "project.notFound",
  );
});

// ===== update / archive / restore / purge =====

test("update 按 id 改文本，其他条目不受影响", async () => {
  const store = makeStore();
  await store.add("global", "旧内容1");
  await store.add("global", "旧内容2");
  const { memories } = await store.list();
  const target = memories.find((m) => m.text === "旧内容2")!;

  await store.update(target.id, "新内容2");

  const texts = (await store.list()).memories.map((m) => m.text);
  expect(texts).toContain("新内容2");
  expect(texts).toContain("旧内容1");
  expect(texts).not.toContain("旧内容2");
});

// ===== 控制器裁定（任务 10）：UI 手动新增/编辑 = origin=user + locked=1，整理器永不改写 =====

test("add（UI 手动新增）落库 origin=user + locked=1", async () => {
  const store = makeStore();
  await store.add("global", "用户手写记忆");
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  const row = dao
    .list({ scope: "global", includeArchived: true })
    .find((r) => r.content === "用户手写记忆")!;
  expect(row.origin).toBe("user");
  expect(row.locked).toBe(1);
});

test("update（UI 手动编辑）把条目标记 origin=user + locked=1（原 auto 条目编辑后也被锁定）", async () => {
  const store = makeStore();
  // 先种一条整理器产的 auto/未锁条目，再模拟用户在 UI 编辑它
  seed([{ kind: "knowledge", scope: "global", content: "整理器写的知识" }]);
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  const target = dao
    .list({ scope: "global", includeArchived: true })
    .find((r) => r.content === "整理器写的知识")!;
  expect(target.origin).toBe("auto");

  await store.update(target.id, "用户改过的知识");

  const after = dao.getById(target.id)!;
  expect(after.content).toBe("用户改过的知识");
  expect(after.origin).toBe("user");
  expect(after.locked).toBe(1);
});

test("update 不存在的 id → memory.entryStale", async () => {
  await expectKernelCode(
    () => makeStore().update("00000000-0000-0000-0000-000000000000", "x"),
    "memory.entryStale",
  );
});

test("archive 软删除：转入 archived 且带 ISO archivedAt", async () => {
  const store = makeStore();
  await store.add("global", "条目A");
  await store.add("global", "条目B");
  const target = (await store.list()).memories.find((m) => m.text === "条目A")!;

  await store.archive(target.id);

  const { memories, archived } = await store.list();
  expect(memories.map((m) => m.text)).toEqual(["条目B"]);
  expect(archived).toHaveLength(1);
  expect(archived[0].id).toBe(target.id);
  expect(archived[0].text).toBe("条目A");
  expect(isIso(archived[0].archivedAt)).toBe(true);
});

test("archive 已归档 / 不存在的 id → memory.entryStale", async () => {
  const store = makeStore();
  await store.add("global", "条目A");
  const id = (await store.list()).memories[0].id;
  await store.archive(id);

  await expectKernelCode(() => store.archive(id), "memory.entryStale");
  await expectKernelCode(
    () => store.archive("00000000-0000-0000-0000-000000000000"),
    "memory.entryStale",
  );
});

test("archive 归档的项目条目在该项目 list 的 archived 段可见（不漏到其它项目/无项目上下文）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("project", "项目条目", "p1");
  const id = (await store.list("p1")).memories[0]!.id;
  await store.archive(id);

  const { archived } = await store.list("p1");
  expect(archived.map((m) => m.text)).toEqual(["项目条目"]);
  expect(archived[0]!.scope).toBe("project");
  // 回归：无项目上下文（全局作用域）与未知项目都看不到别家的归档
  expect((await store.list()).archived).toHaveLength(0);
  expect((await store.list("nonexistent-id")).archived).toHaveLength(0);
});

test("list 归档段按项目过滤：全局归档 + 当前项目归档，不含其它项目（回归：归档 tab 切项目失效）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "全局归档");
  const gid = (await store.list()).memories[0]!.id;
  await store.archive(gid);
  // 其它项目的归档：mock ProjectStore 只解析 p1→my-app，别家项目只能 seed 落库
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  const mine = dao.insert({
    kind: "knowledge",
    target: "memory",
    scope: "project",
    projectId: projectKey("my-app"),
    content: "本项目归档",
    source: "test",
  });
  dao.archive(mine.id);
  const other = dao.insert({
    kind: "knowledge",
    target: "memory",
    scope: "project",
    projectId: projectKey("other-app"),
    content: "别项目归档",
    source: "test",
  });
  dao.archive(other.id);

  // 项目作用域：全局归档 + 本项目归档，绝不含别家项目
  const withProject = await store.list("p1");
  expect(withProject.archived.map((a) => a.text).sort()).toEqual([
    "全局归档",
    "本项目归档",
  ]);
  // 无项目上下文：只有全局归档
  const globalOnly = await store.list();
  expect(globalOnly.archived.map((a) => a.text)).toEqual(["全局归档"]);
});

test("restore 让归档条目回到列表", async () => {
  const store = makeStore();
  await store.add("global", "条目A");
  const id = (await store.list()).memories[0].id;
  await store.archive(id);

  await store.restore(id);

  const { memories, archived } = await store.list();
  expect(memories.map((m) => m.text)).toEqual(["条目A"]);
  expect(archived).toEqual([]);
});

test("restore 非归档 / 不存在的 id → memory.archiveNotFound", async () => {
  const store = makeStore();
  await store.add("global", "条目A");
  const id = (await store.list()).memories[0].id;

  await expectKernelCode(() => store.restore(id), "memory.archiveNotFound");
  await expectKernelCode(
    () => store.restore("00000000-0000-0000-0000-000000000000"),
    "memory.archiveNotFound",
  );
});

test("purge 从库中彻底删除，不回到列表", async () => {
  const store = makeStore();
  await store.add("global", "条目A");
  const id = (await store.list()).memories[0].id;
  await store.archive(id);

  await store.purge(id);

  const { memories, archived } = await store.list();
  expect(memories).toEqual([]);
  expect(archived).toEqual([]);
  expect(new MemoryDao(openMemoryDb(tmpDir)).getById(id)).toBeNull();
});

test("purge 不存在的 id → memory.archiveNotFound", async () => {
  await expectKernelCode(
    () => makeStore().purge("00000000-0000-0000-0000-000000000000"),
    "memory.archiveNotFound",
  );
});

// ===== listPage =====

test("listPage：active tab 按 updated_at DESC 分页且 hasMore 正确", async () => {
  const store = makeStore();
  // 预置：写入 5 条全局记忆
  for (let i = 0; i < 5; i++) await store.add("global", `分页记忆 ${i}`);

  const page1 = await store.listPage({ scope: "global", tab: "active", limit: 2 });
  expect(page1.entries).toHaveLength(2);
  expect(page1.hasMore).toBe(true);
  expect(page1.counts.active).toBe(5);
  expect(page1.counts.archived).toBe(0);

  const page2 = await store.listPage({ scope: "global", tab: "active", limit: 2, offset: 2 });
  expect(page2.entries).toHaveLength(2);
  // 与 page1 条目不重叠
  const ids = new Set([...page1.entries, ...page2.entries].map((e) => e.id));
  expect(ids.size).toBe(4);
  // 第 5 条还在后面：拉满 want 条 → 保守视为还有下一页
  expect(page2.hasMore).toBe(true);

  // 最后一页：拉不满 want 条 → hasMore=false，且不与前两页重叠
  const page3 = await store.listPage({ scope: "global", tab: "active", limit: 2, offset: 4 });
  expect(page3.entries).toHaveLength(1);
  expect(page3.hasMore).toBe(false);
  ids.add(page3.entries[0].id);
  expect(ids.size).toBe(5);
});

test("listPage：kind 与时间窗只影响条目不影响徽标 counts", async () => {
  const store = makeStore();
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  await store.add("global", "知识条目");
  seed([
    { kind: "execution", scope: "global", content: "执行条目 A" },
    { kind: "execution", scope: "global", content: "执行条目 B" },
  ]);
  // 一条 execution 推到 2 小时前（时间窗外）：kind/时间窗必须把它滤掉
  const stale = dao.list({ scope: "global", includeArchived: false, kind: "execution" })[0];
  dao.db.run("UPDATE memories SET updated_at = ? WHERE id = ?", [
    Date.now() - 7_200_000,
    stale.id,
  ]);

  const r = await store.listPage({
    scope: "global",
    tab: "active",
    kind: "execution",
    since: Date.now() - 60_000,
    limit: 10,
  });
  expect(r.entries.every((e) => e.kind === "execution")).toBe(true);
  expect(r.entries).toHaveLength(1); // 只剩窗内的那条 execution
  // counts 不带 kind/时间窗：等于该 scope 全量
  expect(r.counts.active).toBe(3);
  expect(r.counts.archived).toBe(0);
});

test("listPage：entries 映射列表展示扩展字段（title/tags/source/useCount/locked/invalidated）", async () => {
  const store = makeStore();
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  dao.insert({
    kind: "knowledge",
    target: "memory",
    scope: "global",
    content: "Bun 升级经验",
    title: "Bun 升级经验",
    tags: JSON.stringify(["bun", "升级"]),
    source: "agent",
    origin: "auto",
  });
  dao.db.run(
    "UPDATE memories SET use_count = 3, last_used_at = ? WHERE content = ?",
    [Date.now(), "Bun 升级经验"],
  );

  const page = await store.listPage({ scope: "global", tab: "active", limit: 10 });
  const entry = page.entries.find((e) => e.text === "Bun 升级经验")!;
  expect(entry.title).toBe("Bun 升级经验");
  expect(entry.tags).toEqual(["bun", "升级"]);
  expect(entry.source).toBe("agent");
  expect(entry.useCount).toBe(3);
  expect(entry.locked).toBe(false);
  expect(entry.invalidated).toBe(false);

  // 整理器失效一条后，列表扩展字段带出失效状态（UI「已失效」徽标的数据源）
  dao.db.run(
    "UPDATE memories SET invalidated_at = ?, invalidated_reason = ? WHERE content = ?",
    [Date.now(), "superseded", "Bun 升级经验"],
  );
  const page2 = await store.listPage({
    scope: "global",
    tab: "active",
    limit: 10,
  });
  expect(page2.entries.find((e) => e.text === "Bun 升级经验")!.invalidated).toBe(
    true,
  );
});

test("listPage：archived tab 返回带 archivedAt 的归档条目", async () => {
  const store = makeStore();
  for (let i = 0; i < 3; i++) await store.add("global", `归档测试 ${i}`);
  const { memories } = await store.list();
  await store.archive(memories[0].id);

  const r = await store.listPage({ scope: "global", tab: "archived", limit: 10 });
  expect(r.entries).toHaveLength(1);
  expect((r.entries[0] as ArchivedMemory).archivedAt).toBeTruthy();
  expect(r.counts.archived).toBe(1);
  expect(r.counts.active).toBe(2);
});

test("listPage：scope=project 解析为项目名后按项目过滤（全局/其它项目不混入）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "全局记忆");
  await store.add("project", "项目记忆", "p1");

  const r = await store.listPage({ scope: "project", projectId: "p1", tab: "active", limit: 10 });
  expect(r.entries).toHaveLength(1);
  expect(r.entries[0].text).toBe("项目记忆");
  // projectId 列存的是项目名（cwd basename），不是 UI 的 project id
  expect(projectLabelOf(r.entries[0].projectId)).toBe("my-app");
  expect(r.counts.active).toBe(1);
  expect(r.counts.archived).toBe(0);
});

test("listPage：scope=project 且 projectId 不可解析时返回空（对齐旧 list 宽松行为）", async () => {
  const store = makeStore();
  const r = await store.listPage({
    scope: "project",
    projectId: "no-such-id",
    tab: "active",
    limit: 10,
  });
  expect(r.entries).toEqual([]);
  expect(r.counts).toEqual({ active: 0, archived: 0 });
});

// ===== search =====

test("search 命中并映射为 MemorySearchResult", async () => {
  const store = makeStore();
  await store.add("global", "Gitee 推送必须禁用 osxkeychain 凭据助手");

  const { results, totalMatched } = await store.search({
    query: "osxkeychain",
  });
  expect(results).toHaveLength(1);
  expect(totalMatched).toBe(1);
  const r = results[0];
  expect(r.id).toMatch(UUID_RE);
  expect(r.title).toContain("Gitee");
  expect(r.snippet).toContain("osxkeychain");
  expect(r.kind).toBe("knowledge");
  expect(r.scope).toBe("global");
  expect(r.projectId).toBeUndefined();
  expect(isIso(r.updatedAt)).toBe(true);
  expect(typeof r.score).toBe("number");
  expect(r.archived).toBe(false);
});

test("search 支持 scope / kind 过滤", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "sqlite 全局索引");
  await store.add("project", "sqlite 项目索引", "p1");
  seed([{ kind: "execution", scope: "global", content: "sqlite 执行记录" }]);

  const globalOnly = await store.search({ query: "sqlite", scope: "global" });
  expect(globalOnly.results.map((r) => r.scope)).toEqual(["global", "global"]);

  const projectOnly = await store.search({
    query: "sqlite",
    scope: "project",
    projectId: "p1",
  });
  expect(projectOnly.results).toHaveLength(1);
  expect(projectLabelOf(projectOnly.results[0].projectId)).toBe("my-app");

  const execution = await store.search({ query: "sqlite", kind: "execution" });
  expect(execution.results).toHaveLength(1);
  expect(execution.results[0].kind).toBe("execution");
});

test("search includeArchived 控制归档可见性", async () => {
  const store = makeStore();
  await store.add("global", "归档的 tailwind 约定");
  const id = (await store.list()).memories[0].id;
  await store.archive(id);

  const plain = await store.search({ query: "tailwind" });
  expect(plain.results).toEqual([]);
  expect(plain.totalMatched).toBe(0);

  const withArchived = await store.search({
    query: "tailwind",
    includeArchived: true,
  });
  expect(withArchived.results).toHaveLength(1);
  expect(withArchived.results[0].archived).toBe(true);
});

test("search limit 截断结果", async () => {
  const store = makeStore();
  for (let i = 0; i < 5; i++) await store.add("global", `sqlite 约定 ${i}`);

  expect(
    (await store.search({ query: "sqlite", limit: 2 })).results,
  ).toHaveLength(2);
});

test("search 空查询返回空结果", async () => {
  const store = makeStore();
  await store.add("global", "任意内容");
  expect(await store.search({ query: "" })).toEqual({
    results: [],
    totalMatched: 0,
    hasMore: false,
  });
  expect(await store.search({ query: "   " })).toEqual({
    results: [],
    totalMatched: 0,
    hasMore: false,
  });
});

// ── 审查发现 1（Important）：HTTP/WS 这一路必须带出 totalMatched ──

test("search 的 totalMatched 是未截断的真实命中总数，与 results.length 不同", async () => {
  const store = makeStore();
  for (const s of ["一", "二", "三"]) {
    await store.add("global", `pagination sample ${s}`);
  }

  const paged = await store.search({ query: "pagination", limit: 1 });
  expect(paged.results).toHaveLength(1);
  expect(paged.totalMatched).toBe(3); // 真实命中 3 条，不是这一页的 1 条

  const all = await store.search({ query: "pagination" });
  expect(all.results).toHaveLength(3);
  expect(all.totalMatched).toBe(3);
});

test("search 的 totalMatched 与 results 走同一套过滤条件（scope/kind/includeArchived）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "口径一致 zebra 全局");
  await store.add("project", "口径一致 zebra 项目", "p1");
  seed([
    { kind: "execution", scope: "global", content: "口径一致 zebra 执行" },
  ]);

  const all = await store.search({ query: "zebra" });
  expect(all.results).toHaveLength(3);
  expect(all.totalMatched).toBe(3);

  const globalOnly = await store.search({ query: "zebra", scope: "global" });
  expect(globalOnly.results).toHaveLength(2);
  expect(globalOnly.totalMatched).toBe(2);

  const projectOnly = await store.search({
    query: "zebra",
    scope: "project",
    projectId: "p1",
  });
  expect(projectOnly.results).toHaveLength(1);
  expect(projectOnly.totalMatched).toBe(1);

  const executionOnly = await store.search({
    query: "zebra",
    kind: "execution",
  });
  expect(executionOnly.results).toHaveLength(1);
  expect(executionOnly.totalMatched).toBe(1);
});

// ── 审查发现 2（Important）：默认 scope 语义 = 跨域检索（spec §5）──

test("search 未传 scope 是跨域检索：全局与项目条目都能命中", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "跨域检索 zebra 全局");
  await store.add("project", "跨域检索 zebra 项目", "p1");

  const noScope = await store.search({ query: "zebra" });
  expect(noScope.results.map((r) => r.scope).sort()).toEqual([
    "global",
    "project",
  ]);
  expect(noScope.totalMatched).toBe(2);
});

test("search 未传 scope 时给了可解析的 projectId 也不限定项目（不再默认限定当前项目）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "跨域检索 zebra 全局");
  await store.add("project", "跨域检索 zebra 项目", "p1");

  const results = await store.search({ query: "zebra", projectId: "p1" });
  expect(results.results.map((r) => r.scope).sort()).toEqual([
    "global",
    "project",
  ]);
  expect(results.totalMatched).toBe(2);
});

test("search 显式 projectId 解析不到 → project.notFound（不得静默忽略过滤条件）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "跨域检索 zebra 全局");
  await store.add("project", "跨域检索 zebra 项目", "p1");

  // 未传 scope
  await expectKernelCode(
    () => store.search({ query: "zebra", projectId: "nope" }),
    "project.notFound",
  );
  // 显式 scope=project
  await expectKernelCode(
    () => store.search({ query: "zebra", scope: "project", projectId: "nope" }),
    "project.notFound",
  );
  // scope=project 但根本没给 projectId
  await expectKernelCode(
    () => store.search({ query: "zebra", scope: "project" }),
    "project.notFound",
  );
});

test("search 显式 scope=project 仍限定到该项目（维持原语义）", async () => {
  const store = makeStore("/repos/my-app");
  await store.add("global", "限定语义 zebra 全局");
  await store.add("project", "限定语义 zebra 本项目", "p1");
  seed([
    {
      scope: "project",
      projectId: projectKey("other-app"),
      content: "限定语义 zebra 别项目",
    },
  ]);

  const results = await store.search({
    query: "zebra",
    scope: "project",
    projectId: "p1",
  });
  expect(results.results.map((r) => projectLabelOf(r.projectId))).toEqual(["my-app"]);
  expect(results.totalMatched).toBe(1);
});

test("search：since/until 过滤 + offset 翻页 + hasMore 口径", async () => {
  const store = makeStore();
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  // 预置 3 条同词命中（内容一致让排序可预期），其中 1 条 updated_at 推到窗外
  for (let i = 0; i < 3; i++) await store.add("global", "时间窗检索 目标条目");
  const stale = dao.list({ scope: "global", includeArchived: false })[0];
  dao.db.run("UPDATE memories SET updated_at = ? WHERE id = ?", [
    Date.now() - 365 * 86_400_000,
    stale.id,
  ]);

  // 窗内恰 2 条、limit=2：拉满 want 条 → 保守口径 hasMore=true（可能还有下一页）
  const r1 = await store.search({
    query: "时间窗检索",
    limit: 2,
    since: Date.now() - 86_400_000,
    until: Date.now() + 86_400_000,
  });
  expect(r1.results).toHaveLength(2);
  expect(r1.results.every((h) => h.id !== stale.id)).toBe(true);
  expect(r1.hasMore).toBe(true);

  // offset=2 翻页：全库 3 条命中 < want=4 → 未拉满 → hasMore=false，剩余 1 条不重叠
  const r2 = await store.search({ query: "时间窗检索", limit: 2, offset: 2 });
  expect(r2.results).toHaveLength(1);
  expect(r2.results[0].id).not.toBe(r1.results[0].id);
  expect(r2.results[0].id).toBe(stale.id);
  expect(r2.hasMore).toBe(false);
});

// ── 终审修复 1（Important，已被方案 D 取代）：检索翻页真实失效 ──────────
// 历史：候选池硬截 50 时第二页 offset=50 恒为空；上一轮改为池随 want 扩大；
// 现为打分全集物化（LIMIT 固定 FULL_SCAN_CAP=2000，bm25 min/max 全局归一化）。
// 本用例保留为翻页回归：命中 ≤2000 时各页是同一全局序的连续切片。

test("search 检索态滚动加载：FTS 路径两页取全 80 条命中", async () => {
  const store = makeStore();
  const total = 80;
  for (let i = 0; i < total; i++) await store.add("global", `翻页深挖 样本${i}`);

  const page1 = await store.search({ query: "翻页深挖", limit: 50 });
  expect(page1.results).toHaveLength(50);
  expect(page1.hasMore).toBe(true);

  const page2 = await store.search({ query: "翻页深挖", limit: 50, offset: 50 });
  expect(page2.results).toHaveLength(30);
  expect(page2.hasMore).toBe(false);

  // 两页并集恰为全部命中且无重叠（只断言集合性质，不依赖具体排序）
  const ids = new Set([...page1.results, ...page2.results].map((r) => r.id));
  expect(ids.size).toBe(total);
  expect(page1.totalMatched).toBe(total);
});

// ── 方案 D：检索打分全集归一化 → 深翻页边界稳定 ───────────────────
// 修复前池随 want 扩大，但 bm25 min/max 取自当前池：两轮归一化缩放不同 →
// 同一条目两页排序翻转（重复被前端去重掩盖，被挤出的条目永久遗漏）。
// 打分全集物化后各页是同一全局序的连续切片，不重不漏。

test("search 检索态滚动加载：打分全集归一化后 190 条命中四页拉完不重不漏", async () => {
  const store = makeStore();
  const dao = new MemoryDao(openMemoryDb(tmpDir));
  const total = 190;
  const strongCount = 40;
  const day = 86_400_000;
  const now = Date.now();
  // 混合语料（调研报告实验场景三的等价构造）：强相关旧条目 + 弱相关新近长文，
  // 刻意让「池内归一化缩放」在两轮翻页间漂移
  for (let i = 0; i < total; i++) {
    await store.add(
      "global",
      i < strongCount
        ? `部署方案定稿结论${i}：部署方案评审通过，部署方案全文归档`
        : `周会纪要${i}：${"例行议程跟进事项记录，含进度与风险。".repeat(8)}其中一节提到部署方案。`,
    );
  }
  // 强相关条目 updated_at 推旧（60~120 天），弱相关保持新近（0~39 天）
  const rows = dao.list({ includeArchived: false });
  expect(rows).toHaveLength(total);
  rows.forEach((row, i) => {
    const strong = row.content.includes("定稿结论");
    const daysOld = strong ? 60 + (i % 61) : i % 40;
    dao.db.run("UPDATE memories SET updated_at = ? WHERE id = ?", [
      now - daysOld * day,
      row.id,
    ]);
  });

  // 四页翻页：50+50+50+40 拉完，hasMore 依次 true/true/true/false
  const pages: Awaited<ReturnType<typeof store.search>>[] = [];
  let offset = 0;
  for (;;) {
    const page = await store.search({ query: "部署方案", limit: 50, offset });
    pages.push(page);
    if (!page.hasMore) break;
    offset += page.results.length;
  }
  expect(pages.map((p) => p.results.length)).toEqual([50, 50, 50, 40]);
  expect(pages.map((p) => p.hasMore)).toEqual([true, true, true, false]);

  // 不重不漏：id 互斥且并集 = 全部命中；与单次全量口径一致
  const ids = pages.flatMap((p) => p.results.map((r) => r.id));
  expect(new Set(ids).size).toBe(total);
  expect(pages[0].totalMatched).toBe(total);
  const allAtOnce = await store.search({ query: "部署方案", limit: total });
  expect(new Set(allAtOnce.results.map((r) => r.id))).toEqual(new Set(ids));
});

test("search 检索态滚动加载：substring 回退路径（单字查询）同样不受打分全集物化上限影响", async () => {
  const store = makeStore();
  const total = 60;
  // 「幽」只嵌入汉字串中（写入侧 bigram 只存二元组，单字查询 FTS 零命中 → 走 LIKE 回退）
  for (let i = 0; i < total; i++) await store.add("global", `谜样幽影样本${i}`);

  const page1 = await store.search({ query: "幽", limit: 50 });
  expect(page1.results).toHaveLength(50);
  expect(page1.hasMore).toBe(true);

  const page2 = await store.search({ query: "幽", limit: 50, offset: 50 });
  expect(page2.results).toHaveLength(10);
  expect(page2.hasMore).toBe(false);
  expect(
    new Set([...page1.results, ...page2.results].map((r) => r.id)).size,
  ).toBe(total);
});

// ===== 任务 7：统一混合检索（sourceType / 会话摘要通道 / 与服务层一致）=====

/** 经 CurationStore 在同一记忆库种一条原料层会话摘要 */
function seedSessionRow(
  db: Database,
  opts: {
    sessionId: string;
    projectId: string | null;
    summary: string;
    status?: "pending" | "extracted";
  },
): void {
  db.run(
    `INSERT INTO memory_sessions (session_id, source_type, source_ref, project_id, status, raw_memory, session_summary, keywords, usage_count, created_at, updated_at)
     VALUES (?, 'session', '', ?, ?, '', ?, '', 0, ?, ?)`,
    [opts.sessionId, opts.projectId, opts.status ?? "extracted", opts.summary, Date.now(), Date.now()],
  );
}

test("search 返回带 sourceType 的结果：知识 + 会话摘要双通道", async () => {
  const store = makeStore();
  await store.add("global", "Gitee 推送禁用 osxkeychain 凭据助手");
  seedSessionRow(openMemoryDb(tmpDir), {
    sessionId: "sess-ui",
    projectId: null,
    summary: "会话纪要：osxkeychain 调试记录",
  });

  const { results, totalMatched } = await store.search({ query: "osxkeychain" });
  expect(results.map((r) => r.sourceType).sort()).toEqual(["knowledge", "session"]);
  const sessionHit = results.find((r) => r.sourceType === "session")!;
  // 旧契约兼容：会话摘要在 kind 维度映射为 execution，真身以 sourceType 区分
  expect(sessionHit.kind).toBe("execution");
  expect(sessionHit.scope).toBe("global");
  expect(sessionHit.archived).toBe(false);
  expect(totalMatched).toBe(2);
});

test("search 与 searchCuratedMemory 同查询命中一致（统一服务，无纯词法分裂）", async () => {
  const store = makeStore();
  await store.add("global", "跨端一致质量检查约定");
  seedSessionRow(openMemoryDb(tmpDir), {
    sessionId: "sess-parity",
    projectId: null,
    summary: "质量检查会话纪要",
  });

  const viaStore = await store.search({ query: "质量检查" });
  const viaService = await searchCuratedMemory({
    db: openMemoryDb(tmpDir),
    query: "质量检查",
    limit: 10,
  });
  expect(viaStore.results.map((r) => `${r.sourceType}:${r.id}`)).toEqual(
    viaService.hits.map((h) => `${h.sourceType}:${h.id}`),
  );
  expect(viaStore.totalMatched).toBe(viaService.totalMatched);
});

test("search：时间窗外全部排除时 totalMatched 为 0", async () => {
  const store = makeStore();
  await store.add("global", "年代久远检索样本");
  const r = await store.search({
    query: "年代久远检索",
    until: Date.now() - 86_400_000 * 365,
  });
  expect(r.totalMatched).toBe(0);
  expect(r.results).toEqual([]);
});

// ===== listInstructions：AGENTS.md / CLAUDE.md =====
// pi 框架 resource-loader.js loadProjectContextFiles 的规则：
// 1. 候选文件名：AGENTS.md, AGENTS.MD, CLAUDE.md, CLAUDE.MD（取第一个命中）
// 2. 扫描范围：agentDir + cwd + 所有祖先目录（向上走到根）
// 3. 去重：同一文件路径不重复

test("listInstructions 扫描全局 + 项目级 AGENTS.md", async () => {
  writeFileSync(join(tmpDir, "AGENTS.md"), "全局指令内容", "utf8");
  const projectCwd = join(tmpDir, "fake-project");
  mkdirSync(projectCwd, { recursive: true });
  writeFileSync(join(projectCwd, "AGENTS.md"), "项目指令内容", "utf8");

  const instructions = await makeStore(projectCwd).listInstructions("p1");

  // 只看 tmpDir 范围内的文件（祖先遍历可能发现真实文件系统上游的 AGENTS.md）
  const ours = instructions.filter((i) => i.path.startsWith(tmpDir));
  const globalInst = ours.find((i) => i.scope === "global");
  const projectInst = ours.find((i) => i.scope === "project");
  expect(globalInst).toBeTruthy();
  expect(globalInst!.name).toBe("AGENTS.md");
  expect(globalInst!.content).toBe("全局指令内容");
  expect(projectInst).toBeTruthy();
  expect(projectInst!.content).toBe("项目指令内容");
});

test("listInstructions CLAUDE.md 作为备选指令文件", async () => {
  writeFileSync(join(tmpDir, "CLAUDE.md"), "全局 CLAUDE", "utf8");
  const projectCwd = join(tmpDir, "fake-project");
  mkdirSync(projectCwd, { recursive: true });
  writeFileSync(join(projectCwd, "CLAUDE.md"), "项目 CLAUDE", "utf8");

  const instructions = await makeStore(projectCwd).listInstructions("p1");
  const ours = instructions.filter(
    (i) => i.path.startsWith(tmpDir) && i.name === "CLAUDE.md",
  );
  expect(ours.length).toBeGreaterThanOrEqual(2);
});

test("listInstructions AGENTS.md 优先于 CLAUDE.md", async () => {
  writeFileSync(join(tmpDir, "AGENTS.md"), "全局 AGENTS", "utf8");
  writeFileSync(join(tmpDir, "CLAUDE.md"), "全局 CLAUDE", "utf8");

  const instructions = await makeStore().listInstructions("p1");
  const globalInst = instructions.find(
    (i) => i.scope === "global" && i.path.startsWith(tmpDir),
  );
  expect(globalInst!.name).toBe("AGENTS.md");
  expect(globalInst!.content).toBe("全局 AGENTS");
  expect(
    instructions.find(
      (i) => i.path.startsWith(tmpDir) && i.name === "CLAUDE.md",
    ),
  ).toBeUndefined();
});

test("listInstructions 文件不存在时返回空数组", async () => {
  expect(await makeStore().listInstructions("p1")).toEqual([]);
});

test("listInstructions projectId 不存在时只返回全局", async () => {
  writeFileSync(join(tmpDir, "AGENTS.md"), "全局指令", "utf8");
  const instructions = await makeStore().listInstructions("nonexistent-id");
  expect(
    instructions.filter((i) => i.scope === "global").length,
  ).toBeGreaterThanOrEqual(1);
  expect(instructions.filter((i) => i.scope === "project")).toHaveLength(0);
});

test("listInstructions agentDir 与祖先目录重叠时去重", async () => {
  // agentDir == cwd → global 与 project 指向同一文件，去重后只出现一次
  writeFileSync(join(tmpDir, "AGENTS.md"), "既是全局也是项目 cwd", "utf8");

  const instructions = await makeStore(tmpDir).listInstructions("p1");
  const ours = instructions.filter((i) => i.path.startsWith(tmpDir));
  expect(ours).toHaveLength(1);
  expect(ours[0].scope).toBe("global");
  expect(ours[0].content).toBe("既是全局也是项目 cwd");
});

// ── listInstructions 一致性：对齐 pi 框架 resource-loader.js 的 context file 加载行为 ──
// 这三例在任务 11 重写测试文件时被删（listInstructions 本身逐字未改），按用例名语义补回。

test("listInstructions 候选列表包含大写变体（pi 兼容行为）", async () => {
  // 只放 AGENTS.MD：候选列表必须包含大写变体，否则该文件永远扫不到
  writeFileSync(join(tmpDir, "AGENTS.MD"), "大写变体内容", "utf8");

  const instructions = await makeStore("/fake").listInstructions("p1");

  // macOS 大小写不敏感 → 首候选 AGENTS.md 即命中同一文件（name 为磁盘上的实际名）
  // Linux 大小写敏感 → 第二个候选 AGENTS.MD 命中。两者都是正确的，断言实际名在候选表内。
  const ours = instructions.filter((i) => i.path.startsWith(tmpDir));
  expect(ours).toHaveLength(1);
  expect(["AGENTS.md", "AGENTS.MD"]).toContain(ours[0].name);
  expect(ours[0].content).toBe("大写变体内容");
  expect(ours[0].scope).toBe("global");
});

test("listInstructions 遍历祖先目录发现指令文件", async () => {
  // 项目 cwd 在深层目录，指令文件放在它的祖先目录 tmpDir/a（既不是 agentDir 也不是 cwd）
  const projectCwd = join(tmpDir, "a", "b", "c");
  mkdirSync(projectCwd, { recursive: true });
  writeFileSync(join(tmpDir, "a", "AGENTS.md"), "祖先 a 指令", "utf8");

  const instructions = await makeStore(projectCwd).listInstructions("p1");

  // 只有向上遍历（dirname(currentDir)）才能发现它
  const ancestorInst = instructions.find(
    (i) => i.path === join(tmpDir, "a", "AGENTS.md"),
  );
  expect(ancestorInst).toBeTruthy();
  expect(ancestorInst!.content).toBe("祖先 a 指令");
  expect(ancestorInst!.scope).toBe("project");
  // 去掉 while 循环（只看 cwd）时本断言会红：cwd 下没有指令文件
  expect(
    instructions.filter(
      (i) => i.scope === "project" && i.path.startsWith(tmpDir),
    ).length,
  ).toBe(1);
});

test("listInstructions 全局和祖先目录可同时返回多个指令文件", async () => {
  // 全局：waPiDir = tmpDir；祖先：tmpDir/outer（cwd = tmpDir/outer/proj 的父目录）
  writeFileSync(join(tmpDir, "AGENTS.md"), "全局指令", "utf8");
  const projectCwd = join(tmpDir, "outer", "proj");
  mkdirSync(projectCwd, { recursive: true });
  writeFileSync(join(tmpDir, "outer", "AGENTS.md"), "祖先 outer 指令", "utf8");

  const instructions = await makeStore(projectCwd).listInstructions("p1");
  const ours = instructions.filter((i) => i.path.startsWith(tmpDir));

  // 全局一段 + 祖先遍历命中一段，两个目录同时命中时都要返回（顺序：全局在前，祖先在内）
  expect(ours.map((i) => i.path)).toEqual([
    join(tmpDir, "AGENTS.md"),
    join(tmpDir, "outer", "AGENTS.md"),
  ]);
  expect(ours[0].scope).toBe("global");
  expect(ours[1].scope).toBe("project");
  expect(ours[1].content).toBe("祖先 outer 指令");
});

// ===== getConfig / setConfig =====

test("normalizeSummaryWindowDays：1/14/30 原值；0、31、-1、3.7、NaN、字符串、undefined → 14", async () => {
  const { normalizeSummaryWindowDays } = await import("../src/memory-store");
  expect(normalizeSummaryWindowDays(1)).toBe(1);
  expect(normalizeSummaryWindowDays(14)).toBe(14);
  expect(normalizeSummaryWindowDays(30)).toBe(30);
  for (const bad of [0, 31, -1, 3.7, NaN, "7", undefined, null]) {
    expect(normalizeSummaryWindowDays(bad)).toBe(14);
  }
});

test("config 读写 summaryWindowDays：缺省 14；写 0 回落 14；写 21 读回 21；写 99 回落 14；不影响其他字段", async () => {
  const store = makeStore();
  expect((await store.getConfig()).summaryWindowDays).toBe(14);
  await store.setConfig({ summaryWindowDays: 0, reviewEnabled: false });
  let cfg = await store.getConfig();
  expect(cfg.summaryWindowDays).toBe(14);
  expect(cfg.reviewEnabled).toBe(false);
  await store.setConfig({ summaryWindowDays: 21 });
  cfg = await store.getConfig();
  expect(cfg.summaryWindowDays).toBe(21);
  expect(cfg.reviewEnabled).toBe(false);
  await store.setConfig({ summaryWindowDays: 99 });
  cfg = await store.getConfig();
  expect(cfg.summaryWindowDays).toBe(14);
  expect(cfg.reviewEnabled).toBe(false);
});


const HERMES_CONFIG_FILE = "hermes-memory-config.json";

test("getConfig 文件不存在时返回默认值", async () => {
  const config = await makeStore().getConfig();
  expect(config.reviewEnabled).toBe(true);
  // 从未改过注入开关（配置文件不存在）→ 默认注入（memoryPolicyStyle=full）；用户显式关过则尊重 none
  expect(config.memoryPolicyStyle).toBe("full");
  // 策略注入（memory-policy 段）默认开：与记忆注入解耦，关掉快照注入不影响策略引导
  expect(config.policyEnabled).toBe(true);
  // 语义检索默认启用（与 reviewEnabled 同构）；模型 / 扩展不可用时由检索层自行降级
  expect(config.semanticEnabled).toBe(true);
});

test("getConfig 读取已有配置文件", async () => {
  writeFileSync(
    join(tmpDir, HERMES_CONFIG_FILE),
    JSON.stringify({ reviewEnabled: false, memoryPolicyStyle: "compact", semanticEnabled: false }),
    "utf8",
  );
  const config = await makeStore().getConfig();
  expect(config.reviewEnabled).toBe(false);
  expect(config.memoryPolicyStyle).toBe("compact");
  expect(config.semanticEnabled).toBe(false);
});

test("getConfig 配置文件缺失字段时用默认值补齐", async () => {
  writeFileSync(
    join(tmpDir, HERMES_CONFIG_FILE),
    JSON.stringify({ reviewEnabled: false }),
    "utf8",
  );
  const config = await makeStore().getConfig();
  expect(config.reviewEnabled).toBe(false);
  // 缺 memoryPolicyStyle 字段 = 从未改过 → 默认注入
  expect(config.memoryPolicyStyle).toBe("full");
  expect(config.policyEnabled).toBe(true);
  expect(config.semanticEnabled).toBe(true);
});

test("setConfig 写入 policyEnabled 后 getConfig 读回新值", async () => {
  const store = makeStore();
  await store.setConfig({ policyEnabled: false });
  const config = await store.getConfig();
  expect(config.policyEnabled).toBe(false);
  // 仅改策略开关不得影响其它字段的既有默认值（注入开关仍是「从未改过」→ 默认 full）
  expect(config.reviewEnabled).toBe(true);
  expect(config.memoryPolicyStyle).toBe("full");
});

test("setConfig 写入后 getConfig 读回新值", async () => {
  const store = makeStore();
  await store.setConfig({
    reviewEnabled: false,
    memoryPolicyStyle: "none",
    semanticEnabled: false,
  });
  const config = await store.getConfig();
  expect(config.reviewEnabled).toBe(false);
  expect(config.memoryPolicyStyle).toBe("none");
  expect(config.semanticEnabled).toBe(false);
});

test("setConfig 保留已有配置项不覆盖", async () => {
  writeFileSync(
    join(tmpDir, HERMES_CONFIG_FILE),
    JSON.stringify({
      reviewEnabled: true,
      memoryPolicyStyle: "full",
      nudgeInterval: 5,
      autoConsolidate: true,
    }),
    "utf8",
  );

  await makeStore().setConfig({ reviewEnabled: false });

  const raw = JSON.parse(
    readFileSync(join(tmpDir, HERMES_CONFIG_FILE), "utf8"),
  );
  expect(raw.reviewEnabled).toBe(false);
  expect(raw.nudgeInterval).toBe(5);
  expect(raw.autoConsolidate).toBe(true);
});
