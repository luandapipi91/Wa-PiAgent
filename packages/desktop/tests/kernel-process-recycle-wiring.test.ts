// kernel 进程回收的 main.cjs / kernel-sidecar.cjs 接线断言（2026-12-18 框架性修复）：
// main.cjs 依赖 electron 无法直接实例化（按仓库既有范式做源码断言，同 window-state-wiring.test.ts）。
//
// 锁住的接线：
// 1) kernel 每次 spawn（含崩溃自动重启换了新 pid）都通过 onSpawn 回调登记：
//    注销旧 pid 的登记、登记新 pid——否则登记簿对当前 kernel 失联；
// 2) 立即退出路径（app.exit / process.exit）不触发 before-quit，必须在退出前
//    syncExitCleanup()：停 kernel 进程树 + 注销登记；
// 3) 正常退出 cleanup() 与升级路径按当前登记的 pid（registeredKernelPid）注销。
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");
// 统一成 LF 再断言：Windows 上 core.autocrlf=true 会把工作区检出成 CRLF，
// 跨行字面量（如 "app.relaunch();\n\t\tapp.exit(0);"）在 CRLF 下永远匹配不上（与接线是否正确无关）
const readSrc = (name: string) =>
	readFileSync(join(SRC, name), "utf8").replace(/\r\n/g, "\n");
const mainSrc = () => readSrc("main.cjs");
const sidecarSrc = () => readSrc("kernel-sidecar.cjs");

test("kernel-sidecar：spawnOnce 里 spawn 成功即回调 onSpawn({pid, createdAt})（回调异常不打断启动）", () => {
  const src = sidecarSrc();
  expect(src).toContain("onSpawn = undefined,");
  expect(src).toContain("onSpawn?.({ pid: child.pid, createdAt: currentSpawnedAt })");
  // 位于 spawn 成功（child.pid != null）分支内
  const i = src.indexOf("if (child.pid != null) {");
  expect(i).toBeGreaterThan(0);
  const body = src.slice(i, i + 800);
  expect(body).toContain("onSpawn?.(");
  expect(body).toContain("try {");
  expect(body).toContain("onSpawn 回调失败");
});

test("main.cjs：startSidecar 传 onSpawn → 注销旧登记 + 登记新 pid（respawn 换 pid 不失联）", () => {
  const src = mainSrc();
  expect(src).toContain("let registeredKernelPid = null;");
  const i = src.indexOf("sidecar = await startSidecar({");
  expect(i).toBeGreaterThan(0);
  const body = src.slice(i, src.indexOf("});", i));
  expect(body).toContain("onSpawn: (info) => {");
  expect(body).toContain("registeredKernelPid !== info.pid");
  expect(body).toContain("unregisterProcess(registeredKernelPid, registryOpts)");
  expect(body).toContain("registeredKernelPid = info.pid");
});

test("main.cjs：立即退出路径（app.relaunch/app.exit、uncaughtException 的 process.exit）先 syncExitCleanup", () => {
  const src = mainSrc();
  // syncExitCleanup 定义：停 sidecar（kernel 整树）+ 按登记 pid 注销
  expect(src).toContain("function syncExitCleanup()");
  const fnStart = src.indexOf("function syncExitCleanup()");
  const fnBody = src.slice(fnStart, src.indexOf("\n}", fnStart));
  expect(fnBody).toContain("sidecar.stop()");
  expect(fnBody).toContain("registeredKernelPid ?? sidecar?.pid");
  expect(fnBody).toContain("unregisterProcess(");

  // 两处 app.relaunch(); app.exit(0);（restart-after-port-kill / retry-install）
  const relaunch = "app.relaunch();\n\t\tapp.exit(0);";
  let from = 0;
  let count = 0;
  for (;;) {
    const i = src.indexOf(relaunch, from);
    if (i < 0) break;
    const before = src.slice(Math.max(0, i - 300), i);
    expect(before).toContain("syncExitCleanup();");
    count++;
    from = i + relaunch.length;
  }
  expect(count).toBeGreaterThanOrEqual(2);

  // uncaughtException → process.exit(1) 之前
  const exitIdx = src.indexOf("process.exit(1);");
  expect(exitIdx).toBeGreaterThan(0);
  expect(src.slice(exitIdx - 300, exitIdx)).toContain("syncExitCleanup();");
});

test("main.cjs：正常退出 cleanup() 与升级前 unregister 用 registeredKernelPid（跟随 respawn 后的新 pid）", () => {
  const src = mainSrc();
  const cleanupStart = src.indexOf("async function cleanup()");
  expect(cleanupStart).toBeGreaterThan(0);
  const cleanupBody = src.slice(cleanupStart, cleanupStart + 1200);
  expect(cleanupBody).toContain("registeredKernelPid ?? sidecar?.pid");

  const updater = src.indexOf("onBeforeQuitAndInstall");
  expect(updater).toBeGreaterThan(0);
  expect(src.slice(updater, updater + 2000)).toContain(
    "unregisterProcess(registeredKernelPid ?? sc.pid, registryOpts)",
  );
});
