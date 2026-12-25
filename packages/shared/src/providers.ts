// ===== 模型供应商类型定义 =====

import type { ProviderTestFailure } from "./kernel-errors";

/** API 格式（对齐 Pi 的 api 字段子集） */
export type ProviderApi =
 | "openai-completions"
 | "anthropic-messages"
 /** Pi 自家协议：POST {baseUrl}/messages，body 为 { model, context, options }（Radius 等 Pi 网关使用） */
 | "pi-messages";

/** 接入方式：API Key 或账号登录（OAuth）。缺省视为 "api-key"（兼容存量数据） */
export type ProviderAuthKind = "api-key" | "oauth";

/**
 * 单个供应商的鉴权状态（实时从 auth.json 计算，不落 providers.json）。
 * 为什么实时算：oauth 的 expires 由 pi 的刷新逻辑改写，双写必然不一致。
 */
export interface ProviderAuthStatus {
 /** provider slug（与 providers.json 条目的 slug 一致） */
 provider: string;
 /** 当前凭证类型；无凭证为 "none" */
 kind: "api-key" | "oauth" | "none";
 /** 是否有可用凭证（oauth 只要有 refresh 即视为可用，刷新由 pi 懒触发） */
 configured: boolean;
 /** oauth 过期时间（绝对毫秒） */
 expiresAt?: number;
 /** 账号展示文案，如 "radius.pi.dev" */
 accountLabel?: string;
}

/** 图片缩放参数（与 pi-ai ModelImageResizeOptions 同构；maxBytes 为 base64 编码后字节） */
export interface ProviderImageResize {
 maxWidth?: number;
 maxHeight?: number;
 maxBytes?: number;
 jpegQuality?: number;
}

/** 按模型图片输入限制（与 pi-ai ModelInputLimits 同构） */
export interface ProviderInputLimits {
 images?: {
  resize?: ProviderImageResize;
  maxPerMessage?: number;
  maxPerRequest?: number;
 };
 maxRequestBytes?: number;
}

/** 单个模型 */
export interface ProviderModel {
 id: string; // 模型 ID，如 "deepseek-chat"
 contextWindow: number; // 上下文窗口（tokens），默认 128000
 maxTokens: number; // 最大输出（tokens），默认 4096
 supportsVision?: boolean; // 是否支持视觉/图片输入
 reasoning?: boolean; // 是否思考/推理模型。用户显式标记优先于内置目录——目录未收录的思考模型
 // （如手动添加的 deepseek-v4-flash）必须标 true，否则 pi-ai 不会向 DeepSeek 端点发送
 // thinking:disabled，服务端默认开启的思考会与正文共享并吃满 max_tokens 输出预算
 /**
  * 按模型图片输入限制（生成 registerProvider 时透传 pi Model.inputLimits）。
  * 缺省由 kernel 生成器补全局默认 profile（4K 宽 / 4.5MB base64）。高级场景
  * （某网关限制更严）手编 providers.json 配置；前端设置页暂无编辑入口。
  */
 inputLimits?: ProviderInputLimits;
}

/** 供应商（纯自定义） */
export interface ModelProvider {
 id: string; // 内部 uuid，前端生成，用于增删改
 name: string; // 显示名，如 "My DeepSeek"
 baseUrl: string; // 如 "https://api.deepseek.com/v1"
 apiKey: string; // 明文存储（本地单用户应用）
 api: ProviderApi; // "openai-completions" | "anthropic-messages"
 models: ProviderModel[]; // 模型列表
 /**
  * Provider slug（对齐 pi 内置 provider id）。
  * 预设来源时存 preset.key（如 "opencode-go"），extension 注册用此 slug
  * 会增强内置 provider（补 apiKey），模型从内置目录出，必定可用。
  * 为空/undefined（自定义 provider 或旧数据）时 fallback 到 slugifyProviderName(name)。
  */
 slug?: string;
 /**
  * 接入方式（缺省 = "api-key"）。
  * "oauth" 时 apiKey 可为空，凭证由登录流程写入 auth.json。
  */
 auth?: ProviderAuthKind;
}

// 前端 → kernel
export interface ProviderListEvent {
 type: "provider:list";
}
export interface ProviderSaveEvent {
 type: "provider:save";
 provider: ModelProvider; // 有 id 则更新，无则新增
 /** 新建供应商时草稿登录返回的凭证 id：保存时一并落 auth.json */
 draftId?: string;
}
export interface ProviderDeleteEvent {
 type: "provider:delete";
 id: string;
}
export interface ProviderTestEvent {
 type: "provider:test";
 baseUrl: string;
 apiKey: string;
 api: ProviderApi;
 models: ProviderModel[]; // anthropic 探测需用真实 model id
 slug?: string; // 内置 provider id（opencode-go 等），用于定位内置目录的正确 baseUrl
}

