// build-mac.yml workflow 结构测试：锁定 macOS 自动化打包的关键环节，
// 防止后续编辑把签名证书导入、macOS runner、测试包/发布护栏改坏。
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
	"build-mac.yml",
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
const job = workflow.jobs["build-mac"];
const steps: Array<Record<string, any>> = job.steps;
const buildStep = steps.find((s) => s.name === "构建 macOS 安装包")!;
const signStep = steps.find((s) => s.name === "导入 macOS 签名证书")!;
const uploadStep = steps.find((s) => s.name === "上传安装包 artifacts")!;
const publishStep = steps.find((s) => s.name === "上传到 OSS 发版")!;

test("只支持手动触发；mac 目标在 macOS runner 上构建", () => {
	expect(Object.keys(trigger)).toEqual(["workflow_dispatch"]);
	expect(job["runs-on"]).toMatch(/^macos-/);
	expect(steps[1].uses).toMatch(/^oven-sh\/setup-bun@/);
	expect(steps[1].with["bun-version"]).toBe("1.5.0");
	// 原生资产 staging 要求传递依赖（onnxruntime-node/sharp 等）可被 Node 解析规则找到 → hoisted 布局
	const installStep = steps.find((s) => s.name === "安装依赖")!;
	expect(String(installStep.run)).toContain("bun install --linker=hoisted");
});

test("dispatch 输入：arch 默认 both（x64+arm64），测试/未签名/发布默认关闭", () => {
	const inputs = trigger.workflow_dispatch.inputs;
	expect(inputs.arch.default).toBe("both");
	expect(inputs.arch.options).toEqual(["both", "x64", "arm64"]);
	expect(inputs.run_tests.default).toBe(false);
	expect(inputs.unsigned.default).toBe(false);
	expect(inputs.publish.default).toBe(false);
});

test("构建步骤走 build.ts --target=mac 且把 arch 传入；测试门禁默认用 --no-test 跳过", () => {
	const cmd = String(buildStep.run);
	expect(cmd).toContain("cd packages/desktop");
	expect(cmd).toContain("bun run scripts/build.ts");
	expect(cmd).toContain("--target=mac");
	expect(cmd).toContain("--arch=${{ inputs.arch }}");
	expect(cmd).toContain("--no-test");
	expect(cmd).toContain('inputs.run_tests');
	// unsigned=true 才跳过签名：WA_PI_SKIP_MAC_SIGN=1
	expect(buildStep.env.WA_PI_SKIP_MAC_SIGN).toContain("inputs.unsigned");
	// 正式构建不得出现 WA_PI_SKIP_MAC_SIGN 硬编码 1
	expect(raw).not.toMatch(/WA_PI_SKIP_MAC_SIGN:\s*["']?1["']?\s*$/m);
});

test("签名证书从 secrets 导入临时钥匙串并校验证书名，未签名模式跳过导入", () => {
	expect(signStep.if).toContain("!inputs.unsigned");
	expect(signStep.env.MAC_CSC_LINK).toContain("secrets.MAC_CSC_LINK");
	expect(signStep.env.MAC_CSC_KEY_PASSWORD).toContain("secrets.MAC_CSC_KEY_PASSWORD");
	const cmd = String(signStep.run);
	expect(cmd).toContain("openssl base64 -d");
	expect(cmd).toContain("security create-keychain");
	expect(cmd).toContain("security import");
	// 无人值守必需：否则 codesign 访问私钥会弹钥匙串授权框卡死
	expect(cmd).toContain("security set-key-partition-list");
	expect(cmd).toContain("security find-certificate");
	// 默认复用线上既有自签名证书名（换名需 repository variable MAC_CERT_NAME；换新证书会断老用户 OTA）
	expect(signStep.env.MAC_CERT_NAME).toContain("WA PI Agent Self-Signed");
	// 缺 secrets 时直接失败并给出指引，不能静默打出未签名包
	expect(cmd).toContain("exit 1");
});

test("artifact 覆盖双架构 dmg/zip/blockmap/latest-mac.yml，缺文件即失败", () => {
	expect(uploadStep.uses).toMatch(/^actions\/upload-artifact@v4/);
	const paths = String(uploadStep.with.path);
	for (const fragment of ["latest-mac.yml", "*.dmg", "*.dmg.blockmap", "*.zip", "*.zip.blockmap"]) {
		expect(paths).toContain(fragment);
	}
	expect(uploadStep.with["if-no-files-found"]).toBe("error");
});

test("CI 发布护栏：build.ts 对 electron-builder 显式 --publish never；electron 版本钉死", () => {
	// electron-builder 在 CI 下默认隐式发布（onTagOrDraft → isPublish=true）→ 必须显式关掉
	const buildTs = readFileSync(join(import.meta.dir, "..", "scripts", "build.ts"), "utf8");
	expect(buildTs).toMatch(/electron-builder[\s\S]{0,300}--publish[\s\S]{0,80}never/);
	// electron-builder 需要精确版本号（范围号在全新安装、无 lockfile 的 CI 上直接报错）
	const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
	expect(pkg.devDependencies.electron).toMatch(/^\d+\.\d+\.\d+$/);
});

test("发布：unsigned 明确拒绝；publish=true 才上传且校验 R2 凭证", () => {
	const guard = steps.find((s) => s.name === "发布前安全校验")!;
	expect(guard.if).toContain("inputs.publish");
	expect(guard.if).toContain("inputs.unsigned");
	expect(String(guard.run)).toContain("exit 1");
	expect(publishStep.if).toContain("inputs.publish");
	expect(publishStep.if).toContain("!inputs.unsigned");
	expect(publishStep.env.R2_ACCESS_KEY_ID).toContain("secrets.R2_ACCESS_KEY_ID");
	expect(publishStep.env.R2_SECRET_ACCESS_KEY).toContain("secrets.R2_SECRET_ACCESS_KEY");
	const cmd = String(publishStep.run);
	expect(cmd).toContain("bun run scripts/publish-oss.ts");
	expect(cmd).toContain("exit 1");
});
