import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionEntity, SessionSearchHit, SkillInfo } from "@wa-pi/shared";
import { selectAvailableSkillsForProject, skillKeyOf, useSkillsStore } from "../store/skills";
import { useProjectsStore } from "../store/projects";
import { useSessionStore } from "../store/session";
import { useSettingsStore } from "../store/settings";
import { useTranslation } from "../i18n/useTranslation";
import { searchFilesStream, type SearchMatch } from "../fs-client";
import { searchSessionContent } from "../session-search-client";
import { copyToClipboard } from "../util/clipboard";
import { Icon } from "./ui/Icon";
import {
  PALETTE_FILE_CAP_ALL,
  filterSessionsByTitle,
  fileDirHint,
  mergeSessionEntries,
  rankFileMatches,
  splitByQuery,
  visibleSessionsForSearch,
} from "../util/paletteSearch";

/** 面板模式：all 搜全部，files 只搜当前项目文件 */
export type PaletteMode = "all" | "files";

type PaletteGroup = "sessions" | "files" | "commands" | "skills";

/** 面板筛选 tab：all 不筛选，其余对应一个分组 */
type PaletteTab = "all" | PaletteGroup;

/** tab 顺序：与列表分组顺序一致（会话→文件→命令→技能） */
const PALETTE_TABS: readonly PaletteTab[] = ["all", "sessions", "files", "commands", "skills"];
/** tab 栏控制的列表容器 id（aria-controls 目标） */
const PALETTE_TABPANEL_ID = "palette-tabpanel";

/** 调色板中的一项 */
interface PaletteItem {
  id: string;
  group: PaletteGroup;
  title: string;
  hint?: string;
  keywords?: string[];
  /** 会话正文命中片段（第二行展示，关键字高亮） */
  snippet?: string;
  /** 正文命中的 JSONL 条目 id（回车跳转到该消息） */
  entryId?: string;
  /** 禁用态（如运行中禁用的内置命令）：灰显不可点击/回车执行，与 / 菜单同规则 */
  disabled?: boolean;
  /** 复制按钮的文本（目前只给文件结果）；有值才渲染复制按钮 */
  copyText?: string;
  run: () => void;
}

interface Props {
  open: boolean;
  /** 默认 "all"。files：只搜文件、列出全部结果（≤100）、输入框右侧显示范围标签 */
  mode?: PaletteMode;
  /** 文件搜索根目录；undefined 或空串 → 不出文件组（files 模式显示无目录提示） */
  fileRoot?: string;
  /** files 模式显示的范围名（项目名） */
  fileScopeName?: string;
  onClose: () => void;
}

/** 文件搜索防抖（毫秒） */
const FILE_SEARCH_DEBOUNCE_MS = 250;
/** 会话正文搜索防抖（毫秒） */
const CONTENT_SEARCH_DEBOUNCE_MS = 250;
/** 单次文件搜索最多取回的条数 */
const FILE_SEARCH_LIMIT = 100;
/** 文件搜索跳过的目录（体积大、噪声多） */
const FILE_SEARCH_SKIP_DIRS = ["node_modules", ".git"];

/**
 * 稳定的空列表回退：zustand selector 里写 `?? []` 时，字段为 undefined 的每次
 * getSnapshot 都会返回新数组，useSyncExternalStore 判定快照不稳定并无限重渲染。
 */
const EMPTY_SKILLS: SkillInfo[] = [];

/** 从 fromIdx 起按 dir 步进（环形）找第一个非 disabled 项的 id；全部 disabled 返回 null（调用方维持现状防死循环） */
function nextEnabledId(list: PaletteItem[], fromIdx: number, dir: 1 | -1): string | null {
  const n = list.length;
  for (let step = 0; step < n; step++) {
    const idx = ((fromIdx + dir * step) % n + n) % n;
    if (!list[idx].disabled) return list[idx].id;
  }
  return null;
}

/** 模糊匹配：每个空格分隔的 token 必须在候选 haystack 中按顺序出现（大小写不敏感） */
function fuzzyMatch(item: PaletteItem, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/);
  if (tokens.length === 0) return true;
  const hay = [item.title, item.hint ?? "", ...(item.keywords ?? [])].join("\n").toLowerCase();
  let cursor = 0;
  for (const tok of tokens) {
    const at = hay.indexOf(tok, cursor);
    if (at < 0) return false;
    cursor = at + tok.length;
  }
  return true;
}

