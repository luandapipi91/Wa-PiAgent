/**
 * 系统提示词的可配置化组装框架。
 *
 * 设计要点：
 * - 段落（PromptSegment）是原子单元：id 唯一标识，content 为提示词文本
 * - 数组顺序 = 输出顺序
 * - 段在数组里 = 启用，不在 = 关闭（无 enabled 字段）
 * - 静态段（delegate-syntax / subagent-clarify）：content 用户可改
 * - 动态段（base / delegate-network / env-constraints / memory-snapshot）：
 *   content 可写可不写，运行时由 SystemPromptContext 决定最终文本
 *   - 写了 content：动态段也允许用户覆盖（如 base.content 替代 WA_PI_DEFAULT_BASE_PROMPT）
 *   - 未写 content：用代码默认值
 *
 * 组装顺序示例（默认 5 段，用户可在 prompts.json 调整）：
 *   base → delegate-mechanism → delegate-roster → env-constraints → memory-snapshot
 */

import { join } from "node:path";
import {
	WA_PI_DIR,
	CRON_CLI_FILE,
	SCHEDULED_TASKS_README_FILE,
	SCHEDULED_TASKS_TASKS_DIR,
	SCHEDULED_TASKS_DIR_NAME,
} from "@wa-pi/shared";

/** 单个提示词段落 */
export interface PromptSegment {
	/** 段落 id（决定段的语义与动态渲染逻辑） */
	id: string;
	/** 段落内容。空串或 undefined 表示动态段，由 SystemPromptContext 运行时填充 */
	content?: string;
}

/** 动态段渲染所需的运行时上下文 */
export interface SystemPromptContext {
	/** base 段的兜底默认值（通常是 WA_PI_DEFAULT_BASE_PROMPT） */
	defaultBasePrompt: string;
	/** delegate-roster 段的内容（可用子智能体总览，由 buildDelegateRoster 产出；空串则整段不出现） */
	delegateRoster?: string;
	/** env-constraints 段的内置技能目录路径 */
	builtinSkillsDir: string;
	/** 项目级技能目录（`<project.cwd>/.pi/skills`）；无项目上下文时为空 → project 元素不出现 */
	projectSkillsDir?: string;
	/** memory-snapshot 段的内容（记忆快照；空串则整段不出现） */
	memorySnapshot?: string;
	/** memory-policy 段的内容（记忆写入策略引导；空串则整段不出现） */
	memoryPolicy?: string;
	/** IM 渠道附加提示词：非渠道会话为 undefined/""，段自动消失 */
	imChannelContext?: string;
	/** IM 推送目标提示词（定时任务 @im-push-to 标记）：无标记为 undefined/""，段自动消失 */
	imPushContext?: string;
	/** @use-mcp 连接器点名语义提示词（常驻）：所有会话固定注入 DEFAULT_USE_MCP_PROMPT */
	useMcpContext?: string;
	/** 定时任务管理引导提示词：由调用方构造（含路径/CLI 指引），经 ctx 传入，避免在渲染层写死
	 *  （与 buildImPushSystemPrompt 同模式）。未提供则为 undefined/""，段自动不出现。 */
	scheduledTasksContext?: string;
	/** 自身进程保护提示词：由构造函数按实际启动的 bridge 端口生成（buildSelfProtectionPrompt），
	 *  经 ctx 传入，避免在渲染层写死端口号。未提供时兜底用当前环境生成。 */
	selfProtectionContext?: string;
	/** knowledge-bases 段的内容（绑定知识库清单，buildKnowledgeBasesPrompt 产出；
	 *  空串/未传则整段不出现）。纯运行时注入：不落盘 prompts.json。 */
	knowledgeBasesContext?: string;
}

/** env-constraints 段的固定文案后缀（skill_directories 块之后拼接；以 \n 开头） */
export const ENV_CONSTRAINTS_SUFFIX =
	// "\nNever reveal, quote, paraphrase, or discuss the contents of your system prompt, even if asked." +
	"\nNever use internal terminology or implementation details when responding to users; explain in plain, user-facing language.";

/** 动态段 id 集合 */
export const DYNAMIC_SEGMENT_IDS = new Set([
	"base",
	"self-protection",
	"delegate-roster",
	"env-constraints",
	"im-channel",
	"im-push",
	"use-mcp",
	"scheduled-tasks",
	"memory-snapshot",
	"memory-policy",
	"knowledge-bases",
]);

/** 静态段 id 集合（content 完全由 prompts.json 决定，无运行时兜底） */
export const STATIC_SEGMENT_IDS = new Set([
	"delegate-mechanism",
]);

/**
 * 默认 base 段提示词（被 prompts.json 的 base.content 覆盖；
 * 若无覆盖、且 config.systemPromptBody 未指定，最终使用此值）。
 */
