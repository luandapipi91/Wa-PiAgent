// packages/kernel/src/npm-package-service.ts
import { join, relative } from "node:path";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { KernelError } from "./kernel-error";
import { extractChangelogEntries } from "./changelog";

export interface NpmPackageServiceOpts {
  /** 包管理器命令，默认 ["bun"]，从 settings.json.npmCommand 读取 */
  npmCommand?: string[];
  /** install/uninstall/upgrade 子进程超时（ms），默认 120000；测试注入短值 */
  opTimeoutMs?: number;
}

/** 包管理器操作默认超时：镜像源不可达/离线时 bun add 会挂起，
 *  2 分钟无结果判定失败（getLatestVersion 的 5s kill 同款防护思路） */
const NPM_OP_TIMEOUT_MS = 120_000;

/** 最新版本查询超时：spawn npm view 在 Windows 上实测 7-9s（npm 启动 + registry），5s 会被 kill 成永远查不到；
 *  现已不阻塞列表（见 peekLatestVersion / refreshLatestVersions），放宽到 20s 让它有机会成功 */
const VERSION_TIMEOUT_MS = 20_000;

/** 最新版本缓存 TTL：registry 查询慢，插件列表不能每次都等 */
export const LATEST_VERSION_TTL_MS = 60 * 60 * 1000;

/** 包名 → { version（undefined = 查询失败/离线，同样缓存：否则 TTL 内每次 list 都撞一次超时）, at }。
 *  模块级跨实例共享：ExtensionManager.ensureNpmCommand 每次操作都会重建 NpmPackageService 实例。 */
const latestVersionCache = new Map<string, { version: string | undefined; at: number }>();
/** 同一时刻只跑一轮后台刷新（列表页连点/多端同时拉只 spawn 一次） */
let refreshInflight: Promise<void> | null = null;

/** 测试夹具用：清空版本缓存与在飞状态 */
export function __resetLatestVersionCache(): void {
  latestVersionCache.clear();
  refreshInflight = null;
}

/** 模块级操作队列：所有 NpmPackageService 实例共享同一把互斥。
 *  必须跨实例：ExtensionManager.ensureNpmCommand 每次操作都会重建实例，
 *  若队列挂在实例上，并发 upgrade 各持独立队列、互斥失效——并发 bun add
 *  互踩共享 runtimeDir（Windows EBUSY/ENOENT），多插件同时升级只有一个成功。 */
let opQueue: Promise<void> = Promise.resolve();

export class NpmPackageService {
  private npmCommand: string[];
  private opTimeoutMs: number;

  constructor(
    private runtimeDir: string,
    opts: NpmPackageServiceOpts = {},
  ) {
    this.npmCommand = opts.npmCommand ?? ["bun"];
    this.opTimeoutMs = opts.opTimeoutMs ?? NPM_OP_TIMEOUT_MS;
    // 确保 runtimeDir 及其 package.json 始终存在，否则 bun add/remove 的 cwd
    // 和 package.json 缺失会导致 "No package.json, so nothing to remove"。
    if (!existsSync(this.runtimeDir))
      mkdirSync(this.runtimeDir, { recursive: true });
    const pkgJson = join(this.runtimeDir, "package.json");
    if (!existsSync(pkgJson)) {
      writeFileSync(
        pkgJson,
        JSON.stringify(
          { name: "wa-pi-runtime", private: true, type: "module" },
          null,
          2,
        ) + "\n",
      );
    }
  }

  /**
   * 把命令名解析为绝对路径（否则 Bun.spawn 在 PATH 不含该命令的环境会失败）。
   * bun → process.execPath（始终指向运行内核的那个 bun 二进制，dev/打包后均适用）；
   * 其他命令 → Bun.which 搜 PATH，搜不到返回原值让 spawn 报清晰错误。
   */
  private resolveCommand(cmd: string): string {
    if (cmd === "bun") return process.execPath;
    return Bun.which(cmd) ?? cmd;
  }

