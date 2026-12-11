import { useAgentsStore } from "../store/agents";
import { useTranslation } from "../i18n/useTranslation";
import { Icon } from "./ui/Icon";

interface Props {
  onMore: () => void;
}

/** 智能体折叠栏：显示「智能体 ｜ 🔍 ｜ n ›」，点击标题或数字都打开宫格弹窗（复用 AgentGalleryModal）；
 *  放大镜是统一搜索入口（与 ⌘K 同一个面板），按 co 要求放在数字左边。 */
export function AgentListSection({ onMore }: Props) {
  const { t } = useTranslation();
  const agents = useAgentsStore((s) => s.list);
  // 标题与「数字+箭头」是两个按钮（放大镜夹在中间），共用同一套行内布局；
  // 不做整行 hover 高亮（co 2026-12-11：鼠标移上去整行浅灰底的「选中效果」太奇怪）
  const rowBtn =
    "flex items-center px-2 py-1.5 text-left cursor-pointer";
  return (
    <div className="group w-full flex items-center" data-testid="agent-list-section">
      <button
        onClick={onMore}
        className={`${rowBtn} flex-1 min-w-0 rounded-l-sm`}
        data-testid="agent-collapsed"
      >
        <span className="text-[calc(13px*var(--font-scale))] font-semibold text-secondary block min-w-0 truncate">
          {t("agentList.sectionTitle")}
        </span>
      </button>
      {/* 统一搜索入口（与 ⌘K 同一个面板）：侧栏不常驻搜索框，只留图标按钮 */}
      <button
        onClick={() =>
          window.dispatchEvent(
            new CustomEvent("wa-pi:open-palette", { detail: { mode: "all" } }),
          )
        }
        className="px-1 py-1.5 text-tertiary transition-colors hover:text-primary cursor-pointer flex-shrink-0"
        title={t("commandPalette.openSearch")}
        aria-label={t("commandPalette.openSearch")}
        data-testid="agent-search"
      >
        <Icon name="search" />
      </button>
      <button
        onClick={onMore}
        className={`${rowBtn} gap-2 flex-shrink-0 rounded-r-sm`}
        title={t("agentList.sectionTitle")}
        aria-label={t("agentList.sectionTitle")}
        data-testid="agent-collapsed-more"
      >
        <span className="bg-surface-hover rounded px-1.5 text-[calc(11px*var(--font-scale))] text-tertiary flex-shrink-0">
          {agents.length}
        </span>
        <span className="text-tertiary flex-shrink-0">›</span>
      </button>
    </div>
  );
}
