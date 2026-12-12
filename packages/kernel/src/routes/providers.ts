/**
 * Provider / 模型域路由（阶段二·去 WS 化）
 */
import type { RouteContext, RouteRegistrar } from "./types";
import { readJsonBody, paramErrorResponse } from "./types";

export const registerProviderRoutes: RouteRegistrar = (
  r,
  callApi,
  ctx: RouteContext,
) => {
  r.add("GET", "/api/providers", async () =>
    callApi({ type: "provider:list" }),
  );
  r.add("POST", "/api/providers", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "provider:save",
      provider: b.provider,
      ...(typeof b.draftId === "string" && b.draftId ? { draftId: b.draftId } : {}),
    });
  });
  r.add("DELETE", "/api/providers/:name", async (_req, p) =>
    callApi({ type: "provider:delete", id: p.name }),
  );
  r.add("POST", "/api/providers/test", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "provider:test",
      baseUrl: b.baseUrl,
      apiKey: b.apiKey,
      api: b.api,
      models: b.models,
      slug: b.slug,
    });
  });
  r.add("GET", "/api/models/presets", async () =>
    callApi({ type: "model:presets" }),
  );

  // 登录是长任务（等用户在浏览器/配对页操作），HTTP 只负责受理与回传输入：
  // 受理后立即回 loginId，进度与结果走 SSE provider:login 事件。
  r.add("POST", "/api/providers/:name/login", async (req, p) => {
    const b = await readJsonBody(req);
    return callApi(
      {
        type: "provider:login-start",
        slug: p.name,
        ...(b.prefer === "browser" || b.prefer === "device-code"
          ? { prefer: b.prefer }
          : {}),
        ...(b.draft === true ? { draft: true } : {}),
      },
      { responseTypes: ["provider:login-start"] },
    );
  });
  r.add("POST", "/api/providers/:name/login/:loginId/answer", async (req, p) => {
    const b = await readJsonBody(req);
    if (typeof b.promptId !== "string" || !b.promptId) {
      return paramErrorResponse("缺少 promptId", "promptId");
    }
    return callApi({
      type: "provider:login-answer",
      slug: p.name,
      loginId: p.loginId,
      promptId: b.promptId,
      value: typeof b.value === "string" ? b.value : "",
    });
  });
  r.add("POST", "/api/providers/:name/login/:loginId/cancel", async (_req, p) =>
    callApi({
      type: "provider:cancel-login",
      slug: p.name,
      loginId: p.loginId,
    }),
  );
  r.add("POST", "/api/providers/:name/logout", async (_req, p) =>
    callApi({ type: "provider:logout", slug: p.name }),
  );

  // 新建供应商取消/关闭表单：丢弃草稿登录暂存在内核内存的凭证
  r.add("POST", "/api/providers/draft/:draftId/discard", async (_req, p) =>
    callApi({ type: "provider:discard-draft", draftId: p.draftId }),
  );
};
