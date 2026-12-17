import { test, expect, mock, beforeEach } from "bun:test";
import type { ModelProvider } from "@wa-pi/shared";

const calls: { method: string; path: string; body?: any }[] = [];
/** POST 回包：用例按需替换（logout 需要拿到 authStatuses，login 需要 loginId） */
let postResult: any = {};
mock.module("../src/api-client", () => ({
  api: {
    get: (path: string) => { calls.push({ method: "get", path }); return Promise.resolve({}); },
    post: (path: string, body?: any) => { calls.push({ method: "post", path, body }); return Promise.resolve(postResult); },
    put: () => Promise.resolve({}),
    del: (path: string) => { calls.push({ method: "del", path }); return Promise.resolve({}); },
  },
  ApiError: class extends Error { status: number; constructor(m: string, s: number) { super(m); this.status = s; this.name = "ApiError"; } },
}));

const { useProvidersStore } = await import("../src/store/providers");

function sampleProvider(): ModelProvider {
  return {
    id: "p1", name: "Test", baseUrl: "https://api.test.com/v1", apiKey: "sk-test",
    api: "openai-completions",
    models: [{ id: "m1", contextWindow: 128000, maxTokens: 4096 }],
  };
}

beforeEach(() => {
  useProvidersStore.setState(useProvidersStore.getInitialState(), true);
  calls.length = 0;
  postResult = {};
});

test("load 发 GET /api/providers", () => {
  useProvidersStore.getState().load();
  expect(calls).toEqual([{ method: "get", path: "/api/providers" }]);
});

test("save 发 POST /api/providers", () => {
  const p = sampleProvider();
  useProvidersStore.getState().save(p);
  expect(calls).toEqual([{ method: "post", path: "/api/providers", body: { provider: p } }]);
});

test("remove 发 DELETE /api/providers/:id", () => {
  useProvidersStore.getState().remove("p1");
  expect(calls).toEqual([{ method: "del", path: "/api/providers/p1" }]);
});

test("setProviders 更新本地列表", () => {
  useProvidersStore.getState().setProviders([sampleProvider()]);
  expect(useProvidersStore.getState().providers).toHaveLength(1);
});

// ===== 鉴权状态与登录会话（OAuth）=====

test("login 发 POST /api/providers/:slug/login 并置本地 pending", async () => {
  await useProvidersStore.getState().login("radius");
  expect(calls).toEqual([{ method: "post", path: "/api/providers/radius/login", body: undefined }]);
  expect(useProvidersStore.getState().loginStates.radius?.pending).toBe(true);
});

test("answer / cancel / logout 打到对应端点", async () => {
  await useProvidersStore.getState().answer("radius", "login-1", "p-1", "device-code");
  await useProvidersStore.getState().cancel("radius", "login-1");
  await useProvidersStore.getState().logout("radius");
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/radius/login/login-1/answer", body: { promptId: "p-1", value: "device-code" } },
    { method: "post", path: "/api/providers/radius/login/login-1/cancel", body: undefined },
    { method: "post", path: "/api/providers/radius/logout", body: undefined },
  ]);
});

test("setLoginEvent：device_code 写入 loginStates", () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "device_code",
    device: { userCode: "U5TL-2BEA", verificationUri: "https://radius.earendil.com/pair" },
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.device?.userCode).toBe("U5TL-2BEA");
});

test("setLoginEvent：ok 清 pending/device/url 并写 authStatus（成功后弹窗能自动关闭）", () => {
  useProvidersStore.getState().login("radius");
  // 先进入配对码态（device 有值）
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "device_code",
    device: { userCode: "U5TL-2BEA", verificationUri: "https://radius.earendil.com/pair" },
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.device).toBeTruthy();

  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "ok",
    authStatus: { provider: "radius", kind: "oauth", configured: true },
  } as any);
  const s = useProvidersStore.getState();
  expect(s.loginStates.radius?.pending).toBeFalsy();
  // 关键：残留的 device 会让 done=false，弹窗不自动关闭
  expect(s.loginStates.radius?.device).toBeUndefined();
  expect(s.loginStates.radius?.url).toBeUndefined();
  expect(s.authStatuses.radius?.kind).toBe("oauth");
});

