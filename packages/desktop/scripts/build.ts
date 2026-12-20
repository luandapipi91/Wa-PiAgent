// 构建编排：[0]测试钩子 → [1]build-kernel-sidecar(组装 resources/) → [2]electron-builder 出 portable/AppImage。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildSidecar, buildWeb } from "./build-kernel-sidecar";
import { parseArchList, type TargetArch } from "./build-arch";
import { stageNativeAssets } from "./stage-native-assets";
import { ensureSigningMaterial } from "./win-cert.cjs";
import { verifyWindowsRelease } from "./win-sign.cjs";
import { syncMacManifest } from "./latest-mac-manifest.cjs";

// 固化国内镜像：electron-builder 默认从 GitHub 下载 Electron 二进制 / winCodeSign / nsis，
// 国内直连 20.205.243.166(GitHub) 经常 ETIMEDOUT，导致打包 hang 住数分钟。
// 用 npmmirror 镜像避免联网超时；这些 env 必须在 spawn electron-builder 之前设置，
// run() 调用 spawnSync 时会继承当前 process.env。
process.env.ELECTRON_MIRROR ??= "https://npmmirror.com/mirrors/electron/";
process.env.ELECTRON_BUILDER_BINARIES_MIRROR ??=
  "https://npmmirror.com/mirrors/electron-builder-binaries/";

const PKG = join(import.meta.dir, "..");
const ROOT = join(PKG, "..", "..");
function run(bin: string, args: string[], cwd = PKG) {
  console.log(`[build] $ ${bin} ${args.join(" ")}`);
  // 必须显式传 env：Bun(Windows) 的 spawnSync 不继承进程启动后新设置的 process.env
  // （实测 cmd /c echo %VAR% 打印字面量），上面 ??= 设置的镜像变量会到不了 electron-builder，
  // 导致其回退 GitHub 下载 Electron 二进制并 ETIMEDOUT。
  // bun 用 process.execPath（真实 bun 可执行文件）：Windows 下 PATH 解析受 shell 环境
  // 影响（MSYS/宿主环境 PATH 可能不含 bun 目录，spawnSync("bun", shell:true) 报
  // "The system cannot find the path specified"），直接传完整路径规避（与
  // build-kernel-sidecar.ts 的 run 同款处理）。
  const resolvedBin = bin === "bun" ? process.execPath : bin;
  const r = spawnSync(resolvedBin, args, {
    cwd,
    stdio: "inherit",
    shell: false,
    env: { ...process.env },
  });
  if (r.status !== 0) {
    console.error(`[build] 失败: ${bin}`);
    process.exit(1);
  }
}

async function step0TestGate(noTest: boolean) {
  if (noTest) {
    console.log("[build] 跳过测试钩子(--no-test)");
    return;
  }
  console.log("[build] 步骤0: 测试钩子");
  run("bun", ["run", "typecheck"], ROOT);
  run("bun", ["run", "test"], ROOT);
}

/**
 * 步骤1c：把 Windows 签名材料（p12 路径 + 密码）注入 electron-builder。
 * 证书放仓库外（默认 ~/.wa-pi-ac），通过 WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD 传入，
 * 避免私钥进 git、也不在 yml 里硬编码机器路径。材料缺失直接终止打包——静默产出
 * 未签名包会让用户看到「未知的发布者」，且签名必须在分发前完成，事后无法补救。
 */
function provisionWinSigning() {
  if (process.env.WA_PI_SKIP_WIN_SIGN === "1") {
    console.log(
      "[build] ⏭️ WA_PI_SKIP_WIN_SIGN=1，跳过 Windows 签名（测试包；UAC 会显示未知发布者）",
    );
    return;
  }
  const material = ensureSigningMaterial();
  process.env.WIN_CSC_LINK = material.p12;
  process.env.WIN_CSC_KEY_PASSWORD = material.password;
  console.log(`[build] Windows 签名材料就绪（来源 ${material.source}）`);
}

/**
 * 步骤3：Windows 收尾校验（必须在 electron-builder 退出后做——它是在钩子之后才写
 * latest.yml 的）。签名会改变安装包大小，清单若未跟着重算，已装用户 OTA 必失败。
 */
function verifyWinReleaseGate(version: string) {
  const r = verifyWindowsRelease({ outDir: join(PKG, "release"), version });
  if (!r.ok) {
    console.error(`[build] ❌ Windows 产物校验失败: ${r.reason}`);
    process.exit(1);
  }
  console.log(
    `[build] ✅ ${r.fixed ? "latest.yml 已对齐签名后安装包" : "latest.yml 与已签名安装包一致"}`,
  );
}

