/**
 * 扩展域路由（阶段二·去 WS 化）
 *
 * install/upgrade/uninstall/toggle 的结果事件（extension:changed / extension:install:done /
 * extension:error）均由 ws-server handler 显式 broadcast 到 SSE 总线，前端 fire-and-forget
 * 丢弃 HTTP 响应体，仅靠 SSE 事件翻转状态。故此处不再需要 responseTypes / 错误状态码映射。
 */
import type { RouteRegistrar, RouteContext } from "./types";
import { readJsonBody, paramErrorResponse } from "./types";
import {
  PI_SPEED_PKG_NAME,
  isPiSpeedInstalled,
  markPiSpeedUninstalled,
  reinstallPiSpeedPackage,
} from "../pi-speed-deploy";
import {
  CUA_PKG_NAME,
  isCuaInstalled,
  markCuaUninstalled,
  reinstallCuaPackage,
} from "../cua-deploy";

export const registerExtensionRoutes: RouteRegistrar = (
  r,
  callApi,
  ctx: RouteContext,
) => {
  r.add("GET", "/api/extensions", async () =>
    callApi({ type: "extension:list" }),
  );

  r.add("POST", "/api/extensions/toggle", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "extension:toggle",
      name: b.name,
      enabled: b.enabled,
    });
  });

  r.add("POST", "/api/extensions/install", async (req) => {
    const b = await readJsonBody(req);
    return callApi({ type: "extension:install", name: b.name });
  });

  r.add("POST", "/api/extensions/uninstall", async (req) => {
    const b = await readJsonBody(req);
    // 内置扩展被用户主动卸载：先写卸载标记，后续启动不再自动加回（目录保留供重装）
    if (b.name === PI_SPEED_PKG_NAME) {
      await markPiSpeedUninstalled();
    }
    if (b.name === CUA_PKG_NAME) {
      await markCuaUninstalled();
    }
    return callApi({ type: "extension:uninstall", name: b.name });
  });

  r.add("POST", "/api/extensions/upgrade", async (req) => {
    const b = await readJsonBody(req);
    return callApi({ type: "extension:upgrade", name: b.name });
  });

  r.add("POST", "/api/extensions/repair", async () =>
    callApi({ type: "extension:repair" }),
  );

  // 官方「生成速度」扩展：查询安装状态 / 用户主动重装（卸载后从扩展列表一键装回）。
  // 直接在路由里调用部署模块（不走 RPC 方法表），重装只写回 settings.packages，无需联网。
  r.add("GET", "/api/extensions/pispeed", async () =>
    Response.json({ installed: await isPiSpeedInstalled() }),
  );

  r.add("POST", "/api/extensions/pispeed/reinstall", async () => {
    const result = await reinstallPiSpeedPackage();
    return Response.json({
      ok: !result.error,
      error: result.error,
      installed: await isPiSpeedInstalled(),
    });
  });

  // 内置「自动化控制」扩展：同上，查询安装状态 / 卸载后一键装回
  r.add("GET", "/api/extensions/cua", async () =>
    Response.json({ installed: await isCuaInstalled() }),
  );

  r.add("POST", "/api/extensions/cua/reinstall", async () => {
    const result = await reinstallCuaPackage();
    return Response.json({
      ok: !result.error,
      error: result.error,
      installed: await isCuaInstalled(),
    });
  });

  r.add("GET", "/api/extensions/commands", async () =>
    callApi({ type: "extension:commands:list" }),
  );

  r.add("POST", "/api/extensions/commands/toggle", async (req) => {
    const b = await readJsonBody(req);
    if (!b?.packageName || !b?.command || typeof b.enabled !== "boolean") {
      return paramErrorResponse(
        "参数缺失或类型错误",
        "packageName/command/enabled",
      );
    }
    return callApi({ type: "extension:commands:toggle", ...b });
  });

  r.add("POST", "/api/extensions/dialog/respond", async (req) => {
    const b = await readJsonBody(req);
    if (!b?.requestId) {
      return paramErrorResponse("参数缺失", "requestId");
    }
    return callApi({ type: "extension:dialog:respond", ...b });
  });

  // 扩展 TUI 面板输入（按键/粘贴/鼠标/尺寸/取消）：kernel 入队后由扩展的输入订阅流取走。
  // 线上体的输入类型字段名是 `type`（规格 §5.3），与事件判别字段同名，
  // 故显式映射到 inputType，不能整个 spread（会覆盖 type 导致事件分派不到）。
  r.add("POST", "/api/extensions/tui-input", async (req) => {
    const b = await readJsonBody(req);
    if (!b?.sessionId || !b?.panelId || !b?.type) {
      return paramErrorResponse("参数缺失", "sessionId/panelId/type");
    }
    return callApi({
      type: "extension:tui:input",
      sessionId: b.sessionId,
      panelId: b.panelId,
      inputType: b.type,
      data: b.data,
      cols: b.cols,
      rows: b.rows,
    });
  });

  // 扩展 TUI 面板快照（补发，规格 §5.4）：会话切换/前端重连时前端主动拉取。
  // 无面板/无该会话状态返回空 panels（不是 404：“没有面板”是合法态）。
  r.add("GET", "/api/extensions/tui-snapshot", async (req) => {
    // new URL() 对非法 URL 会抛 TypeError（路由层兜成 500），而 URL 解析不了等价于
    // 没给参数，所以按「参数缺失」返回 400。本仓没有既有的 query helper（其余 GET 路由
    // 也是直接 new URL(req.url).searchParams），故就地兜住这一处。
    let sessionId: string | null = null;
    try {
      sessionId = new URL(req.url).searchParams.get("sessionId");
    } catch {
      // 解析失败：sessionId 保持 null，落进下面的参数缺失分支
    }
    if (!sessionId) {
      return paramErrorResponse("参数缺失", "sessionId");
    }
    return callApi({ type: "extension:tui:snapshot", sessionId });
  });
};
