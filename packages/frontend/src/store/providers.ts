import { create } from "zustand";
import type {
  ModelProvider,
  ProviderApi,
  ProviderAuthStatus,
  ProviderLoginEvent,
  ProviderLoginPrompt,
  ProviderModel,
  ProviderTestFailure,
} from "@wa-pi/shared";
import { api } from "../api-client";

interface TestInput {
  baseUrl: string;
  apiKey: string;
  api: ProviderApi;
  models: ProviderModel[];
  slug?: string;
}

/** 单个供应商的登录会话视图状态（前端展示用，真源在内核） */
export interface ProviderLoginState {
  pending: boolean;
  loginId?: string;
  prompt?: ProviderLoginPrompt;
  url?: string;
  device?: {
    userCode: string;
    verificationUri: string;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  };
  message?: string;
  error?: string;
  /** 草稿登录成功后的凭证 id（新建表单保存时回传内核，凭证才落 auth.json） */
  draftId?: string;
}

interface ProvidersState {
  providers: ModelProvider[];
  /** provider slug → 鉴权状态（内核实时从 auth.json 计算后下发） */
  authStatuses: Record<string, ProviderAuthStatus>;
  /** provider slug → 登录会话视图状态 */
  loginStates: Record<string, ProviderLoginState>;
  loading: boolean;
  /** 首次 load() 返回合法 providers 数组才为 true（App 首次启动引导据此判定，避免 mount 闪弹/SSE 早到事件误触发） */
  loaded: boolean;
  load: () => void;
  save: (p: ModelProvider, draftId?: string) => Promise<void>;
  remove: (id: string) => void;
  setProviders: (
    ps: ModelProvider[],
    authStatuses?: Record<string, ProviderAuthStatus>,
  ) => void;
  setLoginEvent: (event: ProviderLoginEvent) => void;
  login: (
    slug: string,
    prefer?: "browser" | "device-code",
    options?: { draft?: boolean },
  ) => Promise<void>;
  /** 丢弃草稿登录凭证（新建表单取消/关闭时；幂等） */
  discardDraft: (draftId: string) => Promise<void>;
  /** 切换登录方式：结束当前会话，带 prefer 重新发起（浏览器 ↔ 配对码双向闭环） */
  switchMethod: (
    slug: string,
    prefer: "browser" | "device-code",
    options?: { draft?: boolean },
  ) => Promise<void>;
  answer: (
    slug: string,
    loginId: string,
    promptId: string,
    value: string,
  ) => Promise<void>;
  cancel: (slug: string, loginId: string) => Promise<void>;
  logout: (slug: string) => Promise<void>;
  test: (
    input: TestInput,
  ) => Promise<{ ok: boolean; error?: string; failure?: ProviderTestFailure }>;
}

const encode = encodeURIComponent;

