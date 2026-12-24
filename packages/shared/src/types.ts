// WaPi 共享类型定义

import type { AgencyPreset, AgencyPresetMeta } from "./agency-presets";
import type {
	ProviderListEvent,
	ProviderSaveEvent,
	ProviderDeleteEvent,
	ProviderTestEvent,
	ProviderLoginStartEvent,
	ProviderLoginAnswerEvent,
	ProviderCancelLoginEvent,
	ProviderDiscardDraftEvent,
	ProviderLogoutEvent,
	ProviderListResult,
	ProviderTestResult,
	ProviderChangedEvent,
	ProviderLoginEvent,
	ProviderLoginStartResult,
	ProviderLogoutResult,
	ModelPresetsRequest,
	ModelPresetsResult,
} from "./providers";
import type {
	SkillListEvent,
	SkillToggleEvent,
	SkillListResult,
	SkillChangedEvent,
} from "./skills";
import type {
	ExtensionListEvent,
	ExtensionToggleEvent,
	ExtensionInstallEvent,
	ExtensionUninstallEvent,
	ExtensionUpgradeEvent,
	ExtensionRepairEvent,
	ExtensionListResult,
	ExtensionChangedEvent,
	ExtensionErrorEvent,
	ExtensionProgressEvent,
	ExtensionInstallDoneEvent,
	ExtensionUpgradeDoneEvent,
	ExtensionRepairProgressEvent,
	ExtensionRepairDoneEvent,
	ExtensionNotifyEvent,
	ExtensionCommandsListEvent,
	ExtensionCommandToggleEvent,
	ExtensionCommandsListResult,
	ExtensionCommandToggleResult,
	ExtensionCommandsChangedEvent,
	ExtensionDialogRespondEvent,
	ExtensionDialogRespondResult,
	ExtensionTuiInputEvent,
	ExtensionTuiInputResult,
	ExtensionTuiSnapshotEvent,
	ExtensionTuiSnapshotResult,
} from "./extensions";
import type {
	MemoryListEvent,
	MemoryListPageEvent,
	MemoryUpdateEvent,
	MemoryArchiveEvent,
	MemoryRestoreEvent,
	MemoryPurgeEvent,
	MemoryAddEvent,
	InstructionListEvent,
	MemoryConfigGetEvent,
	MemoryConfigSetEvent,
	MemorySearchEvent,
	MemoryListResult,
	MemoryListPageResult,
	MemoryChangedEvent,
	MemorySearchResultEvent,
	InstructionListResult,
	MemoryConfigEvent,
	MemoryCurationStatusGetEvent,
	MemoryCurationPauseEvent,
	MemoryCurationModelSetEvent,
	MemoryCurationRunEvent,
	MemoryCurationRunsListEvent,
	MemoryCurationRevisionsListEvent,
	MemoryCurationRevisionGetEvent,
	MemoryCurationRevisionRollbackEvent,
	MemoryDocsGetEvent,
	MemoryNotesSetEvent,
	MemoryDocsResetEvent,
	MemoryTimelineListEvent,
	MemoryCurationStatusResult,
	MemoryCurationPauseResult,
	MemoryCurationModelSetResult,
	MemoryCurationRunResult,
	MemoryCurationRunsListResult,
	MemoryCurationRevisionsListResult,
	MemoryCurationRevisionGetResult,
	MemoryCurationRevisionRollbackResult,
	MemoryDocsGetResult,
	MemoryNotesSetResult,
	MemoryDocsResetResult,
	MemoryTimelineListResult,
} from "./memory";
import type { AskReply, AskStateEntry } from "./ask";
import type {
	McpListEvent,
	McpSaveEvent,
	McpDeleteEvent,
	McpTestEvent,
	McpListToolsEvent,
	McpListResult,
	McpChangedEvent,
	McpProbeEvent,
	McpTestResult,
	McpToolsResult,
	McpLoginEvent,
	McpInstallProgressEvent,
} from "./mcp";
import type { SessionCommandsRequest, SessionCommandsResult } from "./commands";

export type AgentName = string;
export type AgentStateKey = `${string}:${AgentName}`;
export type AgentStatus = "idle" | "thinking" | "blocked";

// Composer / Prompt 的思考强度档位（UI 选择器）
// default = 按模型能力自动决定（kernel 映射为 medium 交给 pi 的 clampThinkingLevel：
// 支持思考的模型落到中等强度，不支持的被钳成 off）——它覆盖了原来独立的 "medium" 档，
// 故 medium 不再是可选值；存量 medium 在读取时归一为 default（见 normalizeThinkingLevel）。
export type ThinkingLevel = "default" | "disabled" | "high" | "max";

/**
 * 把存量/外来的思考档位归一为当前合法值。
 *
 * 历史值 `medium`（以及更早的 `low`）已被 `default` 取代：default 在支持思考的模型上
 * 本来就落到中等强度，在不支持的模型上两者同样被钳成 off，所以归一无损。
 * 未知值一律落到 `default`，避免选择器因无匹配 option 显示空白。
 */
export function normalizeThinkingLevel(value: unknown): ThinkingLevel {
	if (
		value === "default" ||
		value === "disabled" ||
		value === "high" ||
		value === "max"
	)
		return value;
	// medium / low / 未知 → default（语义等价或最安全）
	return "default";
}

export interface Partners {
	askTo: AgentName[];
}

/** 委派引导：注入 delegate 工具描述，引导主智能体在合适场景调起本智能体 */
export interface DelegationHints {
	whenToDelegate?: string; // 何时调起本智能体
	whenNotTo?: string; // 何时不调起
	benefit?: string; // 调起收益
}

export interface AgentConfig {
	displayName: string; // 唯一标识符 + 展示名（文件名/会话外键/partners 引用均用此字段）
	avatar: string;
	avatarColor: string; // "hex-hex" 渐变
	description: string;
	model: string | null; // null / "" = 跟随全局
	thinking: ThinkingLevel | null; // null = 未指定（kernel 侧按 medium 处理，与 "default" 等价）
	tools: string[];
	skills: string[];
	// 技能显式全不选：true = 该智能体不加载任何技能（与 skills:[] 的"继承全部"语义区分）
	skillsAllOff?: boolean;
	mcpServers: string[];
	knowledgeBaseIds?: string[]; // 绑定的知识库 id 列表
	partners: Partners;
	delegationHints?: DelegationHints; // 委派引导：注入 delegate 工具描述
	systemPromptBody?: string; // frontmatter 后的正文
}

/** 内置 subagent 的用户级覆盖（model / thinking）。type = 内置 subagent 英文名。 */
export interface SubagentOverride {
	type: string;
	model?: string | null;
	thinking?: ThinkingLevel | null;
	knowledgeBaseIds?: string[]; // 覆盖时绑定的知识库 id 列表（同 AgentConfig.knowledgeBaseIds）
}

/** 内置 subagent 完整信息（前端 AgentConfig 展示用）。systemPrompt/builtinToolNames 来自 pi-subagents，只读。 */
export interface SubagentInfo {
	name: string;
	displayName: string;
	description: string;
	emoji: string;
	gradient: [string, string];
	readOnly: boolean;
	systemPrompt: string;
	builtinToolNames: string[];
	/** 委派引导：从 ~/.pi/agent/agents/*.md 的 frontmatter 提取，前端只读展示 */
	delegationHints?: DelegationHints;
	override?: SubagentOverride;
}

// ============ 内置知识库（KB）============

/** 单库诊断（GET /api/knowledge/:id/health 回包） */
export interface KbDiagnostic {
	kbId: string;
	kbName: string;
	status: KbInfo["status"];
	stuck_indexing: boolean;
	last_progress_age_ms: number;
	/** 索引后被修改过的源文件（相对路径） */
	stale_files: string[];
	/** 库里仍有块、但源文件已不存在（相对路径） */
	orphan_files: string[];
	coverage_percent: number;
	total_source_files: number;
	indexed_files: number;
	/** 扫描阶段的跳过统计（原因 → 数量） */
	skipped: Record<string, number>;
}

/** 医生问题条目 */
export interface KbDoctorIssue {
	severity: "blocking" | "warning" | "info";
	kbName?: string;
	message: string;
	action: string;
}

/** 全库体检报告（GET /api/knowledge/doctor 回包） */
export interface KbDoctorReport {
	health_score: number;
	summary: string;
	issues: KbDoctorIssue[];
	diagnostics: KbDiagnostic[];
}

/** 知识库元信息（列表/详情展示用） */
export interface KbInfo {
	id: string;
	name: string;
	description: string;
	/** 源目录路径 */
	folderPath: string;
	/** scanning=扫描中 indexing=建索引中 ready=可用 error=失败 */
	status: "scanning" | "indexing" | "ready" | "error";
	fileCount: number;
	chunkCount: number;
	failedCount: number;
	autoWatch: boolean;
	/** 上次索引完成时间戳；从未索引过为 null */
	lastIndexedAt: number | null;
	/** 最近一次整轮索引失败的原因（status=error 时展示；成功一轮后清空） */
	lastError?: string | null;
	/** scanning/indexing 进行中的实时进度（完成后清除）。phase 与 indexing_jobs 阶段一致（规格 §6.1） */
	progress?: {
		phase: "scanning" | "extracting" | "chunking" | "embedding" | "committing";
		filesTotal: number;
		filesDone: number;
		chunksDone: number;
		/** 本轮待嵌入块总量（embedding 阶段才可知；之前为 0）。前端据此算块级真实推进 */
		chunksTotal?: number;
	};
	/** 上一轮 mirror 转换统计（knowledge_bases.mirror_meta 列）；旧库/从未转过为 null，前端不渲染副本行 */
	mirrorMeta?: { converterVersion: number; converted: number; degraded: number; images: number } | null;
}

/** knowledge_search 的对外 mode（12 个取值，对齐 pi-knowledge；code/config/errors/docs/decision 为别名） */
export type KbSearchMode =
	| "auto"
	| "fast"
	| "semantic"
	| "hybrid"
	| "semantic_hybrid"
	| "deep"
	| "adaptive"
	| "code"
	| "config"
	| "docs"
	| "errors"
	| "decision";

/** 归一后的检索策略（12 个 mode 经 retrievalModeFor 落到这 6 个） */
export type KbRetrievalMode = "fast" | "semantic" | "hybrid" | "semantic_hybrid" | "adaptive" | "deep";

