/**
 * REST 路由注册器共享类型（阶段二·去 WS 化）
 *
 * 每个域一个文件（routes/<domain>.ts），导出 register 函数把该域的
 * REST 端点映射到原 WSClientEvent，经 callApi 适配器复用 handle() 业务逻辑。
 */
import type { WSClientEvent } from "@wa-pi/shared";
import type { HttpRouter } from "../http-router";
import type { ProjectStore } from "../project-store";
import type { BackgroundTaskManager } from "../background-tasks";

/** HTTP 400 参数校验错误的统一出口：error 保留旧文案兑底，failure 供新前端按 code 渲染 */
export function paramErrorResponse(error: string, name: string): Response {
 return Response.json(
  {
   error,
   failure: { code: "common.missingParam", params: { name } },
  },
  { status: 400 },
 );
}

/** REST 适配器：见 WSServer.callApi 的语义注释 */
export type CallApiFn = (
 event: WSClientEvent,
 opts?: { responseTypes?: string[] },
) => Promise<Response>;

export interface RouteContext {
 projectStore: ProjectStore;
 /** 可选：设置保存后重建活跃 pi 进程（如系统代理变更需重建进程继承新环境变量） */
 markAllDirty?: () => void;
 /** 可选：settings-store 默认 settings.json 路径（测试注入 tmpdir 用，缺省用真实文件） */
 settingsFile?: string;
 /** 可选：全局 mcp.json 路径（codemode 档位联动 autoEnableCodemode；测试注入 tmpdir 用） */
 mcpFile?: string;
 /** 可选：后台任务管理器（background 路由数据源与 /abort 级联；未注入则两者降级跳过） */
 backgroundTasks?: BackgroundTaskManager;
}

export type RouteRegistrar = (
 router: HttpRouter,
 callApi: CallApiFn,
 ctx: RouteContext,
) => void;

/** 解析 JSON body；非法/空 body 返回 {}（保持与 WS 时代宽松语义一致） */
export async function readJsonBody(req: Request): Promise<any> {
 try {
  return await req.json();
 } catch {
  return {};
 }
}
