// E2E globalSetup：启动隔离 kernel（端口 9776），把进程 pid 存到全局供 teardown 清理
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";

/** 假镜像端口：内核端口 +1（避免与真实 kernel / 前端 / 渠道 mock 端口冲突） */
const E2E_CUA_MIRROR_PORT = E2E_WS_PORT + 1;
/** Cua Driver 安装脚本的桩目录：install.ps1 / install.sh 直接成功退出，什么都不装 */
const CUA_STUBS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"fixtures",
	"cua-driver-stubs",
);

/**
 * 本地假镜像：只提供 cua-driver/latest.json（版本 0.0.1 占位），其余 404。
 * 内核经 WA_CUA_DRIVER_MIRROR_URL 指到这里，插件的后台安装就走它 + 桩脚本，不碰 OSS 与真驱动。
 * unref：不阻止 Playwright 进程退出。
 */
function startCuaMirror(): void {
	const manifest = {
		version: "0.0.1",
		tag: "cua-driver-rs-v0.0.1",
		assets: {
			win32: "cua-driver-rs-0.0.1-windows-x86_64.zip",
			darwin: "cua-driver-rs-0.0.1-darwin-universal.tar.gz",
		},
	};
	createServer((req, res) => {
		if (req.url === "/cua-driver/latest.json") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(manifest));
			return;
		}
		res.writeHead(404);
		res.end();
	})
		.listen(E2E_CUA_MIRROR_PORT, "127.0.0.1")
		.unref();
}

// 预置 agent.md 测试数据：E2E 用独立 WA_PI_DIR，里面默认无 agent 配置，
// 导致 agent:config:get 返回 null、AgentConfig modal 的 PartnersTab 不渲染。
// 这里写入 dev.md（含 partners 配置），让 configStore.getAgent("dev") 返回真实数据。
// 格式与 packages/kernel/tests/agent-md.test.ts 的 DEV_MD 一致（parseAgentMd 已验证）。
const DEV_AGENT_MD = `---
name: dev
displayName: 研发
avatar: "⚙️"
avatarColor: "#fab387-#f38ba8"
description: 后端研发
model: anthropic/claude-sonnet-4
thinking: high
tools: read, bash, edit
skills: architecture-review
mcpServers: []
partners:
  askTo: [product, test]
---
你是一名资深后端工程师。`;

// 预置记忆测试数据：memories/global/MEMORY.md（§ 分隔多条）+ USER.md（amaster memory 目录）。
// memory.spec.ts 通过文件系统断言列表/编辑/归档；必须在 kernel 启动前写入，
// 保证 MemoryStore.list() 首次读取就有数据。
const SEED_MEMORY_MD = "E2E 记忆条目一\n§\nE2E 记忆条目二";
const SEED_USER_MD = "E2E 用户偏好记忆";
// 注意：不要在此 seed providers.json——多数 spec 对供应商卡片/模型下拉的定位假设
// 与既有自 seed 约定耦合，凭空多一个 provider 会引发 strict 冲突/计数失败（实测大面积挂）。
// 「无 provider 首启弹 onboarding 向导」的连坐问题已在 onboarding-wizard.spec 的
// afterAll 快照还愿中根治，各 spec 的自 seed 约定不变。

// 预置一个测试项目（含项目级 AGENTS.md 指令文件 + 项目记忆），供记忆页作用域切换 E2E 使用。
// 必须在 kernel 启动前写入 projects.json，保证 projects:list 首次返回就有数据。
const SEED_PROJECT_CWD = join(E2E_WA_PI_DIR, "e2e-project");
const SEED_PROJECTS_JSON = JSON.stringify(
	{
		projects: [
			{
				id: "e2e-proj-1",
				name: "E2E项目",
				cwd: SEED_PROJECT_CWD,
				createdAt: 0,
			},
		],
		sessions: [],
	},
	null,
	2,
);

