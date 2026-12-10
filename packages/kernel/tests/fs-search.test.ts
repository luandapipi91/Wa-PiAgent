import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchFiles } from "../src/ws-server";

function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("searchFiles", () => {
  let root: string;

  beforeEach(() => {
    root = makeTempDir("wa-pi-search-");
    // 构建一个较深的目录结构，其中包含名为 skills 的文件夹
    mkdirSync(join(root, "src", "components", "skills"), { recursive: true });
    mkdirSync(join(root, "packages", "kernel", "skills"), { recursive: true });
    mkdirSync(join(root, "docs", "guides"), { recursive: true });
    writeFileSync(join(root, "src", "components", "skills", "react.md"), "react skill");
    writeFileSync(join(root, "packages", "kernel", "skills", "node.md"), "node skill");
    writeFileSync(join(root, "docs", "guides", "intro.md"), "intro");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("能递归搜索到名为 skills 的文件夹", async () => {
    const start = Date.now();
    const { matches, truncated } = await searchFiles(root, "skills", false, 100, 12);
    const duration = Date.now() - start;

    expect(truncated).toBe(false);
    expect(matches.length).toBeGreaterThanOrEqual(2);
    expect(matches.some(m => m.name === "skills" && m.isDir)).toBe(true);
    expect(matches.some(m => m.path === join(root, "src", "components", "skills"))).toBe(true);
    expect(matches.some(m => m.path === join(root, "packages", "kernel", "skills"))).toBe(true);

    console.log(`[perf] searchFiles('skills') found ${matches.length} matches in ${duration}ms`);
  });

  it("未匹配时返回空数组", async () => {
    const { matches } = await searchFiles(root, "nonexistent-xyz", false, 100, 12);
    expect(matches).toEqual([]);
  });

  it("受 maxResults 限制时会截断", async () => {
    // 创建大量名为 skill-0 ... skill-9 的文件
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(root, `skill-${i}.txt`), "x");
    }
    const { matches, truncated } = await searchFiles(root, "skill", false, 5, 12);
    expect(matches.length).toBe(5);
    expect(truncated).toBe(true);
  });

  it("skipDirs：跳过的目录本身与其内容都不出现在结果里", async () => {
    // 临时目录结构：node_modules/pkg/needle.txt、src/needle.txt、skipme/（目录）
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, "skipme"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "needle.txt"), "x");
    writeFileSync(join(root, "src", "needle.txt"), "x");
    writeFileSync(join(root, "skipme", "needle.txt"), "x");

    const { matches } = await searchFiles(
      root,
      "needle",
      true,
      100,
      12,
      false,
      undefined,
      undefined,
      ["node_modules"],
    );

    expect(matches.some(m => m.path === join(root, "src", "needle.txt"))).toBe(true);
    // 未列入 skipDirs 的目录照旧递归
    expect(matches.some(m => m.path === join(root, "skipme", "needle.txt"))).toBe(true);
    expect(matches.some(m => (m.path ?? "").includes("node_modules"))).toBe(false);

    // 目录本身也不作为结果返回
    const selfHit = await searchFiles(
      root,
      "node_modules",
      true,
      100,
      12,
      false,
      undefined,
      undefined,
      ["node_modules"],
    );
    expect(selfHit.matches).toEqual([]);
  });

  it("skipDirs：不传时行为与现状一致（回归）", async () => {
    // 同一目录，不传 skipDirs → 结果同时含 src 与 node_modules 下的文件
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "needle.txt"), "x");
    writeFileSync(join(root, "src", "needle.txt"), "x");

    const { matches } = await searchFiles(root, "needle", true, 100, 12);

    expect(matches.some(m => m.path === join(root, "src", "needle.txt"))).toBe(true);
    expect(matches.some(m => m.path === join(root, "node_modules", "pkg", "needle.txt"))).toBe(true);
  });
});
