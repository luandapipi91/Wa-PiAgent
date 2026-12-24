/**
 * 记忆 / 指令域路由（阶段二·去 WS 化）
 */
import type { MemoryKind, MemoryScope } from "@wa-pi/shared";
import type { RouteRegistrar, RouteContext } from "./types";
import { readJsonBody } from "./types";

/** since/until：毫秒时间戳；非法/非正数 → undefined */
function toMsParam(raw: string | null): number | undefined {
  const n = Number(raw ?? "");
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
/** offset：正整数；非法 → undefined（缺省 0 由 store 层兜底） */
function toOffsetParam(raw: string | null): number | undefined {
  const n = Number(raw ?? "");
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export const registerMemoryRoutes: RouteRegistrar = (
  r,
  callApi,
  ctx: RouteContext,
) => {
  // 列表：GET 无 body，projectId 走 query。带正整数 limit 即分页模式（memory:list:page）
  r.add("GET", "/api/memories", async (req) => {
    const q = new URL(req.url).searchParams;
    const limit = Number(q.get("limit") ?? "");
    if (Number.isInteger(limit) && limit > 0) {
      return callApi({
        type: "memory:list:page",
        scope: (q.get("scope") || "global") as MemoryScope,
        projectId: q.get("projectId") ?? undefined,
        tab: q.get("tab") === "archived" ? "archived" : "active",
        // MemoryListPageEvent.kind 不容空串：未传直接归一 undefined（分发层再兜底）
        kind: (q.get("kind") || undefined) as MemoryKind | undefined,
        since: toMsParam(q.get("since")),
        until: toMsParam(q.get("until")),
        offset: toOffsetParam(q.get("offset")),
        limit,
      });
    }
    return callApi({
      type: "memory:list",
      projectId: q.get("projectId") ?? "",
    });
  });
  r.add("POST", "/api/memories", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:add",
      scope: b.scope,
      projectId: b.projectId,
      text: b.text,
    });
  });
  r.add("POST", "/api/memories/update", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:update",
      projectId: b.projectId,
      entryId: b.entryId,
      text: b.text,
    });
  });
  r.add("POST", "/api/memories/archive", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:archive",
      projectId: b.projectId,
      entryId: b.entryId,
    });
  });
  r.add("POST", "/api/memories/restore", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:restore",
      projectId: b.projectId,
      entryId: b.entryId,
    });
  });
  // —— 内置记忆整理任务（任务 9）：只读提示词 GET 暴露，无任何修改提示词的接口；
  // 内置任务不可删除：DELETE 必须先于 /:id 注册（HttpRouter 按注册顺序匹配），
  // 否则 "curation" 会被当成 entryId 落进 memory:purge —— 路由层直接 405 拒绝。 ——
  const builtinUndeletable = () =>
    Response.json(
      {
        error: "内置任务不可删除",
        code: "memory.curation.builtinUndeletable",
      },
      { status: 405 },
    );
  r.add("DELETE", "/api/memories/curation", () => builtinUndeletable());
  r.add("DELETE", "/api/memories/curation/:child", () => builtinUndeletable());

  // 摘要文档读取面：全局画像/备注 + 项目摘要/备注（自动正文，用户备注可写）
  r.add("GET", "/api/memories/docs", async (req) => {
    const q = new URL(req.url).searchParams;
    return callApi({
      type: "memory:docs:get",
      projectId: q.get("projectId") || undefined,
    });
  });
  // 用户备注写入（locked 语义，整理器永不改写）；scope=project 时 projectId 必填
  r.add("PUT", "/api/memories/docs/notes", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:notes:set",
      scope: b.scope,
      projectId: b.projectId,
      content: b.content,
    });
  });
  // 删除自动生成的摘要（画像 / 项目摘要；用户备注不可删；只删除，不触发重新生成）
  r.add("POST", "/api/memories/docs/reset", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:docs:reset",
      scope: b.scope,
      projectId: b.projectId,
    });
  });
  // 原料时间线（memory_sessions 摘要 + 旧 execution 行，只读）
  r.add("GET", "/api/memories/timeline", async (req) => {
    const q = new URL(req.url).searchParams;
    return callApi({
      type: "memory:timeline:list",
      projectId: q.get("projectId") || undefined,
      limit: toOffsetParam(q.get("limit")),
      offset: toOffsetParam(q.get("offset")),
    });
  });
  // 任务状态（含只读提示词文本）
  r.add("GET", "/api/memories/curation/status", async () =>
    callApi({ type: "memory:curation:status:get" }),
  );
  // 暂停/恢复（body.paused 白名单透传）
  r.add("POST", "/api/memories/curation/pause", async (req) => {
    const b = await readJsonBody(req);
    return callApi({ type: "memory:curation:pause", paused: b.paused === true });
  });
  // 任务级模型（必选：非空字符串；null/空串透传后由服务层拒绝 400 memory.curation.modelRequired）
  r.add("PUT", "/api/memories/curation/model", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:curation:model:set",
      model: typeof b.model === "string" && b.model.length > 0 ? b.model : null,
    });
  });
  // 立即运行一次（manual 触发，暂停时也可跑）；可选 body {group:"all"|"global"|"project", projectId?} 指定生成哪些摘要组
  r.add("POST", "/api/memories/curation/run", async (req) => {
    const b = await readJsonBody(req);
    const group =
      b.group === "global" || b.group === "project" || b.group === "all" ? b.group : undefined;
    return callApi({
      type: "memory:curation:run",
      ...(group !== undefined ? { group } : {}),
      ...(group === "project" && typeof b.projectId === "string" && b.projectId
        ? { projectId: b.projectId }
        : {}),
    });
  });
  // 最近运行记录
  r.add("GET", "/api/memories/curation/runs", async (req) => {
    const limit = Number(new URL(req.url).searchParams.get("limit") ?? "");
    return callApi({
      type: "memory:curation:runs:list",
      limit: Number.isInteger(limit) && limit > 0 ? limit : 20,
    });
  });
  // 修订列表（分页：offset 正整数透传、limit 缺省 20，响应带 total）
  r.add("GET", "/api/memories/curation/revisions", async (req) => {
    const q = new URL(req.url).searchParams;
    const limit = Number(q.get("limit") ?? "");
    return callApi({
      type: "memory:curation:revisions:list",
      offset: toOffsetParam(q.get("offset")),
      limit: Number.isInteger(limit) && limit > 0 ? limit : 20,
    });
  });
  // 单条修订的前后对比（快照正文；不存在 → 400）
  r.add("GET", "/api/memories/curation/revisions/:id", async (_req, p) =>
    callApi({ type: "memory:curation:revision:get", revisionId: p.id }),
  );
  // 回滚到修订（回滚本身也记一版）；不存在/损坏 → 400（callApi error 映射）
  r.add("POST", "/api/memories/curation/revisions/:id/rollback", async (_req, p) =>
    callApi({ type: "memory:curation:revision:rollback", revisionId: p.id }),
  );
  // 彻底删除：entryId 含 "/"，客户端需整体 encodeURIComponent 后放入路径；projectId 走 query
  r.add("DELETE", "/api/memories/:id", async (req, p) => {
    const q = new URL(req.url).searchParams;
    return callApi({
      type: "memory:purge",
      projectId: q.get("projectId") ?? "",
      entryId: p.id,
    });
  });
  r.add("GET", "/api/instructions", async (req) => {
    const q = new URL(req.url).searchParams;
    return callApi({
      type: "instruction:list",
      projectId: q.get("projectId") ?? "",
    });
  });
  // 全文检索：BM25 + 时间衰减综合排序（spec §5）
  r.add("GET", "/api/memories/search", async (req) => {
    const q = new URL(req.url).searchParams;
    // 缺参回空串（分发处把空串归一为 undefined）；limit 非法/非正数回落到默认 10，
    // 否则 Number("abc") 会把 NaN 传下去，slice(0, NaN) 静默返回空结果
    const limit = Number(q.get("limit") ?? "");
    return callApi({
      type: "memory:search",
      query: q.get("q") ?? "",
      // query 参数是未校验字面量：非法取值原样下传，由 DAO 按该值过滤（零命中）
      scope: (q.get("scope") ?? "") as MemoryScope | "",
      kind: (q.get("kind") ?? "") as MemoryKind | "",
      projectId: q.get("projectId") ?? "",
      limit: Number.isInteger(limit) && limit > 0 ? limit : 10,
      includeArchived: q.get("includeArchived") === "true",
      archivedOnly: q.get("archivedOnly") === "true",
      since: toMsParam(q.get("since")),
      until: toMsParam(q.get("until")),
      offset: toOffsetParam(q.get("offset")),
    });
  });
  r.add("GET", "/api/memories/config", async () =>
    callApi({ type: "memory:config:get" }),
  );
  r.add("PUT", "/api/memories/config", async (req) => {
    const b = await readJsonBody(req);
    return callApi({
      type: "memory:config:set",
      reviewEnabled: b.reviewEnabled,
      memoryPolicyStyle: b.memoryPolicyStyle,
      policyEnabled: b.policyEnabled,
      semanticEnabled: b.semanticEnabled,
      summaryWindowDays: b.summaryWindowDays,
    });
  });
};
