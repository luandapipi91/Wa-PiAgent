// memory-store.ts — 记忆与指令文件管理服务（UI 侧）
//
// 设计要点：
// - 记忆读写全部委托 memory/*（SQLite DAO）：单库 <waPiDir>/memories.db 统管 global + project。
//   旧的 markdown（amaster § 分隔文件）与归档 sidecar JSON 已由一次性迁移导入 DB，
//   本服务不再触碰这两类文件。
// - entry id 即 DAO 的 uuid（不透明字符串）；update/archive/restore/purge 直接按 id 走 DAO。
// - projectId 是 UI 侧项目 id，查库前经 ProjectStore → cwd → 项目登记 id（resolveProjectKey）解析；
//   DB 的 memories.project_id 列存的是登记 id（memory_projects.id）。
// - 指令文件仅扫描 AGENTS.md / CLAUDE.md（全局 + 项目 cwd）；记忆配置开关读写
//   hermes-memory-config.json。两者与记忆存储无关，逻辑原样保留。

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { SYSTEM_PROJECT_CWD } from "@wa-pi/shared";
import type {
  MemoryEntry,
  ArchivedMemory,
  InstructionFile,
  MemoryConfig,
  MemoryKind,
  MemoryScope,
  MemorySearchResult,
} from "@wa-pi/shared";
import { KernelError } from "./kernel-error";
import type { ProjectStore } from "./project-store";
import { openMemoryDb } from "./memory/db";
import { MemoryDao, type ListOpts, type MemoryRow } from "./memory/dao";
import { searchCuratedMemory } from "./memory/curation/search";
import { scheduleIndexPendingMemories } from "./memory/vector-index";
import { DEFAULT_SUMMARY_WINDOW_DAYS, SUMMARY_WINDOW_MAX_DAYS } from "./memory/curation/constants";
import { resolveProjectKey } from "./memory/projects";

const HERMES_CONFIG_FILE = "hermes-memory-config.json";

export interface MemoryStoreOpts {
  waPiDir: string;
  projectStore: ProjectStore;
}

/** 检索入参（UI「搜索记忆」）：scope/kind 空串视为未指定 */
export interface MemorySearchOpts {
  query: string;
  scope?: MemoryScope | "";
  kind?: MemoryKind | "";
  /** UI 侧项目 id；作为过滤条件时必须是可解析的项目 */
  projectId?: string;
  limit?: number;
  includeArchived?: boolean;
  /** 只看归档条目（归档 Tab 的服务端检索用） */
  archivedOnly?: boolean;
  /** 时间下界（含端点，毫秒，按 updated_at 过滤） */
  since?: number;
  /** 时间上界（含端点，毫秒，按 updated_at 过滤） */
  until?: number;
  /** 分页偏移：跳过前 N 条命中 */
  offset?: number;
}

/** 列表分页入参（UI 滚动加载）：scope 与 UI memoryScope 二选一直传 */
export interface MemoryListPageOpts {
  scope: MemoryScope;
  projectId?: string;
  tab: "active" | "archived";
  kind?: MemoryKind;
  since?: number;
  until?: number;
  offset?: number;
  limit: number;
}

/** tags 列存 JSON 数组字符串；脏数据/空串安全解析为 string[] */
function parseTagsJson(raw: string): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/** 摘要窗口天数合法值：1..30 的整数 → 原值；其余（含 0/非数字/小数/越界/undefined/null）→ 默认 14 */
export function normalizeSummaryWindowDays(v: unknown): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= SUMMARY_WINDOW_MAX_DAYS
    ? v
    : DEFAULT_SUMMARY_WINDOW_DAYS;
}

export class MemoryStore {
  constructor(private opts: MemoryStoreOpts) {}

  /** 记忆库连接（openMemoryDb 按路径缓存，重复调用无额外开销） */
  private dao(): MemoryDao {
    return new MemoryDao(openMemoryDb(this.opts.waPiDir));
  }