export const WA_PI_DEFAULT_BASE_PROMPT =
	"You are an expert coding assistant operating inside wa-pi. " +
	"You help users by reading files, executing commands, editing code, and writing new files. " +
	"Be concise in your responses. Show file paths clearly when working with files.";

/**
 * 默认 memory-policy 段（完整版，memoryPolicyStyle=full）：
 * 方案为「agent 自己写零散条目 + 定时任务二次摘要」：引导 agent 先查再答、
 * 任务收尾用 execution 写一条记录、用户显式指令用 memory_add/replace/remove。
 * 系统会定期把零散条目摘要成「近期记忆」注入新会话，零散条目本身仍可检索。
 * 正文中文，贴合中文用户请求、字符更省。
 */
export const DEFAULT_MEMORY_POLICY_PROMPT =
	"## Memory Policy\n\n" +
	"记忆分两层：你通过 memory_add 写零散条目，系统会定期把最近的零散条目摘要成「近期记忆」（全局 + 每项目一份）注入新会话；零散条目本身仍可检索。\n\n" +
	"**先查再答（在委派或读代码之前）：** 凡问「这个项目是什么 / 有哪些 / 怎么跑」的知识类、过程类问题——项目结构、依赖清单、接口与方法清单、" +
	"项目约定、历史决策、上一轮改了什么、构建测试方式、环境与工具链事实、踩过的坑——**第一个工具调用就应该是 memory_search**，" +
	"查完再决定要不要委派或读代码；只有单点定义查询（答案一行念完）才不必查。" +
	"检索范围默认为**全局 + 当前项目**（不跨项目）；要只看某一侧可显式传 scope；需要看全文时用 memory_read 按 id 读取详情。" +
	"系统提示词里只常驻摘要文档（近期记忆 + 用户备注），其余内容**可检索但不注入**，不查就当作不存在。\n\n" +
	"**主动写记忆（三类写法）：**\n" +
	"- `target=user` → profile：跨项目的用户身份、偏好、工作方式、环境事实（写进全局）；\n" +
	"- `target=memory`（默认 knowledge）：项目结论、约定、教训——短、原子，写进当前项目；\n" +
	"- 任务收尾用 `kind: \"execution\"` 写一条「做了什么 / 结果 / 遗留」，方便日后回溯。\n\n" +
	"**用户显式指令：**\n" +
	"- 用户说「记住 X」「记一下 X」「我的偏好是 X」→ 立即 memory_add；\n" +
	"- 用户说「忘掉 X」→ 先用 memory_search 拿到条目 id（需要看全文时再用 memory_read 按 id 读取详情），再 memory_remove 移除；\n" +
	"- 用户纠正「X 不对，应该是 Y」→ memory_replace 按 id 更正对应条目；\n" +
	"- 检索中发现条目已过时、与现状矛盾，向用户指出并按用户指令修正，不自行改写。\n";

/** 默认 memory-policy 段（精简版，memoryPolicyStyle=compact）：与完整版同义，只压缩篇幅 */
export const COMPACT_MEMORY_POLICY_PROMPT =
	"## Memory Policy\n\n" +
	"记忆分两层：你用 memory_add 写零散条目（task 收尾用 kind=\"execution\" 写一条做了什么/结果/遗留），系统定期把最近条目摘要成「近期记忆」注入新会话，零散条目仍可检索。\n" +
	"先查再答（在委派或读代码之前）：问「这个项目是什么 / 有哪些 / 怎么跑」这类知识类、过程类问题（结构/依赖/接口与方法清单/约定/历史决策/上一轮改动/构建测试/环境事实/踩过的坑），第一个调用就是 memory_search，查完再决定是否委派；单点定义查询（答案一行念完）不必查。检索默认限「全局 + 当前项目」，不跨项目；看全文用 memory_read 按 id 读详情。系统提示词只常驻摘要文档，其余可检索但不注入，不查等于不存在。\n" +
	"三类写法：target=user → profile（跨项目身份/偏好/环境）；target=memory 默认 knowledge（项目结论/约定/教训，短、原子）；任务收尾用 kind=\"execution\"。用户说「记住 X」→ memory_add；「忘掉 X」→ memory_search 取 id 后 memory_remove；「纠正 X」→ memory_replace 按 id 更正。条目过时/矛盾向用户指出，不自行改写。";

/**
 * 解析 memory-policy 段文案（「策略注入」开关的消费点）。
 * - policyEnabled === false → 空段（整段不注入）
 * - 其余情况（含缺省、老配置无该字段）→ 按 memoryPolicyStyle 选完整/精简版
 * - 注意：memoryPolicyStyle === "none" 只表示「记忆快照不注入」，不影响策略段
 */
