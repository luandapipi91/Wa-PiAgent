// ===== 记忆与指令文件管理类型定义 =====

// ---- 记忆注入预算与备注上限（kernel curation/constants.ts 从这里导入并 re-export；前端剩余额度显示直接用）----
/** 常驻注入总量上限（字符） */
export const MEMORY_INJECTION_MAX_CHARS = 5000;
/** 注入文本里标题 / 分隔符 / 检索提示行的固定开销（字符）：
 *  按 kernel render.ts 的实际拼接算出 = USER PROFILE 标题 + USER NOTES 标题 + PROJECT MEMORY 标题
 *  + 段内/段间换行 + 检索提示行；render 测试钉住两者一致，改标题要同步改这里。
 *  注意：这是「四段内容都存在」时的值，实际开销随空段变化，用 memoryInjectionOverhead 精确计算 */
export const MEMORY_INJECTION_OVERHEAD_CHARS = 122;
/** 用户备注长度上限（字符）：全局备注、项目备注各自独立计算 */
export const MEMORY_NOTES_MAX_CHARS = 800;

// ---- 常驻注入的段标题与检索提示行（kernel render.ts 与前端字数计算共用，防前后端漂移）----
/** global 段标题（模型侧无迁移成本） */
export const MEMORY_PROFILE_TITLE = "USER PROFILE (who the user is)";
/** 用户备注标题：声明权威性——整理器永不改写，模型应优先采信 */
export const MEMORY_NOTES_TITLE = "USER NOTES (user-authored, authoritative)";
/** project 段标题 */
export const MEMORY_PROJECT_TITLE = "PROJECT MEMORY";
/** 内容为空时追加在最终注入末尾的固定检索提示（恰好一次） */
export const MEMORY_INJECTION_HINT = "[需要更多记忆时用 memory_search 检索]";

/** 常驻注入的内容四段（按 key 顺序：全局画像 / 全局备注 / 项目摘要 / 项目备注） */
export interface MemoryInjectionContent {
  profile: string;
  globalNotes: string;
  projectSummary: string;
  projectNotes: string;
}

/**
 * 常驻注入文本里除正文之外的固定开销：按实际出现的段与标题逐项相加。
 * 段存在规则与 kernel render.ts 一致：global 段存在 = 画像或全局备注非空；
 * project 段存在 = 项目摘要或项目备注非空。
 */
export function memoryInjectionOverhead(content: MemoryInjectionContent): number {
  const hasProfile = content.profile.trim() !== "";
  const hasGlobalNotes = content.globalNotes.trim() !== "";
  const hasSummary = content.projectSummary.trim() !== "";
  const hasProjectNotes = content.projectNotes.trim() !== "";
  const hasGlobalSection = hasProfile || hasGlobalNotes;
  const hasProjectSection = hasSummary || hasProjectNotes;
  if (!hasGlobalSection && !hasProjectSection) return 0;
  let overhead = 0;
  if (hasGlobalSection) {
    if (hasProfile) overhead += MEMORY_PROFILE_TITLE.length + 1; // 标题 + 其后换行
    if (hasGlobalNotes) overhead += MEMORY_NOTES_TITLE.length + 1;
    if (hasProfile && hasGlobalNotes) overhead += 2; // 段内空行
  }
  if (hasProjectSection) {
    overhead += MEMORY_PROJECT_TITLE.length + 1;
    if (hasSummary && hasProjectNotes) overhead += 2; // 段内空行
  }
  if (hasGlobalSection && hasProjectSection) overhead += 2; // 段间空行
  overhead += 1 + MEMORY_INJECTION_HINT.length; // 提示行前的换行 + 提示行
  return overhead;
}

/** 注入总量还剩多少字符（含 content 里已写的内容；负数表示已超预算） */
export function memoryInjectionRemaining(content: MemoryInjectionContent): number {
  const body =
    content.profile.length +
    content.globalNotes.length +
    content.projectSummary.length +
    content.projectNotes.length;
  return MEMORY_INJECTION_MAX_CHARS - memoryInjectionOverhead(content) - body;
}

/**
 * 某段备注「还能写多少字」：单段上限（MEMORY_NOTES_MAX_CHARS − used）与注入剩余取更小者，永不为负。
 * injectionRemaining 已包含本段备注当前内容（即整段注入的剩余），可直接与上限比较。
 */
export function notesWritableChars(input: { used: number; injectionRemaining: number }): number {
  return Math.max(0, Math.min(MEMORY_NOTES_MAX_CHARS - input.used, input.injectionRemaining));
}