  /** MemoryRow → shared 的 MemoryEntry（sourceFile/rawIndex 已废弃，不再填充） */
  private toEntry(r: MemoryRow): MemoryEntry {
    return {
      id: r.id,
      text: r.content,
      scope: r.scope,
      kind: r.kind,
      createdAt: new Date(r.createdAt).toISOString(),
      updatedAt: new Date(r.updatedAt).toISOString(),
      projectId: r.projectId ?? undefined,
      // 列表/卡片展示扩展（任务 10）：标题/标签/来源/使用次数/锁定/失效状态
      title: r.title || undefined,
      tags: parseTagsJson(r.tags),
      source: r.source || undefined,
      useCount: r.useCount,
      locked: r.locked === 1,
      invalidated: r.invalidatedAt != null,
    };
  }

  /**
   * 列出所有记忆 + 归档记忆
   * @param projectId 当前项目 ID；传入时额外读取对应项目记忆，不传则只返回全局记忆
   */
  async list(
    projectId?: string,
  ): Promise<{ memories: MemoryEntry[]; archived: ArchivedMemory[] }> {
    const dao = this.dao();
    const projectName = projectId ? await this.getProjectName(projectId) : null;

    const globals = dao.list({ scope: "global", includeArchived: false });
    const projects = projectName
      ? dao.list({
          scope: "project",
          projectId: projectName,
          includeArchived: false,
        })
      : [];
    // 归档段：与 memories 段同口径（全局归档 + 当前项目归档），前端再按 memoryScope
    // 二次过滤。曾返回全量归档（「与旧 sidecar 等价」）导致归档 tab 切项目不过滤，
    // 且与检索链路（archivedOnly 已按项目下推）口径不一。
    const archived = [
      ...dao.list({ scope: "global", archivedOnly: true }),
      ...(projectName
        ? dao.list({
            scope: "project",
            projectId: projectName,
            archivedOnly: true,
          })
        : []),
    ];

    return {
      memories: [...globals, ...projects].map((r) => this.toEntry(r)),
      archived: archived.map((r) => ({
        ...this.toEntry(r),
        archivedAt: new Date(r.archivedAt ?? 0).toISOString(),
      })),
    };
  }

  /**
   * 分页列表（UI 滚动加载）。
   * - scope 与 UI 的 memoryScope 直接对应（global / project 单段查询），
   *   等价于旧 list() 两段合并后前端 filter(m => m.scope === memoryScope) 的结果。
   * - kind/since/until 只过滤 entries；counts 是徽标口径（不带 kind/时间窗的全量总数）。
   * - hasMore：按 limit+1 多拉一条判断，避免额外 COUNT。
   * - scope=project 且项目不可解析：返回空（对齐旧 list() 的宽松行为，UI 保证有效 id）。
   */
  async listPage(opts: MemoryListPageOpts): Promise<{
    entries: MemoryEntry[];
    hasMore: boolean;
    counts: { active: number; archived: number };
  }> {
    const dao = this.dao();
    const offset = Math.max(0, opts.offset ?? 0);
    const want = offset + opts.limit;

    let base: ListOpts;
    if (opts.scope === "project") {
      const projectName = opts.projectId
        ? await this.getProjectName(opts.projectId)
        : null;
      if (!projectName) {
        return { entries: [], hasMore: false, counts: { active: 0, archived: 0 } };
      }
      base = { scope: "project", projectId: projectName };
    } else {
      base = { scope: "global" };
    }
    if (opts.tab === "archived") base.archivedOnly = true;
    else base.includeArchived = false;

    const rows = dao.list({
      ...base,
      kind: opts.kind,
      since: opts.since,
      until: opts.until,
      limit: want + 1,
    });
    const entries = rows.slice(offset, want).map((r) =>
      opts.tab === "archived"
        ? ({ ...this.toEntry(r), archivedAt: new Date(r.archivedAt ?? 0).toISOString() } as ArchivedMemory)
        : this.toEntry(r),
    );

    const sumCounts = (o: ListOpts) =>
      Object.values(dao.counts(o)).reduce((a, b) => a + b, 0);
    return {
      entries,
      hasMore: rows.length > want,
      counts: {
        active: sumCounts({ ...base, includeArchived: false, archivedOnly: false }),
        archived: sumCounts({ ...base, includeArchived: false, archivedOnly: true }),
      },
    };
  }

