// packages/kernel/tests/npm-package-service.test.ts
import { test, expect, beforeEach, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  drainLines,
  NpmPackageService,
  __resetLatestVersionCache,
} from "../src/npm-package-service";
import { errorCodeOf } from "./helpers/kernel-error-code";

let dir: string;
beforeEach(() => {
  dir = join(
    import.meta.dir,
    ".tmp-npm-svc-" + Math.random().toString(36).slice(2),
  );
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("getInstalledVersion 读取 node_modules 中 package.json 的版本", () => {
  const pkgDir = join(dir, "node_modules", "test-pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "test-pkg", version: "1.2.3" }),
  );

  const svc = new NpmPackageService(dir);
  expect(svc.getInstalledVersion("test-pkg")).toBe("1.2.3");
});

test("getInstalledVersion 包不存在返回 undefined", () => {
  const svc = new NpmPackageService(dir);
  expect(svc.getInstalledVersion("nonexistent")).toBeUndefined();
});

test("getDescription 返回 description 字段", () => {
  const pkgDir = join(dir, "node_modules", "desc-pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "desc-pkg",
      version: "1.0.0",
      description: "A test package",
    }),
  );

  const svc = new NpmPackageService(dir);
  expect(svc.getDescription("desc-pkg")).toBe("A test package");
});

test("构造函数接受自定义 npmCommand 且实际被 spawn 使用", async () => {
  // 验证自定义 npmCommand 透传到 spawn：用一个 PATH 里不存在的命令触发 Bun.spawn 的
  // "Executable not found" 错误——错误信息里包含该命令名，证明 spawn 用的是自定义命令
  // 而非默认 "bun"。
  const customCmd = "this-cmd-does-not-exist-xyz";
  const svc = new NpmPackageService(dir, { npmCommand: [customCmd] });
  expect(svc).toBeDefined();
  try {
    await svc.install("any-pkg");
    // 若走到这里说明 spawn 未抛错（不应该发生），强制失败
    expect.unreachable("expected spawn to fail with Executable not found");
  } catch (err) {
    const msg = (err as Error).message;
    // Bun.spawn 在可执行文件不存在时抛 "Executable not found in $PATH: \"<cmd>\""
    expect(msg).toContain(customCmd);
  }
});

// ===== drainLines: 流式按行回推 =====

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

test("drainLines 按行回调并返回完整文本", async () => {
  const lines: string[] = [];
  const text = await drainLines(
    streamOf(["解析依赖\n", "下载中\n", "完成\n"]),
    (l) => lines.push(l),
  );
  expect(lines).toEqual(["解析依赖", "下载中", "完成"]);
  expect(text).toBe("解析依赖\n下载中\n完成\n");
});

test("drainLines 正确处理跨 chunk 边界的行", async () => {
  // 同一行被拆进多个 chunk，换行符也可能落在 chunk 边界
  const lines: string[] = [];
  await drainLines(streamOf(["解析", "依赖\n下载", "-pkg@1.0.0\n"]), (l) =>
    lines.push(l),
  );
  expect(lines).toEqual(["解析依赖", "下载-pkg@1.0.0"]);
});

test("drainLines 处理 CRLF 与无换行结尾的尾行", async () => {
  const lines: string[] = [];
  await drainLines(streamOf(["a\r\nb\r\nc"]), (l) => lines.push(l));
  expect(lines).toEqual(["a", "b", "c"]);
});

test("drainLines 跳过空白行", async () => {
  const lines: string[] = [];
  await drainLines(streamOf(["a\n\n   \nb\n"]), (l) => lines.push(l));
  expect(lines).toEqual(["a", "b"]);
});

test("drainLines null 流返回空串", async () => {
  expect(await drainLines(null, () => {})).toBe("");
});

