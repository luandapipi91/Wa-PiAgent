// store/memory.ts — 记忆与指令文件管理 store
import { create } from "zustand";
import type {
  MemoryEntry,
  InstructionFile,
  MemoryConfig,
  MemoryKind,
  MemoryListResult,
  MemoryChangedEvent,
  InstructionListResult,
  MemoryConfigEvent,
  MemorySearchResult,
  MemoryDocsPayload,
  MemoryTimelineItem,
  MemoryCurationStatusPayload,
} from "@wa-pi/shared";
import { api } from "../api-client";

type ActiveTab = "saved" | "archived" | "timeline" | "instructions";
type ScopeFilter = "all" | "global" | "project";
/** 记忆页顶部作用域选择：global 全局记忆，project 当前选中项目记忆 */
type MemoryScope = "global" | "project";

/** 服务端检索参数：关键词/作用域/层/归档/日期窗 一并下推内核 FTS+BM25 */
export interface MemorySearchParams {
  query: string;
  scope: MemoryScope;
  /** scope=project 时必填（UI 侧 project id，内核解析成项目名）*/
  projectId: string | null;
  kind: MemoryKind | null;
  archivedOnly: boolean;
  /** 起始日期（YYYY-MM-DD，含当天）→ since 毫秒；null 表示不限 */
  dateFrom: string | null;
  /** 截止日期（YYYY-MM-DD，含当天）→ until 毫秒；null 表示不限 */
  dateTo: string | null;
  limit?: number;
}

const PAGE_SIZE = 50;
/** 时间线单页条数（只读原料视图，翻页暂不做滚动加载） */
const TIMELINE_PAGE_SIZE = 50;

// 摘要文档/时间线通道序号器：防慢的旧响应乱序覆盖新数据
let docsFetchSeq = 0;
let timelineFetchSeq = 0;

// 请求序号器：loadPage/loadMore 共用列表通道、search/searchMore 共用检索通道。
// 发起时 ++seq，响应回来时 seq 不匹配即丢弃——防慢的旧响应乱序覆盖新数据
let listFetchSeq = 0;
let searchFetchSeq = 0;

/** 列表分页参数（组件组装下传，store 保存最近一次供 loadMore / 广播重拉复用） */
export interface MemoryPageParams {
  scope: MemoryScope;
  projectId: string | null;
  tab: "active" | "archived";
  kind: MemoryKind | null;
  dateFrom: string | null;
  dateTo: string | null;
}

/** 本地日期（YYYY-MM-DD）→ 毫秒时间戳边界：本地时区，与卡片展示日期所见即所筛 */
export function dateFromToSinceMs(date: string): number {
  return new Date(`${date}T00:00:00`).getTime();
}
export function dateToToUntilMs(date: string): number {
  return new Date(`${date}T23:59:59.999`).getTime();
}

/** 组装 GET /api/memories 分页查询串：limit 恒在下推，可选参数只在有值时出现 */
function buildPageQuery(p: MemoryPageParams, offset: number, limit: number): string {
  const qs = new URLSearchParams();
  qs.set("limit", String(limit));
  qs.set("scope", p.scope);
  qs.set("tab", p.tab);
  if (p.scope === "project" && p.projectId) qs.set("projectId", p.projectId);
  if (p.kind) qs.set("kind", p.kind);
  if (p.dateFrom) qs.set("since", String(dateFromToSinceMs(p.dateFrom)));
  if (p.dateTo) qs.set("until", String(dateToToUntilMs(p.dateTo)));
  if (offset > 0) qs.set("offset", String(offset));
  return qs.toString();
}

/** 组装 GET /api/memories/search 查询串（search 首拉与 searchMore 翻页共用） */
function buildSearchQuery(p: MemorySearchParams, offset: number): string {
  const qs = new URLSearchParams();
  qs.set("q", p.query);
  qs.set("scope", p.scope);
  if (p.scope === "project" && p.projectId) {
    qs.set("projectId", p.projectId);
  }
  if (p.kind) qs.set("kind", p.kind);
  if (p.archivedOnly) qs.set("archivedOnly", "true");
  if (p.dateFrom) qs.set("since", String(dateFromToSinceMs(p.dateFrom)));
  if (p.dateTo) qs.set("until", String(dateToToUntilMs(p.dateTo)));
  qs.set("limit", String(p.limit ?? 50));
  if (offset > 0) qs.set("offset", String(offset));
  return qs.toString();
}