/** 记忆作用域：来自文件路径 */
export type MemoryScope = "global" | "project";

/** 记忆层级（DB 模式）：profile 常驻画像 / knowledge 知识 / execution 执行记录 */
export type MemoryKind = "profile" | "knowledge" | "execution";

/** 一条记忆条目 */
export interface MemoryEntry {
  id: string; // DB 模式：uuid（不透明字符串）
  text: string; // 记忆正文
  scope: MemoryScope;
  kind: MemoryKind; // 记忆层级
  createdAt: string; // 创建时间（ISO）
  updatedAt?: string; // 最后修改时间（ISO）
  projectId?: string; // 项目名（DB 模式的 project_id 列）
  /** @deprecated DB 模式下无文件来源，恒为 undefined */
  sourceFile?: string;
  /** @deprecated DB 模式下无下标，恒为 undefined */
  rawIndex?: number;
  // ---- 列表/卡片展示扩展（可选，旧路径未取到时缺省）----
  /** 条目标题（整理器命名或首行派生）；缺省回退正文首行 */
  title?: string;
  /** 标签（整理器产出的 JSON 数组解析后） */
  tags?: string[];
  /** 写入来源：agent=整理器/工具，ui=用户界面，legacy=迁移 */
  source?: string;
  /** 检索命中/读取累计使用次数 */
  useCount?: number;
  /** 用户锁定（整理器不可改写/失效） */
  locked?: boolean;
  /** 已失效（被取代/过时，保留历史不物理删） */
  invalidated?: boolean;
}

/** 检索结果条目（GET /api/memories/search，spec §5） */
export interface MemorySearchResult {
  id: string;
  title: string;
  snippet: string;
  kind: MemoryKind;
  scope: MemoryScope;
  projectId?: string;
  updatedAt: string; // ISO
  score: number;
  archived: boolean;
  /**
   * 命中来源类型（统一混合检索，任务 7）：knowledge = 整理后的知识 / 画像条目；
   * session = memory_sessions 的会话摘要。缺省视为 knowledge（旧数据兼容）。
   */
  sourceType?: "knowledge" | "session";
}

/** 归档的记忆（sidecar 记录） */
export interface ArchivedMemory extends MemoryEntry {
  archivedAt: string;
}

/** 指令文件 */
export interface InstructionFile {
  path: string; // 绝对路径
  name: string; // AGENTS.md / CLAUDE.md
  scope: MemoryScope;
  content: string; // 文件全文（UI 截取摘要）
}

/** 记忆配置（开关状态） */
export interface MemoryConfig {
  reviewEnabled: boolean;
  memoryPolicyStyle: "full" | "compact" | "none";
  /**
   * 策略注入：是否往系统提示词注入「记忆使用策略」段（默认 true，缺省视为开）。
   * 与 memoryPolicyStyle（记忆快照注入）解耦：关掉快照注入不影响 agent 的查/写记忆引导。
   */
  policyEnabled?: boolean;
  /** 是否启用本地语义检索（默认 true；模型或扩展不可用时自动降级） */
  semanticEnabled?: boolean;
  /** 摘要窗口天数（1–30 天；缺省/非法回落默认 14 天） */
  summaryWindowDays?: number;
}

/** 归档 sidecar 结构 */
export interface MemoryArchiveFile {
  entries: ArchivedMemory[];
}

// ===== WS 协议事件（记忆管理）=====