/** provenance.match_reason 的取值 */
export type KbMatchReason = "bm25" | "vector" | "hybrid" | "rerank" | "adaptive";

/** 检索 profile（auto = 按查询内容与 mode 自动选） */
export type KbSearchProfile =
	| "auto"
	| "balanced"
	| "low_token"
	| "precision"
	| "recall"
	| "long_context"
	| "code"
	| "docs";

/** 排序诊断（scoreChunkForQuery 的产物，字段名对齐上游输出契约） */
export interface KbSearchRanking {
	adjusted_score: number;
	base_score: number;
	coverage: number;
	documentation_boost: number;
	is_localization: boolean;
	is_test: boolean;
	localization_penalty: number;
	path_boost: number;
	source_boost: number;
	test_intent: boolean;
	user_guide_intent: boolean;
}

/** 命中块出处（对齐上游 provenance；source_mtime 是索引时记录的源文件 mtime） */
export interface KbSearchProvenance {
	chunk_id: string;
	chunk_hash: string;
	indexed_at: number;
	source_mtime?: number;
	stale: boolean;
	match_reason: KbMatchReason;
	source_chunk_ids: string[];
}

/** 检索结果条目 */
export interface KbSearchHit {
	kbId: string;
	kbName: string;
	/** 库根绝对路径：与 sourcePath 拼起来即源文件绝对路径（无副本时与 filePath 相同） */
	kbFolderPath: string;
	content: string;
	/** 模型可读文件的路径：有 markdown 副本时为副本内相对路径（sourcePath + ".md"，
	 *  相对 mirror 目录），无副本时为源相对路径（= sourcePath，既有语义不变） */
	filePath: string;
	/** 源文件相对库根的路径（= chunks.file_path）：按文件查库 / 换算源绝对路径用 */
	sourcePath?: string;
	/** markdown 副本绝对路径（有副本时才有）：副本在 <waPiDir>/knowledge/<kbId>/mirror/ 下，
	 *  不在库根下（kbFolderPath + filePath 拼不出来），必须单独携带 */
	filePathAbs?: string;
	/** 归一后的上游文件类型词汇：markdown / text / html / docx / pdf … */
	fileType: string;
	title: string | null;
	breadcrumb: string | null;
	startLine: number | null;
	endLine: number | null;
	score: number;
	/** 查询词居中的片段摘要 */
	snippet: string;
	/** 排序诊断（覆盖率、加分/降权明细） */
	ranking: KbSearchRanking;
	provenance: KbSearchProvenance;
	/** 结果可能落后于磁盘（整库旧索引或该块源文件已与索引记录不符） */
	stale?: boolean;
}

/** 被跳过的库：reason 取 not_ready / missing / kb_not_found（kbId 过滤后无库可检）/
 * db_missing / db_error / lexical_anchor（hybrid 系列词法零命中）。
 * 注意：embedding 指纹不匹配的库仍参与检索（仅关向量通道），走 warnings 不走这里。 */
export interface KbSkippedKb {
	kbId: string;
	reason: string;
}

/** 检索调优参数摘要（下划线命名，对齐上游输出契约） */
export interface KbSearchTuningSummary {
	requested_profile: KbSearchProfile;
	selected_profile: Exclude<KbSearchProfile, "auto">;
	limit: number;
	snippet_max_length: number;
	min_hybrid_score: number;
	candidate_limit: number;
	retrieval_limit_per_kb: number;
	retrieved_candidates: number;
	filtered_candidates: number;
	diversity_candidates: number;
	candidate_pool_truncated: boolean;
	candidate_min: number;
	candidate_multiplier: number;
	adaptive_context_lines: number;
	adaptive_max_context_chars: number;
	adaptive_neighbor_target: number;
	deep_rerank_candidates: number;
	deep_rerank_top_k_multiplier: number;
}

/** knowledge_search 回包 */
export interface KbSearchResult {
	/** 本页是否有命中（空结果 = 知识库未覆盖，不许低分凑数） */
	found: boolean;
	results: KbSearchHit[];
	/** Wa-Pi 特有：被跳过的库与原因（上游只用 warnings 文本表达） */
	skippedKbs: KbSkippedKb[];
	/** 入参 mode 原样回显（code/errors 等别名不归一），对齐上游 mode_used */
	modeUsed: KbSearchMode;
	/** auto 回退链里在最终模式之前尝试过的模式 */
	retryModes?: KbRetrievalMode[];
	/** deep 模式是否真的做了重排（modeUsed 仍报 deep） */
	rerankUsed: boolean;
	totalCount: number;
	hasMore: boolean;
	warnings?: string[];
	tuning: KbSearchTuningSummary;
  /** 空结果时的重试建议（对齐上游 suggestions：非 auto 两条、auto 全弱一条） */
  suggestions?: string[];
}

/** 首次扫描预览：文件总量与建议跳过清单 */
export interface KbScanPreview {
	totalFiles: number;
	totalBytes: number;
	skippable: Array<{
		path: string;
		/** suggested_excluded=命中默认排除规则 oversized=超大小上限 binary=二进制
		 * unreadable=无法读取 inaccessible=无访问权限 extraction_failed=文本抽取失败 */
		reason: "suggested_excluded" | "oversized" | "binary" | "unreadable" | "inaccessible" | "extraction_failed";
	}>;
}

/** SSE 事件：知识库索引进度（kernel → 前端广播）。phase 与 indexing_jobs 阶段一致（规格 §6.1） */
export interface KbProgressEvent {
	type: "knowledge:progress";
	kbId: string;
	phase: "scanning" | "extracting" | "chunking" | "embedding" | "committing";
	filesTotal: number;
	filesDone: number;
	chunksDone: number;
	/** 本轮待嵌入块总量（embedding 阶段才可知；之前为 0） */
	chunksTotal?: number;
	status: "scanning" | "indexing" | "ready" | "error";
}

// ============ 内置知识库：前端 → kernel 事件（REST 路由与 WS 共用同一批，任务 10）============

export interface KnowledgeListEvent {
	type: "knowledge:list";
}

export interface KnowledgePreviewEvent {
	type: "knowledge:preview";
	/** 待预览扫描的源目录绝对路径 */
	folderPath: string;
}

export interface KnowledgeCreateEvent {
	type: "knowledge:create";
	folderPath: string;
	/** 不填时取 folderPath basename */
	name?: string;
	/** 不填时用默认描述模板 */
	description?: string;
	/**
	 * 预览计划令牌（来自 knowledge:preview 回包）。
	 * 仅用于报告「预览后目录有变化」，不能阻断创建；无效/过期令牌直接忽略。
	 * kernel 进程内存有效（TTL 10 分钟，最多 32 条）。
	 */
	planToken?: string;
}

export interface KnowledgeIndexEvent {
	type: "knowledge:index";
	kbId: string;
}

export interface KnowledgeCancelEvent {
	type: "knowledge:cancel";
	kbId: string;
}

export interface KnowledgeDeleteEvent {
	type: "knowledge:delete";
	kbId: string;
}

export interface KnowledgeUpdateEvent {
	type: "knowledge:update";
	kbId: string;
	name?: string;
	description?: string;
	autoWatch?: boolean;
}

export interface KnowledgeFailedEvent {
	type: "knowledge:failed";
	kbId: string;
}

/** 深度重排开关：GET 状态 / 保存开关（PUT 语义） */
export interface KnowledgeRerankEvent {
	type: "knowledge:rerank";
}

export interface KnowledgeRerankSaveEvent {
	type: "knowledge:rerank:save";
	enabled: boolean;
}

export interface KnowledgeRerankRetryEvent {
	type: "knowledge:rerank:retry";
}

/** 单库诊断请求（GET /api/knowledge/:id/health） */
export interface KnowledgeHealthEvent {
	type: "knowledge:health";
	kbId: string;
}

/** 全库体检请求（GET /api/knowledge/doctor） */
export interface KnowledgeDoctorEvent {
	type: "knowledge:doctor";
}

// ---- kernel 回复 ----

export interface KnowledgeListResult {
	type: "knowledge:list";
	kbs: KbInfo[];
}

export interface KnowledgePreviewResult {
	type: "knowledge:preview";
	preview: KbScanPreview;
	/**
	 * 预览计划令牌：创建时回传给 knowledge:create，kernel 用它比对目录是否变化。
	 * 缺失表示本次预览未记录计划（旧版本 kernel）。
	 */
	planToken?: string;
}

export interface KnowledgeCreateResult {
	type: "knowledge:create";
	kb: KbInfo;
	/**
	 * 预览后目录变化（仅当请求带了有效 planToken 且比对出差异时存在）：
	 * 创建不受影响、索引按最新目录执行，前端只用来提示用户预览已过期。
	 */
	planChanged?: { added: string[]; removed: string[] };
}

export interface KnowledgeIndexResult {
	type: "knowledge:index";
	kb: KbInfo;
}

export interface KnowledgeCancelResult {
	type: "knowledge:cancel";
	kb: KbInfo;
}

export interface KnowledgeDeleteResult {
	type: "knowledge:delete";
	ok: true;
}

export interface KnowledgeUpdateResult {
	type: "knowledge:update";
	kb: KbInfo;
}

/** 最近一轮索引的失败文件清单（进程内内存；kernel 重启后丢失可接受，failed_count 兑底） */
export interface KnowledgeFailedResult {
	type: "knowledge:failed";
	failures: Array<{ path: string; reason: string }>;
}

/** 深度重排状态回包（enabled 来自设置，status/progress 来自模型加载器） */
export interface KnowledgeRerankResult {
	type: "knowledge:rerank";
	enabled: boolean;
	status: "idle" | "downloading" | "ready" | "failed";
	model: string;
	progress?: number;
	error?: string;
}

/** 单库诊断结果 */
export interface KnowledgeHealthResult {
	type: "knowledge:health";
	diagnostic: KbDiagnostic;
}

/** 全库体检结果 */
export interface KnowledgeDoctorResult {
	type: "knowledge:doctor";
	report: KbDoctorReport;
}

export interface ProjectEntity {
	id: string;
	name: string;
	cwd: string;
	createdAt: number;
}