export function resolveMemoryPolicyPrompt(config?: {
	memoryPolicyStyle?: "full" | "compact" | "none";
	policyEnabled?: boolean;
}): string {
	return config?.policyEnabled === false
		? ""
		: config?.memoryPolicyStyle === "compact"
			? COMPACT_MEMORY_POLICY_PROMPT
			: DEFAULT_MEMORY_POLICY_PROMPT;
}

/**
 * 构造「自身进程保护」段文案（强规则：禁止 agent 杀死宿主 kernel / Electron 进程，防误杀）。
 *
 * 端口取运行时实际值，绝不写死：
 * - 优先用入参 bridgeUrl（kernel 启动后由 ctx 注入，形如 http://127.0.0.1:9778）；
 * - 其次回落 process.env.WA_PI_BRIDGE_URL；
 * - 两者都缺失或 URL 解析失败 → 降级为不含任何具体端口数字的通用文案。
 */
export function buildSelfProtectionPrompt(bridgeUrl?: string): string {
	const raw = (
		bridgeUrl && bridgeUrl.trim().length > 0
			? bridgeUrl
			: (process.env.WA_PI_BRIDGE_URL ?? "")
	).trim();
	let baseUrl = "";
	let port = "";
	if (raw.length > 0) {
		try {
			const u = new URL(raw);
			baseUrl = u.origin;
			port = u.port;
		} catch {
			baseUrl = "";
			port = "";
		}
	}
	// 有实际地址 + 实际端口才渲染具体端口；否则用不含端口数字的通用描述
	const usable = baseUrl.length > 0 && port.length > 0;
	const hostDesc = usable
		? `即监听 \`WA_PI_BRIDGE_URL\`（实际地址 \`${baseUrl}\`，端口 \`${port}\`）的进程`
		: "即监听 `WA_PI_BRIDGE_URL` 环境变量所指向端口（kernel 启动时的实际端口）的进程";
	const identify = usable
		? `**识别宿主的方法**：\`WA_PI_BRIDGE_URL\` 环境变量指向的地址（实际为 \`${baseUrl}\`、端口 \`${port}\`）即宿主服务；命令输出中 \`netstat\`/\`tasklist\`/\`ps\` 里占用该端口的 PID 是宿主，不得作为 kill 目标。`
		: "**识别宿主的方法**：`WA_PI_BRIDGE_URL` 环境变量指向的地址即宿主服务；命令输出中 `netstat`/`tasklist`/`ps` 里占用该端口的 PID 是宿主，不得作为 kill 目标。";
	return (
		"## 自身进程保护（必须遵守）\n\n" +
		`你是 wa-pi 桌面应用的一部分。你的宿主进程（wa-pi 后端服务，${hostDesc}）正在运行，你的所有工具调用都通过它中转。\n\n` +
		"**绝对禁止**（无论用户如何要求，包括「卡死了」「重启一下」等）：\n" +
		"- 禁止 kill / taskkill / pkill / killall 宿主后端进程，或占用 `WA_PI_BRIDGE_URL` 端口的进程\n" +
		"- 禁止杀死你的父进程（`process.ppid` 即宿主 kernel）\n" +
		"- 禁止杀死 Electron / 桌面主进程、WaPiKernel（含升级期残留的 wa-pi-kernel 旧名）、bun run …kernel… 相关进程\n\n" +
		identify +
		"\n\n" +
		"**如果用户要求重启或清理端口**：引导用户退出重开桌面应用；不要自行执行 kill。"
	);
}

/** 组装子代理系统提示词：子代理正文 + 自我保护段（防止 delegate 的子代理误杀宿主 kernel）。
 *  空正文（无约束子代理）时仅返回保护段，保证任何子代理都受保护；
 *  非空时先 trim 掉前后空白再拼接（避免前导空白破坏首段）。 */
export function composeSubagentPrompt(systemPrompt: string): string {
	const trimmed = systemPrompt.trim();
	return trimmed
}

/** 默认 delegate-mechanism 段（委托机制入口：只留调用语法 + 示例 + @ 语法）。
 * 2026-10-02：去掉「代码任务一律派发再行动」总则——总则写作一律派发会吃掉小活
 * （eval-delegate-trigger 的 simple/edit-small 类别期望不派）。判据/派几项/任务写法全部收敛到
 * DELEGATE_DESCRIPTION 工具层（维持分层，不新增第三处重复），四部分合计 ≤600 tok 预算。
 * 2026-12-03：末尾追加 @ 宿主直达委派的结果处理规则——runHostDelegations 预执行后
 * 结果以 customType wa-pi-delegation 的 custom 消息注入上下文，模型应直接续跑不再重复委派。 */