// 前端 → kernel
export interface MemoryListEvent {
  type: "memory:list";
  projectId: string;
}
export interface MemoryUpdateEvent {
  type: "memory:update";
  projectId: string;
  entryId: string;
  text: string;
}
export interface MemoryArchiveEvent {
  type: "memory:archive";
  projectId: string;
  entryId: string;
}
export interface MemoryRestoreEvent {
  type: "memory:restore";
  projectId: string;
  entryId: string;
}
export interface MemoryPurgeEvent {
  type: "memory:purge";
  projectId: string;
  entryId: string;
}
export interface MemoryAddEvent {
  type: "memory:add";
  /** 写入作用域：global 全局，project 当前项目（需带 projectId） */
  scope: MemoryScope;
  /** scope=project 时必填，定位项目 cwd */
  projectId?: string;
  /** 记忆正文 */
  text: string;
}
export interface InstructionListEvent {
  type: "instruction:list";
  projectId: string;
}
export interface MemorySearchEvent {
  type: "memory:search";
  query: string;
  /** 空串视为未指定（ws-server 分发处归一为 undefined） */
  scope?: MemoryScope | "";
  kind?: MemoryKind | "";
  /** UI 侧项目 id（分发处解析为项目名后查库） */
  projectId?: string;
  limit?: number;
  includeArchived?: boolean;
  /** 只看归档条目；与 includeArchived 同时给出时以本字段为准 */
  archivedOnly?: boolean;
  /** 时间下界（含端点，毫秒时间戳，按 updated_at 过滤） */
  since?: number;
  /** 时间上界（含端点，毫秒时间戳，按 updated_at 过滤） */
  until?: number;
  /** 分页偏移：跳过前 N 条命中（滚动加载用） */
  offset?: number;
}
export interface MemoryConfigGetEvent {
  type: "memory:config:get";
}
export interface MemoryConfigSetEvent {
  type: "memory:config:set";
  reviewEnabled?: boolean;
  memoryPolicyStyle?: "full" | "compact" | "none";
  /** 策略注入开关（与 MemoryConfig.policyEnabled 同源）；路由白名单透传，缺省视为开 */
  policyEnabled?: boolean;
  /** 是否启用本地语义检索（缺省 true；false 时 memory_search 只走词法） */
  semanticEnabled?: boolean;
  /** 摘要窗口天数（1–30 天；缺省/非法回落默认 14 天） */
  summaryWindowDays?: number;
}

// kernel → 前端
export interface MemoryListResult {
  type: "memory:list";
  memories: MemoryEntry[];
  archived: ArchivedMemory[];
}
export interface MemoryUpdateResult {
  type: "memory:update";
  ok: boolean;
}
export interface MemoryChangedEvent {
  type: "memory:changed";
  memories: MemoryEntry[];
  archived: ArchivedMemory[];
}
export interface MemorySearchResultEvent {
  type: "memory:search";
  results: MemorySearchResult[];
  /** 真实命中总数（未截断）：可能大于 results.length（limit / 候选上限截断）。spec §5 */
  totalMatched: number;
  /** 是否还有下一页（候选池拉满即视为可能有） */
  hasMore: boolean;
}
export interface InstructionListResult {
  type: "instruction:list";
  instructions: InstructionFile[];
}
export interface MemoryConfigEvent {
  type: "memory:config";
  config: MemoryConfig;
}

// ===== 记忆列表分页（UI 滚动加载）=====
export interface MemoryListPageEvent {
  type: "memory:list:page";
  /** 列表作用域：global 全局段，project 项目段（与 UI 的 memoryScope 二选一直传） */
  scope: MemoryScope;
  /** scope=project 时必填（UI 侧项目 id，内核解析为项目名） */
  projectId?: string;
  /** 列表所在 Tab：active 已保存 / archived 归档 */
  tab: "active" | "archived";
  /** 层级筛选；缺省不筛 */
  kind?: MemoryKind;
  /** 时间下界（含端点，毫秒，按 updated_at）；缺省不设 */
  since?: number;
  /** 时间上界（含端点，毫秒，按 updated_at）；缺省不设 */
  until?: number;
  /** 分页偏移 */
  offset?: number;
  /** 每页条数（必填：带 limit 是分页模式的唯一入口标识） */
  limit: number;
}

export interface MemoryListPageResult {
  type: "memory:list:page";
  /** 当前页条目（tab=archived 时条目带 archivedAt，为 ArchivedMemory） */
  entries: MemoryEntry[];
  /** 是否还有下一页 */
  hasMore: boolean;
  /** 徽标口径计数：不带 kind/时间窗的全量总数（active 与 archived 各自） */
  counts: { active: number; archived: number };
}

// ===== 记忆整理（内置任务）协议（任务 9）=====
// 提示词只读：协议只有查看（status 内嵌只读文本），没有任何修改提示词的事件/接口；
// 内置任务不可删除：不存在删除事件，HTTP DELETE 由路由层直接拒绝。

/** 只读提示词（内核代码常量，随版本发布；仅 GET 暴露，无任何写路径） */
export interface MemoryCurationPrompts {
  version: string;
  summary: string;
}

/** 内置任务状态（GET /api/memories/curation/status 的 status 字段） */
export interface MemoryCurationStatusPayload {
  paused: boolean;
  /** 是否有整理运行在进行中（后端单飞锁实时值；前端以此同步「整理中」状态） */
  running: boolean;
  /** 任务级配置模型（null = 跟随默认模型） */
  model: string | null;
  /** 解析后的实际模型（按 4.4.6 解析顺序；无可用 provider 时为 null） */
  resolvedModel: string | null;
  lastScanAt: number | null;
  nextScanAt: number | null;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  prompts: MemoryCurationPrompts;
}