  /** 执行包管理器子进程，返回 exitCode + stderr；onProgress 按行转发 stdout/stderr。
   *  超时（默认 opTimeoutMs）kill 进程并返回 exitCode=-1 + 超时说明，
   *  由调用方统一走「exitCode !== 0 → throw」的既有错误路径。
   *  串行化：所有子进程操作排队，一次只跑一个（队列模块级，跨实例共享）。 */
  private async spawn(
    args: string[],
    onProgress?: (line: string) => void,
  ): Promise<{ exitCode: number; stderr: string }> {
    return this.enqueue(() => this.spawnInner(args, onProgress));
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = opQueue.then(op);
    // 队列吞错：单个操作失败不影响后续排队操作（错误由调用方自行处理）
    opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async spawnInner(
    args: string[],
    onProgress?: (line: string) => void,
  ): Promise<{ exitCode: number; stderr: string }> {
    const [cmd, ...rest] = [...this.npmCommand, ...args];
    const resolvedCmd = this.resolveCommand(cmd);
    const proc = Bun.spawn([resolvedCmd, ...rest], {
      cwd: this.runtimeDir,
      stdio: ["pipe", "pipe", "pipe"],
      // 显式 BUN_BE_BUN=1：process.execPath 在打包环境是编译产物（WaPiKernel.exe），
      // 无此 env 时它不会执行 bun add 而是启动内嵌 kernel（loadCatalog 失败 + 9778
      // EADDRINUSE——xiaolu 机器插件安装报错根因）。显式传递不依赖继承链。
      env: { ...process.env, BUN_BE_BUN: "1" },
    });
    // 超时 kill：离线/镜像源不可达时 bun add 会挂起，无超时则前端安装占位永远转圈
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }, this.opTimeoutMs);
    try {
      // 并发排空 stdout/stderr 防止管道阻塞；按行回推进度
      const [stderr] = await Promise.all([
        drainLines(proc.stderr, onProgress),
        drainLines(proc.stdout, onProgress),
      ]);
      const exitCode = await proc.exited;
      if (timedOut) {
        return {
          exitCode: -1,
          stderr: `操作超时 (${this.opTimeoutMs}ms) 已终止，请检查网络或镜像源配置后重试`,
        };
      }
      return { exitCode, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 安装 npm 包 */
  async install(
    name: string,
    version?: string,
    onProgress?: (line: string) => void,
  ): Promise<{ version: string }> {
    const pkg = version ? `${name}@${version}` : name;
    // --exact：写精确版本而非 caret 范围，避免与 settings.packages 的精确 pin 漂移
    // （漂移 + --offline 会让 pi 整包跳过该扩展，见 upgrade() 注释）
    const { exitCode, stderr } = await this.spawn(
      ["add", "--exact", pkg],
      onProgress,
    );
    if (exitCode !== 0) {
      throw new KernelError(
        "npm.installFailed",
        undefined,
        stderr || `exit code ${exitCode}`,
      );
    }
    const actualVersion = this.getInstalledVersion(name);
    if (!actualVersion)
      throw new KernelError("npm.installVerifyFailed", { name });
    return { version: actualVersion };
  }

  /** 卸载 npm 包。若包不在 node_modules 中则静默跳过（仅清理 settings.json 条目即可）。 */
  async uninstall(name: string): Promise<void> {
    if (!existsSync(join(this.runtimeDir, "node_modules", name))) return;
    const { exitCode, stderr } = await this.spawn(["remove", name]);
    if (exitCode !== 0) {
      throw new KernelError(
        "npm.uninstallFailed",
        undefined,
        stderr || `exit code ${exitCode}`,
      );
    }
  }

  /** 升级 npm 包到最新版。
   *  用 `add <name>`（不带版本号）而非 `update <name>`：`update` 只在现有 semver 范围内
   *  重新解析，而 package.json 里写的是精确版本（见下），范围内只有自身一个版本，
   *  导致 exit 0 但版本不变（升级静默失败）。`add` 会强制解析到最新版并写入。
   *
   *  **必须带 `--exact`**：bun 默认把 caret 范围（^x.y.z）写进 package.json，而
   *  settings.packages 存的是精确实装版本。两者一旦不同步（依赖树被 `repair` 删 lock 后
   *  `bun install`、或装/卸其它包时的 `bun add` 重解析顶到新版本），pi 启动时会因
   *  「pin ≠ 实装」判定需要安装，而 Wa-Pi 强制 --offline 装不了 → 整包被静默跳过
   *  （扩展不加载、界面无任何报错）。写精确版本可从根上消除这种漂移。 */
  async upgrade(
    name: string,
    onProgress?: (line: string) => void,
  ): Promise<{ version: string }> {
    const { exitCode, stderr } = await this.spawn(
      ["add", "--exact", name],
      onProgress,
    );
    if (exitCode !== 0) {
      throw new KernelError(
        "npm.upgradeFailed",
        undefined,
        stderr || `exit code ${exitCode}`,
      );
    }
    const actualVersion = this.getInstalledVersion(name);
    if (!actualVersion)
      throw new KernelError("npm.upgradeVerifyFailed", { name });
    return { version: actualVersion };
  }

  /** 全量重建依赖目录：删 node_modules + bun.lock 后按 package.json 重装。
   *  解决 bun install 按 lockfile 幂等复现无法修复的依赖树损坏（版本漂移、半安装）。
   *  删除 node_modules 遇 Windows 文件锁（会话占用扩展文件）重试 3 次×1s，
   *  仍失败抛错提示关闭会话；安装后校验 package.json 每个直接依赖可读到版本。 */
  async repair(onProgress?: (line: string) => void): Promise<void> {
    const nodeModules = join(this.runtimeDir, "node_modules");
    const lockfile = join(this.runtimeDir, "bun.lock");
    if (existsSync(nodeModules)) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          rmSync(nodeModules, { recursive: true, force: true });
          break;
        } catch (err) {
          if (attempt === 2) {
            throw new KernelError(
              "npm.repairCleanupFailed",
              undefined,
              (err as Error).message,
            );
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
    if (existsSync(lockfile)) rmSync(lockfile, { force: true });

    const { exitCode, stderr } = await this.spawn(["install"], onProgress);
    if (exitCode !== 0) {
      throw new KernelError(
        "npm.repairFailed",
        undefined,
        stderr || `exit code ${exitCode}`,
      );
    }

    // 校验：package.json 每个直接依赖都能在 node_modules 读到版本。
    // package.json 不可读/损坏时抛明确的 repairVerifyFailed：不能静默跳过校验，
    // 否则会把「修坏了」报成「修复成功」。
    const pkgJsonPath = join(this.runtimeDir, "package.json");
    let deps: Record<string, string>;
    try {
      deps = JSON.parse(readFileSync(pkgJsonPath, "utf8")).dependencies ?? {};
    } catch (err) {
      throw new KernelError(
        "npm.repairVerifyFailed",
        { names: pkgJsonPath },
        err instanceof Error ? err.message : String(err),
      );
    }
    const missing = Object.keys(deps).filter(
      (name) => !this.getInstalledVersion(name),
    );
    if (missing.length > 0) {
      throw new KernelError("npm.repairVerifyFailed", {
        names: missing.join(", "),
      });
    }
  }

  /**
   * 查询 npm registry 最新版本（慢：spawn npm view）。结果无论成败都写缓存；
   * 列表展示请走 peekLatestVersion（同步读缓存），由 refreshLatestVersions 在后台调用本方法。
   */
  async getLatestVersion(name: string): Promise<string | undefined> {
    let version: string | undefined;
    try {
      const { exitCode } = await this.spawn(["pm", "ls", name]);
      if (exitCode === 0) {
        // 用 npm view 查最新版本（bun pm ls 不提供此信息）
        // 此命令只读，使用 npm 而非 bun 因为 bun 无等效命令
        const npmCmd = Bun.which("npm") ?? "npm";
        const view = Bun.spawn([npmCmd, "view", name, "version"], {
          cwd: this.runtimeDir,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const timer = setTimeout(() => {
          // kill 失败仅表示进程已自行退出（超时竞态），无需处理——静默是意图
          try {
            view.kill();
          } catch {
            /* 进程已退出，kill 竞争失败可忽略 */
          }
        }, VERSION_TIMEOUT_MS);
        try {
          if ((await view.exited) === 0) {
            version = (await new Response(view.stdout).text()).trim() || undefined;
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      version = undefined;
    }
    // 成功/失败/离线一并缓存：失败不缓存会让 TTL 形同虚设——每次 list 都撞一次超时
    latestVersionCache.set(name, { version, at: Date.now() });
    return version;
  }

  /** 同步读缓存里的最新版本（TTL 内有效；未缓存/过期 → undefined）。供 list() 不等 registry 直接回包 */
  peekLatestVersion(name: string): string | undefined {
    const hit = latestVersionCache.get(name);
    return hit && Date.now() - hit.at < LATEST_VERSION_TTL_MS ? hit.version : undefined;
  }

  /** 缓存缺失或已过期 → 需要后台刷新 */
  isLatestVersionStale(name: string): boolean {
    const hit = latestVersionCache.get(name);
    return !hit || Date.now() - hit.at >= LATEST_VERSION_TTL_MS;
  }

  /**
   * 并行刷新一组包的最新版本并写缓存（每包走 getLatestVersion，失败也缓存）。
   * 已有一轮在跑则直接搭车等它，不重复 spawn；全部新鲜则无事可做。
   */
  async refreshLatestVersions(names: string[]): Promise<void> {
    const pending = names.filter((n) => this.isLatestVersionStale(n));
    if (pending.length === 0) return;
    if (refreshInflight) return refreshInflight;
    refreshInflight = Promise.allSettled(
      pending.map((n) => this.getLatestVersion(n)),
    ).then(() => undefined);
    try {
      await refreshInflight;
    } finally {
      refreshInflight = null;
    }
  }

  /** 读取 node_modules 中已安装包的版本 */
  getInstalledVersion(name: string): string | undefined {
    try {
      const pkgJson = join(
        this.runtimeDir,
        "node_modules",
        name,
        "package.json",
      );
      if (!existsSync(pkgJson)) return undefined;
      const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
      return pkg.version;
    } catch {
      return undefined;
    }
  }

  /** 读取已装包的 CHANGELOG 并提取 (fromVersion, toVersion] 新条目。
   *  changelog 定位对齐 pi 1.5.0 官方语义：package.json 的 pi.changelogPath（缺省
   *  "CHANGELOG.md"，空串视为禁用）；resolve 后必须仍在包根内（防路径逃逸，逃逸按无
   *  changelog 处理）。changelog 属锦上添花，任何异常 → undefined，绝不阻断升级。 */
  getPackageChangelog(
    name: string,
    fromVersion: string,
    toVersion: string,
  ): string | undefined {
    try {
      const pkgDir = join(this.runtimeDir, "node_modules", name);
      const pkgJson = JSON.parse(
        readFileSync(join(pkgDir, "package.json"), "utf8"),
      ) as { pi?: { changelogPath?: string } };
      const declared = pkgJson.pi?.changelogPath;
      if (declared === "") return undefined;
      const resolved = join(pkgDir, declared ?? "CHANGELOG.md");
      const rel = relative(pkgDir, resolved);
      if (!rel || rel.startsWith("..") || rel.startsWith("/")) return undefined;
      if (!existsSync(resolved)) return undefined;
      const md = readFileSync(resolved, "utf8");
      return extractChangelogEntries(md, fromVersion, toVersion) || undefined;
    } catch {
      return undefined;
    }
  }

  /** 读取 node_modules 中已安装包的 description */
  getDescription(name: string): string | undefined {
    try {
      const pkgJson = join(
        this.runtimeDir,
        "node_modules",
        name,
        "package.json",
      );
      if (!existsSync(pkgJson)) return undefined;
      const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
      return pkg.description;
    } catch {
      return undefined;
    }
  }
}

/**
 * 排空可读字节流，按行调用 onProgress；返回流的完整文本（用于 stderr 错误信息）。
 * 跨 chunk 边界正确处理：未以换行结尾的尾部缓冲会在下个 chunk 继续拼接。
 * 空白行被跳过（包管理器输出常有空行，避免噪声进度）。
 */
export async function drainLines(
  stream: ReadableStream<Uint8Array> | null,
  onProgress?: (line: string) => void,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let full = "";
  let buf = "";

  const flushCompleteLines = () => {
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (onProgress && line.trim()) onProgress(line);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunkText = decoder.decode(value, { stream: true });
    full += chunkText;
    if (onProgress) {
      buf += chunkText;
      flushCompleteLines();
    }
  }

  // 刷新 decoder 末尾残余字节
  const tail = decoder.decode();
  if (tail) full += tail;
  if (onProgress) {
    buf += tail;
    flushCompleteLines();
    // 末行无换行结尾也回推一次
    if (buf.trim()) onProgress(buf.replace(/\r$/, ""));
  }

  return full;
}
