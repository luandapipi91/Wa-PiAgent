// release.yml workflow 结构测试：锁定一键发版流水线的关键环节——
// 全量测试门禁 → 签名构建 mac（x64+arm64）+ win → 校验签名/哈希 → 上传 OSS → tag + GitHub Release。
// 防止后续编辑把门禁顺序、签名导入、发布护栏改坏。
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const WORKFLOW_PATH = join(
	import.meta.dir,
	"..",
	"..",
	"..",
	".github",
	"workflows",
	"release.yml",
);

// js-yaml 由 electron-builder 依赖携带（bun 隔离布局下不从根 node_modules 暴露），
// 与 after-all-artifact-build.cjs 取 app-builder-lib 的方式一致：从 electron-builder 起点解析。
const ebDir = createRequire(import.meta.url).resolve("electron-builder");
const yaml = createRequire(ebDir)("js-yaml") as {
	load(text: string): Record<string, any>;
};

const raw = readFileSync(WORKFLOW_PATH, "utf8");
const workflow = yaml.load(raw);
// YAML 1.1 解析器把 on 读成布尔 true；两种键都兼容
const trigger: Record<string, any> = workflow.on ?? (workflow as any)["true"];
const job = workflow.jobs.release;
const steps: Array<Record<string, any>> = job.steps;
const stepIndex = (name: string) => steps.findIndex((s) => s.name.startsWith(name));
const step = (name: string) => {
	const i = stepIndex(name);
	if (i < 0) throw new Error(`找不到 step: ${name}`);
	return steps[i];
};

test("手动触发一次跑完；macOS 托管 runner；写权限（打 tag / 建 Release）；Bun 1.5.0 + hoisted 依赖", () => {
	expect(Object.keys(trigger)).toEqual(["workflow_dispatch"]);
	expect(workflow.permissions?.contents).toBe("write");
	expect(job["runs-on"]).toMatch(/^macos-/);
	const install = step("安装依赖");
	expect(String(install.run)).toContain("bun install --linker=hoisted");
	const setupBun = steps.find((s) => String(s.uses).startsWith("oven-sh/setup-bun@"));
	expect(setupBun!.with["bun-version"]).toBe("1.5.0");
});

test("顺序硬约束：全量测试门禁在构建之前；构建之后才校验、上传 OSS、打 tag / 建 Release", () => {
	const order = [
		"准备测试环境",
		"全量测试门禁",
		"导入 macOS 签名证书",
		"导入 Windows 签名证书",
		"构建 macOS 安装包",
		"构建 Windows 安装包",
		"校验签名与清单哈希",
		"上传到 OSS 发版",
		"打 tag 并创建 GitHub Release",
	].map((name) => {
		const i = stepIndex(name);
		expect(i, name).toBeGreaterThanOrEqual(0);
		return i;
	});
	expect([...order].sort((a, b) => a - b)).toEqual(order);
});

test("测试门禁必跑全量（typecheck + 四包测试），无跳过开关；测试前先备好 CI 环境", () => {
	const gate = step("全量测试门禁");
	expect(String(gate.run)).toContain("bun run typecheck");
	expect(String(gate.run)).toContain("bun run test");
	expect(gate.if).toBeUndefined();
	// 没有可跳过测试的 dispatch 开关（全自动、全部通过才能发包）
	expect(raw).not.toContain("run_tests");
	expect(raw).not.toContain("unsigned");
	// 测试环境准备：sqlite dylib（测试进程用 WA_PI_SQLITE_DYLIB）、模型目录占位、rg/fd 预装
	const prep = String(step("准备测试环境").run);
	expect(prep).toContain("build-sqlite-dylib.ts");
	expect(prep).toContain("WA_PI_SQLITE_DYLIB");
	expect(prep).toContain("bge-base-zh-v1.5");
	expect(prep).toContain("sharkdp/fd");
	expect(prep).toContain("BurntSushi/ripgrep");
	expect(prep).toContain("GITHUB_PATH");
});