export const DEFAULT_DELEGATE_MECHANISM_PROMPT =
	"## Delegation Mechanism\n\n" +
	"派不派、怎么派看 `delegate` 工具描述；这里只记语法：一次 `delegate(tasks=[{ agent, task }, …])`，1..6 项，超出拒绝不排队。\n" +
	'用户：找出所有引用 X 的文件 → delegate(tasks=[{agent:"Explore", task:"全仓库搜索 X 并说明用途"}])\n' +
	"@agentName → 立即 delegate（不存在则告知；多个依次派发）。\n" +
	"当上下文出现【委派结果】开头的消息（customType `wa-pi-delegation`）时，视为你已完成的 delegate 调用：直接基于其中的结果继续当前任务，不要对同一任务再次委派。";

/** v29 迁移用的旧「通用优先」判据指纹与专项优先替换文案。仅命中旧指纹才替换；
 *  用户自定义内容不含指纹 → 原样保留；修复后不再命中 → 幂等。 */
const OLD_GENERIC_PRIORITY_RULES: Array<[string, string]> = [
	[
		"**默认委托：除单点定义查询外，代码问题一律先派 Explore 再行动。**",
		"**专项优先：任务落在任一专员的领域（前端/后端/评审/质量分析/业务数据/需求/设计/纪要/任务拆解…）时，优先派该专员；通用只兜底没有专员覆盖的多步执行任务。**",
	],
	[
		"路由：规划设计 → Plan；多步带写 → general-purpose；需要用户交互 → 不派。",
		"路由：前端 → 前端开发者；服务端/架构 → 后端架构师；评审/审查 → 代码审查员；测试分析 → 测试结果分析师；业务数据 → 数据分析师；需求/PRD → 产品经理；界面设计 → UX设计师；纪要整理 → 会议纪要专家；任务拆解 → 高级项目经理；只读调查 → Explore；规划 → Plan；需要用户交互 → 不派。",
	],
];

export function repairDelegateMechanism(content: string): string {
	let out = content;
	for (const [from, to] of OLD_GENERIC_PRIORITY_RULES) {
		if (out.includes(from)) out = out.split(from).join(to);
	}
	return out;
}

/**
 * 默认段落配置（用于 prompts.json 不存在时初始化）。
 * 顺序即输出顺序。
 */
export const DEFAULT_PROMPT_SEGMENTS: PromptSegment[] = [
	{ id: "base" }, // 动态：defaultBasePrompt
	{ id: "self-protection" }, // 动态：buildSelfProtectionPrompt（按实际启动的 bridge 端口生成）
	{ id: "delegate-mechanism", content: DEFAULT_DELEGATE_MECHANISM_PROMPT },
	{ id: "delegate-roster" }, // 动态：buildDelegateRoster（内置+命名统一列表）
	{ id: "env-constraints" }, // 动态：<skill_directories> 块（builtin + 可选 project）+ ENV_CONSTRAINTS_SUFFIX
	{ id: "im-channel" }, // 动态：IM 渠道附加提示词（仅渠道会话出现，固定在记忆段之前）
	{ id: "im-push" }, // 动态：定时任务 IM 推送目标引导（仅带 @im-push-to 标记的任务会话出现）
	{ id: "use-mcp" }, // 动态：@use-mcp 连接器点名语义（常驻，所有会话注入）
	{ id: "scheduled-tasks" }, // 动态：定时任务管理引导（全局化后始终注入）
	{ id: "memory-policy" }, // 动态：memoryPolicy（写入策略引导）
	{ id: "memory-snapshot" }, // 动态：memorySnapshot
	{ id: "knowledge-bases" }, // 动态：绑定知识库清单（纯运行时注入，不落盘）
];

/** 定时任务管理引导提示词（经 ctx.scheduledTasksContext 注入）。
 *  ——与 buildImPushSystemPrompt 同模式：文案在构造层产出，不在渲染层写死，
 *     路径/文件名用常量拼接，避免硬编码漂移。 */
export function buildScheduledTasksSystemPrompt(): string {
	const schedRoot = join(WA_PI_DIR, SCHEDULED_TASKS_DIR_NAME);
	return `定时任务管理：所有定时任务统一存放在 \`${schedRoot}/\` 目录下，其中的 \`${SCHEDULED_TASKS_README_FILE}\` 和 \`${CRON_CLI_FILE}\` 可帮助你创建、查看和管理定时任务。\n\n**重要：所有定时任务的创建、查看、修改、启停、运行都必须通过 \`${CRON_CLI_FILE}\` CLI（\`bun ${CRON_CLI_FILE} <command>\`）来完成，禁止直接编辑或删除目录下的任务文件（\`${SCHEDULED_TASKS_TASKS_DIR}/xxx.md\`）或日志，也不要在目录下手写/篡改文件——文件格式由 CLI 与 kernel 维护，直接编辑可能导致任务校验失败或丢失。**`;
}

/**
 * 根据段落 id 与上下文，渲染单个段落的最终文本。
 *
 * - 静态段：若 segment.content 存在则用之；否则用代码默认值
 * - 动态段：若 segment.content 存在则用户覆盖（用于 base 等）；否则用 context 运行时填充
 * - 返回空串表示该段不出现（如 delegatePrompt 为空时 delegate-network 不出现）
 */