/** token 用量五项合计：session:stats 的主/子代理分解与会话记录持久化共用。 */
export interface TokenUsageSummary {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface SessionEntity {
	id: string;
	projectId: string;
	primaryAgent: AgentName;
	title: string;
	createdAt: number;
	lastActivity: number;
	piSessionFile: string; // SDK jsonl 文件路径 ~/.pi/agent/sessions/<id>.jsonl
	deletedAt?: number;
	deletedReason?: "manual" | "auto";
	/** 预热占位记录：新建会话页挂载时 getCommands 兜底创建（预热 pi 进程用），
	 * 尚无用户消息。loadActive（侧栏列表）过滤此类记录；首次发送消息时由
	 * fillSessionTitleIfEmpty 填标题并清除该标记（转正）。 */
	placeholder?: boolean;
	/** 会话来源：手动交互缺省；im=IM 渠道进站；scheduler=定时任务执行
	 * （独立于侧栏列表，只在执行记录里查看；loadActive 过滤 scheduler，
	 * 存量数据靠 id sched- 前缀兑底）。 */
	source?: "im" | "scheduler";
}


/** 会话正文搜索命中（kernel `/api/sessions/search` 返回，上限 50）。 */
export interface SessionSearchHit {
	sessionId: string;
	/** 命中消息在会话 JSONL 里的条目 id（与 readSessionHistory 的 entryId 同源） */
	entryId: string;
	/** 命中处前后约 60 字的片段（已折叠空白） */
	snippet: string;
	/** 命中消息的落盘时间戳（ms） */
	ts: number;
}

// ===== Pi 原生消息类型（镜像 @mariozechner/pi-ai，避免运行时依赖）=====
// 说明：Pi 原生类型还带 textSignature/thinkingSignature/redacted/thoughtSignature
// 等签名/脱敏字段，前端渲染用不到，这里按"最小可渲染集"省略。

export interface TextContent {
	type: "text";
	text: string;
}
export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	redacted?: boolean;
}
export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}
export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
	/** JSONL 条目 id（kernel 历史加载时注入；实时事件无此字段） */
	entryId?: string;
}

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | ToolCall)[];
	model: string;
	stopReason: string;
	timestamp: number;
	/** JSONL 条目 id（kernel 历史加载时注入；实时事件无此字段） */
	entryId?: string;
	// 运行时错误文案：SDK 把 provider 失败编码成 stopReason:"error" 的消息时携带。
	// kernel 读取它翻译成 {type:"error"} 广播给前端；前端渲染层不直接消费。
	errorMessage?: string;
	// 整轮耗时（ms）：本轮最后一条 assistant.timestamp − user.timestamp。
	// 仅成功完成的轮注入（失败回合/旧数据无此字段）。历史加载由 kernel 注入，
	// 实时轮由前端在 agent_end 时写回。渲染层据此显示「本轮时长」。
	turnElapsedMs?: number;
	// usage：透传 Pi SDK 的 Usage 对象。message_end 时由 kernel 原样转发到前端。
	// 旧消息无此字段，前端需兼容 undefined。cost 字段不在前端使用故不定义。
	usage?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
	};
}

/** 嵌套调用（如 codemode 脚本经 ctx.executeTool() 发起的调用）的单条记录。
 *  镜像 pi-ai `NestedToolCallRecord`：**不含结果内容**，只有 id/name/arguments/status。 */
export interface NestedToolCallRecord {
	/** 形如 `<父 toolCallId>/N`（pi 的 NestedCallRecorder 逐条编号） */
	id: string;
	name: string;
	/** 超出体积上限时被省略，此时用 argumentsBytes 表示其大小 */
	arguments?: Record<string, unknown>;
	argumentsBytes?: number;
	/** unfinished = 调用方工具结束时该调用还没跑完（会出现在已结束的历史会话里） */
	status: "ok" | "error" | "unfinished";
	durationMs?: number;
	/** 失败文本（已截断） */
	error?: string;
}

/** pi 落在父工具结果消息上的嵌套调用记录 = `NestedCallRecorder.snapshot()` 的返回值。
 *  ⚠️ 形状是**对象**而不是数组：`{ calls, complete }`（`agent-session.js` 的
 *  `message.nestedCalls = summary.calls` 写的就是这个对象）。 */
export interface NestedToolCalls {
	calls: NestedToolCallRecord[];
	/** calls 被丢弃、arguments 被省略、或有调用未结束时为 false */
	complete: boolean;
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	isError: boolean;
	timestamp: number;
	/** 工具执行的结构化附加信息（如 fleet 各子代理的工具调用统计）。
	 *  由 kernel 工具 execute 返回，经 pi SDK 原样持久化到会话 JSONL；
	 *  旧会话无此字段，前端需兼容 undefined。 */
	details?: unknown;
	/** 该工具调用的内层调用记录（内层调用不进 transcript，历史会话里这是唯一来源）。
	 *  旧会话无此字段，前端需兼容 undefined。 */
	nestedCalls?: NestedToolCalls;
}

/** 子代理工具调用统计（总数/成功/失败/执行中），与 SubagentProgressEvent.tools 同源分桶 */
export interface ToolStats {
	total: number;
	done: number;
	error: number;
	running: number;
}

// Pi custom 消息（intercom / pi-subagents 等扩展注入）
// ⚠️ 字段来源有两种，渲染层必须同时兼容：
//   1. Pi SDK 内存消息（来自 sdkSession.messages）：role:"custom"，无顶层 type。
//      真实样本（pi-subagents 完成通知）：{role:"custom", customType:"subagent-notification", content:"<task-notification>...", display:true, ...}
//   2. 前端构造的占位消息（如 AgentSwitcher 的 agent_switch 分隔行）：顶层 type:"custom"，无 role。
//   3. session 文件 JSONL 持久化格式：顶层 type:"custom_message"（SDK 加载时自动转为 role:"custom" 内存消息）。
export interface CustomMessage {
	type?: "custom_message" | "custom"; // 前端构造时用；SDK 内存消息无此字段
	role?: "custom"; // SDK 内存消息用；前端构造时无此字段
	customType: string; // "subagent-notification" / "agent_switch" / "intercom_message" / ...
	display?: boolean;
	content?: string;
	details?: unknown;
	timestamp: number;
}

// 前三者用 role 字段区分；CustomMessage 没有 role，用顶层 type 区分
export type RoleMessage = UserMessage | AssistantMessage | ToolResultMessage;
/** pi 0.86+ 会把系统提示（sections + toolsAdded/toolsRemoved）持久化为 role:"system" 条目；
 *  不是对话内容：kernel 已过滤、前端兜底不渲染，类型上保留以便消费方识别。 */
export interface SystemMessage {
	role: "system";
	content: string | Array<{ type: "text"; text: string }>;
	/** 提示段落（正文实际所在处，pi 0.86+ 落盘形态） */
	sections?: Record<string, string>;
	toolsAdded?: Array<{ name: string; description?: string; parameters?: unknown }>;
	toolsRemoved?: Array<{ name: string }>;
	timestamp: number;
}
export type AgentMessage = RoleMessage | CustomMessage | SystemMessage;

// 镜像 @earendil-works/pi-ai AssistantMessageEvent（流式增量事件）
// 0.84 起 RPC/JSON 序列化（toJsonEvent）会剥离 partial 快照：message_update 只携带
// delta 事件（type/contentIndex/delta），partial 仅存在于 pi-ai 进程内事件流。
// 因此这里把 partial 声明为可选：消费方不得依赖它（需自行从 deltas 累积）。
export type AssistantMessageEvent =
	| { type: "start"; partial?: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial?: AssistantMessage }
	| {
			type: "text_delta";
			contentIndex: number;
			delta: string;
			partial?: AssistantMessage;
	  }
	| {
			type: "text_end";
			contentIndex: number;
			content: string;
			partial?: AssistantMessage;
	  }
	| { type: "thinking_start"; contentIndex: number; partial?: AssistantMessage }
	| {
			type: "thinking_delta";
			contentIndex: number;
			delta: string;
			partial?: AssistantMessage;
	  }
	| {
			type: "thinking_end";
			contentIndex: number;
			content: string;
			partial?: AssistantMessage;
	  }
	| { type: "toolcall_start"; contentIndex: number; partial?: AssistantMessage }
	| {
			type: "toolcall_delta";
			contentIndex: number;
			delta: string;
			partial?: AssistantMessage;
	  }
	| {
			type: "toolcall_end";
			contentIndex: number;
			toolCall: ToolCall;
			partial?: AssistantMessage;
	  }
	| {
			type: "done";
			reason: "stop" | "length" | "toolUse" | "deferred";
			message: AssistantMessage;
	  }
	| { type: "error"; reason: "aborted" | "error"; error: AssistantMessage };

// WaPi 投影：一条 Pi 消息 + WaPi 元信息
export interface SessionMessage {
	message: AgentMessage; // Pi 原生消息，原样透传
	agentName?: AgentName; // 哪个 agent 发的（assistant/toolResult 才有意义）
	sessionId?: string; // 路由用，会话 ID
	/** 该消息随带的附件引用（前端本地保留，供「重新发送」复用）。
	 *  内核不回传此字段：pi 落盘的历史消息只有正文的 Attachments 尾段，由前端从尾段还原。 */
	attachments?: AttachmentRef[];
}

export interface AgentState {
	name: AgentName;
	status: AgentStatus;
	tokenCount?: number;
	model?: string;
}

// ===== WS 协议事件 =====

// 前端 → kernel
export interface PromptEvent {
	type: "agent:prompt";
	projectId: string;
	sessionId: string;
	agentName: AgentName;
	text: string;
	model?: string;
	thinking?: ThinkingLevel;
	/** 会话级委派覆盖（随每条消息透传）：undefined=不变更句柄记录，null=显式重置为跟随 */
	delegateModel?: string | null;
	/** 会话级委派覆盖 thinking 档位：undefined=不变更句柄记录，null=显式重置为跟随 */
	delegateThinking?: ThinkingLevel | null;
	attachments?: AttachmentRef[];
	/** "host_" + uuid，整条消息一个；有 delegations 时必填 */
	delegationId?: string;
	delegations?: DelegationSpec[];
}

export type AttachmentRef =
	| { kind: "image"; name: string; path: string; size: number }
	| { kind: "file"; name: string; path: string; size: number }
	| {
			kind: "audio";
			name: string;
			path: string;
			size: number;
			durationMs?: number;
	  }
	| { kind: "folder"; name: string; path: string }
	| { kind: "snippet"; name: string; content: string };

// ===== @ 智能体直达委派 =====

export const HOST_DELEGATION_CUSTOM_TYPE = "wa-pi-delegation" as const;
export const HOST_DELEGATION_MAX = 5;
export const HOST_DELEGATION_MAX_ROUNDS = 10;