export const useProvidersStore = create<ProvidersState>((set, get) => ({
  providers: [],
  authStatuses: {},
  loginStates: {},
  loading: false,
  loaded: false,
  load: () => {
    api
      .get("/api/providers")
      .then((data: any) => {
        if (data)
          set({
            providers: data.providers ?? [],
            authStatuses: data.authStatuses ?? {},
            loading: false,
            loaded: Array.isArray(data.providers),
          });
      })
      .catch(() => set({ loading: false }));
  },
  save: async (p, draftId) => {
    // 返回 Promise：新建表单保存时要把草稿凭证一并提交，调用方需等保存完成再关表单
    await api.post("/api/providers", {
      provider: p,
      ...(draftId ? { draftId } : {}),
    });
  },
  remove: (id) => {
    void api.del(`/api/providers/${encode(id)}`);
  },
  setProviders: (ps, authStatuses) =>
    set((s) => ({
      providers: ps,
      authStatuses: authStatuses ?? s.authStatuses,
      loading: false,
    })),
  setLoginEvent: (event) => {
    const prev = get().loginStates[event.slug] ?? { pending: true };
    // 旧会话（切换登录方式时被 abort 的那次）的迟到事件不能写到新会话上：
    // 否则新会话刚起来就被旧会话的「登录已取消」染红。
    if (prev.loginId && event.loginId && prev.loginId !== event.loginId) return;
    const next: ProviderLoginState = { ...prev };

    if (event.phase === "ok") {
      next.pending = false;
      next.prompt = undefined;
      next.error = undefined;
      // 成功即清掉授权过程态：device/url 残留会让 done 判定为 false，
      // 弹窗继续显示「等待授权 + 配对码」而不自动关闭（用户反馈的问题）。
      next.device = undefined;
      next.url = undefined;
      next.message = undefined;
      // 草稿登录：保存供应商时把它回传内核，凭证才写 auth.json
      next.draftId = event.draftId;
      set((s) => ({
        loginStates: { ...s.loginStates, [event.slug]: next },
        // 草稿登录的凭证还没落 auth.json：不能把它写进真实鉴权状态，
        // 否则卡片会显示「已登录」而实际不可用（用户明确要求未保存不写 pi 配置）
        authStatuses:
          event.authStatus && !event.draftId
            ? { ...s.authStatuses, [event.slug]: event.authStatus }
            : s.authStatuses,
      }));
      return;
    }
    if (event.phase === "error") {
      next.pending = false;
      next.prompt = undefined;
      next.error = event.message ?? "登录失败";
      set((s) => ({ loginStates: { ...s.loginStates, [event.slug]: next } }));
      return;
    }

    next.pending = true;
    // 会话还活着（有正常相位事件）→ 清掉上一次失败的残留错误
    next.error = undefined;
    if (event.prompt) next.prompt = event.prompt;
    if (event.url) next.url = event.url;
    if (event.device) next.device = event.device;
    if (event.message) next.message = event.message;
    // 已经给出授权链接 / 配对码 = 「选登录方式」那一步答完了：
    // 留着旧选项会让用户再点一次（内核已消费该 prompt，只会得到 400）
    if (event.phase === "device_code" || event.phase === "auth_url") next.prompt = undefined;
    set((s) => ({ loginStates: { ...s.loginStates, [event.slug]: next } }));
  },
  login: async (slug, prefer, options) => {
    set((s) => ({
      loginStates: {
        ...s.loginStates,
        // loginId 显式清空：旧会话的迟到事件靠它过滤，不能被上一次的残留值命中。
        // draftId 也清空：新一次登录不能复用上一次未提交的草稿凭证
        [slug]: { pending: true, error: undefined, loginId: undefined, draftId: undefined },
      },
    }));
    try {
      const res = (await api.post(
        `/api/providers/${encode(slug)}/login`,
        prefer || options?.draft
        ? { ...(prefer ? { prefer } : {}), ...(options?.draft ? { draft: true } : {}) }
        : undefined,
      )) as { loginId?: string };
      set((s) => {
        const cur = s.loginStates[slug];
        // SSE 的终态帧（error / ok）可能先于本次 HTTP 受理响应到达——内核里登录一启动
        // 就失败时必然如此。会话已结束就只补 loginId、保留终态：此时若照常清 error，
        // 会留下 pending=false + error=undefined，恰好命中弹窗的「✓ 已登录」判定，
        // 把登录失败显示成登录成功（打包版 Radius 登录事故）。
        const settled = cur !== undefined && !cur.pending;
        return {
          loginStates: {
            ...s.loginStates,
            [slug]: {
              ...(cur ?? { pending: true }),
              // 会话仍在进行：清掉旧会话迟到的「已取消」，不能让它挂在新会话上
              ...(settled ? {} : { error: undefined }),
              loginId: res?.loginId,
            },
          },
        };
      });
    } catch (e) {
      set((s) => ({
        loginStates: {
          ...s.loginStates,
          [slug]: {
            pending: false,
            error: e instanceof Error ? e.message : String(e),
          },
        },
      }));
    }
  },
  answer: async (slug, loginId, promptId, value) => {
    try {
      await api.post(
        `/api/providers/${encode(slug)}/login/${encode(loginId)}/answer`,
        { promptId, value },
      );
    } catch (e) {
      // 会话已结束 / prompt 已消费：把原因留在弹窗上，而不是静默无反应
      set((s) => {
        const cur = s.loginStates[slug];
        if (!cur) return s;
        return {
          loginStates: {
            ...s.loginStates,
            [slug]: { ...cur, error: e instanceof Error ? e.message : String(e) },
          },
        };
      });
      return;
    }
    // 作答成功即摘掉本地 prompt：旧选项不再可点
    set((s) => {
      const cur = s.loginStates[slug];
      if (!cur?.prompt || cur.prompt.promptId !== promptId) return s;
      return { loginStates: { ...s.loginStates, [slug]: { ...cur, prompt: undefined } } };
    });
  },
  switchMethod: async (slug, prefer, options) => {
    const loginId = get().loginStates[slug]?.loginId;
    if (loginId) {
      // 取消失败（会话已结束/已超时）不影响重新发起
      await api
        .post(`/api/providers/${encode(slug)}/login/${encode(loginId)}/cancel`)
        .catch(() => {});
    }
    await get().login(slug, prefer, options);
  },
  cancel: async (slug, loginId) => {
    await api.post(`/api/providers/${encode(slug)}/login/${encode(loginId)}/cancel`);
  },
  discardDraft: async (draftId) => {
    // 草稿可能已被保存提交/已过期：失败静默（丢弃是幂等的清理动作）
    await api
      .post(`/api/providers/draft/${encode(draftId)}/discard`)
      .catch(() => {});
    // 清掉本地草稿标记：否则再次打开表单会显示「已登录 · 保存后生效」，
    // 但内核里的草稿已经被丢弃了
    set((s) => {
      let changed = false;
      const next = { ...s.loginStates };
      for (const [slug, state] of Object.entries(next)) {
        if (state.draftId === draftId) {
          next[slug] = { ...state, draftId: undefined };
          changed = true;
        }
      }
      return changed ? { loginStates: next } : s;
    });
  },
  logout: async (slug) => {
    const res = (await api.post(`/api/providers/${encode(slug)}/logout`)) as {
      authStatuses?: Record<string, ProviderAuthStatus>;
    };
    // 登出只回包不改广播：把最新状态写回本地，否则卡片会一直显示已登录。
    // 必须整表替换而不是合并——登出会把该 provider 从 auth.json 里删掉，
    // 回包里已经没有这个 key，合并会把「已登录」的旧值留在界面上，
    // 用户既看不到登录按钮、也没法再次授权。
    if (res?.authStatuses) set({ authStatuses: res.authStatuses });
  },
  test: async (input) => {
    const res = (await api.post("/api/providers/test", input)) as {
      ok: boolean;
      error?: string;
      failure?: ProviderTestFailure;
    };
    // failure 透传：前端按 code 查 kernelMsg 字典渲染（优先于 error 兜底串）
    return { ok: res.ok, error: res.error, failure: res.failure };
  },
}));