export function CommandPalette({ open, mode = "all", fileRoot, fileScopeName, onClose }: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  /** 当前筛选 tab（打开面板时重置为「全部」） */
  const [tab, setTab] = useState<PaletteTab>("all");
  /** 高亮项按条目 id 跟踪：异步结果插入列表时高亮不会跳到别的行 */
  const [activeId, setActiveId] = useState<string | null>(null);
  const [fileMatches, setFileMatches] = useState<SearchMatch[]>([]);
  const [fileSearching, setFileSearching] = useState(false);
  /** 刚复制的条目 id：同一时刻只有一行显示「已复制」 */
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 会话正文命中：异步到达，按序号守卫丢弃过期结果 */
  const [contentResults, setContentResults] = useState<SessionSearchHit[]>([]);
  /** 正文索引是否就绪（false = 内核仍在回填，组标题显示「整理中…」；null = 尚未查询） */
  const [contentReady, setContentReady] = useState<boolean | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 文件搜索序号：查询变化/面板关闭后到达的回调一律丢弃 */
  const fileSeqRef = useRef(0);
  /** 正文搜索序号：同上 */
  const contentSeqRef = useRef(0);
  const cancelSearchRef = useRef<(() => void) | null>(null);
  const loadRequestedRef = useRef(false);

  const trimmedQuery = query.trim();
  const skills = useSkillsStore(s => s.allSkills ?? EMPTY_SKILLS);
  // 当前项目下实际可用的技能（排除他项目技能与同名被遮蔽者）
  const currentProjectId = useProjectsStore(s => s.currentProjectId);
  const availableSkills = useMemo(
    () => selectAvailableSkillsForProject(skills, currentProjectId),
    [skills, currentProjectId],
  );
  const sessions = useProjectsStore(s => s.sessions);
  const projects = useProjectsStore(s => s.projects);
  // 当前会话运行中（thinking）→ 运行相关内置命令禁用，与 / 菜单同规则
  const paletteCurrentSessionId = useProjectsStore(s => s.currentSessionId);
  const isSessionRunning = useSessionStore(s =>
    paletteCurrentSessionId
      ? s.statusBySession[paletteCurrentSessionId] === "thinking"
      : false,
  );

  // files 模式下命令与技能不参与搜索
  const allMode = mode === "all";

  // 构建命令项
  const commandItems = useMemo<PaletteItem[]>(() => {
    if (!allMode) return [];
    return [
      {
        // 与 / 菜单同序：「连接器」置顶、「发送给 IM 联系人」紧随其后（用户裁决 2026-12-14）
        id: "cmd-mcp",
        group: "commands",
        title: t("composer.cmdMcp"),
        hint: t("composer.cmdMcpDesc"),
        keywords: ["mcp", "MCP", "连接器", "connector"],
        // 与 / 菜单同款：仅运行中禁用，避免运行中插入命令干扰
        disabled: isSessionRunning,
        run: () => { onClose(); window.dispatchEvent(new CustomEvent("wa-pi:open-mcp-picker")); },
      },
      {
        id: "cmd-send-im",
        group: "commands",
        title: t("composer.cmdSendIm"),
        hint: t("composer.cmdSendImDesc"),
        keywords: ["im", "IM", "联系人", "推送", "contact"],
        // 新建会话也可用（同 / 菜单注释）：仅运行中禁用
        disabled: isSessionRunning,
        run: () => { onClose(); window.dispatchEvent(new CustomEvent("wa-pi:open-send-im")); },
      },
      {
        id: "cmd-settings",
        group: "commands",
        title: t("composer.cmdSettings"),
        hint: t("commandPalette.settingsFullHint"),
        keywords: ["settings", "设置", "配置"],
        run: () => { onClose(); useSettingsStore.getState().open(); },
      },
      {
        id: "cmd-agents",
        group: "commands",
        title: t("composer.cmdAgents"),
        hint: t("composer.cmdAgentsDesc"),
        keywords: ["agent", "智能体", "agents"],
        run: () => { onClose(); window.dispatchEvent(new CustomEvent("wa-pi:open-gallery")); },
      },
    ];
  }, [allMode, onClose, t]);

  // 构建技能项
  const skillItems = useMemo<PaletteItem[]>(() => {
    if (!allMode) return [];
    return availableSkills.map(s => ({
      id: `skill-${skillKeyOf(s.source, s.name)}`,
      group: "skills",
      title: s.name,
      hint: s.description,
      keywords: [s.name, s.description],
      run: () => {
        onClose();
        // 插入到聊天输入框：有缓存光标插在光标处，没有则追加末尾
        // （ComposerInput 监听 wa-pi:insert-mention；$[名称] 是技能 token，
        //  发送时展开为 /skill:名称）。尾随空格是 token 边界，也是 SDK 分隔技能名与参数的约定。
        window.dispatchEvent(
          new CustomEvent("wa-pi:insert-mention", {
            detail: { text: `$[${s.name}] ` },
          }),
        );
      },
    }));
  }, [allMode, availableSkills, onClose]);

  // 会话组：仅在 all 模式且已输入时出现。
  // 标题命中即时；正文命中异步追加，同一会话合并为一行（带片段与 entryId）。
  const sessionItems = useMemo<PaletteItem[]>(() => {
    if (!allMode || !trimmedQuery) return [];
    const projectNames = new Map(projects.map(p => [p.id, p.name]));
    const visible = visibleSessionsForSearch(sessions);
    const titleHits = filterSessionsByTitle(visible, trimmedQuery);
    return mergeSessionEntries(titleHits, contentResults, visible).map(
      ({ session, snippet, entryId }) => ({
        id: `session:${session.id}`,
        group: "sessions",
        title: session.title,
        hint: projectNames.get(session.projectId) ?? "",
        snippet,
        entryId,
        run: () => {
          onClose();
          window.dispatchEvent(
            new CustomEvent("wa-pi:open-session", {
              detail: entryId
                ? { sessionId: session.id, entryId }
                : { sessionId: session.id },
            }),
          );
        },
      }),
    );
  }, [allMode, trimmedQuery, sessions, projects, onClose, contentResults]);

  // 文件组：all 模式截到 PALETTE_FILE_CAP_ALL，files 模式全量
  // 目录也参与搜索：回车只让文件树定位到它（不当文件预览打开）
  const fileItems = useMemo<PaletteItem[]>(() => {
    const shown = allMode ? fileMatches.slice(0, PALETTE_FILE_CAP_ALL) : fileMatches;
    return shown.map(match => {
      const dirHint = fileDirHint(match.path, fileRoot ?? "");
      return {
        id: `file:${match.path}`,
        group: "files",
        title: match.name,
        hint: match.isDir ? `${dirHint} · ${t("commandPalette.dirHint")}` : dirHint,
        // 文件与目录都给复制按钮，复制值为绝对路径原值
        copyText: match.path,
        run: () => {
          onClose();
          window.dispatchEvent(
            new CustomEvent("wa-pi:open-file", {
              detail: { path: match.path, isDir: match.isDir },
            }),
          );
        },
      };
    });
  }, [allMode, fileMatches, fileRoot, onClose, t]);

  const filteredCommands = useMemo(
    () => (trimmedQuery ? commandItems.filter(item => fuzzyMatch(item, query)) : commandItems),
    [commandItems, query, trimmedQuery],
  );
  const filteredSkills = useMemo(
    () => (trimmedQuery ? skillItems.filter(item => fuzzyMatch(item, query)) : skillItems),
    [skillItems, query, trimmedQuery],
  );

  // 分组顺序固定：会话、文件、命令、技能
  const groups = useMemo(() => {
    const out: Array<{ key: PaletteGroup; items: PaletteItem[] }> = [];
    // 索引未就绪（ready=false）时即使暂无命中也保留会话组标题，展示「整理中…」
    const showSessionGroup =
      sessionItems.length > 0 ||
      (allMode && Boolean(trimmedQuery) && contentReady === false);
    if (showSessionGroup) out.push({ key: "sessions", items: sessionItems });
    // files 模式即使暂无结果也保留组标题（含「搜索中」与结果数）
    const showFileGroup =
      fileItems.length > 0 || (!allMode && Boolean(fileRoot) && trimmedQuery.length > 0);
    if (showFileGroup) out.push({ key: "files", items: fileItems });
    if (filteredCommands.length > 0) out.push({ key: "commands", items: filteredCommands });
    if (filteredSkills.length > 0) out.push({ key: "skills", items: filteredSkills });
    return out;
  }, [sessionItems, fileItems, allMode, fileRoot, trimmedQuery, contentReady, filteredCommands, filteredSkills]);

  // tab 只做渲染层过滤：flat 基于可见组，键盘导航/回车/高亮兜底全部自动跟随
  const visibleGroups = useMemo(
    () => (tab === "all" ? groups : groups.filter(group => group.key === tab)),
    [groups, tab],
  );

  // 扁平条目列表（键盘导航与回车执行都基于它）
  const flat = useMemo(() => visibleGroups.flatMap(group => group.items), [visibleGroups]);
  /** 文件组标题里已经在转圈时不再在空态区重复一行「搜索中…」 */
  const filesGroupShown = useMemo(
    () => visibleGroups.some(group => group.key === "files"),
    [visibleGroups],
  );

  // 文件搜索：防抖 + 序号守卫；查询变化或面板关闭后到达的回调一律丢弃
  useEffect(() => {
    fileSeqRef.current += 1;
    const seq = fileSeqRef.current;
    cancelSearchRef.current?.();
    cancelSearchRef.current = null;

    if (!open || !trimmedQuery || !fileRoot) {
      setFileMatches([]);
      setFileSearching(false);
      return;
    }

    // 新一轮查询开始：清掉上一轮的结果，避免旧 query 的命中残留到新 query 下
    setFileMatches([]);
    setFileSearching(true);
    const timer = setTimeout(() => {
      if (fileSeqRef.current !== seq) return;
      cancelSearchRef.current = searchFilesStream(
        trimmedQuery,
        {
          roots: [fileRoot],
          maxResults: FILE_SEARCH_LIMIT,
          showHidden: true,
          skipDirs: FILE_SEARCH_SKIP_DIRS,
        },
        {
          onProgress: matches => {
            if (fileSeqRef.current !== seq) return;
            // 进度批次与终局结果可能重叠，按 path 去重累积
            setFileMatches(prev => {
              const seen = new Set(prev.map(m => m.path));
              return [...prev, ...matches.filter(m => !seen.has(m.path))];
            });
          },
          onDone: () => {
            if (fileSeqRef.current !== seq) return;
            setFileSearching(false);
            setFileMatches(prev => rankFileMatches(prev, trimmedQuery, fileRoot));
          },
        },
      );
    }, FILE_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      // 推进序号，晚到的回调看到过期序号直接丢弃
      fileSeqRef.current += 1;
      cancelSearchRef.current?.();
      cancelSearchRef.current = null;
    };
  }, [open, trimmedQuery, fileRoot]);

  // 会话正文搜索：防抖 + 序号守卫；查询变化或面板关闭后到达的结果一律丢弃
  useEffect(() => {
    contentSeqRef.current += 1;
    const seq = contentSeqRef.current;
    // 新一轮查询开始：清掉上一轮结果与就绪态，避免旧 query 的命中残留
    setContentResults([]);
    setContentReady(null);

    if (!open || !allMode || !trimmedQuery) return;

    const timer = setTimeout(() => {
      searchSessionContent(trimmedQuery)
        .then(res => {
          if (contentSeqRef.current !== seq) return;
          setContentReady(res.ready);
          setContentResults(res.results ?? []);
        })
        .catch(() => {
          if (contentSeqRef.current !== seq) return;
          // 正文查询失败不阻塞面板：按就绪处理，保留标题命中
          setContentReady(true);
          setContentResults([]);
        });
    }, CONTENT_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      // 推进序号，晚到的响应看到过期序号直接丢弃
      contentSeqRef.current += 1;
    };
  }, [open, allMode, trimmedQuery]);

  // 查询变化时把高亮交回列表顶部（与旧版按序号重置的行为一致）
  useEffect(() => {
    setActiveId(null);
  }, [query]);

  // 高亮兜底：条目变化后若 activeId 不在列表里，落到第一条**非 disabled** 项
  // （运行中时 flat[0] 可能是被禁用的连接器，直接落 flat[0] 会出现「默认高亮 + 回车无反应」）
  useEffect(() => {
    if (flat.length === 0) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!activeId || !flat.some(item => item.id === activeId)) {
      setActiveId(nextEnabledId(flat, 0, 1) ?? flat[0].id);
    }
  }, [flat, activeId]);

  // 面板打开：sessions 为空且未在加载时拉一次列表
  useEffect(() => {
    if (!open) {
      loadRequestedRef.current = false;
      return;
    }
    if (loadRequestedRef.current) return;
    loadRequestedRef.current = true;
    const state = useProjectsStore.getState();
    if (state.sessions.length === 0) void state.load();
  }, [open]);

  // 自动聚焦
  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveId(null);
      // 重新打开回到「全部」：否则下次 ⌘K 只看得到上次那一类结果
      setTab("all");
      // 延迟聚焦确保 DOM 就绪
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // 复制：成功后按钮短暂变「已复制」（1.5s），失败只记日志、不改外观；定时器卸载时清理。
  // 复制按钮自身 onKeyDown 阻断冒泡：否则 document 级回车会 preventDefault 掉原生 click，
  // 转而执行高亮项（打开文件）。aria-label 跟随状态，让屏幕阅读器听到复制结果。
  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const copyItemPath = useCallback((item: PaletteItem) => {
    if (!item.copyText) return;
    copyToClipboard(item.copyText)
      .then(() => {
        setCopiedId(item.id);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
      })
      .catch(e => console.warn("[palette] 复制路径失败", e));
  }, []);

  /** 在扁平列表里按 id 移动高亮；step=±1，循环 */
  const moveActive = useCallback(
    (step: 1 | -1) => {
      if (flat.length === 0) return;
      setActiveId(current => {
        const idx = current ? flat.findIndex(item => item.id === current) : -1;
        if (idx < 0) {
          return nextEnabledId(flat, step > 0 ? 0 : flat.length - 1, step) ?? flat[0].id;
        }
        // 沿方向跳过 disabled 项；全部 disabled（含循环一圈）→ 维持现状防死循环
        return nextEnabledId(flat, idx + step, step) ?? current;
      });
    },
    [flat],
  );

  // 键盘事件
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveActive(1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        moveActive(-1);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const item = flat.find(entry => entry.id === activeId);
        // 禁用项（运行中命令等）不可回车执行，与点击一致
        if (item && !item.disabled) item.run();
        return;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, flat, activeId, moveActive, onClose]);

  if (!open) return null;

  const groupLabel = (key: PaletteGroup): string => {
    if (key === "sessions") return t("commandPalette.groupSessions");
    if (key === "files") {
      return allMode
        ? t("commandPalette.groupFiles")
        : t("commandPalette.fileResults", { count: fileMatches.length });
    }
    if (key === "commands") return t("commandPalette.groupCommands");
    return t("commandPalette.groupSkills");
  };

  const fileMoreCount = fileMatches.length - PALETTE_FILE_CAP_ALL;

  return (
    <div
      className="fixed inset-0 flex items-start justify-center z-[60] pt-[15vh]"
      style={{ background: "rgba(0,0,0,0.2)" }}
      onClick={onClose}
      data-testid="command-palette-overlay"
    >
      <div
        className="rounded-xl flex flex-col border border-hairline shadow-2xl"
        style={{ background: "var(--surface)", width: 560, maxHeight: "60vh" }}
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {/* 搜索框 */}
        <div className="flex items-center gap-2 px-4 py-3 border-b border-hairline">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--tertiary)" strokeWidth="2">
            <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
          </svg>
          <input
            ref={inputRef}
            className="flex-1 bg-transparent text-sm text-primary outline-none placeholder:text-tertiary"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={
              allMode
                ? t("commandPalette.searchPlaceholder")
                : t("commandPalette.searchPlaceholderFiles")
            }
            spellCheck={false}
            autoComplete="off"
          />
          {!allMode && fileScopeName && (
            <span className="text-[calc(10px*var(--font-scale))] text-tertiary shrink-0">
              {t("commandPalette.scopeLabel", { name: fileScopeName })}
            </span>
          )}
          <kbd className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded border border-hairline text-tertiary">
            esc
          </kbd>
        </div>

        {/* 分类型筛选 tab：仅全量模式；files 模式本来就是只搜文件
            shrink-0：面板是 flex-col 且限高 60vh，内容多时这一行不得被压缩（否则高矮会变、纵向溢出出滚动条）；
            不开 overflow：面板宽度固定 560，避开 overflow 对纵向的隐式 auto（竖向滚动条 + 焦点框被裁成两侧竖线） */}
        {allMode && (
          <div
            role="tablist"
            data-testid="palette-tablist"
            className="flex shrink-0 items-center gap-1 px-3 pt-2 pb-1.5 border-b border-hairline"
            onKeyDown={e => {
              // ←→ 在 tab 间切换（tabs pattern 的最小键盘支持）
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              e.stopPropagation();
              const idx = PALETTE_TABS.indexOf(tab);
              const step = e.key === "ArrowRight" ? 1 : -1;
              const next = PALETTE_TABS[(idx + step + PALETTE_TABS.length) % PALETTE_TABS.length];
              setTab(next);
              e.currentTarget
                .querySelector<HTMLElement>(`[data-testid="palette-tab-${next}"]`)
                ?.focus();
            }}
          >
            {PALETTE_TABS.map(key => (
              <button
                key={key}
                type="button"
                role="tab"
                data-testid={`palette-tab-${key}`}
                aria-selected={tab === key ? "true" : "false"}
                aria-controls={PALETTE_TABPANEL_ID}
                onClick={() => setTab(key)}
                className={`shrink-0 px-2 py-1 rounded text-[calc(11px*var(--font-scale))] whitespace-nowrap transition-colors ${
                  tab === key
                    ? "text-primary font-semibold"
                    : "text-tertiary hover:text-secondary"
                }`}
              >
                {key === "all" ? t("commandPalette.tabAll") : groupLabel(key)}
              </button>
            ))}
          </div>
        )}

        {/* 列表（tab 栏的 tabpanel） */}
        <div
          id={PALETTE_TABPANEL_ID}
          role="tabpanel"
          className="flex-1 overflow-y-auto py-2 min-h-0"
        >
          {visibleGroups.map(({ key, items }) => (
            <div key={key} className="mb-1">
              <div
                data-testid={`palette-group-${key}`}
                className="px-4 py-1.5 text-[calc(11px*var(--font-scale))] font-semibold text-tertiary tracking-wide uppercase flex items-center gap-2"
              >
                <span>{groupLabel(key)}</span>
                {key === "sessions" && contentReady === false && (
                  <span className="normal-case font-normal">
                    {t("commandPalette.indexing")}
                  </span>
                )}
                {key === "files" && fileSearching && (
                  <span className="flex items-center gap-1 normal-case font-normal">
                    <svg
                      className="animate-spin"
                      width="10"
                      height="10"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="3"
                    >
                      <path d="M21 12a9 9 0 1 1-6.2-8.6" />
                    </svg>
                    {t("commandPalette.fileSearching")}
                  </span>
                )}
              </div>
              {items.map(item => {
                const isActive = item.id === activeId;
                return (
                  // 行容器：条目主体 + 复制按钮（按钮不能嵌套，所以放兄弟位置）
                  // role=presentation：容器不参与可访问树，不隔断 listbox→option 关系
                  // 选中/hover 底色放在容器上：覆盖整行（含右侧复制按钮区），不出现切断的色块
                  <div
                    key={item.id}
                    role="presentation"
                    className={`flex items-center transition-colors ${
                      isActive ? "bg-surface-hover" : "hover:bg-surface-hover/50"
                    }`}
                  >
                  <button
                    type="button"
                    role="option"
                    aria-selected={isActive ? "true" : "false"}
                    disabled={item.disabled}
                    className={`flex-1 min-w-0 text-left px-4 py-2 flex items-center gap-3 ${
                      item.disabled ? "opacity-40 cursor-not-allowed" : ""
                    }`}
                    onMouseEnter={() => { if (!item.disabled) setActiveId(item.id); }}
                    onClick={() => {
                      if (item.disabled) return;
                      item.run();
                    }}
                  >
                    <span className="flex-1 min-w-0">
                      <span className="text-sm text-primary font-medium block truncate">{item.title}</span>
                      {item.snippet ? (
                        <span className="mt-0.5 flex items-center gap-1.5 min-w-0 text-[calc(11px*var(--font-scale))]">
                          <span className="shrink-0 px-1 rounded border border-hairline text-tertiary">
                            {t("commandPalette.contentHit")}
                          </span>
                          <span className="truncate text-tertiary">
                            {splitByQuery(item.snippet, trimmedQuery).map((part, i) =>
                              part.hit ? (
                                <mark key={i} className="bg-transparent text-primary font-semibold">
                                  {part.text}
                                </mark>
                              ) : (
                                <span key={i}>{part.text}</span>
                              ),
                            )}
                          </span>
                        </span>
                      ) : (
                        item.hint && (
                          <span className="text-[calc(11px*var(--font-scale))] text-tertiary block truncate mt-0.5">{item.hint}</span>
                        )
                      )}
                    </span>
                  </button>
                  {item.copyText && (
                    <button
                      type="button"
                      data-testid="palette-copy-path"
                      aria-label={
                        copiedId === item.id
                          ? t("commandPalette.copiedPath")
                          : t("commandPalette.copyPath")
                      }
                      title={t("commandPalette.copyPath")}
                      onKeyDown={e => e.stopPropagation()}
                      onClick={() => copyItemPath(item)}
                      className={`shrink-0 mr-3 px-0.5 transition-colors ${
                        copiedId === item.id
                          ? "text-primary"
                          : "text-tertiary hover:text-primary"
                      }`}
                    >
                      {copiedId === item.id ? (
                        <Icon name="check" size={13} />
                      ) : (
                        <Icon name="clipboard" size={13} />
                      )}
                    </button>
                  )}
                  </div>
                );
              })}
              {key === "files" && allMode && fileMoreCount > 0 && (
                <div className="px-4 py-1 text-[calc(11px*var(--font-scale))] text-tertiary">
                  {t("commandPalette.fileMore", { count: fileMoreCount })}
                </div>
              )}
            </div>
          ))}

          {/* 空态：搜索进行中只说「搜索中…」，避免误报「没有匹配」 */}
          {flat.length === 0 &&
            (fileSearching && !filesGroupShown ? (
              <div className="px-4 py-8 text-center text-sm text-tertiary">
                {t("commandPalette.fileSearching")}
              </div>
            ) : allMode ? (
              <div className="px-4 py-8 text-center text-sm text-tertiary">
                {trimmedQuery
                  ? t("commandPalette.emptyWithQuery", { query: trimmedQuery })
                  : t("commandPalette.emptyResult")}
              </div>
            ) : !fileRoot ? (
              <div className="px-4 py-8 text-center text-sm text-tertiary">
                {t("commandPalette.noFileRoot")}
              </div>
            ) : (
              !trimmedQuery && (
                <div className="px-4 py-8 text-center text-sm text-tertiary">
                  {t("commandPalette.typeToSearchFiles")}
                </div>
              )
            ))}
        </div>

        {/* 底部快捷键提示 */}
        <div className="flex items-center gap-3 px-4 py-2 border-t border-hairline text-[calc(10px*var(--font-scale))] text-tertiary">
          {allMode && !trimmedQuery && <span>{t("commandPalette.typeToSearch")}</span>}
          <span><kbd className="px-1 rounded border border-hairline">↑↓</kbd> {t("commandPalette.hintNavigate")}</span>
          <span><kbd className="px-1 rounded border border-hairline">↩</kbd> {t("commandPalette.hintRun")}</span>
          <span><kbd className="px-1 rounded border border-hairline">esc</kbd> {t("common.close")}</span>
        </div>
      </div>
    </div>
  );
}