/** 单个委派任务的规格（前端发起 → kernel 执行 → 结果回填共用） */
export interface DelegationSpec {
	agent: string; // 与 delegate 工具 agent 参数同口径
	task: string; // 已展开 $技能 / #文件（与主消息 expandTokens 同规则）
	model: string | null; // null = 跟随会话委派设置链
	thinking: ThinkingLevel | null;
	attachRounds: number; // 0 = 不附带；1–10
	attachments: AttachmentRef[]; // 该任务自己的附件
}

/** host 委派消息 details：工具调用与子代理结果的原样关联 */
export interface HostDelegationDetails {
	toolCallId: string; // = delegationId
	delegations: DelegationSpec[];
	subagents: SubagentDetails["subagents"];
	interrupted: boolean;
	/** 委派批次开始时刻（epoch ms）：卡片行头「委派时间」的来源。
	 *  自定义消息落盘的 timestamp 是结果回注（子代理跑完）的时刻，不是开始时刻；
	 *  缺省（旧数据）时前端回落 message.timestamp。 */
	startedAt?: number;
}

/** 委派完成后的展示消息（role=custom，customType 固定） */
export interface HostDelegationCustomMessage {
	role: "custom";
	customType: typeof HOST_DELEGATION_CUSTOM_TYPE;
	content: string;
	display: true;
	details: HostDelegationDetails;
	timestamp: number;
}

// 附件草稿：composer 本地状态/IndexedDB 中使用的附件元数据，结构与 AttachmentRef 相同
export type AttachmentDraft =
	| { kind: "image"; name: string; path: string; size: number }
	| { kind: "file"; name: string; path: string; size: number }
	| {
			kind: "audio";
			name: string;
			path: string;
			size: number;
			durationMs?: number;
	  }
	| { kind: "folder"; name: string; path: string }
	| { kind: "snippet"; name: string; content: string };

export interface AbortEvent {
	type: "agent:abort";
	projectId: string;
	sessionId: string;
	agentName: AgentName;
}

/** 显式强行停止（client → kernel）：用户在「停止中…」超过 3 秒后点击「强行停止」，
 *  内核立即 SIGKILL pi 进程并合成 agent_end。与 agent:abort 的区别：abort 优雅等待
 *  pi 取消本轮（冷启动 preflight 20-45s 期间不应答），forceStop 不等、直接杀。 */
export interface ForceStopEvent {
	type: "agent:forceStop";
	projectId: string;
	sessionId: string;
	agentName: AgentName;
}
// ask_user_question 应答（client → kernel），直达 AskRegistry，不经 steer/followUp 队列
export interface AskAnswerEvent {
	type: "agent:answer";
	sessionId: string;
	toolCallId: string;
	reply: AskReply;
}
export interface AskCancelAskEvent {
	type: "agent:cancel-ask";
	sessionId: string;
	toolCallId: string;
}
/** 简化版引导：前端乐观更新后直调 pi steer()（attachments 全量透传，kernel 侧统一转文本/多模态） */
export interface SteerMessageEvent {
	type: "steer:message";
	sessionId: string;
	text: string;
	attachments?: AttachmentRef[];
}
/** 简化版立即执行：abort + steer */
export interface SteerImmediateMessageEvent {
	type: "steer:immediate-message";
	sessionId: string;
	text: string;
	attachments?: AttachmentRef[];
}
/** 清空会话 followUp 排队列表（fire-and-forget） */
export interface ClearQueueEvent {
	type: "clear-queue";
	sessionId: string;
}

export interface ProjectCreateEvent {
	type: "project:create";
	name: string;
	cwd: string;
}
export interface ProjectUpdateEvent {
	type: "project:update";
	projectId: string;
	name?: string;
	cwd?: string;
}
export interface ProjectDeleteEvent {
	type: "project:delete";
	projectId: string;
}
export interface ProjectOpenDirEvent {
	type: "project:open-dir";
	projectId: string;
	sessionId?: string; // 默认工作区会话级目录打开
}
export interface SessionRenameEvent {
	type: "session:rename";
	sessionId: string;
	title: string;
}
export interface SessionDeleteEvent {
	type: "session:delete";
	sessionId: string;
}

// ===== 回收站（软删除）WS 事件 =====
export interface TrashListRequest {
	type: "trash:list";
	projectId?: string;
	offset?: number;
	limit?: number;
}

export interface TrashRestoreEvent {
	type: "trash:restore";
	sessionIds: string[];
}

export interface TrashDeleteEvent {
	type: "trash:delete";
	sessionIds: string[];
}

export interface TrashEmptyEvent {
	type: "trash:empty";
}
export interface AgentConfigGetEvent {
	type: "agent:config:get";
	agentName: AgentName;
}
export interface AgentConfigSaveEvent {
	type: "agent:config:save";
	agentName: AgentName;
	config: AgentConfig;
}
export interface AgentListRequest {
	type: "agent:list";
}
export interface AgentCreateEvent {
	type: "agent:create";
	displayName: string;
}
export interface AgentPresetsRequest {
	type: "agent:presets";
}
export interface AgentPresetGetRequest {
	type: "agent:preset:get";
	/** 预设 id，如 "engineering-frontend-developer" */
	id: string;
}
export interface AgentCreateFromPresetEvent {
	type: "agent:create-from-preset";
	/** 预设 id，如 "engineering-frontend-developer" */
	id: string;
	/** 保存为智能体的人名 */
	displayName: string;
}
export interface AgentDeleteEvent {
	type: "agent:delete";
	name: string;
}
export interface AgentToolsListRequest {
	type: "agent:tools:list";
}
export interface SessionSetAgentEvent {
	type: "session:set-agent";
	sessionId: string;
	agentName: AgentName;
}
export interface SessionReloadEvent {
	type: "session:reload";
	sessionId: string;
}
export interface ProjectsListRequest {
	type: "projects:list";
}
export interface SessionMessagesRequest {
	type: "session:messages";
	sessionId: string;
}
/** ask double check：查询该 session 当前真实 pending 的 ask toolCallId 列表 */
export interface SessionAsksRequest {
	type: "session:asks";
	sessionId: string;
}
/** 会话正文搜索（q 为关键字；可见性由 kernel 按当前会话列表过滤） */
export interface SessionSearchRequest {
	type: "session:search";
	q: string;
}
/** 查询会话 token 统计（pi get_session_stats 官方口径，或本地 jsonl 降级）：
 *  全会话累计 tokens + 当前上下文窗口占用 contextUsage。 */
export interface SessionStatsRequest {
	type: "session:stats";
	sessionId: string;
}

// ===== 通用设置（系统设置 > 通用）=====
/** 界面语言。kernel 侧副本：前端切换语言时经 /api/settings/language 双写到 settings.json，
 *  供后端 i18n（kernel 生成的消息按此语言输出）读取；前端真源仍在 ui-prefs（localStorage）。 */
export type KernelLanguage = "zh" | "en";
/** Codemode 档位（系统设置 > 通用）：off=关闭 / compat=兼容（默认，工具照常直接调用）。only（完全）档已移除——引擎无法按工具豁免第三方，语义不完整。 */
export type CodemodeLevel = "off" | "compat";
/** pi 自动重试配置（持久化在 settings.json.retry，pi settings-manager 直接消费） */
export interface RetrySettings {
	maxRetries: number; // 重试次数上限，0-10，默认 3
	baseDelayMs: number; // 指数退避基数（ms），默认 2000；实际延迟 = baseDelayMs × 2^(n-1)
}
/** 回收站自动归档/清除设置（持久化在 settings.json.trash） */
export interface TrashSettings {
	autoArchiveEnabled: boolean;
	autoArchiveDays: number;
	autoPurgeEnabled: boolean;
	autoPurgeDays: number;
}
/** 系统代理设置（持久化在 settings.json 顶层 useSystemProxy + httpProxy） */
export interface ProxySettings {
	useSystemProxy: boolean; // 是否使用系统代理
	httpProxy: string; // 代理地址（如 http://127.0.0.1:7890），空 = 直连
}
/** 新会话目录设置（持久化在 settings.json 顶层 sessionDir）：只影响新建会话，不迁移已有会话 */
export interface SessionDirSettings {
	sessionDir: string; // 会话记录文件（.jsonl）目录的绝对路径；空串 = pi 默认目录（WA_PI_DIR/sessions）
}
/** 读取通用设置 */
export interface SettingsGetRequest {
	type: "settings:get";
}
/** 保存通用设置（retry 为完整对象，整体覆盖 settings.json.retry） */
export interface SettingsSaveEvent {
	type: "settings:save";
	retry: RetrySettings;
	/** HTTP 空闲超时（ms）：pi undici dispatcher 的 headersTimeout/bodyTimeout。
	 *  物理断网（连接后挂死）时 pi-ai fetch 无超时，全靠此值兜底 → auto_retry。
	 *  缺省时不变更现值；传 null 表示显式恢复默认。 */
	httpIdleTimeoutMs?: number | null;
}
/** kernel → 前端：当前通用设置（settings:get 响应 / settings:save 成功后回显） */
export interface SettingsCurrentResult {
	type: "settings:current";
	retry: RetrySettings;
	/** HTTP 空闲超时（ms），0 = 禁用 */
	httpIdleTimeoutMs: number;
}

// client → kernel
/** 请求内置 subagent 列表（含 pi-subagents 真实 systemPrompt/builtinToolNames + 用户 override） */
export interface SubagentListRequest {
	type: "subagent:list";
}
/** 保存内置 subagent 的 model/thinking 覆盖 */
export interface SubagentSaveOverrideEvent {
	type: "subagent:save-override";
	override: SubagentOverride;
}

// ===== IM 渠道机器人（v1 企业微信）=====
/** IM 渠道类型：v1 仅 wecom 可用；mock 仅在 WA_PI_CHANNELS_MOCK=1 测试模式下注册 */
export type ChannelType = "wecom" | "wechat" | "feishu" | "qq" | "mock";
/** 机器人回复粒度：minimal=只回最后一段正文；simple=仅正文；standard=正文+文件变更汇总 */
export type ReplyGranularity = "minimal" | "simple" | "standard";
export interface ChannelCredentials {
	botId: string;
	secret: string;
}
export interface ChannelConfig {
	id: string;
	type: ChannelType;
	name: string;
	enabled: boolean;
	credentials: ChannelCredentials;
	/** 关联智能体 displayName */
	agentName: string;
	/** "provider/modelId"；null = 跟随智能体 */
	model: string | null;
	/** 渠道附加系统提示词，注入位置在记忆段之前 */
	extraSystemPrompt: string;
	replyGranularity: ReplyGranularity;
	/** 默认工作目录（项目 id），默认 __system__（默认工作区） */
	defaultProjectId: string;
	/** 是否允许 IM 侧切换工作目录（/use、/projects 指令），默认 false */
	allowProjectSwitch: boolean;
	createdAt: number;
}
export type ChannelStatus =
	| "connected"
	| "connecting"
	| "disconnected"
	| "error";