test("setLoginEvent：error 写错误文案", () => {
  useProvidersStore.getState().login("radius");
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "error", message: "登录已取消",
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.error).toBe("登录已取消");
});

test("setProviders 合并 authStatuses", () => {
  useProvidersStore.getState().setProviders([], { radius: { provider: "radius", kind: "oauth", configured: true } });
  expect(useProvidersStore.getState().authStatuses.radius?.configured).toBe(true);
});

// ===== 登出 / 切换登录方式 / 过期 prompt =====

test("logout：用内核回包整表替换 authStatuses（被删掉的 provider 不能残留在界面上）", async () => {
  useProvidersStore.setState({
    authStatuses: {
      radius: { provider: "radius", kind: "oauth", configured: true },
      deepseek: { provider: "deepseek", kind: "api-key", configured: true },
    },
  });
  // 内核删掉 radius 的凭证后返回全表：radius 已不在其中
  postResult = {
    authStatuses: { deepseek: { provider: "deepseek", kind: "api-key", configured: true } },
  };
  await useProvidersStore.getState().logout("radius");
  const s = useProvidersStore.getState();
  expect(s.authStatuses.radius).toBeUndefined();
  expect(s.authStatuses.deepseek?.configured).toBe(true);
});

test("answer：成功后立刻摘掉已作答的 prompt（旧选项不能再被点成 400）", async () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "prompt",
    prompt: {
      promptId: "p-1", kind: "select", message: "Sign in to Radius:",
      options: [{ id: "browser", label: "b" }, { id: "device-code", label: "d" }],
    },
  } as any);
  await useProvidersStore.getState().answer("radius", "l1", "p-1", "browser");
  expect(useProvidersStore.getState().loginStates.radius?.prompt).toBeUndefined();
});

test("setLoginEvent：拿到授权链接后清掉已作答的选择题", () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "prompt",
    prompt: { promptId: "p-1", kind: "select", message: "Sign in to Radius:" },
  } as any);
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "auth_url",
    url: "https://radius.earendil.com/oauth/authorize?x=1",
  } as any);
  const state = useProvidersStore.getState().loginStates.radius;
  expect(state?.prompt).toBeUndefined();
  expect(state?.url).toContain("oauth/authorize");
});

test("switchMethod：先取消旧会话，再带 prefer 重新发起", async () => {
  useProvidersStore.setState({ loginStates: { radius: { pending: true, loginId: "old" } } });
  postResult = { loginId: "new" };
  await useProvidersStore.getState().switchMethod("radius", "device-code");
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/radius/login/old/cancel", body: undefined },
    { method: "post", path: "/api/providers/radius/login", body: { prefer: "device-code" } },
  ]);
});

test("setLoginEvent：旧 loginId 的迟到事件不污染新会话", () => {
  useProvidersStore.setState({ loginStates: { radius: { pending: true, loginId: "new" } } });
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "old", phase: "error", message: "登录已取消",
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.error).toBeUndefined();
});

// ===== 新建供应商草稿登录（未保存不写 auth.json）=====

test("login 带 draft：POST body { draft: true }", async () => {
  await useProvidersStore.getState().login("radius", undefined, { draft: true });
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/radius/login", body: { draft: true } },
  ]);
});

test("save 带 draftId：POST body 携带 draftId", async () => {
  const p = sampleProvider();
  await useProvidersStore.getState().save(p, "draft-1");
  expect(calls).toEqual([
    { method: "post", path: "/api/providers", body: { provider: p, draftId: "draft-1" } },
  ]);
});

test("save 不带 draftId：body 不带该字段", async () => {
  const p = sampleProvider();
  await useProvidersStore.getState().save(p);
  expect(calls).toEqual([
    { method: "post", path: "/api/providers", body: { provider: p } },
  ]);
});

test("discardDraft 发 POST /api/providers/draft/:id/discard", async () => {
  await useProvidersStore.getState().discardDraft("draft-1");
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/draft/draft-1/discard", body: undefined },
  ]);
});