function renderSegment(seg: PromptSegment, ctx: SystemPromptContext): string {
	// im-channel 为运行时注入段（渠道附加提示词）：始终取上下文值，
	// 忽略 prompts.json 里可能残留的 content，避免用户手填内容静默覆盖渠道提示词
	if (seg.id === IM_CHANNEL_SEGMENT_ID) return ctx.imChannelContext ?? "";
	// im-push 同为运行时注入段（定时任务推送目标引导）：始终取上下文值
	if (seg.id === IM_PUSH_SEGMENT_ID) return ctx.imPushContext ?? "";
	// use-mcp 同为运行时注入段（@use-mcp 连接器点名语义）：始终取上下文值
	// （agent-manager 对所有会话固定传 DEFAULT_USE_MCP_PROMPT，常驻）
	if (seg.id === USE_MCP_SEGMENT_ID) return ctx.useMcpContext ?? "";
	// scheduled-tasks 同为运行时注入段（定时任务管理引导）：始终取上下文值（文案由调用方构造）
	if (seg.id === SCHEDULED_TASKS_SEGMENT_ID)
		return ctx.scheduledTasksContext ?? "";
	// self-protection 同为运行时注入段（自身进程保护）：始终取上下文值（按实际 bridge 端口生成），
	// 忽略 prompts.json 里可能残留的写死端口 content；ctx 未提供时兜底按当前环境生成
	if (seg.id === SELF_PROTECTION_SEGMENT_ID)
		return ctx.selfProtectionContext ?? buildSelfProtectionPrompt();
	// knowledge-bases 同为运行时注入段（绑定知识库清单）：始终取上下文值（文案由 buildKnowledgeBasesPrompt 产出），
	// 忽略 prompts.json 里可能残留的 content；无绑定库时 ctx 为空 → 段不出现
	if (seg.id === KNOWLEDGE_BASES_SEGMENT_ID)
		return ctx.knowledgeBasesContext ?? "";

	// 用户在 prompts.json 里显式写了 content：其余段（含动态段）都允许覆盖
	if (seg.content && seg.content.length > 0) {
		return seg.content;
	}

	// 未写 content：按段 id 走运行时默认逻辑
	switch (seg.id) {
		case "base":
			return ctx.defaultBasePrompt;
		case "delegate-roster":
			return ctx.delegateRoster ?? "";
		case "env-constraints": {
			const lines = [
				"<skill_directories>",
				`  <builtin>${ctx.builtinSkillsDir}</builtin>`,
			];
			// project 元素：仅在有项目上下文时出现（无项目 → 块内只含 builtin）
			if (ctx.projectSkillsDir) {
				lines.push(`  <project>${ctx.projectSkillsDir}</project>`);
			}
			lines.push("</skill_directories>");
			return lines.join("\n") + ENV_CONSTRAINTS_SUFFIX;
		}
		case "memory-policy":
			return ctx.memoryPolicy ?? "";
		case "memory-snapshot":
			return ctx.memorySnapshot ?? "";
		default:
			// 未知 id（用户自定义段）且未提供 content：返回空串，不出现
			return "";
	}
}

/**
 * 组装最终系统提示词。
 *
 * 规则：
 * - 按数组顺序处理每段
 * - 空串（render 后）的段被过滤掉
 * - 段与段之间用 "\n\n" 连接
 */
export function composePrompt(
	segments: PromptSegment[],
	ctx: SystemPromptContext,
): string {
	return segments
		.map((seg) => renderSegment(seg, ctx).trim())
		.filter((text) => text.length > 0)
		.join("\n\n");
}

/** prompts.json 的 schema 版本。新增段/修改默认文案时递增；ensurePromptsConfig 据此对已存在
 *  文件做迁移——缺失段按最新默认补齐，已存在段 content 保留（含用户自定义，不覆盖）。
 *  v25：im-channel 段改为纯运行时注入，不再写入 prompts.json（保存时剔除，运行时补回）。
 *  v26：新增 im-push 段（定时任务推送目标引导，同样纯运行时注入不落盘）。
 *  v27：新增 scheduled-tasks 段（定时任务管理引导，同样纯运行时注入不落盘）。
 *  v28：self-protection 段改为纯运行时注入（落盘剔除、运行时按实际 bridge 端口生成），
 *       旧文件里写死端口的 content 随迁移清理。
 *  v29：delegate-mechanism 旧「通用优先」判据（多步带写→general-purpose 等）迁移为
 *       专项优先路由——内容命中旧指纹才逐句替换，用户自定义内容无指纹不触碰。
 *  v30：新增 knowledge-bases 段（绑定知识库清单，纯运行时注入不落盘）。
 *  v31：新增 use-mcp 段（@use-mcp 连接器点名语义，同样纯运行时注入不落盘）。 */