/** API 输出形态：secret 已脱敏，附实时连接状态 */
export interface ChannelStatusInfo extends Omit<ChannelConfig, "credentials"> {
	credentials: { botId: string; secret: string };
	status: ChannelStatus;
	statusDetail?: string;
}
/** 侧边栏 IM 页签的会话列表项 */
export interface ChannelConversationInfo {
	channelId: string;
	channelName: string;
	channelType: ChannelType;
	chatId: string;
	chatType: "single" | "group";
	/** 群聊下发送者 userid（群+用户隔离维度）；单聊下等于 chatId */
	fromUserId: string;
	sessionId: string;
	projectId: string;
	projectName: string;
	lastMessagePreview: string;
	updatedAt: number;
}
/** 通讯录条目：一个机器人下对话过的人（person）或群（group）。kind=person 用 userId，kind=group 用 chatId */
export interface ContactEntity {
	id: string; // ct_xxx
	channelId: string; // 所属机器人 ch_xxx
	kind: "person" | "group";
	userId?: string; // kind=person：企微 userid（单聊的 fromUserId）
	chatId?: string; // kind=group：群 chatid
	remark?: string; // 备注名（用户重命名结果）
	firstChatAt: number; // 首次对话时间戳 ms
	lastChatAt: number; // 最近对话时间戳 ms
}
export interface ChannelsListRequest {
	type: "channels:list";
}
export interface ChannelsCreateRequest {
	type: "channels:create";
	channel: Omit<ChannelConfig, "id" | "createdAt">;
}
export interface ChannelsUpdateRequest {
	type: "channels:update";
	id: string;
	channel: Partial<Omit<ChannelConfig, "id" | "createdAt">>;
}
export interface ChannelsDeleteRequest {
	type: "channels:delete";
	id: string;
}
export interface ChannelAgentUsageRequest {
	type: "channels:agent-usage";
	agentName: string;
}
export interface ChannelConversationsListRequest {
	type: "channel-conversations:list";
}
export interface ContactsListRequest {
	type: "contacts:list";
	channelId: string; // 空 = 全部机器人
}
export interface ContactsRenameRequest {
	type: "contacts:rename";
	id: string;
	remark: string;
}
export interface ContactsEnsureRequest {
	type: "contacts:ensure";
	channelId: string;
	kind: "person" | "group";
	userId?: string; // kind=person 时必填
	chatId?: string; // kind=group 时必填
}
export interface ContactsSyncWecomRequest {
	type: "contacts:sync-wecom";
	channelId: string;
	keywords: string[];
}
export interface ContactsSyncWecomResult {
	type: "contacts:sync-wecom-result";
	added: number;
	updated: number;
}
export interface ChannelsCurrentResult {
	type: "channels:current";
	channels: ChannelStatusInfo[];
}
export interface ChannelAgentUsageResult {
	type: "channels:agent-usage-result";
	agentName: string;
	count: number;
	channelNames: string[];
}
export interface ChannelConversationsResult {
	type: "channel-conversations:current";
	conversations: ChannelConversationInfo[];
}
/** 轻量变更标记：前端收到后重新拉取对应列表 */
export interface ChannelsChangedEvent {
	type: "channels:changed";
}
export interface ChannelConversationsChangedEvent {
	type: "channel-conversations:changed";
}
export interface ContactsChangedEvent {
	type: "contacts:changed";
}
export interface ContactsCurrentResult {
	type: "contacts:current";
	contacts: ContactEntity[];
}
export interface ContactsEnsureResult {
	type: "contacts:ensured";
	contact: ContactEntity;
}

// ===== 版本历史（内核代拉线上 version-history.json，前端同源读取） =====

/** 单个版本的更新内容（与前端内置 version-history.json 同构） */
export interface VersionHistoryEntry {
	version: string;
	date: string;
	sections: Record<string, string[]>;
}

/** 前端 → kernel：取线上完整版本历史 */
export interface VersionHistoryGetEvent {
	type: "version-history:get";
	/** 绕过内核 6h 缓存立即重拉（发现新版本但历史里没有它时用） */
	refresh?: boolean;
}

/** kernel → 前端：完整版本历史（拉取失败时 history 为空数组，source 标为 unavailable） */
export interface VersionHistoryResult {
	type: "version-history:get";
	history: VersionHistoryEntry[];
	source: "remote" | "unavailable";
}

export type WSClientEvent =
	| PromptEvent
	| AbortEvent
	| ForceStopEvent
	| AskAnswerEvent
	| AskCancelAskEvent
	| SteerMessageEvent
	| SteerImmediateMessageEvent
	| ClearQueueEvent
	| ProjectCreateEvent
	| ProjectUpdateEvent
	| ProjectDeleteEvent
	| ProjectOpenDirEvent
	| SessionRenameEvent
	| SessionDeleteEvent
	| AgentConfigGetEvent
	| AgentConfigSaveEvent
	| AgentListRequest
	| AgentCreateEvent
	| AgentPresetsRequest
	| AgentPresetGetRequest
	| AgentCreateFromPresetEvent
	| AgentDeleteEvent
	| AgentToolsListRequest
	| SessionSetAgentEvent
	| SessionReloadEvent
	| SessionCommandsRequest
	| ProjectsListRequest
	| SessionMessagesRequest
	| SessionAsksRequest
	| SessionSearchRequest
	| SessionStatsRequest
	| ProviderListEvent
	| ProviderSaveEvent
	| ProviderDeleteEvent
	| ProviderTestEvent
	| ProviderLoginStartEvent
	| ProviderLoginAnswerEvent
	| ProviderCancelLoginEvent
	| ProviderDiscardDraftEvent
	| ProviderLogoutEvent
	| ModelPresetsRequest
	| SkillListEvent
	| SkillToggleEvent
	| ExtensionListEvent
	| ExtensionToggleEvent
	| ExtensionInstallEvent
	| ExtensionUninstallEvent
	| ExtensionUpgradeEvent
	| ExtensionRepairEvent
	| ExtensionCommandsListEvent
	| ExtensionCommandToggleEvent
	| ExtensionDialogRespondEvent
	| ExtensionTuiInputEvent
	| ExtensionTuiSnapshotEvent
	| MemoryListEvent
	| MemoryListPageEvent
	| MemoryUpdateEvent
	| MemoryArchiveEvent
	| MemoryRestoreEvent
	| MemoryPurgeEvent
	| MemoryAddEvent
	| InstructionListEvent
	| MemoryConfigGetEvent
	| MemoryConfigSetEvent
	| MemorySearchEvent
	| MemoryCurationStatusGetEvent
	| MemoryCurationPauseEvent
	| MemoryCurationModelSetEvent
	| MemoryCurationRunEvent
	| MemoryCurationRunsListEvent
	| MemoryCurationRevisionsListEvent
	| MemoryCurationRevisionGetEvent
	| MemoryCurationRevisionRollbackEvent
	| MemoryDocsGetEvent
	| MemoryNotesSetEvent
	| MemoryDocsResetEvent
	| MemoryTimelineListEvent
	| McpListEvent
	| McpSaveEvent
	| McpDeleteEvent
	| McpTestEvent
	| McpListToolsEvent
	| FSHomeRequest
	| FSRootsRequest
	| FSListDirRequest
	| FSReadFileRequest
	| FSUploadRequest
	| FSCopyRequest
	| FSSearchRequest
	| FSSearchCancelRequest
	| FSRecordingAppendRequest
	| FSRecordingFinalizeRequest
	| FSRecordingDiscardRequest
	| SubagentListRequest
	| SubagentSaveOverrideEvent
	| SettingsGetRequest
	| SettingsSaveEvent
	| ChannelsListRequest
	| ChannelsCreateRequest
	| ChannelsUpdateRequest
	| ChannelsDeleteRequest
	| ChannelAgentUsageRequest
	| ChannelConversationsListRequest
	| ContactsListRequest
	| ContactsRenameRequest
	| ContactsEnsureRequest
	| ContactsSyncWecomRequest
	| TrashListRequest
	| TrashRestoreEvent
	| TrashDeleteEvent
	| TrashEmptyEvent
	| VersionHistoryGetEvent
	| KnowledgeListEvent
	| KnowledgePreviewEvent
	| KnowledgeCreateEvent
	| KnowledgeIndexEvent
	| KnowledgeCancelEvent
	| KnowledgeDeleteEvent
	| KnowledgeUpdateEvent
	| KnowledgeFailedEvent
	| KnowledgeHealthEvent
	| KnowledgeDoctorEvent
	| KnowledgeRerankEvent
	| KnowledgeRerankSaveEvent
	| KnowledgeRerankRetryEvent;

// kernel → 前端
/** 内置 subagent 列表结果（前端 AgentConfig 展示 + 收藏用） */
export interface SubagentListResult {
	type: "subagent:list";
	subagents: SubagentInfo[];
}

// =========================================================================
// 子代理进度（流式 bridge + 前端实时展示共用）
// =========================================================================

/** 子代理执行过程事件（由 subagent-runner 采集，经 onProgress 透传） */
export interface SubagentProgressEvent {
	agent: string;
	/** 子代理实例 id（a + 8 位 hex）；新建实例在 spawn 前生成。
	 *  前端据此把运行中的进度关联到具体子代理实例（规格 §9.1）。 */
	agentId?: string;
	status: "running" | "done" | "error";
	output: string;
	tools: Array<{ id: string; name: string; status: string }>;
	elapsedMs: number;
	/** 子代理启动时刻（epoch ms，绝对时间）。前端计时用绝对起点：静默期（长工具）
	 *  只剩最后一次推送的相对 elapsedMs，卡片重挂载后若按过期相对值重推起点，
	 *  计时会回跳（2026-09-23 「运行中 · 153s」案例）。缺省时前端退回旧行为。 */
	startedAtMs?: number;
	/** fleet 任务序号（0-based）；同名 agent 多任务靠它区分，避免按 agent 名做 key 时互相覆盖 */
	taskIndex?: number;
}