  /**
   * 全文检索：统一混合检索（知识/画像 + 会话摘要；与 agent 工具 memory_search
   * 共用 searchCuratedMemory，去掉「UI 纯词法 / 工具混合」的分裂）。
   *
   * scope 语义（与工具层 memory_search 对齐）：
   * - "global"：只搜全局条目（全局条目的 project_id 为 NULL，无需按项目过滤）
   * - "project"：限定到 projectId 对应项目；projectId 缺失或不可解析即 project.notFound，
   *   绝不降级为「不加项目过滤」，否则等于跨项目读到别的项目的记忆
   * - 未指定：**跨域检索 = 全局 + 所有项目**（等价于「全部」），不按项目过滤
   *
   * projectId 只要显式给出就必须可解析：解析不到即 project.notFound。
   * 绝不能静默忽略调用方给出的过滤条件（静默忽略会返回全部项目的结果）。
   *
   * 与旧纯词法实现的差异：结果元素新增 sourceType（knowledge / session，会话摘要
   * 来自 memory_sessions，kind 兼容映射为 execution）；失效条目保持 UI 可见
   * （列表未隐藏，检索不同步隐藏，展示兼容待任务 10 接状态 UI）。
   * totalMatched 是两通道同过滤条件的真实命中总数（未截断），hasMore 沿用
   * 「拉满 offset+limit 即视为可能还有下一页」的保守口径。
   */
  async search(opts: MemorySearchOpts): Promise<{
    results: MemorySearchResult[];
    totalMatched: number;
    hasMore: boolean;
  }> {
    const scope = opts.scope || undefined;
    const projectId = opts.projectId?.trim() || undefined;

    // projectId → 项目名（DB 的 project_id 列存的是项目名，不是 UI 的 project id）
    const projectName = projectId ? await this.getProjectName(projectId) : null;
    if (projectId && !projectName) {
      throw new KernelError("project.notFound", { id: projectId });
    }
    if (scope === "project" && !projectName) {
      throw new KernelError("project.notFound", { id: projectId ?? "" });
    }

    // 语义开关沿用记忆配置（PUT /api/memories/config 的 semanticEnabled；
    // 前端开关在任务 10 接线）。offset 分页：一次拉 offset+limit 条再切片，
    // 拉满 want 条即视为可能还有下一页（hasMore 由统一服务按同口径返回）
    const config = await this.getConfig();
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = opts.limit ?? 10;
    const res = await searchCuratedMemory({
      db: this.dao().db,
      query: opts.query,
      scope,
      projectId: scope === "project" ? projectName : null,
      kinds: opts.kind ? [opts.kind] : undefined,
      // 显式选了某一层级（画像/知识/执行）时检索的是 memories 行，不掺会话摘要
      includeSessions: !opts.kind,
      includeArchived: opts.includeArchived === true,
      archivedOnly: opts.archivedOnly === true,
      includeInvalidated: true,
      since: opts.since,
      until: opts.until,
      offset,
      limit,
      semanticEnabled: config.semanticEnabled,
    });

    const results = res.hits.map((h) => ({
      id: h.id,
      title: h.title,
      snippet: h.snippet,
      kind: (h.kind ?? "execution") as MemoryKind,
      scope: h.scope,
      projectId: h.projectId,
      updatedAt: new Date(h.updatedAt).toISOString(),
      score: Number(h.score.toFixed(4)),
      archived: h.archived,
      sourceType: h.sourceType,
    }));

    return { results, totalMatched: res.totalMatched, hasMore: res.hasMore };
  }