// 真实路径集成：用 bun -e 打印已知日志行，验证 install 流式回推
test("NpmPackageService.install 把子进程输出按行流式回推", async () => {
  const realDir = mkdtempSync(join(tmpdir(), "npm-svc-"));
  try {
    const script =
      "console.error('解析依赖'); console.error('下载 demo@1.0.0');";
    const svc = new NpmPackageService(realDir, {
      npmCommand: ["bun", "-e", script],
    });
    const lines: string[] = [];
    // 真实环境下 getInstalledVersion 找不到包会抛错；只验证流式行在抛错前已回推
    await expect(
      svc.install("demo", undefined, (l) => lines.push(l)),
    ).rejects.toThrow();
    expect(lines).toEqual(["解析依赖", "下载 demo@1.0.0"]);
  } finally {
    rmSync(realDir, { recursive: true, force: true });
  }
});

// 升级流式回推：与 install 同样的 spawn 机制，验证 upgrade 也按行回推进度
test("NpmPackageService.upgrade 把子进程输出按行流式回推", async () => {
  const realDir = mkdtempSync(join(tmpdir(), "npm-svc-"));
  try {
    const script =
      "console.error('解析依赖'); console.error('升级 demo@2.0.0');";
    const svc = new NpmPackageService(realDir, {
      npmCommand: ["bun", "-e", script],
    });
    const lines: string[] = [];
    await expect(svc.upgrade("demo", (l) => lines.push(l))).rejects.toThrow();
    expect(lines).toEqual(["解析依赖", "升级 demo@2.0.0"]);
  } finally {
    rmSync(realDir, { recursive: true, force: true });
  }
});

// 回归：upgrade 必须用 `add <name>` 而非 `update <name>`。
// bun 默认把精确版本写入 package.json，`update` 只在现有 semver 范围内重新解析，
// 精确版本范围内只有自身 → exit 0 但版本不变（升级静默失败，与 install 用 add 不一致）。
// 用脚本把收到的 args 打印到 stderr，断言第一个 arg 是 "add" 而非 "update"。
test("NpmPackageService.upgrade 用 add 而非 update 强制解析最新版", async () => {
  const realDir = mkdtempSync(join(tmpdir(), "npm-svc-"));
  try {
    // 打印 npmCommand 之后的第一个位置参数（即 add/update 子命令）
    // bun -e <script> add demo → process.argv = [bun, "add", "demo"]
    const script = "console.error(process.argv[1]);";
    const svc = new NpmPackageService(realDir, {
      npmCommand: ["bun", "-e", script],
    });
    const lines: string[] = [];
    await expect(svc.upgrade("demo", (l) => lines.push(l))).rejects.toThrow();
    // spawn 把 npmCommand + args 拼接，脚本里 process.argv[2] = 第一个 args（add/update）
    expect(lines[0]).toBe("add");
    expect(lines[0]).not.toBe("update");
  } finally {
    rmSync(realDir, { recursive: true, force: true });
  }
});

// install 超时：子进程挂起时按 opTimeoutMs 终止并报超时错误
// 离线/镜像源不可达时 bun add 会挂起，无超时则前端安装占位永远转圈
test("install 超时：子进程挂起时按 opTimeoutMs 终止并报超时错误", async () => {
  const svc = new NpmPackageService(dir, {
    // bun -e 起一个 30s 空转的假包管理器（多余参数进 argv，不影响脚本执行）
    npmCommand: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
    opTimeoutMs: 300,
  });
  const startedAt = Date.now();
  // 超时 stderr 进 detail，主文案走 code（前端字典渲染）
  expect(await errorCodeOf(svc.install("some-pkg"))).toBe("npm.installFailed");
  expect(Date.now() - startedAt).toBeLessThan(5_000);
}, 10_000);

// ===== repair: 全量重建依赖目录 =====