interface MemoryState {
  // 数据
  instructions: InstructionFile[];
  config: MemoryConfig | null;

  // 列表分页状态（替代旧全量 memories/archived 字段）
  /** 当前筛选参数下已加载的条目（第一页 + 已追加的后续页） */
  pageEntries: MemoryEntry[];
  /** 服务端是否还有下一页 */
  pageHasMore: boolean;
  /** active/archived 计数（来自分页响应的 counts） */
  pageCounts: { active: number; archived: number };
  pageLoading: boolean;
  /** loadMore 竞态防重门 */
  loadingMore: boolean;
  /** 日期范围筛选（YYYY-MM-DD，本地时区） */
  dateFrom: string | null;
  dateTo: string | null;
  /** 最近一次 loadPage 的参数（loadMore / 广播重拉复用） */
  lastPageParams: MemoryPageParams | null;

  // UI 状态
  activeTab: ActiveTab;
  scopeFilter: ScopeFilter;
  /** 层级筛选（L1 画像 / L2 知识 / L3 执行）；null 表示不筛 */
  kindFilter: MemoryKind | null;
  /** 记忆作用域：控制列表过滤与手动添加落点 */
  memoryScope: MemoryScope;
  /** 选中查看的项目（记忆作用域 + 指令文件 Tab 共用）。持久化到 store，
   *  关闭设置弹窗后保留，避免重开时与 memoryScope 错位 */
  selectedProjectId: string | null;
  searchQuery: string;
  loading: boolean;

  // 服务端检索状态（searchResults === null 表示未处于检索态）
  searchResults: MemorySearchResult[] | null;
  searchTotalMatched: number;
  searching: boolean;
  searchParams: MemorySearchParams | null;
  /** 服务端是否还有下一页检索结果 */
  searchHasMore: boolean;
  /** searchMore 竞态防重门 */
  searchLoadingMore: boolean;

  // 摘要文档（任务 10）：全局画像/备注 + 当前项目摘要/备注
  docs: MemoryDocsPayload | null;
  docsLoading: boolean;
  // 原料时间线（只读：会话摘要 + 旧 execution）
  timelineItems: MemoryTimelineItem[];
  timelineHasMore: boolean;
  timelineLoading: boolean;
  // 内置整理任务状态（任务面板数据源；本页仅拉取缓存）
  curationStatus: MemoryCurationStatusPayload | null;
  /** 最近一次用户备注保存结果：saved 成功 / error 失败 / null 从未保存
   *  （失败绝不能静默：面板据此渲染错误文案，否则用户误以为已保存） */
  notesSaveState: "saved" | "error" | null;
  /** 删除自动摘要后的「重新生成中」标记：哪个 scope 的摘要被删、正在等整理器重写（面板据此显示进度文案） */
  regenerating: "global" | "project" | null;
  /** 删除并触发整理后，整理器报告该摘要「窗口内无条目、本次未动」→ 停止轮询并提示（有新条目后下次整理再生） */
  regenerateWindowEmpty: "global" | "project" | null;