/** bridge 流式协议帧（NDJSON，每帧一行） */
export type BridgeStreamFrame =
	| { type: "started"; protocol: 1; tool: string; toolCallId: string }
	| {
			type: "progress";
			tool: string;
			toolCallId: string;
			progress: SubagentProgressEvent;
	  }
	// 心跳帧：子代理长时间静默（长推理/慢首 token/单个长工具调用）时保活，
	// 消费方收到任意帧即刷新空闲超时；ping 不携带业务数据，消费方忽略即可
	| { type: "ping"; tool: string; toolCallId: string }
	| {
			type: "final";
			tool: string;
			toolCallId: string;
			ok: boolean;
			result?: {
				content: Array<{ type: "text"; text: string }>;
				details?: unknown;
			};
			error?: string;
	  };

/** delegate 工具返回 details 的稳定形状（前端唯一数据来源，不解析 XML 文本） */
export interface SubagentDetails {
	subagents: Array<{
		taskIndex: number;
		agentId: string;
		/** 转录 jsonl 的绝对路径；空串 = 本次没落盘（越权、转录目录/meta 准备失败）。
		 *  前端据此做「查看全部内容」门控——空路径必然 404；**不要**从返回文本解析。 */
		jsonlPath: string;
		agent: string;
		subagentType: string;
		resumed: boolean;
		status: "completed" | "failed" | "interrupted";
		elapsedMs?: number;
		usage?: unknown;
		toolStats?: ToolStats;
		interrupted: boolean;
	}>;
	/** 任一子任务中断 */
	interrupted: boolean;
}

/** SSE 事件：子代理进度（前端按 sessionId + toolCallId 路由到 DelegateCard） */
export interface SubagentProgressServerEvent {
	type: "subagent:progress";
	sessionId: string;
	toolCallId: string;
	progress: SubagentProgressEvent;
}

export interface ProjectsListEvent {
	type: "projects:list";
	projects: ProjectEntity[];
	sessions: SessionEntity[];
}
export interface TrashListResult {
	type: "trash:list";
	sessions: SessionEntity[];
	projects: ProjectEntity[];
	total: number;
}

export interface TrashOpResult {
	type: "trash:op";
	success: boolean;
	deleted?: number;
}
export interface ProjectCreatedEvent {
	type: "project:created";
	project: ProjectEntity;
}
export interface SessionCreatedEvent {
	type: "session:created";
	session: SessionEntity;
}
export interface SessionMessagesEvent {
	type: "session:messages";
	sessionId: string;
	messages: SessionMessage[];
	isActive: boolean;
	thinkingSince: number | null;
}
/** 会话正文搜索结果；ready=false 表示索引仍在回填（前端显示「整理中…」） */
export interface SessionSearchResult {
	type: "session:search";
	ready: boolean;
	results: SessionSearchHit[];
}
export interface SessionAsksEvent {
	type: "session:asks";
	sessionId: string;
	pending: string[];
	/** 每个提问的状态（含已答完/已取消的短期终态）：前端据此区分「回执在途」与「重启残留」。 */
	states?: AskStateEntry[];
}
export interface SessionStatsResult {
	type: "session:stats";
	sessionId: string;
	stats: {
		/** 平铺五字段 = 主代理 + 子代理合计；main/subagent 为拆分（旧 kernel 可能缺省） */
		tokens?: {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			total?: number;
			main?: TokenUsageSummary;
			subagent?: TokenUsageSummary;
		};
		contextUsage?: {
			used: number;
			total: number;
			ratio: number;
		} | null;
	} | null;
}
export interface SessionEchoUserEvent {
	type: "session:echo_user";
	sessionId: string;
	text: string;
	agentName: AgentName;
}
/** 会话 pi 进程预热完成（点开会话触发后台 ensureStarted）：
 *  官方 get_session_stats 自此可用，前端应收听后重拉 /stats 补齐 contextUsage。 */
export interface SessionActivatedEvent {
	type: "session:activated";
	sessionId: string;
}
export interface AgentConfigEvent {
	type: "agent:config";
	agentName: AgentName;
	config: AgentConfig;
}
export interface AgentListResult {
	type: "agent:list";
	agents: AgentConfig[];
}
export interface AgentCreatedEvent {
	type: "agent:created";
	agent: AgentConfig;
}
export interface AgentPresetsResult {
	type: "agent:presets";
	presets: AgencyPresetMeta[];
}
export interface AgentPresetResult {
	type: "agent:preset";
	/** 完整预设（含 body 正文），用于「查看提示词」 */
	preset: AgencyPreset;
}
export interface AgentDeletedEvent {
	type: "agent:deleted";
	name: string;
	/** 被删除智能体的渠道引用计数（渠道服务未启用时缺省）：删除后这些机器人将降级用默认智能体 */
	channelRefs?: { count: number; channelNames: string[] };
}
export interface AgentToolItem {
	name: string;
	source: string;
	/**
	 * 工具简介：MCP 工具取服务器 `tools/list` 的官方 description（原文，英文）；
	 * 内置 / 本地工具取 BUILTIN_TOOL_DESCRIPTIONS 的中文简介；
	 * 未知工具（第三方插件）无描述，不带本字段。展示端负责截断。
	 */
	description?: string;
} // source: "内置" | "MCP" | <插件包名>
export interface AgentToolsListResult {
	type: "agent:tools:list";
	tools: AgentToolItem[];
}
export interface SessionUpdatedEvent {
	type: "session:updated";
	sessionId: string;
	primaryAgent: AgentName;
}
export interface ErrorEvent {
	type: "error";
	message: string;
	/** 结构化错误载荷（ws-server replyError 兜底 KernelError 时携带）：前端按 code 查 kernelMsg 字典渲染，优先于 message */
	code?: string;
	params?: Record<string, string | number>;
	detail?: string;
	/** 委派批次校验失败（session.delegationsInvalid）时携带：前端回滚凭据按它精确匹配（过期批次不误还卡片） */
	delegationId?: string;
	agentName?: AgentName;
	sessionId?: string; // 真正出错的会话；前端据此精确路由，缺省回落 currentSessionId
	status?: number; // REST 适配层（callApi）映射的 HTTP 状态码提示，缺省 400；如 Bot ID 冲突 → 409
}
// 模型 Provider 连接状态：网络类临时错误（Connection error / timeout 等）。
// 与 SSE 推送通道的 ConnectionState 区分——后者是 kernel→前端通道，这是 kernel→provider。
// 前端据此显示状态条而非红色会话消息。
export interface NetStatusEvent {
	type: "net:status";
	status: "degraded"; // 预留将来加 "recovered"
	message: string;
	/** 结构化错误载荷（classifySdkError transient 分支携带）：前端按 code 查字典渲染，优先于 message */
	code?: string;
	params?: Record<string, string | number>;
	detail?: string;
	agentName?: AgentName;
	sessionId?: string;
}

// 上游代理可用性：中继检测到代理连不上/被拒时推送 unreachable（前端弹提示），
// 恢复后推 ok（前端收起提示）。直连模式（未开系统代理）不推送。
export interface ProxyStatusEvent {
	type: "proxy:status";
	state: "ok" | "unreachable";
	/** 上游地址 origin（不含 userinfo）；空串 = 已切回直连模式 */
	upstream: string;
	/** unreachable 时的原始原因（如 connect ECONNREFUSED 127.0.0.1:7890） */
	reason?: string;
}

// fs 相关（kernel 读本地目录，供前端目录树选择器）
export interface FSHomeRequest {
	type: "fs:home";
}
export interface FSRootsRequest {
	type: "fs:roots";
}
export interface FSListDirRequest {
	type: "fs:listDir";
	path: string;
	showHidden?: boolean;
}
export interface FSHomeResult {
	type: "fs:home";
	home: string;
}
export interface FSRootsResult {
	type: "fs:roots";
	roots: string[];
}
export interface DirEntry {
	name: string;
	isDir: boolean;
	path?: string;
}
export interface FSListDirResult {
	type: "fs:listDir";
	path: string;
	entries: DirEntry[];
}
export interface FSReadFileRequest {
	type: "fs:readFile";
	path: string;
}
export interface FSReadFileResult {
	type: "fs:readFile";
	path: string;
	content: string;
	mimeType?: string;
	error?: string;
	/** ENOENT 回退搜索命中时的真实路径（前端展示「已定位到 ...」） */
	resolvedPath?: string;
}
export interface FSUploadRequest {
	type: "fs:upload";
	id: string;
	projectId: string;
	sessionId?: string;
	name: string;
	content: string;
}
export interface FSUploadResult {
	type: "fs:upload";
	id: string;
	path: string;
	error?: string;
	/** code 化错误（第二批 i18n）：结构化载荷，前端 formatKernelError 按 code 查字典渲染 */
	code?: string;
	params?: Record<string, string | number>;
}
export interface FSCopyRequest {
	type: "fs:copy";
	id: string;
	projectId: string;
	sessionId?: string;
	source: string;
}
export interface FSCopyResult {
	type: "fs:copy";
	id: string;
	path: string;
	error?: string;
}
export interface FSSearchRequest {
	type: "fs:search";
	query: string;
	root?: string;
	maxResults?: number;
	showHidden?: boolean;
	onlyDirs?: boolean;
	/** 按目录名精确匹配跳过（既不下钻也不返回），如 node_modules */
	skipDirs?: string[];
	requestId?: string;
}
export interface FSSearchCancelRequest {
	type: "fs:search:cancel";
	requestId: string;
}
export interface FSSearchProgressEvent {
	type: "fs:search:progress";
	requestId: string;
	query: string;
	matches: DirEntry[];
	durationMs: number;
	truncated: boolean;
}
export interface FSSearchResult {
	type: "fs:search";
	requestId?: string;
	query: string;
	matches: DirEntry[];
	durationMs: number;
	truncated: boolean;
}
export interface FSErrorEvent {
	type: "fs:error";
	path: string;
	reason: string;
	/** code 化错误（第二批 i18n）：结构化载荷，前端 formatKernelError 按 code 查字典渲染 */
	code?: string;
	params?: Record<string, string | number>;
}
/** 文件不支持预览（非文本/超限等）：前端据此降级为下载/提示 */
export interface FSUnsupportedEvent {
	type: "fs:unsupported";
	path: string;
	reason: string;
	/** code 化错误（第二批 i18n）：结构化载荷，前端 formatKernelError 按 code 查字典渲染 */
	code?: string;
	params?: Record<string, string | number>;
}