// kernel → 前端
export interface ProviderListResult {
 type: "provider:list";
 providers: ModelProvider[];
 /** provider slug → 鉴权状态（实时从 auth.json 计算） */
 authStatuses?: Record<string, ProviderAuthStatus>;
}
export interface ProviderTestResult {
 type: "provider:test";
 ok: boolean;
 error?: string;
 /** 结构化失败载荷（provider.httpStatus / testNetwork / testTimeout）：前端按 code 查字典渲染，优先于 error */
 failure?: ProviderTestFailure;
}
export interface ProviderChangedEvent {
 type: "provider:changed";
 providers: ModelProvider[];
 authStatuses?: Record<string, ProviderAuthStatus>;
}

// ===== 登录/登出命令（REST 经 callApi 转发）=====
export interface ProviderLoginStartEvent {
 type: "provider:login-start";
 slug: string;
 /** 首选登录方式（用户点「改用浏览器登录」时带 browser） */
 prefer?: "browser" | "device-code";
 /** 草稿登录：新建供应商未保存时登录，凭证暂存内核内存，保存时才写 auth.json */
 draft?: boolean;
}
export interface ProviderLoginAnswerEvent {
 type: "provider:login-answer";
 slug: string;
 loginId: string;
 promptId: string;
 value: string;
}
export interface ProviderCancelLoginEvent {
 type: "provider:cancel-login";
 slug: string;
 loginId: string;
}
export interface ProviderLogoutEvent {
 type: "provider:logout";
 slug: string;
}
export interface ProviderDiscardDraftEvent {
 type: "provider:discard-draft";
 draftId: string;
}

export interface ProviderLoginStartResult {
 type: "provider:login-start";
 slug: string;
 loginId: string;
}

export interface ProviderLogoutResult {
 type: "provider:logout";
 slug: string;
 authStatuses: Record<string, ProviderAuthStatus>;
}

// 前端 → kernel：获取 SDK 内置供应商列表（用于快捷选择下拉）
export interface ModelPresetsRequest {
 type: "model:presets";
}

// ===== 登录会话（OAuth）=====

/** 登录流程的相位：prompt/url/device 需要界面响应，其余为进展播报 */
export type ProviderLoginPhase =
 | "prompt"
 | "auth_url"
 | "device_code"
 | "progress"
 | "info"
 | "ok"
 | "error";

/** 内核向用户索要输入时携带的表单描述（对应 pi 的 AuthPrompt 四种类型） */
export interface ProviderLoginPrompt {
 promptId: string;
 kind: "select" | "text" | "secret" | "manual_code";
 message: string;
 /** 输入框占位文案（内核转发 pi 的 placeholder，如 code#state 的格式提示） */
 placeholder?: string;
 options?: { id: string; label: string; description?: string }[];
}

/** 登录会话事件（经 SSE provider:login 推送） */
export interface ProviderLoginEvent {
 type: "provider:login";
 slug: string;
 loginId: string;
 phase: ProviderLoginPhase;
 prompt?: ProviderLoginPrompt;
 url?: string;
 device?: {
  userCode: string;
  verificationUri: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
 };
 message?: string;
 /** phase === "ok" 时携带最新鉴权状态 */
 authStatus?: ProviderAuthStatus;
 /** 草稿登录成功时携带：保存供应商时把它回传给 provider:save，凭证才会落 auth.json */
 draftId?: string;
}

// 单个供应商预设（聚合自 SDK 内置模型，结构和原 ProviderPreset 对齐）
export interface ModelPreset {
 /** 唯一 key = provider slug，如 "deepseek" / "anthropic" / "openai" */
 key: string;
 /** 显示名，如 "DeepSeek" / "Anthropic Claude" */
 name: string;
 baseUrl: string;
 api: string;
 /** 各 API 协议族对应的 baseUrl（api → baseUrl）；前端切 API 格式时据此换 URL，缺省只用 baseUrl */
 baseUrls?: Record<string, string>;
 models: Array<{
  id: string;
  contextWindow: number;
  maxTokens: number;
  supportsVision: boolean;
 }>;
 /** 该供应商是否支持账号登录（OAuth）。任务 8 填充；缺省视为不支持 */
 supportsOAuth?: boolean;
}