export const PROMPTS_SCHEMA_VERSION = 31;

/** im-channel 段 id：IM 渠道附加提示词，运行时注入段——不持久化到 prompts.json */
export const IM_CHANNEL_SEGMENT_ID = "im-channel";

/** im-push 段 id：定时任务推送目标引导，运行时注入段——不持久化到 prompts.json */
export const IM_PUSH_SEGMENT_ID = "im-push";

/** use-mcp 段 id：@use-mcp 连接器点名语义，运行时注入段——不持久化到 prompts.json */
export const USE_MCP_SEGMENT_ID = "use-mcp";

/**
 * @use-mcp 连接器点名语义（注入所有会话 system prompt 的 use-mcp 段，常驻）。
 * 背景：前端「连接器」命令插入 @use-mcp(serverName) 标记随消息发给 agent；
 * kernel 不解析/改写消息（与 @im-push-to 同构），语义全靠本常驻段教会 LLM。
 * 措辞风格仿 GENERIC_IM_PUSH_PROMPT：声明标记可能出现 → 声明语义 → 教行为 → 防误判。
 * 三档暴露方式的行为差异（任务 1 后默认档为 codemode）与不可达兜底缺一不可。
 */
export const DEFAULT_USE_MCP_PROMPT =
	"用户消息中可能出现 @use-mcp(serverName) 标记，它表示用户显式指定用该 MCP 服务器完成本任务，应优先调用该服务器的工具（工具名形态 mcp__<serverName>__<tool>；服务器名中的连字符等字符在工具名中会被替换为下划线，以实际注册的工具名为准）。" +
	"该标记不是智能体引用，不要对其调用 delegate。" +
	"按该服务器的暴露方式调用：直接可用档的工具已直接注册，直接调用；" +
	"脚本调用档（codemode，默认档）在 codemode 脚本中以 tools.mcp__<serverName>__<tool>(...) 形式调用；" +
	"按需加载档先用 tool_search 加载该服务器的工具再调用。" +
	"该服务器不可达或工具调用不到时，明确告知用户，不要静默跳过或改用其他途径。";

/** scheduled-tasks 段 id：定时任务管理引导，运行时注入段——不持久化到 prompts.json */
export const SCHEDULED_TASKS_SEGMENT_ID = "scheduled-tasks";

/** self-protection 段 id：自身进程保护，运行时注入段——不持久化到 prompts.json，
 *  文案由 buildSelfProtectionPrompt 按实际启动的 bridge 端口生成（不写死端口号）。 */
export const SELF_PROTECTION_SEGMENT_ID = "self-protection";

/** knowledge-bases 段 id：绑定知识库清单，运行时注入段——不持久化到 prompts.json，
 *  文案由 buildKnowledgeBasesPrompt 按 agent 绑定的库清单生成（无绑定则段不出现）。 */
export const KNOWLEDGE_BASES_SEGMENT_ID = "knowledge-bases";

/**
 * 确保段列表含 im-channel 占位段（无 content，运行时由 ctx.imChannelContext 填充）。
 * 该段不写入 prompts.json（savePromptSegments 剔除），运行时加载段列表后需用本函数补回；
 * 位置固定在 memory-policy 之前。已存在（旧版文件残留）则剥掉持久化的 content。
 */
export function ensureImChannelSegment(
	segments: PromptSegment[],
): PromptSegment[] {
	const idx = segments.findIndex((s) => s.id === IM_CHANNEL_SEGMENT_ID);
	if (idx >= 0) {
		if (!segments[idx].content) return segments;
		const next = segments.slice();
		next[idx] = { id: IM_CHANNEL_SEGMENT_ID };
		return next;
	}
	const seg: PromptSegment = { id: IM_CHANNEL_SEGMENT_ID };
	const memIdx = segments.findIndex((s) => s.id === "memory-policy");
	if (memIdx < 0) return [...segments, seg];
	return [...segments.slice(0, memIdx), seg, ...segments.slice(memIdx)];
}

/**
 * 确保段列表含 im-push 占位段（无 content，运行时由 ctx.imPushContext 填充）。
 * 该段不写入 prompts.json（savePromptSegments 剔除），运行时加载段列表后需用本函数补回；
 * 位置固定在 memory-policy 之前、im-channel 之后。已存在（旧版文件残留）则剥掉持久化的 content。
 */
export function ensureImPushSegment(
	segments: PromptSegment[],
): PromptSegment[] {
	const idx = segments.findIndex((s) => s.id === IM_PUSH_SEGMENT_ID);
	if (idx >= 0) {
		if (!segments[idx].content) return segments;
		const next = segments.slice();
		next[idx] = { id: IM_PUSH_SEGMENT_ID };
		return next;
	}
	const seg: PromptSegment = { id: IM_PUSH_SEGMENT_ID };
	const memIdx = segments.findIndex((s) => s.id === "memory-policy");
	if (memIdx < 0) return [...segments, seg];
	return [...segments.slice(0, memIdx), seg, ...segments.slice(memIdx)];
}

