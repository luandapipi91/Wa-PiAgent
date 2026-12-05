/**
 * 对话控制域路由（阶段二·去 WS 化）
 */
import type { RouteContext, RouteRegistrar } from "./types";
import { readJsonBody } from "./types";

export const registerChatRoutes: RouteRegistrar = (
  r,
  callApi,
  ctx: RouteContext,
) => {
  r.add("POST", "/api/agents/:projectId/:sessionId/prompt", async (req, p) => {
    const b = await readJsonBody(req);
    return callApi(
      {
        type: "agent:prompt",
        projectId: p.projectId,
        sessionId: p.sessionId,
        agentName: b.agentName,
        text: b.text,
        model: b.model,
        thinking: b.thinking,
        // 委派设置透传：body 无类型校验层，未携带时字段为 undefined（不补默认值）
        delegateModel: b.delegateModel,
        delegateThinking: b.delegateThinking,
        attachments: b.attachments,
        // @ 委派批次透传：同上未携带时为 undefined，校验/归一在 ws-server 与 agentManager 层
        delegationId: b.delegationId,
        delegations: b.delegations,
      },
      { responseTypes: ["error"] },
    );
  });

  r.add("POST", "/api/agents/:projectId/:sessionId/abort", async (req, p) => {
    const b = await readJsonBody(req);
    // 停止即级联取消该会话运行中的后台任务（by "stop"）：同步发起不阻塞，
    // 失败只告警——abort 本身不得因级联失败而中断。
    void ctx.backgroundTasks
      ?.cancelSession(p.sessionId, "stop")
      .catch((e) =>
        console.warn(
          `[chat] /abort 级联取消后台任务失败 session=${p.sessionId}:`,
          e,
        ),
      );
    return callApi({
      type: "agent:abort",
      projectId: p.projectId,
      sessionId: p.sessionId,
      agentName: b.agentName,
    });
  });

  // 显式强行停止：前端「停止中…」超过 3 秒后按钮变「强行停止」，由用户点击触发。
  // 与 /abort 同样先级联取消后台任务；内核侧立即杀进程，不等 abort RPC。
  r.add("POST", "/api/agents/:projectId/:sessionId/force-stop", async (req, p) => {
    const b = await readJsonBody(req);
    void ctx.backgroundTasks
      ?.cancelSession(p.sessionId, "stop")
      .catch((e) =>
        console.warn(
          `[chat] /force-stop 级联取消后台任务失败 session=${p.sessionId}:`,
          e,
        ),
      );
    return callApi({
      type: "agent:forceStop",
      projectId: p.projectId,
      sessionId: p.sessionId,
      agentName: b.agentName,
    });
  });

  // ask_user_question 应答 / 取消（直达 AskRegistry，幂等）
  r.add("POST", "/api/sessions/:sessionId/answer", async (req, p) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "agent:answer",
      sessionId: p.sessionId,
      toolCallId: b.toolCallId,
      reply: b.reply,
    });
  });
  r.add("POST", "/api/sessions/:sessionId/cancel-ask", async (req, p) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "agent:cancel-ask",
      sessionId: p.sessionId,
      toolCallId: b.toolCallId,
    });
  });

  // 简化版引导：前端乐观更新后直调 pi steer()
  r.add("POST", "/api/sessions/:sessionId/steer", async (req, p) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "steer:message",
      sessionId: p.sessionId,
      text: b.text,
      attachments: b.attachments,
    });
  });
  // 简化版立即执行：abort + steer
  r.add("POST", "/api/sessions/:sessionId/steer/immediate", async (req, p) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "steer:immediate-message",
      sessionId: p.sessionId,
      text: b.text,
      attachments: b.attachments,
    });
  });
  // 清空排队列表
  r.add("POST", "/api/sessions/:sessionId/clear-queue", async (_req, p) =>
    callApi({ type: "clear-queue", sessionId: p.sessionId }),
  );
};