  // actions
  /** 拉取记忆配置（开关状态）；列表已由 loadPage 分页状态机驱动，不再走本入口 */
  load: () => void;
  loadInstructions: (projectId: string) => void;
  setMemories: (data: MemoryListResult | MemoryChangedEvent) => void;
  setInstructions: (data: InstructionListResult) => void;
  setConfig: (data: MemoryConfigEvent) => void;
  /** 拉取第一页（params 记入 lastPageParams 供 loadMore / 广播重拉复用） */
  loadPage: (params: MemoryPageParams) => void;
  /** 追加下一页（offset=已加载数，去重合并） */
  loadMore: () => void;
  setDateRange: (from: string | null, to: string | null) => void;
  update: (projectId: string, entryId: string, text: string) => void;
  archive: (projectId: string, entryId: string) => void;
  restore: (projectId: string, entryId: string) => void;
  purge: (projectId: string, entryId: string) => void;
  add: (scope: MemoryScope, text: string, projectId?: string) => void;
  setConfigValue: (opts: Partial<MemoryConfig>) => void;
  setTab: (tab: ActiveTab) => void;
  setScopeFilter: (f: ScopeFilter) => void;
  setKindFilter: (k: MemoryKind | null) => void;
  setMemoryScope: (s: MemoryScope) => void;
  setSelectedProjectId: (id: string | null) => void;
  setSearchQuery: (q: string) => void;
  search: (params: MemorySearchParams) => void;
  /** 追加下一页检索结果（offset=已检索数，去重合并） */
  searchMore: () => void;
  clearSearch: () => void;
  /** 拉取摘要文档（projectId=null 只读全局段） */
  fetchDocs: (projectId: string | null) => void;
  /** 保存用户备注（locked 语义，整理器永不改写）；返回是否成功，
   *  并把结果写入 notesSaveState 供面板渲染错误反馈 */
  saveNotes: (
    scope: "global" | "project",
    projectId: string | null,
    content: string,
  ) => Promise<boolean>;
  /** 拉取原料时间线第一页（只读） */
  fetchTimeline: (projectId: string | null) => void;
  /** 删除自动生成的摘要并重新生成：POST docs/reset → 触发一次整理 → 每 10s 回读 docs，
   *  目标摘要重新出现（或超时 5 分钟）即停止；返回是否删除成功 */
  resetSummary: (
    scope: "global" | "project",
    projectId: string | null,
  ) => Promise<boolean>;
  /** 拉取内置整理任务状态 */
  fetchCurationStatus: () => void;
}

/** 重新生成摘要的回读轮询：间隔与上限（整理通常 2–4 分钟；5 分钟仍为空就不再等，用户可去自动化面板看运行记录） */
export const REGENERATE_POLL_MS = 10_000;
export const REGENERATE_MAX_POLLS = 30;
let regenerateTimer: ReturnType<typeof setInterval> | null = null;

