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
export const CONSECUTIVE_FAILURE_PAUSE = 3;
// ---- 2026-12-24 新方案：二次摘要（滚动窗口）常量 ----
/** 摘要窗口默认天数（1–30 天范围，默认 14 天） */
export const DEFAULT_SUMMARY_WINDOW_DAYS = 14;
/** 摘要窗口上限天数（记忆页可设 1–30 天） */
export const SUMMARY_WINDOW_MAX_DAYS = 30;
/** 原料预算比例：条目正文总量 ≤ 当前整理模型 contextWindow × 该比例（按字符计） */
export const SUMMARY_INPUT_BUDGET_RATIO = 0.25;
/** 模型信息缺 contextWindow 时的缺省上下文（token） */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
/** 摘要调用单次输出 token 上限 */
export const SUMMARY_MAX_OUTPUT_TOKENS = 8192;