test("repair 先删 node_modules/bun.lock 再安装：spawn 前删除已生效", async () => {
  writeFileSync(join(dir, "bun.lock"), "");
  writeFileSync(join(dir, "node_modules", ".marker"), "x");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "wa-pi-runtime", private: true, type: "module" }),
  );
  // 不存在的命令：Bun.spawn 同步抛 not-found（同上方既有测试的模式），
  // 捕获到它即证明删除阶段已完成、流程到达 spawn
  const svc = new NpmPackageService(dir, {
    npmCommand: ["this-cmd-does-not-exist-xyz"],
  });
  try {
    await svc.repair();
    expect.unreachable("expected spawn to throw");
  } catch (err) {
    expect((err as Error).message).toContain("this-cmd-does-not-exist-xyz");
  }
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
  expect(existsSync(join(dir, "bun.lock"))).toBe(false);
});

test("repair 幂等：目录/lockfile 不存在时跳过删除直接到达 spawn", async () => {
  // beforeEach 已建 node_modules，先删掉模拟不存在的场景
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "wa-pi-runtime", private: true, type: "module" }),
  );
  const svc = new NpmPackageService(dir, {
    npmCommand: ["this-cmd-does-not-exist-xyz"],
  });
  try {
    await svc.repair();
    expect.unreachable("expected spawn to throw");
  } catch (err) {
    // 到达 spawn（而非删除阶段抛错）即证明幂等跳过删除成立
    expect((err as Error).message).toContain("this-cmd-does-not-exist-xyz");
  }
});

test("repair 安装退出非 0 时抛「修复失败」", async () => {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "wa-pi-runtime", private: true, type: "module" }),
  );
  const svc = new NpmPackageService(dir, {
    npmCommand: [process.execPath, "-e", "process.exit(1)"],
  });
  try {
    await svc.repair();
    expect.unreachable("expected repair to fail");
  } catch (err) {
    expect((err as { code?: string }).code).toBe("npm.repairFailed");
  }
});

test("repair 成功路径：spawn 重建依赖后校验通过", async () => {
  // 关键：node_modules 会被 repair 先删，所以 spawn 命令必须真实重建 fake-dep
  // （模拟 bun install 的产出），校验才能通过。路径经 JSON.stringify 转义（Windows 反斜杠）。
  const depDir = join(dir, "node_modules", "fake-dep");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "wa-pi-runtime",
      private: true,
      type: "module",
      dependencies: { "fake-dep": "^1.0.0" },
    }),
  );
  const script =
    `require('node:fs').mkdirSync(${JSON.stringify(depDir)},{recursive:true});` +
    `require('node:fs').writeFileSync(${JSON.stringify(join(depDir, "package.json"))},JSON.stringify({name:'fake-dep',version:'1.0.0'}))`;
  // spawn 实际执行 `bun -e <script> install`：install 成为脚本 argv，不影响脚本执行，退出 0
  const svc = new NpmPackageService(dir, {
    npmCommand: [process.execPath, "-e", script],
  });
  await svc.repair(); // 不抛即通过
});

test("repair 校验失败：install 成功但依赖缺失时列出缺失包", async () => {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "wa-pi-runtime",
      private: true,
      type: "module",
      dependencies: { "missing-a": "^1.0.0", "missing-b": "^2.0.0" },
    }),
  );
  // 注：-e 脚本必须非空（用 no-op "0"）：当前 Bun 对空 -e 脚本会把位置参数 install
  // 当作 package.json script 名去 run，exit 1「Script not found」到不了校验分支
  const svc = new NpmPackageService(dir, {
    npmCommand: [process.execPath, "-e", "0"],
  });
  try {
    await svc.repair();
    expect.unreachable("expected repair to fail on missing deps");
  } catch (err) {
    expect((err as { code?: string }).code).toBe("npm.repairVerifyFailed");
    // 缺失包名进 params.names，人话文案由前端字典插值
    expect(
      (err as { params?: Record<string, string> }).params?.names,
    ).toContain("missing-a");
    expect(
      (err as { params?: Record<string, string> }).params?.names,
    ).toContain("missing-b");
  }
});