/** 运行产出明细（memory_runs.detail 的协议镜像，2026-12-24 二次摘要方案） */
export interface MemoryCurationRunDetail {
  /** 本次重新生成的摘要（原料条数 / 前后正文 / 是否截断 / 因预算丢弃的最旧条数） */
  summaries: Array<{
    docKey: string;
    scope: "global" | "project";
    projectId: string | null;
    label: string;
    entryCount: number;
    before: string;
    after: string;
    clipped: boolean;
    droppedCount: number;
  }>;
  /** 模型调用失败、未落库的组 */
  failed: Array<{ docKey: string; label: string; error: string }>;
  /** 已有旧摘要但窗口内无条目、本次未动的 docKey */
  windowEmpty: string[];
  /** 原料记忆无变动（指纹一致）、本次跳过未生成的组 */
  skipped: Array<{ docKey: string; label: string }>;
}

/** 整理运行记录（memory_runs 行的协议镜像） */
export interface MemoryCurationRunRecord {
  id: string;
  trigger: "timer" | "startup" | "manual";
  startedAt: number;
  finishedAt: number | null;
  status: "ok" | "failed" | "held" | "skipped" | "running";
  sessionsProcessed: number;
  tokensIn: number;
  tokensOut: number;
  model: string | null;
  promptVersion: string | null;
  revisionId: string | null;
  error: string | null;
  /** 本次运行的产出明细；迁移前的历史运行为 null */
  detail: MemoryCurationRunDetail | null;
}

/** 修订元数据（不含快照正文，memory_revisions 列表） */
export interface MemoryCurationRevisionMeta {
  id: string;
  createdAt: number;
  kind: string;
  runId: string | null;
  model: string | null;
  promptVersion: string | null;
}

/** 修订前后对比（GET /api/memories/curation/revisions/:id）：快照是合并前状态，after 取更晚一版或当前库 */
export interface MemoryCurationRevisionDiff {
  id: string;
  createdAt: number;
  kind: string;
  before: MemoryCurationRevisionSide;
  after: MemoryCurationRevisionSide;
  /** content 有变化的 docKey（画像 / 项目摘要 / 备注） */
  docsChanged: string[];
}
export interface MemoryCurationRevisionSide {
  /** label：项目文档的项目显示名（区分多个项目变更）；全局文档与旧后端可能缺省 */
  docs: Array<{ docKey: string; scope: string; projectId: string | null; content: string; label?: string }>;
}

/** 时间线条目：旧 execution 零散记录（只读视图；历史 memory_sessions 不再进入时间线） */
export interface MemoryTimelineItem {
  itemType: "execution";
  /** execution=memories.id */
  id: string;
  projectId: string | null;
  /** execution=原文 content */
  summary: string;
  updatedAt: number;
}

/** 摘要文档读取面（GET /api/memories/docs）：自动正文 + 用户备注 + 摘要创建/更新时间 */
export interface MemoryDocsPayload {
  global: {
    profile: string;
    notes: string;
    /** 全局画像首次生成时间（未生成为 null） */
    profileCreatedAt: number | null;
    /** 全局画像最近一次生成时间（未生成为 null） */
    profileUpdatedAt: number | null;
  };
  /** projectId 缺失或不可解析时为 null */
  project: {
    summary: string;
    notes: string;
    /** 项目摘要首次生成时间（未生成为 null） */
    summaryCreatedAt: number | null;
    /** 项目摘要最近一次生成时间（未生成为 null） */
    summaryUpdatedAt: number | null;
  } | null;
}

