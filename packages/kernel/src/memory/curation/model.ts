// 整理管线的模型调用接口与整理模型解析（规格 4.4.6）。
//
// 本模块只定义接口与 curationModel=null 时的后端解析顺序；真实 provider 适配器
// 在后续任务实现（单测用 fake runner 实现 CurationModelRunner）。
//
// 解析顺序（规格逐字）：① 任务配置 curationModel 非空 → 原样使用；
// ② 最近一次本地交互会话实际使用的模型（调用方从会话记录读出传入）；
// ③ 退回调度器兜底：第一个 provider 的第一个模型（slug 缺失用显示名）；
// 无任何可用 provider/模型时抛 "no-provider"，本次运行失败且不写数据。
import type { ModelProvider } from "@wa-pi/shared";

/** 一次整理模型调用的请求（低温、token 上限与超时由 provider 适配器落实） */
export interface CurationModelRequest {
  model: string;
  system: string;
  user: string;
  maxOutputTokens: number;
}

/** 一次整理模型调用的结果与用量 */
export interface CurationModelResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
}

/** 整理模型调用已产生 token 消耗但结果失败（空输出/错误/超时等需带用量上报） */
export class CurationModelCallError extends Error {
  tokensIn: number;
  tokensOut: number;
  constructor(message: string, tokensIn = 0, tokensOut = 0) {
    super(message);
    this.name = "CurationModelCallError";
    this.tokensIn = tokensIn;
    this.tokensOut = tokensOut;
  }
}

/** 整理模型运行器：提取与合并共用同一接口（T8 提供真实 provider 适配器） */
export interface CurationModelRunner {
  run(req: CurationModelRequest): Promise<CurationModelResult>;
}

/**
 * 解析本次整理运行使用的模型标识（provider/model）。
 * 优先级：configured > lastInteractiveModel > 第一个 provider 的首个模型。
 */
export function resolveCurationModel(input: {
  configured: string | null;
  providers: ModelProvider[];
  lastInteractiveModel: string | null;
}): string {
  if (input.configured !== null && input.configured !== "") return input.configured;
  if (input.lastInteractiveModel !== null && input.lastInteractiveModel !== "") return input.lastInteractiveModel;
  const p = input.providers[0];
  if (!p || !Array.isArray(p.models) || p.models.length === 0) throw new Error("no-provider");
  return `${p.slug ?? p.name}/${p.models[0].id}`;
}
