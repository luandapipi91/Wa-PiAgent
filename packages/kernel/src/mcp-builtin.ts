// 内置 agent-browser MCP 的定义（唯一来源）。
//
// 条目物化进全局 mcp.json 才能被 pi 看到；除 enabled 外的字段由 ensure 每次启动纠正，
// 因此这里只描述"目标状态"，不做持久化。
import type { McpServerConfig } from "@wa-pi/shared";
import { BUILTIN_MCP_NAME } from "@wa-pi/shared";

// 描述会经 pi 的 codemode 命名空间清单注入每个会话的系统提示词（只取首行、截 250 字），
// 所以把「默认无头」的约束写在描述里，防止模型调用时随手传 headed:true 把 Chrome 拉到前台。
export const BUILTIN_MCP_DESCRIPTION =
  "浏览器自动化（agent-browser）。默认无头后台运行；除非用户明确要求显示浏览器窗口，调用工具时不要传 headed:true，省略 headed 即保持后台无头。";

/** 内置条目目标状态（command 由调用方解析出的平台二进制路径填入） */
export function builtinAgentBrowserEntry(
  command: string,
): McpServerConfig & { description: string } {
  return {
    name: BUILTIN_MCP_NAME,
    type: "stdio",
    command,
    args: ["mcp"],
    exposure: "codemode",
    env: {
      // pi 在启动 MCP 子进程时按自身 process.env 展开；kernel spawn pi 时写入该变量
      AGENT_BROWSER_SESSION: "${WA_PI_BROWSER_SESSION}",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "600000",
    },
    description: BUILTIN_MCP_DESCRIPTION,
  };
}