// ---- 前端 → kernel ----
export interface MemoryCurationStatusGetEvent {
  type: "memory:curation:status:get";
}
export interface MemoryCurationPauseEvent {
  type: "memory:curation:pause";
  paused: boolean;
}
export interface MemoryCurationModelSetEvent {
  type: "memory:curation:model:set";
  /** 必选：providerSlug/modelId；null / 空串由服务层拒绝（400 memory.curation.modelRequired）——已无「跟随默认」 */
  model: string | null;
}
export interface MemoryCurationRunEvent {
  type: "memory:curation:run";
  /** 本次要生成的摘要组：all（缺省）= 全部；global = 仅全局；project = 仅 projectId 指定项目 */
  group?: "all" | "global" | "project";
  /** group=project 时必填（UI 项目 id，由后端解析为记忆登记 id） */
  projectId?: string;
}
export interface MemoryCurationRunsListEvent {
  type: "memory:curation:runs:list";
  /** 缺省 20 */
  limit?: number;
}
export interface MemoryCurationRevisionsListEvent {
  type: "memory:curation:revisions:list";
  /** 分页偏移（正整数）；缺省 0 */
  offset?: number;
  /** 每页条数（正整数）；缺省 20 */
  limit?: number;
}
export interface MemoryCurationRevisionGetEvent {
  type: "memory:curation:revision:get";
  revisionId: string;
}
export interface MemoryCurationRevisionRollbackEvent {
  type: "memory:curation:revision:rollback";
  revisionId: string;
}
export interface MemoryDocsGetEvent {
  type: "memory:docs:get";
  /** UI 侧项目 id；缺省只读全局段 */
  projectId?: string;
}
export interface MemoryNotesSetEvent {
  type: "memory:notes:set";
  scope: "global" | "project";
  /** scope=project 时必填（UI 侧项目 id，分发处解析为项目登记 id） */
  projectId?: string;
  content: string;
}
export interface MemoryTimelineListEvent {
  type: "memory:timeline:list";
  /** UI 侧项目 id；缺省跨项目 */
  projectId?: string;
  /** 缺省 50 */
  limit?: number;
  offset?: number;
}

// ---- kernel → 前端 ----
export interface MemoryCurationStatusResult {
  type: "memory:curation:status:get";
  status: MemoryCurationStatusPayload;
}
export interface MemoryCurationPauseResult {
  type: "memory:curation:pause";
  ok: boolean;
  paused: boolean;
}
export interface MemoryCurationModelSetResult {
  type: "memory:curation:model:set";
  ok: boolean;
  model: string | null;
}
export interface MemoryCurationRunResult {
  type: "memory:curation:run";
  run: MemoryCurationRunRecord;
}
export interface MemoryCurationRunsListResult {
  type: "memory:curation:runs:list";
  runs: MemoryCurationRunRecord[];
}
export interface MemoryCurationRevisionsListResult {
  type: "memory:curation:revisions:list";
  /** 当前页修订（created_at 倒序） */
  revisions: MemoryCurationRevisionMeta[];
  /** 修订总数（分页用） */
  total: number;
  offset: number;
  limit: number;
}
export interface MemoryCurationRevisionGetResult {
  type: "memory:curation:revision:get";
  diff: MemoryCurationRevisionDiff;
}
export interface MemoryCurationRevisionRollbackResult {
  type: "memory:curation:revision:rollback";
  ok: boolean;
  /** 回滚本身也记一版：新 rollback 修订的 id */
  revisionId: string;
}
export interface MemoryDocsGetResult {
  type: "memory:docs:get";
  docs: MemoryDocsPayload;
}
export interface MemoryNotesSetResult {
  type: "memory:notes:set";
  ok: boolean;
}
/** 删除自动生成的摘要并安排重新生成（只允许画像 / 项目摘要；用户备注不可删） */
export interface MemoryDocsResetEvent {
  type: "memory:docs:reset";
  scope: "global" | "project";
  /** scope=project 时必填（UI 侧项目 id） */
  projectId?: string;
}
export interface MemoryDocsResetResult {
  type: "memory:docs:reset";
  ok: boolean;
  /** 实际删除的文档 key */
  docKey: string;
}
/** 删除自动生成的摘要并安排重新生成（只允许画像 / 项目摘要；用户备注不可删） */
export interface MemoryDocsResetEvent {
  type: "memory:docs:reset";
  scope: "global" | "project";
  /** scope=project 时必填（UI 侧项目 id） */
  projectId?: string;
}
export interface MemoryDocsResetResult {
  type: "memory:docs:reset";
  ok: boolean;
  /** 实际删除的文档 key */
  docKey: string;
}
/** 删除自动生成的摘要并安排重新生成（只允许画像 / 项目摘要；用户备注不可删） */
export interface MemoryDocsResetEvent {
  type: "memory:docs:reset";
  scope: "global" | "project";
  /** scope=project 时必填（UI 侧项目 id） */
  projectId?: string;
}
export interface MemoryDocsResetResult {
  type: "memory:docs:reset";
  ok: boolean;
  /** 实际删除的文档 key */
  docKey: string;
}
export interface MemoryTimelineListResult {
  type: "memory:timeline:list";
  items: MemoryTimelineItem[];
  hasMore: boolean;
}