// 录音：边录边落盘协议（与 fs:upload 同通道，id 关联请求-响应）
export interface FSRecordingAppendRequest {
	type: "fs:recording:append";
	id: string;
	projectId: string;
	sessionId?: string;
	recId: string;
	chunk: string;
}
export interface FSRecordingAppendResult {
	type: "fs:recording:append";
	id: string;
	error?: string;
}
export interface FSRecordingFinalizeRequest {
	type: "fs:recording:finalize";
	id: string;
	projectId: string;
	sessionId?: string;
	recId: string;
	finalName: string;
}
export interface FSRecordingFinalizeResult {
	type: "fs:recording:finalize";
	id: string;
	path: string;
	error?: string;
}
export interface FSRecordingDiscardRequest {
	type: "fs:recording:discard";
	id: string;
	projectId: string;
	sessionId?: string;
	recId: string;
}
export interface FSRecordingDiscardResult {
	type: "fs:recording:discard";
	id: string;
	error?: string;
}

// 镜像 SDK AgentSessionEvent 联合类型，作为 WS 透传事件

/** 单个文件在本轮对话中的内容快照（用于「文件修改清单」diff） */
export interface FileChangeSnapshot {
	/** 绝对路径（扩展侧已用 path.resolve 归一化） */
	path: string;
	/** 本轮第一次编辑前的完整内容；null = 本轮前文件不存在（新增） */
	before: string | null;
	/** 本轮最后一次编辑后的完整内容；null = 本轮后文件不存在（预留，当前无删除工具） */
	after: string | null;
	/** 过大降级标记：超过阈值不存内容，前端不渲染 diff */
	oversized?: boolean;
	/** 快照读取失败标记：权限/二进制等，前端不渲染 diff */
	error?: boolean;
	/** 上报时路径已不存在（会话外被移动/改名/删除），前端显示失效徽标并禁用打开/分享 */
	missing?: boolean;
	/** 项目内按同名文件唯一命中的新位置；存在时前端以新路径展示与打开 */
	movedTo?: string;
}

