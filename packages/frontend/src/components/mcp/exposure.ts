// MCP 暴露方式（exposure）的单一事实来源：表单下拉、卡片标签都从这里取，
// 保证「四档」不会在两个组件里各写一遍而漂移。
//
// 官方语义（pi 内置 MCP 扩展；pi 1.2.0 起 codemode-deferred 已并入 codemode，不再单列）：
//   direct   —— 工具直接声明给模型，模型可随时调用
//   codemode —— 工具只能在代码脚本里调用（模型需先写脚本）
//   deferred —— 工具按需检索加载
//   hidden   —— 服务器连接并注册工具，但不暴露给模型
import type { McpExposure } from "@wa-pi/shared";

/** 下拉选项顺序（与规格 §4.2 一致：direct 在最前） */
export const MCP_EXPOSURES: readonly McpExposure[] = [
  "direct",
  "codemode",
  "deferred",
  "hidden",
];

/**
 * 新建服务器的默认暴露方式。
 *
 * 用户裁决（2026-12-14）：默认 codemode，取代规格 §4.2 的旧默认 direct ——
 * direct 会让所有 MCP 工具的 schema 全量占上下文；codemode 一台服务器只占一个入口槽位。
 * 存量 direct 配置不迁移、保持原样。
 */
export const DEFAULT_MCP_EXPOSURE: McpExposure = "codemode";

/** i18n 键的驼峰段 */
function camel(exposure: McpExposure): string {
  return exposure
    .split("-")
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

/** 短标签（下拉选项 / 卡片徽标）：mcpForm.exposureDirect… */
export function exposureLabelKey(exposure: McpExposure): string {
  return `mcpForm.exposure${camel(exposure)}`;
}

/** 一句用户能懂的说明（表单里跟随所选档位展示）：mcpForm.exposureDirectDesc… */
export function exposureDescKey(exposure: McpExposure): string {
  return `mcpForm.exposure${camel(exposure)}Desc`;
}