test("setLoginEvent ok 带 draftId：写入 loginStates；再次 login 清空", async () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login",
    slug: "radius",
    loginId: "l1",
    phase: "ok",
    draftId: "l1",
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.draftId).toBe("l1");

  await useProvidersStore.getState().login("radius");
  expect(useProvidersStore.getState().loginStates.radius?.draftId).toBeUndefined();
});

test("草稿登录的 ok 不更新 authStatuses（凭证还没落 auth.json，卡片不能装作已登录）", () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login",
    slug: "radius",
    loginId: "l1",
    phase: "ok",
    draftId: "l1",
    authStatus: { provider: "radius", kind: "oauth", configured: true },
  } as any);
  expect(useProvidersStore.getState().authStatuses.radius).toBeUndefined();
  // 非草稿（卡片登录）仍写入
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login",
    slug: "radius",
    loginId: "l2",
    phase: "ok",
    authStatus: { provider: "radius", kind: "oauth", configured: true },
  } as any);
  expect(useProvidersStore.getState().authStatuses.radius?.configured).toBe(true);
});

test("丢弃草稿后清掉 loginStates 里的 draftId（再次打开表单不显示假已登录）", async () => {
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login",
    slug: "radius",
    loginId: "l1",
    phase: "ok",
    draftId: "l1",
  } as any);
  expect(useProvidersStore.getState().loginStates.radius?.draftId).toBe("l1");

  await useProvidersStore.getState().discardDraft("l1");
  expect(useProvidersStore.getState().loginStates.radius?.draftId).toBeUndefined();
});

test("switchMethod 带 draft：重新发起的登录仍走草稿（不写 auth.json）", async () => {
  useProvidersStore.setState({
    loginStates: { radius: { pending: true, loginId: "old" } },
  } as any);
  await useProvidersStore.getState().switchMethod("radius", "browser", { draft: true });
  expect(calls).toEqual([
    { method: "post", path: "/api/providers/radius/login/old/cancel", body: undefined },
    { method: "post", path: "/api/providers/radius/login", body: { prefer: "browser", draft: true } },
  ]);
});

// ===== 受理响应与 SSE 相位帧的到达顺序 =====

test("SSE 的 error 先于 HTTP 受理响应到达：错误不能被抹成「已登录」", async () => {
  // 受理响应挂起：模拟 SSE 帧比 HTTP 回包先到（内核里登录一启动就失败时必然如此）
  let release!: (v: any) => void;
  postResult = new Promise<any>((r) => {
    release = r;
  });
  const pending = useProvidersStore.getState().login("radius");
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l1", phase: "error",
    message: "Cannot find module 'radius.ts'",
  } as any);
  release({ loginId: "l1" });
  await pending;
  const s = useProvidersStore.getState().loginStates.radius;
  // 弹窗的 done 判定 = !pending && !error && !prompt && !device：
  // error 被清掉就恰好显示「✓ 已登录」，把登录失败伪装成成功
  expect(s?.error).toBe("Cannot find module 'radius.ts'");
  expect(s?.pending).toBe(false);
  // loginId 仍要写回：用户点取消时才能取消内核里的会话
  expect(s?.loginId).toBe("l1");
});

test("受理响应到达时会话仍在进行：写回 loginId，不破坏已到达的相位", async () => {
  let release!: (v: any) => void;
  postResult = new Promise<any>((r) => {
    release = r;
  });
  const pending = useProvidersStore.getState().login("radius");
  useProvidersStore.getState().setLoginEvent({
    type: "provider:login", slug: "radius", loginId: "l2", phase: "prompt",
    prompt: { promptId: "p1", kind: "select", message: "Sign in to Radius:" },
  } as any);
  release({ loginId: "l2" });
  await pending;
  const s = useProvidersStore.getState().loginStates.radius;
  expect(s?.loginId).toBe("l2");
  expect(s?.pending).toBe(true);
  expect(s?.prompt?.promptId).toBe("p1");
});