test("macOS 构建：从 secrets 导入临时钥匙串、校验证书名，再 --target=mac --arch=both 正式签名打包", () => {
	const sign = step("导入 macOS 签名证书");
	expect(sign.env.MAC_CSC_LINK).toContain("secrets.MAC_CSC_LINK");
	expect(sign.env.MAC_CSC_KEY_PASSWORD).toContain("secrets.MAC_CSC_KEY_PASSWORD");
	expect(sign.env.MAC_CERT_NAME).toContain("WA PI Agent Self-Signed");
	const cmd = String(sign.run);
	for (const fragment of [
		"openssl base64 -d",
		"security create-keychain",
		"security import",
		"security set-key-partition-list",
		"security list-keychains",
		"security find-certificate",
		"exit 1",
	]) expect(cmd).toContain(fragment);

	const buildMac = step("构建 macOS 安装包");
	expect(String(buildMac.run)).toContain("--target=mac");
	expect(String(buildMac.run)).toContain("--arch=both");
	expect(String(buildMac.run)).toContain("--no-test");
	expect(buildMac.env.WA_PI_SELF_SIGNED_CERT).toContain("WA PI Agent Self-Signed");
	// 正式发版不得跳过签名（未签名 / ad-hoc 会断老用户 OTA）
	expect(raw).not.toMatch(/WA_PI_SKIP_MAC_SIGN/);
});

test("Windows 构建：从 secrets 解出 p12 交给脚本环境变量，macOS runner 跨编译并签名", () => {
	const winSign = step("导入 Windows 签名证书");
	expect(winSign.env.WIN_CSC_LINK).toContain("secrets.WIN_CSC_LINK");
	expect(String(winSign.run)).toContain("openssl base64 -d");
	const buildWin = step("构建 Windows 安装包");
	expect(String(buildWin.run)).toContain("--target=win");
	expect(String(buildWin.run)).toContain("--no-test");
	expect(String(buildWin.env.WA_PI_WIN_SIGN_P12)).toContain("win-signing.p12");
	expect(String(buildWin.env.WA_PI_WIN_SIGN_PASSWORD)).toContain("secrets.WIN_CSC_KEY_PASSWORD");
	// 正式发版不得跳过 Windows 签名
	expect(raw).not.toContain("WA_PI_SKIP_WIN_SIGN");
	// arm64 runner 上的 Windows 签名/打包工具是 x86_64 → 需要 Rosetta
	const rosetta = step("安装 Rosetta");
	expect(String(rosetta.run)).toContain("softwareupdate --install-rosetta");
});

test("发布前校验：mac 双架构签名指纹 + 架构，两份清单的 sha512/size 与磁盘文件一致", () => {
	const verify = String(step("校验签名与清单哈希").run);
	expect(verify).toContain("codesign --verify --deep");
	expect(verify).toContain("codesign -d -r-");
	expect(verify).toContain("b912fa562a8c1c1fc355fd32220d7351d3a696d1");
	expect(verify).toContain("lipo -archs");
	expect(verify).toContain("x86_64");
	expect(verify).toContain("arm64");
	expect(verify).toContain("latest.yml");
	expect(verify).toContain("latest-mac.yml");
	expect(verify).toContain("sha512");
});

test("上传 OSS 用 R2 secrets 的 publish-oss；随后用 github.token 打 tag 并建 Release（含下载链接）", () => {
	const publish = step("上传到 OSS 发版");
	expect(publish.env.R2_ACCESS_KEY_ID).toContain("secrets.R2_ACCESS_KEY_ID");
	expect(publish.env.R2_SECRET_ACCESS_KEY).toContain("secrets.R2_SECRET_ACCESS_KEY");
	expect(String(publish.run)).toContain("bun run scripts/publish-oss.ts");
	expect(String(publish.run)).toContain("exit 1");

	const rel = step("打 tag 并创建 GitHub Release");
	expect(rel.env.GH_TOKEN).toContain("github.token");
	const cmd = String(rel.run);
	expect(cmd).toContain("git tag -a");
	expect(cmd).toContain("git push origin");
	expect(cmd).toContain("gh release create");
	expect(cmd).toContain("packages/desktop/RELEASE_NOTES.md");
	expect(cmd).toContain("WaPi-Setup-%s.exe");
	expect(cmd).toContain("WaPi-Setup-%s-arm64.dmg");
	expect(cmd).toContain("WaPi-Setup-%s-x64.dmg");
});

test("CI 发布护栏：build.ts 对 electron-builder 显式 --publish never；electron 版本钉死", () => {
	// electron-builder 在 CI 下默认隐式发布（onTagOrDraft → isPublish=true）→ 必须显式关掉
	const buildTs = readFileSync(join(import.meta.dir, "..", "scripts", "build.ts"), "utf8");
	expect(buildTs).toMatch(/electron-builder[\s\S]{0,300}--publish[\s\S]{0,80}never/);
	// electron-builder 需要精确版本号（范围号在全新安装、无 lockfile 的 CI 上直接报错）
	const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
	expect(pkg.devDependencies.electron).toMatch(/^\d+\.\d+\.\d+$/);
});