// —— 打包环境编译产物当 bun CLI：spawn env 必须显式带 BUN_BE_BUN=1 ——
// 根因回归：process.execPath 在打包环境是编译产物（WaPiKernel.exe），无 BUN_BE_BUN=1
// 时它不执行 bun add 而是启动内嵌 kernel（loadCatalog 失败 + 9778 EADDRINUSE，
// xiaolu 机器插件安装报错）。spawn 必须显式传 env，不依赖继承链。
test("spawn 传入 env 含 BUN_BE_BUN=1（编译产物当 bun CLI 的前置）", async () => {
  const envDump = join(dir, "spawn-env.json");
  const fakeBun = join(dir, "fake-bun.cjs");
  writeFileSync(
    fakeBun,
    `require("node:fs").writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({ BUN_BE_BUN: process.env.BUN_BE_BUN }));` +
      `require("node:fs").mkdirSync(${JSON.stringify(join(dir, "node_modules", "some-pkg"))}, { recursive: true });` +
      `require("node:fs").writeFileSync(${JSON.stringify(join(dir, "node_modules", "some-pkg", "package.json"))}, JSON.stringify({ name: "some-pkg", version: "1.0.0" }));`,
  );
  const svc = new NpmPackageService(dir, {
    npmCommand: ["node", fakeBun],
    opTimeoutMs: 30_000,
  });
  await svc.install("some-pkg", "1.0.0");
  const recorded = JSON.parse(await Bun.file(envDump).text());
  expect(recorded.BUN_BE_BUN).toBe("1");
});

// —— 并行插件安装串行化 ——
// 根因回归：并行安装多个插件会并发 bun add 写同一 node_modules + bun 缓存 →
// Windows EBUSY/ENOENT（failed copying files from cache）。spawn 必须排队串行，
// 任一时刻最多一个 bun 子进程。fake-bun 用 active 计数文件记录并发峰值。
test("并行安装串行化：同一时刻最多一个子进程（峰值=1）", async () => {
  const counter = join(dir, "active.txt");
  const peak = join(dir, "peak.txt");
  const fakeBun = join(dir, "fake-bun-serial.cjs");
  writeFileSync(
    fakeBun,
    `const fs = require("node:fs");
const counter = ${JSON.stringify(counter)};
const peak = ${JSON.stringify(peak)};
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
fs.writeFileSync(counter, String(n + 1));
const p = fs.existsSync(peak) ? Number(fs.readFileSync(peak, "utf8")) : 0;
fs.writeFileSync(peak, String(Math.max(p, n + 1)));
// 从参数里找包 spec：跳过 argv[1] 子命令与其后的 flag（如 --exact），
// 避免按固定位置取值——包管理器参数格式一变就解析错位。
const _args = process.argv.slice(2).slice(1).filter((a) => !a.startsWith("-"));
const _spec = _args[0] ?? "pkg";
const name = (_spec.startsWith("@")
  ? _spec.slice(_spec.indexOf("/") + 1)
  : _spec).split("@")[0];
const d = ${JSON.stringify(dir)};
fs.mkdirSync(d + "/node_modules/" + name, { recursive: true });
fs.writeFileSync(d + "/node_modules/" + name + "/package.json", JSON.stringify({ name, version: "1.0.0" }));
setTimeout(() => { fs.writeFileSync(counter, String(n)); process.exit(0); }, 300);`,
  );
  const svc = new NpmPackageService(dir, {
    npmCommand: ["node", fakeBun],
    opTimeoutMs: 30_000,
  });
  await Promise.all([
    svc.install("alpha", "1.0.0"),
    svc.install("beta", "1.0.0"),
  ]);
  const peakVal = Number(await Bun.file(peak).text());
  expect(peakVal).toBe(1);
});