// kernel → 前端
export interface ModelPresetsResult {
 type: "model:presets";
 presets: ModelPreset[];
}

// ===== 纯函数 =====

/**
 * 把供应商显示名转成 Pi provider 名（slug）。
 * 规则：小写、空格转 -、移除非 [a-z0-9-]、collapse 连续 -。
 * 结果为空（如纯中文/符号）则 fallback provider-<6位名字哈希>——必须确定性：
 * 随机值会让每次调用产出不同 slug，选中模型标识（slug/id）下一刻就失配，
 * isModelAvailable 变 false → 发送按钮置灰（回归：腾讯云等纯中文名 provider）。
 * 冲突（slug 已在 existingSlugs 中）则加 -2/-3 后缀。
 */
export function slugifyProviderName(
 name: string,
 existingSlugs: string[],
): string {
 let slug = name
  .toLowerCase()
  .trim()
  .replace(/[^a-z0-9\s-]/g, "") // 移除非英文/数字/空格/连字符（中文等移除）
  .replace(/\s+/g, "-") // 空格转 -
  .replace(/-+/g, "-") // collapse 连续 -
  .replace(/^-|-$/g, ""); // 去首尾 -

 // slug 为空（纯非 ASCII）→ 按名字哈希生成稳定 fallback（djb2 → base36）
 if (!slug) {
  let h = 5381;
  const trimmed = name.trim();
  for (let i = 0; i < trimmed.length; i++) {
   h = ((h << 5) + h + trimmed.charCodeAt(i)) >>> 0;
  }
  slug = `provider-${h.toString(36).slice(0, 6).padStart(6, "0")}`;
 }

 // 冲突检测：若 slug 在 existingSlugs 中，加 -2/-3/...
 if (existingSlugs.includes(slug)) {
  let i = 2;
  while (existingSlugs.includes(`${slug}-${i}`)) i++;
  slug = `${slug}-${i}`;
 }
 return slug;
}

/**
 * 统一的 provider slug 解析：优先用 provider.slug（对齐内置 provider id），
 * 为空时 fallback 到 slugifyProviderName(name)。
 *
 * 所有依赖 slug 的地方（extension 注册、发送闸门、前端下拉、contextWindow 反查、
 * AgentConfig 校验）都应调用此函数，而不是直接调 slugifyProviderName(p.name, ...)，
 * 保证"预设 provider 走内置 id、自定义 provider 走 name 派生"的全链路一致。
 *
 * 冲突检测规则与 slugifyProviderName 相同：slug 已在 existingSlugs 中则加 -2/-3 后缀。
 */
export function resolveProviderSlug(
 provider: ModelProvider,
 existingSlugs: string[],
): string {
 // slug 为空串也视为未设置，fallback 到 name 派生（兼容脏数据）
 const explicit = provider.slug?.trim();
 if (explicit) {
  // 显式 slug 仍需冲突检测：两个预设指向同一内置 provider 时加后缀区分
  if (existingSlugs.includes(explicit)) {
   let i = 2;
   while (existingSlugs.includes(`${explicit}-${i}`)) i++;
   return `${explicit}-${i}`;
  }
  return explicit;
 }
 return slugifyProviderName(provider.name, existingSlugs);
}

/**
 * 把含 | 的输入拆成模型 id 列表（trim + 过滤空串）。
 * "a|b|c" → ["a","b","c"]；"a|" → ["a"]；"  " → []。
 * 用于 TagInput 的分隔逻辑和粘贴批量解析。
 */
export function splitModelIds(input: string): string[] {
 return input
  .split("|")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
}

/**
 * 校验持久化的模型标识（"slug/id"）是否仍存在于当前 providers 中。
 * 派生规则统一走 resolveProviderSlug（优先 provider.slug，否则 name 派生），
 * 与 ModelSelector / kernel slugifyProviders 保持一致。provider 被删除后 prefs 里
 * 残留的过期 model 会返回 false，发送闸门据此拦截，避免"未配置模型也能发出消息"。
 * 类型谓词：返回 true 时把 model 收窄为 string，方便调用方直接透传。
 */
export function isModelAvailable(
 model: string | null | undefined,
 providers: ModelProvider[],
): model is string {
 if (!model) return false;
 const slugs: string[] = [];
 return providers.some((p) => {
  const slug = resolveProviderSlug(p, slugs);
  slugs.push(slug);
  return p.models.some((m) => `${slug}/${m.id}` === model);
 });
}