export const useMemoryStore = create<MemoryState>((set, get) => ({
  instructions: [],
  config: null,

  pageEntries: [],
  pageHasMore: false,
  pageCounts: { active: 0, archived: 0 },
  pageLoading: false,
  loadingMore: false,
  dateFrom: null,
  dateTo: null,
  lastPageParams: null,

  activeTab: "saved",
  scopeFilter: "all",
  kindFilter: null,
  memoryScope: "global",
  selectedProjectId: null,
  searchQuery: "",
  loading: false,
  searchResults: null,
  searchTotalMatched: 0,
  searching: false,
  searchParams: null,
  searchHasMore: false,
  searchLoadingMore: false,

  docs: null,
  docsLoading: false,
  timelineItems: [],
  timelineHasMore: false,
  timelineLoading: false,
  curationStatus: null,
  notesSaveState: null,
  regenerating: null,
  regenerateWindowEmpty: null,

  // 仅拉记忆配置；列表改由 loadPage 分页状态机驱动（含 kernel 广播降级重拉），
  // 避免存在「调了 load() 等列表」的旧全量死路径
  load: () => {
    api
      .get("/api/memories/config")
      .then((data: any) => {
        if (data) get().setConfig(data);
      })
      .catch((err) => {
        console.error("[memory] 加载记忆配置失败:", err);
      });
  },
  loadInstructions: (projectId) => {
    api
      .get(`/api/instructions?projectId=${projectId}`)
      .then((data: any) => {
        if (data) get().setInstructions(data);
      })
      .catch((err) => {
        console.error("[memory] 加载指令文件失败:", err);
      });
  },
  setMemories: (_data) => {
    // kernel 广播 memory:changed（写操作回推）降级为变更信号：重拉第一页（滚动重置可接受——
    // 写操作后该条 updated_at 变化，重置后「最近修改」正好排最前）；检索态同参数重跑。
    const { lastPageParams, loadPage, searchResults, searchParams, search } = get();
    if (lastPageParams) loadPage({ ...lastPageParams });
    if (searchResults !== null && searchParams) search(searchParams);
  },

  loadPage: (params) => {
    const seq = ++listFetchSeq; // 新一轮第一页使在途的翻页/旧第一页响应作废
    set({ pageLoading: true, loadingMore: false, lastPageParams: params });
    api
      .get(`/api/memories?${buildPageQuery(params, 0, PAGE_SIZE)}`)
      .then((data: any) => {
        if (seq !== listFetchSeq) return; // 过期响应：已有更新的请求接管，丢弃
        if (data?.type === "memory:list:page") {
          set({
            pageEntries: data.entries ?? [],
            pageHasMore: !!data.hasMore,
            pageCounts: data.counts ?? { active: 0, archived: 0 },
            pageLoading: false,
          });
        } else set({ pageLoading: false });
      })
      .catch((err) => {
        if (seq !== listFetchSeq) return;
        console.error("[memory] 分页加载失败:", err);
        set({ pageLoading: false });
      });
  },

  loadMore: () => {
    const { lastPageParams, loadingMore, pageLoading, pageHasMore } = get();
    // pageLoading 在途时不追加：第一页尚未落地，此时 offset 基准不可信
    if (!lastPageParams || loadingMore || pageLoading || !pageHasMore) return;
    const seq = ++listFetchSeq; // 与 loadPage 共用序号：新一轮第一页会使在途翻页响应过期
    set({ loadingMore: true });
    const offset = get().pageEntries.length;
    api
      .get(`/api/memories?${buildPageQuery(lastPageParams, offset, PAGE_SIZE)}`)
      .then((data: any) => {
        if (seq !== listFetchSeq) return; // 过期翻页：新一轮第一页已接管，丢弃
        if (data?.type === "memory:list:page") {
          // 回调内重读最新 state 再合并，不用请求发出时的快照（并发下旧数据会覆盖新数据）
          const { pageEntries } = get();
          const got = data.entries ?? [];
          // 去重合并（广播重拉与 loadMore 竞态时防重复）
          const seen = new Set(pageEntries.map((e) => e.id));
          set({
            pageEntries: [
              ...pageEntries,
              ...got.filter((e: MemoryEntry) => !seen.has(e.id)),
            ],
            pageHasMore: !!data.hasMore,
            loadingMore: false,
          });
        } else set({ loadingMore: false });
      })
      .catch((err) => {
        if (seq !== listFetchSeq) return;
        console.error("[memory] 加载更多失败:", err);
        set({ loadingMore: false });
      });
  },

  setDateRange: (from, to) => set({ dateFrom: from, dateTo: to }),
  setInstructions: (data) => set({ instructions: data.instructions }),
  setConfig: (data) => set({ config: data.config }),
  update: (projectId, entryId, text) => {
    void api.post("/api/memories/update", { projectId, entryId, text });
  },
  archive: (projectId, entryId) => {
    void api.post("/api/memories/archive", { projectId, entryId });
  },
  restore: (projectId, entryId) => {
    void api.post("/api/memories/restore", { projectId, entryId });
  },
  purge: (projectId, entryId) => {
    void api.del(
      `/api/memories/${encodeURIComponent(entryId)}?projectId=${projectId}`,
    );
  },
  add: (scope, text, projectId) => {
    void api.post("/api/memories", { scope, text, projectId });
  },
  setConfigValue: (opts) => {
    void api.put("/api/memories/config", opts);
  },
  setTab: (tab) => set({ activeTab: tab }),
  setScopeFilter: (f) => set({ scopeFilter: f }),
  setKindFilter: (k) => set({ kindFilter: k }),
  setMemoryScope: (s) =>
    set((st) => ({
      memoryScope: s,
      // 全局记忆只允许画像：切到全局时清掉 kind 筛选，否则列表/检索会被残留的
      // knowledge/execution 过滤成空（全局视图也不再展示 kind chip）
      kindFilter: s === "global" ? null : st.kindFilter,
    })),
  setSelectedProjectId: (id) => set({ selectedProjectId: id }),
  setSearchQuery: (q) => set({ searchQuery: q }),
  search: (params) => {
    if (!params.query.trim()) {
      ++searchFetchSeq; // 作废在途检索响应，防其迟到覆盖复位后的状态
      set({
        searchResults: null,
        searchTotalMatched: 0,
        searching: false,
        searchParams: null,
        searchHasMore: false,
        searchLoadingMore: false,
      });
      return;
    }
    // scope=project 但没有项目 id：内核会 400 project.notFound，直接落空结果
    if (params.scope === "project" && !params.projectId) {
      ++searchFetchSeq;
      set({
        searchResults: [],
        searchTotalMatched: 0,
        searching: false,
        searchParams: params,
        searchHasMore: false,
        searchLoadingMore: false,
      });
      return;
    }

    const seq = ++searchFetchSeq;
    // 与 loadPage 对 loadingMore 的复位对称：新检索接管时废弃在途翻页，防止 searchMore 守卫卡死
    set({ searching: true, searchParams: params, searchLoadingMore: false });
    api
      .get(`/api/memories/search?${buildSearchQuery(params, 0)}`)
      .then((data: any) => {
        if (seq !== searchFetchSeq) return; // 过期检索：新检索已接管，丢弃
        if (data?.type === "memory:search") {
          set({
            searchResults: data.results ?? [],
            searchTotalMatched: data.totalMatched ?? 0,
            searchHasMore: !!data.hasMore,
            searching: false,
          });
        }
      })
      .catch((err) => {
        if (seq !== searchFetchSeq) return;
        console.error("[memory] 检索失败:", err);
        set({
          searching: false,
          searchResults: [],
          searchTotalMatched: 0,
          searchHasMore: false,
        });
      });
  },

  searchMore: () => {
    const { searchParams, searchResults, searchLoadingMore, searching, searchHasMore } = get();
    // searching（第一页在途）时不追加：offset 基准尚未确定
    if (!searchParams || !searchResults || searchLoadingMore || searching || !searchHasMore) return;
    const seq = ++searchFetchSeq; // 与 search 共用序号：新检索会使在途翻页响应过期
    set({ searchLoadingMore: true });
    api
      .get(`/api/memories/search?${buildSearchQuery(searchParams, searchResults.length)}`)
      .then((data: any) => {
        if (seq !== searchFetchSeq) return; // 过期翻页：新检索已接管，丢弃
        if (data?.type === "memory:search") {
          // 回调内重读最新 state 再合并（同 loadMore）
          const { searchResults: latest } = get();
          if (!latest) {
            set({ searchLoadingMore: false });
            return;
          }
          const got = data.results ?? [];
          // 去重合并，与 loadMore 同型。
          // 注意：内核候选池已随 want（offset+limit）按需扩大，hasMore 正常翻转；
          // 已到底时多发一次空请求无害，故不特判。
          const seen = new Set(latest.map((r) => r.id));
          set({
            searchResults: [
              ...latest,
              ...got.filter((r: MemorySearchResult) => !seen.has(r.id)),
            ],
            searchHasMore: !!data.hasMore,
            searchLoadingMore: false,
          });
        } else set({ searchLoadingMore: false });
      })
      .catch((err) => {
        if (seq !== searchFetchSeq) return;
        console.error("[memory] 加载更多检索结果失败:", err);
        set({ searchLoadingMore: false });
      });
  },

  clearSearch: () => {
    ++searchFetchSeq; // 作废在途检索响应，防其迟到把复位后的检索态又置回
    set({
      searchResults: null,
      searchTotalMatched: 0,
      searching: false,
      searchParams: null,
      searchHasMore: false,
      searchLoadingMore: false,
    });
  },

  fetchDocs: (projectId) => {
    const seq = ++docsFetchSeq;
    set({ docsLoading: true });
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    api
      .get(`/api/memories/docs${qs}`)
      .then((data: any) => {
        if (seq !== docsFetchSeq) return; // 过期响应：已有更新请求接管，丢弃
        if (data?.type === "memory:docs:get")
          set({ docs: data.docs ?? null, docsLoading: false });
        else set({ docsLoading: false });
      })
      .catch((err) => {
        if (seq !== docsFetchSeq) return;
        console.error("[memory] 加载摘要文档失败:", err);
        set({ docsLoading: false });
      });
  },

  saveNotes: async (scope, projectId, content) => {
    try {
      await api.put("/api/memories/docs/notes", {
        scope,
        ...(scope === "project" && projectId ? { projectId } : {}),
        content,
      });
      set({ notesSaveState: "saved" });
      return true;
    } catch (err) {
      // 失败必须可见：console.error + 状态落 store，面板渲染错误文案（不静默）
      console.error("[memory] 保存用户备注失败:", err);
      set({ notesSaveState: "error" });
      return false;
    }
  },

  resetSummary: async (scope, projectId) => {
    try {
      await api.post("/api/memories/docs/reset", {
        scope,
        ...(scope === "project" && projectId ? { projectId } : {}),
      });
    } catch (err) {
      console.error("[memory] 删除摘要失败:", err);
      return false;
    }
    set({ regenerating: scope, regenerateWindowEmpty: null });
    const target = (d: MemoryDocsPayload | null) =>
      scope === "global" ? d?.global.profile : d?.project?.summary;
    get().fetchDocs(projectId);
    // 立即触发一次整理（后端单飞：已有运行在进行会被跳过，下次定时运行也会补上）
    const scopeAtStart = scope;
    void api
      .post("/api/memories/curation/run")
      .then((res: any) => {
        const windowEmpty = res?.run?.detail?.windowEmpty;
        if (!Array.isArray(windowEmpty)) return;
        // 被删的这份摘要在「窗口内无条目、本次未动」列表里 → 不会再被重写，立即结束等待并提示
        const matched =
          scopeAtStart === "global"
            ? windowEmpty.includes("global:profile")
            : windowEmpty.some(
                (k: unknown) => typeof k === "string" && k.startsWith("project:") && k.endsWith(":summary"),
              );
        if (!matched) return;
        if (regenerateTimer) {
          clearInterval(regenerateTimer);
          regenerateTimer = null;
        }
        if (get().regenerating === scopeAtStart) {
          set({ regenerating: null, regenerateWindowEmpty: scopeAtStart });
        }
      })
      .catch((err) => console.error("[memory] 触发整理失败:", err));
    // 轮询直到摘要重新出现；最多 REGENERATE_MAX_POLLS 次（5 分钟）后放弃提示
    let polls = 0;
    const timer = setInterval(() => {
      polls++;
      const done = target(get().docs)?.trim().length ?? 0;
      if (polls >= REGENERATE_MAX_POLLS || (polls > 1 && done > 0)) {
        clearInterval(timer);
        regenerateTimer = null;
        if (get().regenerating === scopeAtStart) set({ regenerating: null });
        return;
      }
      get().fetchDocs(projectId);
    }, REGENERATE_POLL_MS);
    if (regenerateTimer) clearInterval(regenerateTimer);
    regenerateTimer = timer;
    return true;
  },

  fetchTimeline: (projectId) => {
    const seq = ++timelineFetchSeq;
    set({ timelineLoading: true });
    const qs = new URLSearchParams();
    if (projectId) qs.set("projectId", projectId);
    qs.set("limit", String(TIMELINE_PAGE_SIZE));
    api
      .get(`/api/memories/timeline?${qs.toString()}`)
      .then((data: any) => {
        if (seq !== timelineFetchSeq) return;
        if (data?.type === "memory:timeline:list")
          set({
            timelineItems: data.items ?? [],
            timelineHasMore: !!data.hasMore,
            timelineLoading: false,
          });
        else set({ timelineLoading: false });
      })
      .catch((err) => {
        if (seq !== timelineFetchSeq) return;
        console.error("[memory] 加载时间线失败:", err);
        set({ timelineLoading: false });
      });
  },

  fetchCurationStatus: () => {
    void api
      .get("/api/memories/curation/status")
      .then((data: any) => {
        if (data?.type === "memory:curation:status:get")
          set({ curationStatus: data.status ?? null });
      })
      .catch((err) => {
        console.error("[memory] 加载整理任务状态失败:", err);
      });
  },
}));
