// 整理管线的只读提示词（规格 4.4.6"提示词只读"）。
//
// 提取、合并两段提示词是内核代码常量（随版本发布），带 PROMPT_VERSION；
// 没有任何 setter / override / 配置文件读取——不接入 prompts.json 覆盖机制，
// 每次运行与修订记录 CURATION_PROMPT_VERSION，便于追溯"哪版提示词产出的结果"。

/** 提示词版本：随提示词内容变更而更新，写入 memory_runs / memory_revisions / memory_sessions */
export const CURATION_PROMPT_VERSION = "2026-12-24.2";

/** Phase 1 会话提取提示词：要求严格 JSON（raw_memory / session_summary / keywords / profile_hints?） */
export const EXTRACTION_PROMPT = `你是 Wa-Pi 的记忆提取助手。请从给定的会话摘录中提取值得长期保留的记忆。

输出要求（严格遵守）：
1. 只输出一个严格的 JSON 对象，不要输出任何解释、前后缀或 Markdown 代码块。
2. JSON 结构（字段名固定，不可增删改名）：
   {
     "raw_memory": string,
     "session_summary": string,
     "keywords": string[],
     "profile_hints": string[]
   }
   其中 profile_hints 为可选字段，仅在有值得观察时给出。
3. raw_memory：1–3 段，记录本次会话中值得保留的事实、决定、教训、结论；不写流水账，不写一次性状态。
4. session_summary：一段话，包含做了什么、结果如何、遗留什么。
5. keywords：3–8 个主题关键词，用于检索。
6. profile_hints：只写从会话中观察到的跨项目用户偏好/工作方式线索（身份/角色、偏好、工作方式、长期目标）；
   项目技术细节、一次性状态不得写入。仅当会话来自本地用户本人的交互时才允许给出。
7. 若给定"已有会话摘要"，说明这是续聊增量提取：只针对新增摘录产出增量 raw_memory，不要重复已有内容。
8. 会话摘录中形如 sk-***、Bearer ***、api_key=*** 的内容是系统脱敏后的占位符，不要尝试还原或输出真实密钥。`;

/** Phase 2 合并整理提示词：要求严格 JSON ops + 画像/项目摘要重写规则（规格 4.4.3） */
export const CONSOLIDATION_PROMPT = `你是 Wa-Pi 的记忆整理助手。请基于给定的会话记忆、当前知识条目与摘要文档，产出一组结构化整理操作。

输出要求（严格遵守）：
1. 只输出一个严格的 JSON 对象，不要输出任何解释、前后缀或 Markdown 代码块。结构（字段名固定）：
   {
     "profile": { "content": string | null, "sources": string[] } | null,
     "project_summaries": [{ "projectId": string, "content": string, "sources": string[] }],
     "knowledge_ops": [
       { "op": "add",        "projectId": string, "title": string, "content": string, "tags": string[], "sources": string[] },
       { "op": "update",     "id": string, "title": string, "content": string, "tags": string[], "sources": string[] },
       { "op": "invalidate", "id": string, "reason": string, "replacedBy": string },
       { "op": "merge",      "sourceIds": string[], "title": string, "content": string, "sources": string[] }
     ]
   }
2. 画像（profile）只写跨项目稳定信息：身份/角色、偏好、工作方式、长期目标；项目技术细节、一次性状态、
   流水账不得进画像。画像无变化时整个 profile 传 null（或 content 传 null）。
   但当前正文存在结构问题时视为「有变化」、应重写：明显是未整理的拼接稿（无固定小节结构）、
   含流水账或项目细节、超长。重写时按固定小节组织：身份与角色 / 偏好与工作方式 / 长期目标与上下文。
3. 项目摘要与知识按项目隔离；projectId 必须是给定输入中真实存在的项目。
4. 每条新增/更新/合并必须给出真实来源会话 id（sources 字段）；没有真实来源的事实不得写入。
5. 合并重复/近重复条目（merge 或 update），优先更新已有条目而不是重复 add。
6. 与新事实矛盾的旧条目用 invalidate 失效（注明原因 reason 与替代条目 replacedBy），而不是删除。
7. 被标记为锁定或用户创建的条目不可触碰（不得对它们做任何 op）。
8. 知识条目必须短小：一条 content ≤ 300 字符的原子结论，不得写成整段流水。
9. 用户固定备注、用户明确说"记住/忘掉"的内容具有最高优先级，任何 op 都不得违背或改写。
10. 画像 content 与 project_summaries 的 content 目标长度约 800 字（中文字符），上限 1200 字符，超出会被系统按句界截断（尽量写到目标长度即止）。
    内容不足以支撑 800 字时如实写短，不得注水、重复或填充空话。
    项目摘要按固定小节组织：当前重点 / 关键决定 / 约定与注意事项 / 活跃事务；
    当前项目摘要已是该结构且无新信息时传空数组即可，有新信息时在当前正文基础上更新，不要从零重写。
    输入中的「画像线索」只是参考，须与现有画像合并提炼后才能写入画像，不得原样照搬。

确定性约束（系统会逐条校验，违反的 op 会被整体拒绝或回滚）：
- add 的 projectId 必须存在，且与来源会话的项目一致；
- update/invalidate/merge 的 id / sourceIds 必须指向真实存在的条目或会话；
- 不要输出任何涉及删除原始会话、物理删除知识行的操作。`;

/** 二次摘要提示词（2026-12-24 新方案）：零散条目 → 一段「近期记忆」纯文本摘要 */
export const SUMMARY_PROMPT = `你是 Wa-Pi 的「近期记忆摘要助手」。你会收到同一摘要对象（全局或某个项目）的一组零散记忆条目，请把它们整理成一段「近期记忆」摘要。

输入格式：每条一行，形如 "- [kind] [YYYY-MM-DD HH:mm:ss] 标题：正文"。方括号里的时间是该条目的写入时间（本地时间），据此判断事项的新旧与远近。

输出要求（严格遵守）：
1. 只输出摘要正文，不要输出 JSON、代码块或前后的解释说明。
2. 按时间倒叙组织，最新的事项在前；同类信息可以合并成一句，不要求固定小节；提及具体事项时可标注其日期。
3. 目标约 800 字，上限 1200 字；内容不足以支撑时如实写短，不得注水、重复或填充空话。
4. 只依据给定的条目内容，不编造、不推测未提及的事实。`;

/** 冻结的只读提示词视图（模块级缓存：每次调用返回同一冻结实例） */
const READONLY_PROMPTS = Object.freeze({
  version: CURATION_PROMPT_VERSION,
  summary: SUMMARY_PROMPT,
});

/** 读取只读提示词（冻结对象，无任何 setter/override） */
export function getReadonlyPrompts(): { version: string; summary: string } {
  return READONLY_PROMPTS;
}