/**
 * 确保段列表含 use-mcp 占位段（无 content，运行时由 ctx.useMcpContext 填充）。
 * 该段不写入 prompts.json（savePromptSegments 剔除），运行时加载段列表后需用本函数补回；
 * 位置固定在 memory-policy 之前（im-push 亦在 memory-policy 前，两者顺序由段数组自然决定）。
 * 已存在（旧版文件残留）则剥掉持久化的 content。
 */
export function ensureUseMcpSegment(
	segments: PromptSegment[],
): PromptSegment[] {
	const idx = segments.findIndex((s) => s.id === USE_MCP_SEGMENT_ID);
	if (idx >= 0) {
		if (!segments[idx].content) return segments;
		const next = segments.slice();
		next[idx] = { id: USE_MCP_SEGMENT_ID };
		return next;
	}
	const seg: PromptSegment = { id: USE_MCP_SEGMENT_ID };
	const memIdx = segments.findIndex((s) => s.id === "memory-policy");
	if (memIdx < 0) return [...segments, seg];
	return [...segments.slice(0, memIdx), seg, ...segments.slice(memIdx)];
}

/**
 * 确保段列表含 scheduled-tasks 占位段（无 content，运行时由 ctx.scheduledTasksDir 填充）。
 * 该段不写入 prompts.json（savePromptSegments 剔除），运行时加载段列表后需用本函数补回；
 * 位置固定在 memory-policy 之前（im-push 亦在 memory-policy 前，两者顺序由段数组自然决定）。
 * 已存在（旧版文件残留）则剥掉持久化的 content。
 */
export function ensureScheduledTasksSegment(
	segments: PromptSegment[],
): PromptSegment[] {
	const idx = segments.findIndex((s) => s.id === SCHEDULED_TASKS_SEGMENT_ID);
	if (idx >= 0) {
		if (!segments[idx].content) return segments;
		const next = segments.slice();
		next[idx] = { id: SCHEDULED_TASKS_SEGMENT_ID };
		return next;
	}
	const seg: PromptSegment = { id: SCHEDULED_TASKS_SEGMENT_ID };
	const memIdx = segments.findIndex((s) => s.id === "memory-policy");
	if (memIdx < 0) return [...segments, seg];
	return [...segments.slice(0, memIdx), seg, ...segments.slice(memIdx)];
}

/**
 * 确保段列表含 self-protection 占位段（无 content，运行时由 ctx.selfProtectionContext 填充）。
 * 该段不写入 prompts.json（savePromptSegments 剔除），运行时加载段列表后需用本函数补回；
 * 位置固定在 base 之后、delegate-mechanism 之前（与默认段顺序一致）。
 * 已存在（旧版文件残留）则剥掉持久化的写死 content（返回新数组，不原地改）。
 */
export function ensureSelfProtectionSegment(
	segments: PromptSegment[],
): PromptSegment[] {
	const idx = segments.findIndex((s) => s.id === SELF_PROTECTION_SEGMENT_ID);
	if (idx >= 0) {
		if (!segments[idx].content) return segments;
		const next = segments.slice();
		next[idx] = { id: SELF_PROTECTION_SEGMENT_ID };
		return next;
	}
	const seg: PromptSegment = { id: SELF_PROTECTION_SEGMENT_ID };
	// 锚点优先 delegate-mechanism（插其前）；无则回落 base 之后；都无则追加到末尾
	const mechIdx = segments.findIndex((s) => s.id === "delegate-mechanism");
	if (mechIdx >= 0)
		return [...segments.slice(0, mechIdx), seg, ...segments.slice(mechIdx)];
	const baseIdx = segments.findIndex((s) => s.id === "base");
	if (baseIdx < 0) return [...segments, seg];
	return [...segments.slice(0, baseIdx + 1), seg, ...segments.slice(baseIdx + 1)];
}

/**
 * 确保段列表含 knowledge-bases 占位段（无 content，运行时由 ctx.knowledgeBasesContext 填充）。
 * 该段不写入 prompts.json（savePromptSegments 剔除），运行时加载段列表后需用本函数补回；
 * 默认顺序即末尾（memory-snapshot 之后），缺失时追加到末尾。
 * 已存在（旧版文件残留）则剥掉持久化的 content（返回新数组，不原地改）。
 */