test("并行安装串行化：跨实例并发同样互斥（队列必须模块级共享）", async () => {
  // 回归：opQueue 曾是实例字段，而 ExtensionManager.ensureNpmCommand 每次操作都
  // 重建 NpmPackageService 实例 → 并发 upgrade 各持独立队列 → 互斥失效，
  // 并发 bun add 互踩共享 runtimeDir（Windows EBUSY/ENOENT），
  // 多插件同时升级只有一个成功。队列必须跨实例共享，两实例并发时峰值仍为 1。
  const dir2 = dir + "-x2";
  mkdirSync(join(dir2, "node_modules"), { recursive: true });
  const pkgs = [
    [dir, "pkg-a"],
    [dir2, "pkg-b"],
  ] as const;
  for (const [d, name] of pkgs) {
    mkdirSync(join(d, "node_modules", name), { recursive: true });
    writeFileSync(
      join(d, "node_modules", name, "package.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
  }
  const svc1 = new NpmPackageService(dir);
  const svc2 = new NpmPackageService(dir2);

  let active = 0;
  let peak = 0;
  const fakeSpawn = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 25));
    active--;
    return { exitCode: 0, stderr: "" };
  };
  // spawnInner 为 private（仅类型层），运行时替换以观察并发峰值
  (svc1 as unknown as { spawnInner: unknown }).spawnInner = fakeSpawn;
  (svc2 as unknown as { spawnInner: unknown }).spawnInner = fakeSpawn;

  await Promise.all([svc1.upgrade("pkg-a"), svc2.upgrade("pkg-b")]);
  expect(peak).toBe(1);
});

// ===== --exact：bun add 必须写精确版本（防 pin 漂移导致扩展静默失效）=====
// 背景：bun add 默认把 caret 范围（^x.y.z）写进 package.json，而 settings.packages 存的是
// 精确实装版本。依赖树一旦被盘外重解析（repair 删 lock 后 bun install、装/卸其它包时的
// bun add），node_modules 会顶到新版本而 pin 不动 → pi 启动时按精确范围校验失败 →
// 离线模式下整包被跳过（扩展静默不加载）。加 --exact 从根上消除这种漂移。

/** 造一个"记录收到的参数"的假包管理器命令（跨平台：sh 脚本在 Windows 无法被 spawn 直接执行，
 *  改用当前 bun 可执行文件跑 .js 记录器；npmCommand 注入 [bunExe, script]，spawn 后
 *  process.argv.slice(2) 即包管理器收到的参数） */
