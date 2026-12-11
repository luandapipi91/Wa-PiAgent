import { useRef, useEffect } from "react";
import { useProjectsStore } from "../store/projects";
import { SYSTEM_PROJECT_ID } from "@wa-pi/shared";
import type { View } from "../App";
import { ProjectItem } from "./ProjectItem";
import { Icon } from "./ui/Icon";
import { useSidebarRevealStore } from "../store/sidebar-reveal";
import { useTranslation } from "../i18n/useTranslation";

interface Props {
  onSelectSession: (id: string) => void;
  onNewSessionInProject: (projectId: string) => void;
  onSelectProject: (projectId: string) => void;
  onNewProject: () => void;
  currentView?: View;
}

// 定位复查延迟：项目展开是 grid-template-rows 250ms 动画，动画期间高度仍在变化，
// 300ms 后复查再滚一次，把被动画顶下去的目标行拉回可视区
const REVEAL_RECHECK_DELAY_MS = 300;

export function ProjectList(props: Props) {
  // 按字段 selector 订阅（trace 卡顿修复 ①）：整店订阅时 store 任意字段 set
  // （如 dirPickerOpen）都会重渲染整个侧边栏列表（trace 实测 SessionRow+ProjectItem
  // 占同步渲染主线程热点近半）。
  const projects = useProjectsStore((s) => s.projects);
  const sessions = useProjectsStore((s) => s.sessions);
  const currentSessionId = useProjectsStore((s) => s.currentSessionId);
  const currentProjectId = useProjectsStore((s) => s.currentProjectId);
  const { t } = useTranslation();
  const isNewSessionView = props.currentView === "new-session";
  // 滚动容器（根 div）：定位会话行时用它查找目标行并 scrollIntoView
  const scrollRef = useRef<HTMLDivElement>(null);
  // 侧栏会话定位请求（打开会话时由 App 派发）：滚动到目标行并保持选中态可见
  const reveal = useSidebarRevealStore((s) => s.reveal);
  useEffect(() => {
    if (!reveal) return;
    const { sessionId, nonce } = reveal;
    const container = scrollRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(
      `[data-session-id="${sessionId}"]`,
    );
    // 目标行不存在（会话被过滤掉，如 IM 会话不在任务列表）：直接放弃本次请求。
    // nonce 守卫：仍属于当前请求才清除，避免清新发请求。
    if (!target) {
      if (useSidebarRevealStore.getState().reveal?.nonce === nonce) {
        useSidebarRevealStore.getState().clear();
      }
      return;
    }
    // block:nearest：行已可见时无滚动（侧栏直接点会话不跳动），不可见时滚到最近可视位
    const scrollNearest = () => target.scrollIntoView?.({ block: "nearest" });
    let cancelled = false;
    // 两段式滚动（仿 ExplorerPanel 的 pendingReveal）：先 rAF 等布局就绪滚一次，
    // 再等 250ms 展开动画播完后复查再滚一次，然后消费掉请求
    requestAnimationFrame(() => {
      if (cancelled) return;
      scrollNearest();
      setTimeout(() => {
        if (cancelled) return;
        // nonce 守卫：期间来了新请求则不写状态，新请求由新的 effect 运行处理
        if (useSidebarRevealStore.getState().reveal?.nonce === nonce) {
          scrollNearest();
          useSidebarRevealStore.getState().clear();
        }
      }, REVEAL_RECHECK_DELAY_MS);
    });
    return () => {
      cancelled = true;
    };
  }, [reveal]);
  // 默认工作区（系统项目）渲染在列表最顶部，与普通项目共用同一滚动容器
  const systemProject = projects.find(p => p.id === SYSTEM_PROJECT_ID);
  const userProjects = projects.filter(p => p.id !== SYSTEM_PROJECT_ID);
  return (
    <div ref={scrollRef} className="flex-1 overflow-y-auto overflow-x-hidden">
      {/* 默认工作区（无小标题，直接渲染在列表顶部） */}
      {systemProject && (
        <ProjectItem
          project={systemProject}
          sessions={sessions}
          currentSessionId={currentSessionId}
          selected={systemProject.id === currentProjectId}
          isNewSessionView={isNewSessionView}
          onSelectSession={props.onSelectSession}
          onNewSessionInProject={props.onNewSessionInProject}
          onSelectProject={props.onSelectProject}
        />
      )}
      {userProjects.length > 0 && (
        <div className="flex items-center justify-between text-[calc(11px*var(--font-scale))] font-bold text-tertiary px-2 py-1 border-t border-dashed border-hairline mt-2 uppercase tracking-wide">
          <span>{t("projectList.sectionTitle")}</span>
          <button
            onClick={props.onNewProject}
            title={t("projectList.newProjectHint")}
            aria-label={t("projectList.newProjectHint")}
            data-testid="new-project-btn"
            className="p-0.5 text-tertiary transition-colors hover:text-brand"
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
      )}
      {userProjects.map(p => (
        <ProjectItem
          key={p.id}
          project={p}
          sessions={sessions}
          currentSessionId={currentSessionId}
          selected={p.id === currentProjectId}
          isNewSessionView={isNewSessionView}
          onSelectSession={props.onSelectSession}
          onNewSessionInProject={props.onNewSessionInProject}
          onSelectProject={props.onSelectProject}
        />
      ))}
      {userProjects.length === 0 && (
        <button
          onClick={props.onNewProject}
          className="w-full text-left px-2 py-1.5 text-xs text-tertiary transition-colors hover:text-brand"
          data-testid="new-project-btn"
        >{t("projectList.newProject")}</button>
      )}
    </div>
  );
}