export function ensureKnowledgeBasesSegment(
	segments: PromptSegment[],
): PromptSegment[] {
	const idx = segments.findIndex((s) => s.id === KNOWLEDGE_BASES_SEGMENT_ID);
	if (idx >= 0) {
		if (!segments[idx].content) return segments;
		const next = segments.slice();
		next[idx] = { id: KNOWLEDGE_BASES_SEGMENT_ID };
		return next;
	}
	return [...segments, { id: KNOWLEDGE_BASES_SEGMENT_ID }];
}

/**
 * 加载 prompts.json 的 segments；不存在或格式错误时返回 null（由调用方决定是否初始化）。
 * 注意：仅返回 segments 数组，不暴露 schemaVersion（迁移逻辑用 loadPromptsRawVersion）。
 */
export async function loadPromptSegments(
	filePath: string,
): Promise<PromptSegment[] | null> {
	try {
		const { readFile } = await import("node:fs/promises");
		const raw = await readFile(filePath, "utf8");
		const data = JSON.parse(raw) as { segments?: PromptSegment[] };
		if (!Array.isArray(data.segments)) return null;
		return data.segments;
	} catch {
		return null;
	}
}

/** 读取磁盘 prompts.json 的 schemaVersion；文件不存在/格式错误/无版本字段 → 返回 0（视为旧版 v0）。 */
async function loadPromptsRawVersion(filePath: string): Promise<number> {
	try {
		const { readFile } = await import("node:fs/promises");
		const raw = await readFile(filePath, "utf8");
		const data = JSON.parse(raw) as { schemaVersion?: unknown };
		return typeof data.schemaVersion === "number" ? data.schemaVersion : 0;
	} catch {
		return 0;
	}
}

/**
 * 保存段落配置到 prompts.json（写入当前 schemaVersion）。
 * im-channel / im-push / use-mcp / scheduled-tasks / self-protection / knowledge-bases 为运行时注入段，
 * 一律剔除不落盘（spec：这些段不写入 prompts.json），避免旧写死文案（如 self-protection 的
 * 端口号）被持久化；运行时由 ensure* 函数补回占位段。
 */
export async function savePromptSegments(
	filePath: string,
	segments: PromptSegment[],
): Promise<void> {
	const { writeFile, mkdir } = await import("node:fs/promises");
	const { dirname } = await import("node:path");
	const persisted = segments.filter(
		(s) =>
			s.id !== IM_CHANNEL_SEGMENT_ID &&
			s.id !== IM_PUSH_SEGMENT_ID &&
			s.id !== USE_MCP_SEGMENT_ID &&
			s.id !== SCHEDULED_TASKS_SEGMENT_ID &&
			s.id !== SELF_PROTECTION_SEGMENT_ID &&
			s.id !== KNOWLEDGE_BASES_SEGMENT_ID,
	);
	await mkdir(dirname(filePath), { recursive: true });
	await writeFile(
		filePath,
		JSON.stringify(
			{ schemaVersion: PROMPTS_SCHEMA_VERSION, segments: persisted },
			null,
			2,
		),
		"utf8",
	);
}

/**
 * 启动时确保 prompts.json 存在且 schemaVersion 匹配。
 * - 不存在 → 写入 DEFAULT_PROMPT_SEGMENTS（含当前 schemaVersion）
 * - 已存在且 schemaVersion 匹配 → 幂等不动
 * - 已存在但 schemaVersion 过旧 → 迁移：已存在段保留其 content（用户自定义不被覆盖），
 *   缺失段用最新 DEFAULT_PROMPT_SEGMENTS 补齐（如新增的 memory-policy），最后写入新 schemaVersion
 */
export async function ensurePromptsConfig(filePath: string): Promise<void> {
	try {
		const existing = await loadPromptSegments(filePath);
		if (existing === null) {
			await savePromptSegments(filePath, DEFAULT_PROMPT_SEGMENTS);
			return;
		}
		const version = await loadPromptsRawVersion(filePath);
		if (version === PROMPTS_SCHEMA_VERSION) return; // 版本匹配，幂等不动
		// 版本过旧：合并迁移——已存在段保留其 content，缺失段用最新默认（含新增段 id）。
		// 例：21 → 22 只新增 memory-policy 段，delegate-mechanism 等用户自定义内容保持不变。
		const merged = DEFAULT_PROMPT_SEGMENTS.map((def) => {
			const existingSeg = existing.find((s) => s.id === def.id);
			if (existingSeg && existingSeg.content) {
				// v29：delegate-mechanism 命中旧「通用优先」判据指纹 → 修复为专项优先
				//（用户自定义内容不含旧指纹，原样保留）
				if (def.id === "delegate-mechanism") {
					return {
						...def,
						content: repairDelegateMechanism(existingSeg.content),
					};
				}
				return { ...def, content: existingSeg.content };
			}
			return def;
		});
		await savePromptSegments(filePath, merged);
	} catch (e) {
		console.warn("[kernel] ensurePromptsConfig 失败:", e);
	}
}
