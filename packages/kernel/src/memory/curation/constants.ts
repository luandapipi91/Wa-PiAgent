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