export type SDKEvent =
	| { type: "agent_start" }
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
			elapsedMs?: number;
			/** kernel 兑底合成（扩展命令 50ms 复位 / compact 成败 / abort）：非真实任务完成，
			 *  前端只复位思考态，不播完成音效/青蛙（否则一次完成可能叫两声） */
			synthetic?: boolean;
	  }
	| {
			// pi 会话级运行完全终结（重试/压缩重试/排队续跑全部耗尽）：
			// kernel 据此复位 busy 并 drain 队列；前端作思考态兜底复位。
			type: "agent_settled";
	  }
	| {
			// pi 自动重试开始（transient 错误后退避等待）：前置 agent_end 带 willRetry:true，
			// 重试期间本轮未终结，前端应保持 thinking。
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			// pi 自动重试终结：success=true 表示某次重试成功（本轮继续，终态仍由
			// agent_end 给出）；success=false 表示重试耗尽或退避期被 abort。
			type: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
	  }
	| {
			// 压缩/分支摘要的 LLM 调用 transient 失败后安排重试（退避等待开始）：
			// 与 auto_retry_start 同构，驱动同一重试状态条。
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			// 摘要重试的新一次尝试开始（退避结束、请求在途）：
			// 无 reason 的分支摘要变体（wa-pi 不用 fork，防御性声明）。
			type: "summarization_retry_attempt_start";
			source: "branchSummary";
	  }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| {
			// 摘要重试循环终结（成功或最终失败均不发负载；最终失败由后续
			// compaction_end{errorMessage} 呈现）。清除重试状态条。
			type: "summarization_retry_finished";
	  }
	| { type: "turn_start" }
	| {
			type: "turn_end";
			message: AgentMessage;
			toolResults: ToolResultMessage[];
	  }
	| { type: "message_start"; message: AgentMessage }
	| {
			// 0.84 起 RPC 只发 assistantMessageEvent delta，不再携带累积 message 字段
			type: "message_update";
			message?: AgentMessage;
			assistantMessageEvent: AssistantMessageEvent;
	  }
	| { type: "message_end"; message: AgentMessage }
	| {
			type: "tool_execution_start";
			toolCallId: string;
			toolName: string;
			args: any;
			/** 另一工具（如 codemode 脚本）经 ctx.executeTool() 发起的嵌套调用才有：
			 *  此时 toolCallId 形如 `<父id>/<n>`，且该调用不进 transcript（不产生消息）。 */
			parentToolCallId?: string;
	  }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			args: any;
			partialResult: any;
			/** 见 tool_execution_start.parentToolCallId */
			parentToolCallId?: string;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: any;
			isError: boolean;
			/** 见 tool_execution_start.parentToolCallId */
			parentToolCallId?: string;
	  }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| {
			// kernel 合成（任务 2/5）：消息已落 pending WAL 等进程就绪重投时广播，
			// 前端队列面板渲染「待投递」三态（texts 为待投递条目文本）
			type: "pending_update";
			count: number;
			texts: readonly string[];
	  }
	| {
			type: "compaction_start";
			reason: "manual" | "threshold" | "overflow";
	  }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: {
				summary: string;
				firstKeptEntryId: string;
				tokensBefore: number;
				estimatedTokensAfter: number;
				usage?: any;
				details?: any;
			} | null;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| {
			type: "extension_notify";
			message: string;
			notifyType?: string;
	  }
	| {
			// pi 扩展 dialog 子协议（select/confirm/input/editor）：
			// kernel 从 extension_ui_request 桥接为事件广播；前端弹窗应答
			// POST /api/extensions/dialog/respond（body: { requestId, value?, confirmed?, cancelled? }）。
			type: "extension_dialog";
			requestId: string;
			method: string;
			title?: string;
			message?: string;
			options?: string[];
			placeholder?: string;
			prefill?: string;
			timeout?: number;
	  }
	| {
			// ctx.ui.setEditorText（fire-and-forget）：替换前端 Composer 输入框内容。
			type: "extension_editor_text";
			text: string;
	  }
	| {
			// pi 扩展抛错（extension_error 事件）：extensionPath 标识扩展，
			// event 为出错的 pi 生命周期钩子（tool_call/session_start 等）。
			// 前端据此 toast + 写入诊断列表。
			type: "extension_error";
			extensionPath: string;
			event: string;
			error: string;
	  }
	| {
			// ctx.ui.setStatus（TUI footer 条目，fire-and-forget）：
			// kernel 从 extension_ui_request 桥接为事件；statusText 缺省/空 = 清除该 key。
			type: "extension_status";
			statusKey: string;
			statusText?: string;
	  }
	| {
			// ctx.ui.setWidget（TUI editor 上/下文本块，fire-and-forget）：
			// widgetLines 缺省/空 = 清除该 key；placement 缺省按 aboveEditor。
			type: "extension_widget";
			widgetKey: string;
			widgetLines?: string[];
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| {
			// 扩展 TUI 面板（ctx.ui.custom 兼容，规格 §5.4）：面板打开或元数据变化。
			// kind 固定为 custom——widget 的帧走上面的 extension_widget 通道（规格 §6.4），
			// 不在此协议上；字段保留 kind 以与 registry 元数据同形。
			type: "extension_tui_open";
			panelId: string;
			kind: "custom" | "widget";
			title: string;
			cols: number;
			rows: number;
			/** 同会话排队中的面板数（含当前） */
			pending: number;
	  }
	| {
			// 面板整帧（行内可含 ANSI）；cursor 为方块光标所在格（无光标为 null）
			type: "extension_tui_frame";
			panelId: string;
			lines: string[];
			cursor?: { row: number; col: number } | null;
	  }
	| {
			// 面板关闭：done=正常结束 / cancel=用户取消 / dispose=会话销毁
			type: "extension_tui_close";
			panelId: string;
			reason: "done" | "cancel" | "dispose";
	  }
	| {
			// ctx.ui.setTitle（fire-and-forget）：GUI 下展示为聊天窗顶部状态条
			// （产品决策：不写 document.title，避免公共标题被扩展覆盖）。
			type: "extension_title";
			title: string;
	  }
	| {
			// kernel 合成（非 pi 发射）：插件/技能变更 dirty reload 重建会话进程后广播，
			// 旧进程发射的扩展 UI（status/widget/title）全部失效，前端据此清空残留
			// （进程 resume 不重放扩展的 session_start 钩子，UI 是否重发由扩展自身决定）。
			type: "extension_ui_reset";
	  }
	| {
			type: "file_changes";
			files: FileChangeSnapshot[];
	  };

// WS 事件信封：包裹 sessionId 上下文，原始 SDK 事件原样透传
export interface SDKEventEnvelope {
	type: "sdk:event";
	projectId: string;
	sessionId: string;
	agentName: AgentName;
	event: SDKEvent;
}

export type WSServerEvent =
	| SDKEventEnvelope
	| ProjectsListEvent
	| ProjectCreatedEvent
	| SessionCreatedEvent
	| SessionMessagesEvent
	| SessionAsksEvent
	| SessionSearchResult
	| SessionStatsResult
	| SessionActivatedEvent
	| SessionEchoUserEvent
	| AgentConfigEvent
	| ErrorEvent
	| NetStatusEvent
	| ProxyStatusEvent
	| AgentListResult
	| AgentCreatedEvent
	| AgentPresetsResult
	| AgentPresetResult
	| AgentDeletedEvent
	| AgentToolsListResult
	| SessionUpdatedEvent
	| ProviderListResult
	| ProviderTestResult
	| ProviderChangedEvent
	| ProviderLoginEvent
	| ProviderLoginStartResult
	| ProviderLogoutResult
	| ModelPresetsResult
	| SkillListResult
	| SkillChangedEvent
	| ExtensionListResult
	| ExtensionChangedEvent
	| ExtensionErrorEvent
	| ExtensionProgressEvent
	| ExtensionInstallDoneEvent
	| ExtensionUpgradeDoneEvent
	| ExtensionRepairProgressEvent
	| ExtensionRepairDoneEvent
	| ExtensionNotifyEvent
	| ExtensionCommandsListResult
	| ExtensionCommandToggleResult
	| ExtensionCommandsChangedEvent
	| ExtensionDialogRespondResult
	| ExtensionTuiInputResult
	| ExtensionTuiSnapshotResult
	| MemoryListResult
	| MemoryListPageResult
	| MemoryChangedEvent
	| MemorySearchResultEvent
	| MemoryCurationStatusResult
	| MemoryCurationPauseResult
	| MemoryCurationModelSetResult
	| MemoryCurationRunResult
	| MemoryCurationRunsListResult
	| MemoryCurationRevisionsListResult
	| MemoryCurationRevisionGetResult
	| MemoryCurationRevisionRollbackResult
	| MemoryDocsGetResult
	| MemoryNotesSetResult
	| MemoryDocsResetResult
	| MemoryTimelineListResult
	| McpListResult
	| McpChangedEvent
	| McpProbeEvent
	| McpTestResult
	| McpToolsResult
	| McpLoginEvent
	| McpInstallProgressEvent
	| InstructionListResult
	| MemoryConfigEvent
	| FSHomeResult
	| FSRootsResult
	| FSListDirResult
	| FSReadFileResult
	| FSUploadResult
	| FSCopyResult
	| FSSearchResult
	| FSSearchProgressEvent
	| FSErrorEvent
	| FSUnsupportedEvent
	| FSRecordingAppendResult
	| FSRecordingFinalizeResult
	| FSRecordingDiscardResult
	| SubagentListResult
	| SessionCommandsResult
	| SettingsCurrentResult
	| SubagentProgressServerEvent
	| ChannelsCurrentResult
	| ChannelAgentUsageResult
	| ChannelConversationsResult
	| ChannelsChangedEvent
	| ChannelConversationsChangedEvent
	| ContactsChangedEvent
	| ContactsCurrentResult
	| ContactsEnsureResult
	| ContactsSyncWecomResult
	| TrashListResult
	| TrashOpResult
	| ScheduledTasksChangedEvent
	| ScheduledTaskCompletedEvent
	| ScheduledTaskErrorEvent
	| GitChangedEvent
	| ShareProgressEvent
	| PreviewOpenEvent
	| VersionHistoryResult
	| KbProgressEvent
	| KnowledgeListResult
	| KnowledgePreviewResult
	| KnowledgeCreateResult
	| KnowledgeIndexResult
	| KnowledgeCancelResult
	| KnowledgeDeleteResult
	| KnowledgeUpdateResult
	| KnowledgeFailedResult
	| KnowledgeHealthResult
	| KnowledgeDoctorResult
	| KnowledgeRerankResult
	| BackgroundTaskChangedEvent;

/**
 * agent 请求在内置 HTML 预览中打开内容（preview_open 工具触发，kernel → 前端广播）。
 * 前端按 sessionId 决定：该会话正在前台 → 立即展示；否则记入该会话的预览记忆，切回时恢复。
 */
export interface PreviewOpenEvent {
	type: "preview:open";
	/** 预览归属会话 id（工具调用所在会话） */
	sessionId: string;
	/** 打开目标：外部网址（url）或项目内本地 html 文件（path），二选一 */
	target: { kind: "url"; url: string } | { kind: "local"; path: string };
}

/** 分享上传/部署进度（kernel → 前端广播，SSE） */
export interface ShareProgressEvent {
	type: "share:progress";
	/** packing=打包中 uploading=COS 上传中（有真实百分比）deploying=EdgeOne 部署中 done=完成 error=失败 */
	phase: "packing" | "uploading" | "deploying" | "done" | "error";
	/** 0-100，仅 uploading 阶段有值 */
	percent?: number;
	loaded?: number;
	total?: number;
	/** phase=error 时的错误信息（KernelError 时为 code，老渲染兑底用） */
	error?: string;
	/** phase=error 时的结构化错误（code 由前端字典渲染） */
	code?: string;
	params?: Record<string, string | number>;
	detail?: string;
	/** CF 多空间分组部署时该阶段所属空间的显示名（默认空间不带，前端拼前缀展示） */
	spaceName?: string;
}

// ============ Git 分支管理 SSE 事件 ============

/** 仓库分支状态变更（checkout/新建分支/pull 成功后广播，前端刷新 Git 工具栏） */
export interface GitChangedEvent {
	type: "git:changed";
	projectId: string;
}

// ============ 后台任务 ============

/** 后台任务生命周期状态 */
export type BackgroundTaskStatus =
	| "running"
	| "success"
	| "failed"
	| "timeout"
	| "cancelled"
	| "interrupted";

/** 任务被终止的来源：user=用户操作 agent=agent 调 background_cancel stop=会话停止 session-delete=会话删除 */
export type BackgroundTaskCancelBy = "user" | "agent" | "stop" | "session-delete";

/** 单条后台任务记录（background_status 详情与 background-task:changed 事件共用） */
export interface BackgroundTaskRecord {
	id: string;
	sessionId: string;
	projectId: string;
	kind: "shell";
	command: string;
	cwd: string;
	timeoutSec?: number;
	status: BackgroundTaskStatus;
	startedAt: string;
	finishedAt?: string;
	exitCode?: number;
	timedOut?: boolean;
	cancelledBy?: BackgroundTaskCancelBy;
	pid?: number;
	outputFilePath: string;
	outputBytes?: number;
	outputTail?: string[];
	/** 终态且日志已被定期清理（3 天后）的时间；此时 outputFilePath 指向的文件不存在，只剩 outputTail 摘要 */
	outputPrunedAt?: string;
	/** 派生字段（不落盘）：list/get 返回时按 outputFilePath 实际 stat 的结果，界面据此决定是否显示「查看输出」 */
	outputFileExists?: boolean;
	error?: string;
	toolCallId?: string;
	writeBack?: { status: "pending" | "sent" | "skipped" | "failed"; at: string; reason?: string };
}

/** 后台任务状态变更（kernel → 前端广播，前端刷新会话的任务卡片） */
export interface BackgroundTaskChangedEvent {
	type: "background-task:changed";
	sessionId: string;
	task: BackgroundTaskRecord;
}

/** 后台任务结构化错误码（前端字典渲染用） */
export const BACKGROUND_ERROR_CODES = {
	taskNotFound: "background.taskNotFound",
	notRunning: "background.notRunning",
	concurrencyLimit: "background.concurrencyLimit",
	sessionConcurrencyLimit: "background.sessionConcurrencyLimit",
	spawnFailed: "background.spawnFailed",
	running: "background.running",
} as const;

/** 全局并发运行的后台任务上限 */
export const BACKGROUND_MAX_CONCURRENT = 8;
/** 单会话并发运行上限（同一会话同时最多多少个后台任务运行中） */
export const BACKGROUND_MAX_PER_SESSION = 3;

/** 任务记录里保留的输出末尾行数上限 */
export const OUTPUT_TAIL_MAX_LINES = 20;

/** 任务记录里保留的输出末尾字节上限 */
export const OUTPUT_TAIL_MAX_BYTES = 3072;

// ============ 定时任务 SSE 事件 ============

/** 任务列表变更（新建/更新/删除后广播，前端重新拉取） */
export interface ScheduledTasksChangedEvent {
	type: "scheduled-tasks:changed";
}

/** 单次执行完成（cron 触发或手动 run 后广播） */
export interface ScheduledTaskCompletedEvent {
	type: "scheduled-task:completed";
	taskId: string;
	recordId?: string;
	status: ExecutionStatus;
	error?: string;
}

/** 任务调度注册失败（cron 非法等，任务已落盘但无法被调度）后广播 */
export interface ScheduledTaskErrorEvent {
	type: "scheduled-task:error";
	taskId: string;
	error: string;
}

// ============ 定时任务数据模型 ============

/** 定时任务调度配置 */
export interface TaskSchedule {
	type:
		| "minute"
		| "hourly"
		| "daily"
		| "weekdays"
		| "weekly"
		| "monthly"
		| "custom";
	time: string; // "09:30"（minute/hourly 忽略）
	intervalMinutes?: number; // minute: 每隔 N 分钟（1-59，缺省 1）
	intervalHours?: number; // hourly: 每隔 N 小时（1-23，缺省 1）
	startTime?: string; // hourly 可选：开始时间 "HH:MM"（缺省 = 整点对齐 0 */N * * *）
	dayOfWeek?: number; // weekly: 0-6 (0=周日)
	dayOfMonth?: number; // monthly: 1-31
	cronExpression?: string; // custom: 5 字段 cron
}

/** 定时任务 */
export interface ScheduledTask {
	id: string;
	name: string;
	schedule: TaskSchedule;
	agentId: string; // 执行角色（已有智能体 ID）
	prompt: string; // 任务指令（含 $[技能名] 技能标记与 @im-push-to(bot,联系人) 推送标记）
	projectId?: string; // 工作目录（项目 ID）
	model?: string | null; // 使用的模型（providerSlug/modelId）；null/undefined = 跟随默认（第一个 provider 的第一个模型）
	/** 是否继承上一次执行的上下文（缺省 = false，即不继承；仅显式 true 才继承） */
	inheritContext?: boolean;
	/** 上下文代际：每次「暂停继承」或手动重置时 +1，参与会话 id 计算（缺省 = 1） */
	contextEpoch?: number;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
	lastRunAt?: number;
	nextRunAt?: number;
}

/** 执行状态 */
export type ExecutionStatus = "running" | "success" | "failed";

/** 定时任务推送结果（目标为 IM 联系人） */
export interface PushResult {
	targetId: string;
	targetName: string;
	success: boolean;
	error?: string;
}

/** 执行记录 */
export interface ExecutionRecord {
	id: string;
	taskId: string;
	taskName: string;
	agentId?: string; // 执行角色（智能体 displayName）
	model?: string; // 实际使用的模型（provider/modelId）
	status: ExecutionStatus;
	startedAt: number;
	finishedAt?: number;
	durationMs?: number;
	sessionId?: string;
	pushResults?: PushResult[];
	error?: string;
	/** 结构化错误（任务执行失败时；errorCode 由前端字典渲染，与 error 兜底并存） */
	errorCode?: string;
	errorParams?: Record<string, string | number>;
	summary?: string;
}

export type WSEvent = WSClientEvent | WSServerEvent;

/** 解析失败的定时任务文件条目（任务列表接口随 tasks 一并返回，前端「配置错误」展示用） */
export interface TaskFileError {
	taskId: string; // 文件名（不含 .md）
	projectId: string;
	file: string; // 绝对路径
	error: string;
}