/**
 * 确保目标 arch 的 SQLite dylib 已编译（macOS 语义检索依赖）。
 * 交叉打 arm64 时不能复用 x64 产物——arch 不符的 dylib 在 arm64 内核里无法 dlopen，
 * 所以命中缺失就把编译脚本跑一次（首次会下载 amalgamation，~5MB）。
 */
function ensureSqliteDylib(arch: TargetArch) {
  const name = arch === "arm64" ? "libsqlite3-arm64.dylib" : "libsqlite3.dylib";
  const p = join(ROOT, "packages", "kernel", "assets", "sqlite", name);
  if (existsSync(p)) return;
  console.log(`[build] 步骤1b-0: 编译 macOS sqlite dylib（arch=${arch}）`);
  run(
    "bun",
    ["run", "packages/kernel/scripts/build-sqlite-dylib.ts", `--arch=${arch}`],
    ROOT,
  );
}

(async () => {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      arch: { type: "string" },
      "no-test": { type: "boolean" },
    },
  });
  const target = values.target ?? "win";
  const arches = parseArchList(target, values.arch);
  await step0TestGate(!!values["no-test"]);
  console.log(`[build] 目标 ${target} 架构: ${arches.join(" + ")}`);
  console.log("[build] 步骤1: 组装 web（所有架构共用）");
  await buildWeb();
  // electron-builder 用 --mac；sidecar 平台名为 darwin
  const sidecarTarget = target === "mac" ? "darwin" : target;
  for (const arch of arches) {
    console.log(`[build] 步骤1a: 组装 kernel sidecar（${arch}）`);
    await buildSidecar(sidecarTarget, arch);
    if (target === "mac") ensureSqliteDylib(arch);
    console.log(
      `[build] 步骤1b: 准备原生资产（${arch}: onnxruntime-node / sharp / sqlite-vector）`,
    );
    await stageNativeAssets(
      sidecarTarget as "win" | "linux" | "darwin",
      arch,
    );
  }
  // macOS：用 iconutil 预生成标准 .icns（避免 electron-builder 内置转换产生 JPEG-2000 花屏图标）
  if (target === "mac")
    run("bash", [join(import.meta.dir, "generate-icons.sh")]);
  // 步骤1c：Windows 签名材料（缺就报错，绝不能静默产出未签名包）
  if (target === "win") provisionWinSigning();
  console.log(`[build] 步骤2: electron-builder 出 ${target}（${arches.join(", ")}）`);
  // --bun：electron-builder 依赖 stream/promises（Node 15+），系统 node v14 没有；
  // 强制 bun runtime 执行（与前端 vite --bun 同理）。env 镜像变量已在上方 process.env 设置，
  // bun 子进程继承，electron-builder 仍能走 npmmirror 镜像。
  // 双架构：显式 --x64/--arm64（不依赖构建机默认）；win/linux 不传（固定 x64）。
  // --publish never：electron-builder 在 CI 环境下默认隐式发布（onTagOrDraft 策略下
  // isPublish=true，会向 publish.url 直传产物）；本项目发布统一走 publish-oss.ts
  // （可审计、按顺序先传安装包后传清单），必须显式关掉内置发布。
  const archFlags = target === "mac" ? arches.map((a) => `--${a}`) : [];
  run("bun", [
    "--bun",
    "x",
    "electron-builder",
    `--${target}`,
    ...archFlags,
    "--publish",
    "never",
  ]);
  // 收尾校准：electron-builder 在 afterAllArtifactBuild 之后还会重写 latest-mac.yml，
  // 而 zip 已被 ditto 重打包 → 必须在子进程退出后按文件实际值再校一次（否则 OTA 校验失败）。
  if (target === "mac") {
    const r = syncMacManifest(join(PKG, "release"));
    if (r.updated) {
      console.log(`[build] ✅ latest-mac.yml 已按实际产物校准（${r.files.join(", ")}）`);
    } else {
      console.log(`[build] ⚠️ latest-mac.yml 未校准（${r.reason}）`);
    }
  }
  if (target === "win" && process.env.WA_PI_SKIP_WIN_SIGN !== "1") {
    const version = JSON.parse(
      readFileSync(join(PKG, "package.json"), "utf8"),
    ).version as string;
    verifyWinReleaseGate(version);
  }
  console.log("[build] ✅ 完成 → packages/desktop/release/");
})();