function makeArgRecorder(dir: string): {
	cmd: string;
	script: string;
	read: () => string[];
} {
	const argsFile = join(dir, "spawn-args.json");
	const script = join(dir, "record-args.js");
	writeFileSync(
		script,
		`require("node:fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
	);
	return {
		cmd: process.execPath,
		script,
		read: () =>
			existsSync(argsFile)
				? (JSON.parse(readFileSync(argsFile, "utf8")) as string[])
				: [],
	};
}

test("install 以 --exact 调用包管理器", async () => {
  const rec = makeArgRecorder(dir);
  const svc = new NpmPackageService(dir, { npmCommand: [rec.cmd, rec.script] });
  // 假命令不会真的安装，随后 getInstalledVersion 校验失败抛错——参数已记录，忽略异常
  await svc.install("demo-pkg", "1.2.3").catch(() => {});
  expect(rec.read()).toEqual(["add", "--exact", "demo-pkg@1.2.3"]);
});

test("install 不带版本时同样带 --exact", async () => {
  const rec = makeArgRecorder(dir);
  const svc = new NpmPackageService(dir, { npmCommand: [rec.cmd, rec.script] });
  await svc.install("demo-pkg").catch(() => {});
  expect(rec.read()).toEqual(["add", "--exact", "demo-pkg"]);
});

test("upgrade 以 --exact 调用包管理器", async () => {
  const rec = makeArgRecorder(dir);
  const svc = new NpmPackageService(dir, { npmCommand: [rec.cmd, rec.script] });
  await svc.upgrade("demo-pkg").catch(() => {});
  expect(rec.read()).toEqual(["add", "--exact", "demo-pkg"]);
});

// ===== pi 1.5.0 升级：getPackageChangelog（包内 CHANGELOG.md 定位与区间提取的真 fixture） =====

/** 建一个已安装包：node_modules/<name>/{package.json, ...files} */
function makeInstalledPkg(
	name: string,
	pkgJson: Record<string, unknown>,
	files: Record<string, string> = {},
) {
	const pkgDir = join(dir, "node_modules", name);
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify(pkgJson));
	for (const [rel, content] of Object.entries(files)) {
		const p = join(pkgDir, rel);
		mkdirSync(join(p, ".."), { recursive: true });
		writeFileSync(p, content);
	}
	return pkgDir;
}

test("getPackageChangelog：包根 CHANGELOG.md 提取 (from, to] 区段", () => {
	makeInstalledPkg(
		"demo-ext",
		{ name: "demo-ext", version: "1.1.0" },
		{
			"CHANGELOG.md":
				"# Changelog\n## 1.1.0\n- 新功能列表\n## 1.0.0\n- 旧条目",
		},
	);
	const svc = new NpmPackageService(dir);
	const out = svc.getPackageChangelog("demo-ext", "1.0.0", "1.1.0");
	expect(out).toContain("1.1.0");
	expect(out).toContain("新功能列表");
	expect(out).not.toContain("旧条目");
});

test("getPackageChangelog：包根无 CHANGELOG.md → undefined", () => {
	makeInstalledPkg("demo-ext", { name: "demo-ext", version: "1.1.0" });
	const svc = new NpmPackageService(dir);
	expect(svc.getPackageChangelog("demo-ext", "1.0.0", "1.1.0")).toBeUndefined();
});

test("getPackageChangelog：pi.changelogPath 指向包外 → undefined（防逃逸）", () => {
	writeFileSync(join(dir, "escape.md"), "## 9.9.9\n- 不该被读到");
	makeInstalledPkg(
		"demo-ext",
		{ name: "demo-ext", version: "1.1.0", pi: { changelogPath: "../../escape.md" } },
	);
	const svc = new NpmPackageService(dir);
	expect(svc.getPackageChangelog("demo-ext", "1.0.0", "1.1.0")).toBeUndefined();
});

test("getPackageChangelog：pi.changelogPath 指定包内自定义路径 → 按它读取", () => {
	makeInstalledPkg(
		"demo-ext",
		{ name: "demo-ext", version: "1.1.0", pi: { changelogPath: "docs/UPDATES.md" } },
		{ "docs/UPDATES.md": "## 1.1.0\n- 自定义路径的更新" },
	);
	const svc = new NpmPackageService(dir);
	const out = svc.getPackageChangelog("demo-ext", "1.0.0", "1.1.0");
	expect(out).toContain("自定义路径的更新");
});

// ---- 最新版本缓存（模块级、跨实例）：list() 不等 registry 的底座 ----

test("getLatestVersion 失败也写缓存：TTL 内 isLatestVersionStale 为 false，且新实例共享缓存", async () => {
  __resetLatestVersionCache();
  // 不存在的命令 → spawn(pm ls) 抛错 → getLatestVersion 走 catch → 缓存 undefined
  //（不缓存的话 TTL 形同虚设：每次 list 都撞一次超时）
  const noCmd = { npmCommand: ["__no_such_npm_cmd__"] };
  const svc = new NpmPackageService(dir, noCmd);
  expect(svc.isLatestVersionStale("nope-pkg")).toBe(true);
  expect(svc.peekLatestVersion("nope-pkg")).toBeUndefined();
  expect(await svc.getLatestVersion("nope-pkg")).toBeUndefined();
  expect(svc.isLatestVersionStale("nope-pkg")).toBe(false);
  expect(svc.peekLatestVersion("nope-pkg")).toBeUndefined();
  // ExtensionManager.ensureNpmCommand 会重建实例：缓存必须跨实例
  const svc2 = new NpmPackageService(dir, noCmd);
  expect(svc2.isLatestVersionStale("nope-pkg")).toBe(false);
  // 已新鲜的包不触发 registry
  await svc.refreshLatestVersions(["nope-pkg"]);
});

