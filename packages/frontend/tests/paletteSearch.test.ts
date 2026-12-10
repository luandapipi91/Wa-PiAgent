import { test, expect } from "bun:test";
import type { SessionEntity, SessionSearchHit } from "@wa-pi/shared";
import type { SearchMatch } from "../src/fs-client";
import {
  mergeSessionEntries,
  filterSessionsByTitle,
  visibleSessionsForSearch,
  rankFileMatches,
  fileDirHint,
  splitByQuery,
  PALETTE_FILE_CAP_ALL,
} from "../src/util/paletteSearch";

const mk = (id: string, title: string, lastActivity: number, extra: Partial<SessionEntity> = {}): SessionEntity => ({
  id,
  projectId: "p1",
  primaryAgent: "a",
  title,
  createdAt: 0,
  lastActivity,
  piSessionFile: "",
  ...extra,
});

const f = (path: string, name = path.slice(path.lastIndexOf("/") + 1)): SearchMatch => ({
  name,
  isDir: false,
  path,
});

test("visibleSessionsForSearch：排除 im-/sched- 前缀、已软删、占位会话", () => {
  const sessions = [
    mk("s1", "普通会话", 1),
    mk("im-1", "IM 会话", 2),
    mk("sched-1", "定时任务会话", 3),
    mk("s2", "已软删会话", 4, { deletedAt: 1 }),
    mk("s3", "占位会话", 5, { placeholder: true }),
    // source 判据：id 不带前缀也要按来源排除（规格要求只搜侧栏可见会话）
    mk("t1", "定时任务会话（无前缀）", 6, { source: "scheduler" }),
    mk("t2", "IM 会话（无前缀）", 7, { source: "im" }),
  ];
  expect(visibleSessionsForSearch(sessions).map((s) => s.id)).toEqual(["s1"]);
  expect(visibleSessionsForSearch([])).toEqual([]);
});

test("filterSessionsByTitle：大小写不敏感的标题子串，按 lastActivity 倒序", () => {
  const sessions = [
    mk("s1", "检查内置 MCP 版本", 100),
    mk("s2", "mcp 配置排查", 200),
    mk("s3", "无关会话", 300),
  ];
  expect(filterSessionsByTitle(sessions, "mcp").map((s) => s.id)).toEqual(["s2", "s1"]);
  // 空查询返回全部并倒序；无命中返回空
  expect(filterSessionsByTitle(sessions, "").map((s) => s.id)).toEqual(["s3", "s2", "s1"]);
  expect(filterSessionsByTitle(sessions, "zzz")).toEqual([]);
});

test("filterSessionsByTitle：lastActivity 缺失时按 createdAt 倒序", () => {
  const sessions = [
    mk("old", "mcp 旧", 0, { createdAt: 10, lastActivity: undefined as any }),
    mk("new", "mcp 新", 0, { createdAt: 20, lastActivity: undefined as any }),
  ];
  expect(filterSessionsByTitle(sessions, "mcp").map((s) => s.id)).toEqual(["new", "old"]);
});

test("rankFileMatches：名称以关键字开头优先，其次层级浅，其次名称", () => {
  const matches = [f("/p/deep/xneedle.md"), f("/p/needle-b.md"), f("/p/needle-a.md")];
  expect(rankFileMatches(matches, "needle", "/p").map((m) => m.path)).toEqual([
    "/p/needle-a.md",
    "/p/needle-b.md",
    "/p/deep/xneedle.md",
  ]);
});

test("rankFileMatches：Windows 路径的深度按反斜杠算", () => {
  const matches = [f("C:\\a\\b\\needle.md", "needle.md"), f("C:\\a\\needle.md", "needle.md")];
  expect(rankFileMatches(matches, "needle", "C:\\a").map((m) => m.path)).toEqual([
    "C:\\a\\needle.md",
    "C:\\a\\b\\needle.md",
  ]);
});

test("fileDirHint：根目录下的文件显示「（项目根目录）」，其余显示相对目录", () => {
  expect(fileDirHint("/p/a/b/c.md", "/p")).toBe("a/b");
  expect(fileDirHint("/p/c.md", "/p")).toBe("（项目根目录）");
  // 目录本身与根目录尾部斜杠
  expect(fileDirHint("/p", "/p")).toBe("（项目根目录）");
  expect(fileDirHint("/p/c.md", "/p/")).toBe("（项目根目录）");
});

test("splitByQuery：按字面子串切分，特殊字符不当正则", () => {
  expect(splitByQuery("xa.b*Cy", "a.b*C")).toEqual([
    { text: "x", hit: false },
    { text: "a.b*C", hit: true },
    { text: "y", hit: false },
  ]);
  expect(splitByQuery("abc", "")).toEqual([{ text: "abc", hit: false }]);
  expect(splitByQuery("abc", "z")).toEqual([{ text: "abc", hit: false }]);
});

test("PALETTE_FILE_CAP_ALL 等于 8", () => {
  expect(PALETTE_FILE_CAP_ALL).toBe(8);
});

test("mergeSessionEntries：标题命中排前，正文命中随后；两者都中的会话合并为一行并带片段", () => {
  const A = mk("A", "打包 相关", 1);
  const B = mk("B", "别的标题", 2);
  const titleHits = [A];
  const contentHits: SessionSearchHit[] = [
    { sessionId: "B", entryId: "b1", snippet: "…打包…", ts: 5 },
    { sessionId: "A", entryId: "a9", snippet: "…打包…", ts: 6 },
  ];
  expect(mergeSessionEntries(titleHits, contentHits, [A, B])).toEqual([
    { session: A, snippet: "…打包…", entryId: "a9" },
    { session: B, snippet: "…打包…", entryId: "b1" },
  ]);
  // 无正文命中时标题命中不带片段
  expect(mergeSessionEntries([A], [], [A])).toEqual([{ session: A }]);
});

test("mergeSessionEntries：正文命中但会话已不在列表里的丢弃", () => {
  const A = mk("A", "打包", 1);
  expect(
    mergeSessionEntries(
      [],
      [{ sessionId: "ghost", entryId: "g1", snippet: "…", ts: 1 }],
      [A],
    ),
  ).toEqual([]);
});
