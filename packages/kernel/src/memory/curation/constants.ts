/** 整理管线的取值常量（规格逐字落地）。
 * 单一来源：注入预算与备注上限三个数在 @wa-pi/shared/memory 定义（前端剩余额度显示要共用），
 * 本文件 re-export 后 kernel 内部继续从这里导入；其余常量仍只在此定义。 */
import { MEMORY_INJECTION_MAX_CHARS, MEMORY_INJECTION_OVERHEAD_CHARS, MEMORY_NOTES_MAX_CHARS } from "@wa-pi/shared";

export const PROFILE_MAX_CHARS = 1200;
/** 项目摘要上限：2026-12-23 与画像统一为 1200（原 1500）；目标长度见合并提示词 */
export const PROJECT_SUMMARY_MAX_CHARS = 1200;
/** 常驻注入总量上限：2026-12-23 从 3000 放宽到 5000，保证画像 1200 + 项目摘要 1200 + 两段备注各 800 都能完整注入 */
export const INJECTION_MAX_CHARS = MEMORY_INJECTION_MAX_CHARS;
/** 注入文本里标题 / 分隔符 / 检索提示行的固定开销（按 render.ts 实际拼接算出，有测试钉住） */
export const INJECTION_OVERHEAD_CHARS = MEMORY_INJECTION_OVERHEAD_CHARS;
/** 用户备注（全局 / 项目各算）长度上限：超限拒绝保存，不截断落库 */
export const NOTES_MAX_CHARS = MEMORY_NOTES_MAX_CHARS;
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
/** 合并输入里会话 raw_memory 的总预算（字符）：超出时最旧的会话只带一句话摘要、最新的保留完整原料；
 *  重新生成摘要（纳入历史全量）时尤其需要，防原料随会话数无限增长撑爆上下文 */
export const CONSOLIDATION_INPUT_MAX_CHARS = 80_000;

// ---- 2026-12-24 新方案：二次摘要（滚动窗口）常量 ----
/** 摘要窗口默认天数 */
export const DEFAULT_SUMMARY_WINDOW_DAYS = 7;
/** 摘要窗口上限天数（记忆页可设 0–30；0 = 不限） */
export const SUMMARY_WINDOW_MAX_DAYS = 30;
/** 原料预算比例：条目正文总量 ≤ 当前整理模型 contextWindow × 该比例（按字符计） */
export const SUMMARY_INPUT_BUDGET_RATIO = 0.25;
/** 模型信息缺 contextWindow 时的缺省上下文（token） */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
/** 摘要调用单次输出 token 上限 */
export const SUMMARY_MAX_OUTPUT_TOKENS = 8192;