  /**
   * 手动添加记忆（UI「+ 添加」入口）。
   * 固定写入 memory target（USER target 由 agent 维护）。
   */
  async add(
    scope: MemoryScope,
    text: string,
    projectId?: string,
  ): Promise<void> {
    let projectName: string | null = null;
    if (scope === "project") {
      if (!projectId) throw new Error("项目记忆需要 projectId");
      projectName = await this.getProjectName(projectId);
      if (!projectName)
        throw new KernelError("project.notFound", { id: projectId });
    }
    // UI 手动新增 = 用户显式内容：origin=user + locked=1，整理器永不改写（设计 4.4.7）
    const dao = this.dao();
    dao.insert({
      kind: "knowledge",
      target: "memory",
      scope,
      projectId: projectName,
      content: text,
      source: "ui",
      origin: "user",
      locked: true,
    });
    // 新写入条目没有向量：触发布局增量回填，避免库内已有向量时语义通道
    // 因新条目缺席而“语义说了算”返回空，把刚添加的知识搜丢。
    scheduleIndexPendingMemories(dao);
  }

  /** 编辑记忆（UI 手动编辑同样视为用户内容：改写后置 origin=user + locked=1） */
  async update(id: string, text: string): Promise<void> {
    const dao = this.dao();
    if (!dao.updateContent(id, text, { origin: "user", locked: true }))
      throw new KernelError("memory.entryStale");
    scheduleIndexPendingMemories(dao);
  }

  /** 归档（软删除） */
  async archive(id: string): Promise<void> {
    if (!this.dao().archive(id)) throw new KernelError("memory.entryStale");
  }

  /** 恢复归档条目 */
  async restore(id: string): Promise<void> {
    if (!this.dao().restore(id))
      throw new KernelError("memory.archiveNotFound", { id });
  }

  /** 彻底删除归档条目 */
  async purge(id: string): Promise<void> {
    if (!this.dao().remove(id))
      throw new KernelError("memory.archiveNotFound", { id });
  }

  /** 扫描已加载的指令文件，对齐 pi 框架 resource-loader.js loadProjectContextFiles 行为：
   *  - 候选文件名：AGENTS.md, AGENTS.MD, CLAUDE.md, CLAUDE.MD（取第一个命中）
   *  - 扫描范围：agentDir (waPiDir) + cwd + 所有祖先目录（向上走到根）
   *  - 去重：同一文件路径不重复出现 */
  async listInstructions(projectId: string): Promise<InstructionFile[]> {
    const result: InstructionFile[] = [];
    const seen = new Set<string>();
    // pi 的 candidates 顺序：AGENTS.md > AGENTS.MD > CLAUDE.md > CLAUDE.MD
    const candidates = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

    /** 从指定目录加载第一个命中的指令文件（null = 无命中/已见过）。
     *  用磁盘上实际文件名（readdir）做路径去重，兼容 macOS 大小写不敏感文件系统。 */
    const loadFromDir = async (
      dir: string,
    ): Promise<InstructionFile | null> => {
      try {
        const dirents = await readdir(dir);
        for (const candidate of candidates) {
          // 在目录 entries 中查找匹配（直接按名匹配，兼顾大小写不敏感系统）
          const match = dirents.find((d) => d === candidate);
          if (match) {
            const p = join(dir, match);
            if (seen.has(p)) continue;
            try {
              const content = await readFile(p, "utf8");
              seen.add(p);
              return { path: p, name: match, scope: "global", content };
            } catch {
              // 不可读则跳过
            }
          }
        }
      } catch {
        // readdir 失败（如目录不存在/无权限）→ 静默跳过
      }
      return null;
    };

    // 1. agentDir（全局，对应 pi 的 resolvedAgentDir）
    const globalFile = await loadFromDir(this.opts.waPiDir);
    if (globalFile) {
      globalFile.scope = "global";
      result.push(globalFile);
    }

    // 2. cwd + 祖先目录遍历（项目级，对齐 pi 从 cwd 向上到根的遍历逻辑）
    const cwd = await this.getProjectCwd(projectId);
    if (cwd) {
      const ancestors: InstructionFile[] = [];
      let currentDir = cwd;
      while (true) {
        const file = await loadFromDir(currentDir);
        if (file) {
          file.scope = "project";
          // pi 用 unshift 保证祖先顺序（根在前），这里同样前置
          ancestors.unshift(file);
        }
        const parentDir = dirname(currentDir);
        if (parentDir === currentDir) break;
        currentDir = parentDir;
      }
      result.push(...ancestors);
    }

    return result;
  }

