// 整理管线的取值常量（规格逐字落地）。
// 单一来源：curation 实现与上层调用方都从这里导入，不允许各自硬编码。
export const PROFILE_MAX_CHARS = 1200;
export const PROJECT_SUMMARY_MAX_CHARS = 1500;
export const INJECTION_MAX_CHARS = 3000;
export const EXTRACTION_IDLE_MS = 6 * 60 * 60 * 1000;
export const EXTRACTION_BATCH_LIMIT = 8;
export const RAW_RETENTION_DAYS = 30;
export const KNOWLEDGE_RETENTION_DAYS = 90;
export const CONSECUTIVE_FAILURE_PAUSE = 3;
// ---- 以下为任务 3（会话提取）新增的取值常量（简报标注"实现者定"的初值）----
/** 会话摘录输入上限（字符）：超出保留头尾并加截断标记 */
export const EXTRACTION_INPUT_MAX_CHARS = 12000;
/** 提取调用单次输出 token 上限（模型调用参数固定低温、有上限） */
export const EXTRACTION_MAX_OUTPUT_TOKENS = 8192;
/** 提取失败后的重试退避间隔（未过退避的 failed 会话不进候选） */
export const EXTRACT_RETRY_BACKOFF_MS = 30 * 60 * 1000;
/** 提取产物 raw_memory 单次输出长度上限（字符），超出记为本次提取失败 */
export const RAW_MEMORY_MAX_CHARS = 8000;
/** 提取产物 session_summary 长度上限（字符），超出记为本次提取失败 */
export const SESSION_SUMMARY_MAX_CHARS = 2000;
// ---- 以下为任务 4（Phase 2 合并整理）新增的取值常量（简报/规格标注"实现者定"的初值）----
/** 合并调用单次输出 token 上限（ops 列表比提取产物大，放宽到 4096） */
export const CONSOLIDATION_MAX_OUTPUT_TOKENS = 16384;
/** 异常阈值：单次合并失效数（含 merge）超过活跃知识的该比例 → held（规格"如 30%"） */
export const CONSOLIDATION_INVALIDATE_RATIO = 0.3;
/** 异常阈值：单次合并新增知识超过该条数 → held（规格"一次新增 > 20 条"） */
export const CONSOLIDATION_MAX_ADD = 100;
/** 知识条目正文上限（字符；提示词"一条 ≤ 300 字符的原子结论"的代码兑底） */
export const KNOWLEDGE_CONTENT_MAX_CHARS = 300;