async function globalSetup() {
	// E2E_WA_PI_DIR 现为固定目录（见 playwright.config.ts 注释）：开头清空重建，
	// 清掉上一轮可能残留的 kernel 数据（崩溃时 teardown 未跑完），保证预置数据干净
	rmSync(E2E_WA_PI_DIR, { recursive: true, force: true });
	mkdirSync(E2E_WA_PI_DIR, { recursive: true });

	// 预置 agent 配置（在 kernel 启动前写入，确保 configStore 首次读取就有数据）
	mkdirSync(join(E2E_WA_PI_DIR, "agents"), { recursive: true });
	writeFileSync(join(E2E_WA_PI_DIR, "agents", "dev.md"), DEV_AGENT_MD, "utf8");

	// 关闭 pi 自动缩图（images.autoResize）：缩图在 worker 线程里加载 photon wasm，E2E 内核拉起的
	// 主智能体进程里加载失败，图片会被换成「[Image omitted]」占位——主智能体收图链路在 E2E 里
	// 不可用。关掉后 PNG/JPEG 原样内联（normalizeImage 不依赖 wasm）。kernel 启动会读该文件
	// 补齐 shellPath/defaultTools 等默认键，不会抹掉这里的设置。
	writeFileSync(
		join(E2E_WA_PI_DIR, "settings.json"),
		JSON.stringify({ images: { autoResize: false } }, null, 2),
		"utf8",
	);

	// 预置「存量受限智能体」：显式白名单且没配 agent-browser（升级前的存量形态）。
	// kernel 启动迁移（configStore.migrateAgentBrowserTools）会给它回填 mcp__agent_browser__*
	// （默认打开），供智能体 MCP tab 的组开关「显示开启」断言——验证回填迁移 + UI 通配展开完整链路。
	writeFileSync(
		join(E2E_WA_PI_DIR, "agents", "存量受限.md"),
		[
			"---",
			"displayName: 存量受限",
			'avatar: "📦"',
			'avatarColor: "#a6e3a1"',
			"description: 升级前的存量受限智能体",
			"model: anthropic/claude-sonnet-4",
			"thinking: high",
			"tools: [read]",
			"skills: []",
			"mcpServers: []",
			"partners:",
			"  askTo: []",
			"---",
			"你是存量受限智能体。",
		].join("\n"),
		"utf8",
	);

	// 预置第二台普通 MCP 服务器（disabled，不会被探测连通）：ensureBuiltin 把内置条目追加
	// 写在它后面，文件序 = [dummy, builtin]——「内置条目置顶」的顺序断言依赖这个逆序前提；
	// 没有它清单里只有内置一台，排序无从验证。
	writeFileSync(
		join(E2E_WA_PI_DIR, "mcp.json"),
		JSON.stringify(
			{
				mcpServers: {
					"e2e-dummy": {
						type: "stdio",
						command: "/nonexistent/e2e-dummy",
						args: [],
						enabled: false,
					},
				},
			},
			null,
			2,
		),
		"utf8",
	);

	// 预置一个内置技能（dataDir/skills，kernel 启动扫描）：供自动化任务指令输入框的
	// $ 技能弹窗（公共组件 SkillSuggestTextarea，仅技能非空时渲染）在真实浏览器验证
	mkdirSync(join(E2E_WA_PI_DIR, "skills", "e2e-skill"), { recursive: true });
	writeFileSync(
		join(E2E_WA_PI_DIR, "skills", "e2e-skill", "SKILL.md"),
		[
			"---",
			"name: E2E技能",
			"description: E2E 测试技能",
			"---",
			"",
			"# E2E技能",
			"用于 E2E 验证 $ 技能弹窗。",
			"",
		].join("\n"),
		"utf8",
	);

	// 预置记忆测试数据（memory.spec.ts 依赖）
	mkdirSync(join(E2E_WA_PI_DIR, "memories", "global"), { recursive: true });
	writeFileSync(
		join(E2E_WA_PI_DIR, "memories", "global", "MEMORY.md"),
		SEED_MEMORY_MD,
		"utf8",
	);
	writeFileSync(
		join(E2E_WA_PI_DIR, "memories", "global", "USER.md"),
		SEED_USER_MD,
		"utf8",
	);
	// 预置全局指令文件（指令文件 Tab 测试依赖）
	writeFileSync(
		join(E2E_WA_PI_DIR, "AGENTS.md"),
		"# 全局指令\n这是 E2E 测试的全局指令文件",
		"utf8",
	);

	// 预置测试项目：projects.json + 项目 cwd 下的 AGENTS.md（项目级指令文件）
	// + 项目记忆文件（让记忆页「项目」作用域有数据可查）。
	// 项目记忆目录由 projectNameFromCwd(cwd) 决定（basename），即 projects-memory/<basename>/MEMORY.md
	mkdirSync(SEED_PROJECT_CWD, { recursive: true });
	writeFileSync(
		join(SEED_PROJECT_CWD, "AGENTS.md"),
		"# E2E 项目指令\n这是项目级指令文件",
		"utf8",
	);
	// 预置 md 预览渲染测试文件（含居中容器/标题/表格/代码块/mermaid）：explorer.spec.ts 双击断言 markdown 渲染
	// 顶部 `<div align="center">` 内含空行与标题：块级虚拟滚动按空行切块时不得把它拆散（居中 logo 回归）
	writeFileSync(
		join(SEED_PROJECT_CWD, "PREVIEW.md"),
		[
			'<div align="center">',
			"",
			"**English** | 简体中文",
			"",
			'<img src="logo.png" alt="E2E logo" width="96" />',
			"",
			"# E2E 预览测试",
			"",
			"</div>",
			"",
			"| 列A | 列B |",
			"|-----|-----|",
			"| 1   | 2   |",
			"",
			"```ts",
			"const y = 2;",
			"```",
			"",
			"```mermaid",
			"graph TD",
			"  A --> B",
			"```",
			"",
		].join("\n"),
		"utf8",
	);
	// 居中容器里的 logo（2×2 PNG）：验证相对路径解析 + 图片确实渲染在容器内
	writeFileSync(
		join(SEED_PROJECT_CWD, "logo.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQW+IPRAwQCgAfJgSFrCPwhQAAAABJRU5ErkJggg==",
			"base64",
		),
	);
	writeFileSync(
		join(E2E_WA_PI_DIR, "projects.json"),
		SEED_PROJECTS_JSON,
		"utf8",
	);
	// 预置一个不支持预览的文件（zip）：FileViewer unsupported 分支显示「在文件管理器中打开」按钮的 E2E 依赖
	// 头部含 NUL（真 zip local file header 结构），被文本喷探判为二进制 → unsupported
	writeFileSync(
		join(SEED_PROJECT_CWD, "sample.zip"),
		Buffer.from([
			0x50,
			0x4b,
			0x03,
			0x04,
			0x14,
			0x00,
			0x00,
			0x00,
			...Buffer.from(" e2e-zip-placeholder", "utf8"),
		]),
	);
	// 预置 shell 脚本（主流代码文件预览 E2E 依赖）：kernel 显式映射 text/x-shellscript 放行，
	// 前端 bash 高亮渲染——回归「主流代码文件被 Bun 兑底 mime 拦截报不支持」
	writeFileSync(
		join(SEED_PROJECT_CWD, "build.sh"),
		'#!/bin/bash\necho "e2e build"\nexit 0\n',
		"utf8",
	);
	mkdirSync(join(E2E_WA_PI_DIR, "projects-memory", "e2e-project"), {
		recursive: true,
	});
	writeFileSync(
		join(E2E_WA_PI_DIR, "projects-memory", "e2e-project", "MEMORY.md"),
		"E2E 项目记忆条目",
		"utf8",
	);

	// 安全闸门：WS 端口已被占用说明有别的 kernel 在跑（很可能是用户正在使用的真实实例）。
	// 曾经因此把测试渠道写进、甚至误删用户真实渠道配置——此处必须直接中止，绝不复用。
	// 本机有真实 kernel 时请用 WA_PI_E2E_WS_PORT / WA_PI_E2E_WEB_PORT（+WA_PI_WEB_PORT）偏移。
	if (await checkPort(E2E_WS_PORT)) {
		throw new Error(
			`[e2e] 端口 ${E2E_WS_PORT} 已被占用（疑似正在运行的真实 kernel），为避免污染真实数据已中止。` +
				`请设置 WA_PI_E2E_WS_PORT / WA_PI_E2E_WEB_PORT / WA_PI_WEB_PORT 使用偏移端口。`,
		);
	}

	startCuaMirror();

	// 启动 kernel，注入独立 WA_PI_DIR（覆盖 ~/.wa-pi）与 WS 端口（默认 9776，可偏移避开本机真实 kernel）
	// WA_PI_SKIP_AGENT_SEED=1：关闭内置角色 seed，保持隔离环境只有预置的 dev.md，
	// 否则 kernel 启动会补齐 11 个内置角色，打破 agents.spec.ts「初始仅 1 个智能体」的前提
	const child = spawn("bun", ["run", "--filter", "@wa-pi/kernel", "dev"], {
		env: {
			...process.env,
			WA_PI_DIR: E2E_WA_PI_DIR,
			WA_PI_WS_PORT: String(E2E_WS_PORT),
			WA_PI_SKIP_AGENT_SEED: "1",
			// 内置「自动化控制」：镜像指向本地假镜像、脚本目录指向桩脚本 → E2E 里确定性地走一遍
			// 「后台安装 → 桩脚本成功退出但未装真驱动 → 进度 failed（未找到驱动）」，不碰 OSS 与真驱动
			WA_CUA_DRIVER_MIRROR_URL: `http://127.0.0.1:${E2E_CUA_MIRROR_PORT}/cua-driver/`,
			WA_CUA_DRIVER_SCRIPTS_DIR: CUA_STUBS_DIR,
			// 驱动查找强制「未安装」：本机若装了真驱动，安装流程否则不会被走到
			WA_CUA_DRIVER_FORCE_MISSING: "1",
			// 桩脚本每次运行追加一行到此文件，E2E 据此断言假镜像 + 桩链路真的被走到
			WA_CUA_E2E_STUB_MARKER: join(E2E_WA_PI_DIR, "cua-stub-runs.txt"),
			// 开启渠道 mock 适配器 + mock 测试端点，供 channels.spec.ts 全链路 E2E
			WA_PI_CHANNELS_MOCK: "1",
			// embedding 模型目录（显式声明意图，实际由下方 ...process.env 透传）：E2E 可指向
			// WA_PI_DIR 外的预置模型（globalSetup 会清空 E2E_WA_PI_DIR，内置 models/ 缓存必被
			// 删）；embedder 对该 env 走 localModelPath 免下载。不设时透传 undefined，与原行为
			// 完全等价（现场从镜像下载到 WA_PI_DIR/models）。
			WA_PI_MODEL_DIR: process.env.WA_PI_MODEL_DIR,
			// 内置 agent-browser 的浏览器就绪状态：E2E 固定注入「缺失」，
			// 验证 MCP 页的「安装浏览器」入口（不真的下载 Chrome）
			WA_PI_AGENT_BROWSER_DOCTOR_JSON: JSON.stringify({
				checks: [
					{
						id: "chrome.installed",
						status: "fail",
						message: "E2E: Chrome not found",
					},
				],
			}),
		},
		stdio: ["ignore", "pipe", "pipe"],
		shell: true, // Windows 下 bun 是 npm 装的 .cmd shim，需要 shell 解析，否则 spawn ENOENT
		// POSIX：shell:true 时 child.pid 是 sh 的 pid，SIGTERM 只杀 shell、kernel 成孤儿占用端口。
		// detached 让子进程成为进程组组长，teardown 用 kill(-pid) 杀整个进程组
		detached: process.platform !== "win32",
	});
	// kernel 日志落盘：失败排查用（e2e/kernel.log，teardown 不删，下次运行覆盖）
	const kernelLog = createWriteStream(
		join(process.cwd(), "e2e", ".kernel-e2e.log"),
	);
	child.stdout?.pipe(kernelLog, { end: false });
	child.stderr?.pipe(kernelLog, { end: false });

	// 等 kernel 起来（轮询 WS 端口）
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		const ok = await checkPort(E2E_WS_PORT);
		if (ok) {
			writeFileSync(join(E2E_WA_PI_DIR, ".kernel-pid"), String(child.pid));
			await disableCuaBuiltin();
			return;
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	child.kill();
	throw new Error(`E2E kernel 启动超时（端口 ${E2E_WS_PORT} 未监听）`);
}

// 内置「自动化控制」插件（@wa-pi/cua）：E2E 环境默认禁用——它会在每个会话的扩展状态栏常驻一项，
// 会打破 extension-hot-reload.spec.ts「卸载后 ext-status-bar 消失」的断言；wa-cua.spec.ts 自行启用并在结束时禁用。
// 等 seed 完成后再切（启动时 seed 与监听几乎同时，直接切可能 404）；插件缺席只警告不中止。
async function disableCuaBuiltin(): Promise<void> {
	const base = `http://127.0.0.1:${E2E_WS_PORT}`;
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		const list = (await fetch(`${base}/api/extensions`)
			.then((r) => r.json())
			.catch(() => null)) as {
			packages?: Array<{ name: string }>;
		} | null;
		if (list?.packages?.some((p) => p.name === "@wa-pi/cua")) {
			await fetch(`${base}/api/extensions/toggle`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "@wa-pi/cua", enabled: false }),
			}).catch(() => {});
			return;
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	console.warn("[e2e] 内置「自动化控制」插件未出现在 /api/extensions，跳过默认禁用");
}

// kernel 已去 WS 化（SSE /api/events + REST /api/*），用 HTTP 探活代替 WebSocket
async function checkPort(port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/projects`, {
			signal: AbortSignal.timeout(500),
		});
		return res.ok;
	} catch {
		return false;
	}
}

export default globalSetup;