  /** 读记忆配置开关 */
  async getConfig(): Promise<MemoryConfig> {
    try {
      const raw = await readFile(
        join(this.opts.waPiDir, HERMES_CONFIG_FILE),
        "utf8",
      );
      const data = JSON.parse(raw);
      return {
        reviewEnabled: data.reviewEnabled ?? true,
        // 从未改过注入开关（文件 / 字段缺失）→ 默认注入 full；保存过则尊重用户选择（none = 关）
        memoryPolicyStyle: data.memoryPolicyStyle ?? "full",
        // 策略注入默认开；老配置无该字段时也视为开
        policyEnabled: data.policyEnabled ?? true,
        semanticEnabled: data.semanticEnabled ?? true,
        summaryWindowDays: normalizeSummaryWindowDays(data.summaryWindowDays),
      };
    } catch {
      return {
        reviewEnabled: true,
        memoryPolicyStyle: "full",
        policyEnabled: true,
        semanticEnabled: true,
        summaryWindowDays: DEFAULT_SUMMARY_WINDOW_DAYS,
      };
    }
  }

  /** 写记忆配置开关（合并写入，不覆盖其他字段） */
  async setConfig(opts: {
    reviewEnabled?: boolean;
    memoryPolicyStyle?: "full" | "compact" | "none";
    policyEnabled?: boolean;
    semanticEnabled?: boolean;
    summaryWindowDays?: number;
  }): Promise<void> {
    const configPath = join(this.opts.waPiDir, HERMES_CONFIG_FILE);
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(await readFile(configPath, "utf8"));
    } catch {
      // 文件不存在，从空开始
    }
    if (opts.reviewEnabled !== undefined)
      existing.reviewEnabled = opts.reviewEnabled;
    if (opts.memoryPolicyStyle !== undefined)
      existing.memoryPolicyStyle = opts.memoryPolicyStyle;
    if (opts.policyEnabled !== undefined)
      existing.policyEnabled = opts.policyEnabled;
    if (opts.semanticEnabled !== undefined)
      existing.semanticEnabled = opts.semanticEnabled;
    if (opts.summaryWindowDays !== undefined)
      existing.summaryWindowDays = normalizeSummaryWindowDays(opts.summaryWindowDays);
    await mkdir(this.opts.waPiDir, { recursive: true });
    await writeFile(configPath, JSON.stringify(existing, null, 2), "utf8");
  }

  // —— 辅助方法 ——

  /** 按 projectId 从 ProjectStore 查 cwd */
  private async getProjectCwd(projectId: string): Promise<string | null> {
    const { projects } = await this.opts.projectStore.load();
    return projects.find((p) => p.id === projectId)?.cwd ?? null;
  }

  /** projectId（UI id）→ 项目登记 id（memories.project_id 存的就是它）；查不到返回 null */
  private async getProjectName(projectId: string): Promise<string | null> {
    const cwd = await this.getProjectCwd(projectId);
    if (!cwd) return null;
    return resolveProjectKey(this.dao().db, cwd, {
      defaultWorkspaceDir: SYSTEM_PROJECT_CWD,
    });
  }
}
