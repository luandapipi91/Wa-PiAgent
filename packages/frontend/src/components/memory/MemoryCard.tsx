// MemoryCard.tsx — 记忆卡片（含行内编辑态）
import { useState } from "react";
import type { MemoryEntry, ArchivedMemory } from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";
import { KIND_I18N_KEY } from "./kind-label";

interface Props {
  entry: MemoryEntry;
  mode?: "active" | "archived";
  onEdit?: (text: string) => void;
  onArchive?: () => void;
  onRestore?: () => void;
  onPurge?: () => void;
  /** 只读展示（搜索结果卡片）：隐藏「编辑」（正文是摘要，编辑会用摘要覆盖正文）*/
  readOnly?: boolean;
  /** 展示「已归档」小徽标（搜索结果里可能含归档条目）*/
  archivedBadge?: boolean;
  /** 命中来源类型（统一混合检索）：knowledge 知识 / session 会话；缺省视为知识 */
  sourceType?: "knowledge" | "session";
  /** 检索命中标题（会话摘要/知识条目的 title），优先于 entry.title 展示 */
  hitTitle?: string;
}

export function MemoryCard({
  entry,
  mode = "active",
  onEdit,
  onArchive,
  onRestore,
  onPurge,
  readOnly = false,
  archivedBadge = false,
  sourceType,
  hitTitle,
}: Props) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(entry.text);

  const isArchived = mode === "archived";
  // 层标签：旧数据可能没有 kind（后端历史条目），拿不到映射时退回原始值
  const kindKey = KIND_I18N_KEY[entry.kind];
  const kindLabel = kindKey ? t(kindKey) : entry.kind;

  // 来源类型徽标文案：仅 sourceType 传入时渲染（knowledge/session 双通道标识）
  const sourceTypeLabel =
    sourceType === "session" ? t("memoryCard.sourceSession") : t("memoryCard.sourceKnowledge");
  // 标题槽：检索命中标题优先，否则用条目自身 title（整理器命名）
  const title = hitTitle ?? entry.title;
  // 写入来源标签：agent/ui/legacy 有 i18n 映射，其余原样展示
  const sourceKey: Record<string, string> = {
    agent: "memoryCard.sourceAgent",
    ui: "memoryCard.sourceUi",
    legacy: "memoryCard.sourceLegacy",
  };
  const sourceLabel = entry.source
    ? sourceKey[entry.source]
      ? t(sourceKey[entry.source])
      : entry.source
    : null;

  const handleSave = () => {
    onEdit?.(draft);
    setEditing(false);
  };

  const handleCancel = () => {
    setDraft(entry.text);
    setEditing(false);
  };

  return (
    <div
      className="mb-2.5 p-3.5"
      style={{
        background: "var(--surface)",
        border: editing
          ? "1px solid var(--accent)"
          : "1px solid var(--hairline)",
        borderRadius: 14,
        opacity: isArchived ? 0.75 : 1,
        boxShadow: editing ? "0 0 0 3px var(--accent-soft)" : "none",
        transition: "box-shadow 0.2s, border-color 0.2s",
      }}
      data-testid={`memory-card-${entry.id}`}
    >
      {/* 头部：作用域 + 层级 */}
      <div className="flex items-center gap-2 mb-2">
        <span className="text-[calc(10px*var(--font-scale))] text-tertiary">
          {entry.scope === "global"
            ? t("memoryCard.scopeGlobal")
            : t("memoryCard.scopeProject")}
        </span>
        <span
          className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
          style={{
            background: "var(--canvas)",
            color: "var(--text-secondary)",
          }}
          data-testid="memory-kind-badge"
        >
          {kindLabel}
        </span>
        {/* 来源类型徽标：只在检索双通道场景渲染（MemoryPage 搜索结果传 sourceType，
            缺省归一 knowledge）；saved/archived 列表不传 → 不渲染，
            避免 execution 条目被缺省「知识」误标 */}
        {sourceType !== undefined && (
          <span
            className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
            style={{
              background: "var(--canvas)",
              color: "var(--text-secondary)",
            }}
            data-testid="memory-sourcetype-badge"
          >
            {sourceTypeLabel}
          </span>
        )}
        {entry.invalidated && (
          <span
            className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
            style={{ background: "var(--hairline-strong)", color: "var(--text-secondary)" }}
            data-testid="memory-invalidated-badge"
          >
            {t("memoryCard.invalidatedBadge")}
          </span>
        )}
        {entry.locked && (
          <span
            className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
            style={{ background: "var(--hairline-strong)", color: "var(--text-secondary)" }}
            data-testid="memory-locked-badge"
          >
            {t("memoryCard.lockedBadge")}
          </span>
        )}
        {archivedBadge && (
          <span
            className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
            style={{
              background: "var(--hairline-strong)",
              color: "var(--text-secondary)",
            }}
            data-testid="memory-card-archived-badge"
          >
            {t("memoryCard.archivedBadge")}
          </span>
        )}
      </div>

      {/* 内容 / 编辑态 */}
      {editing ? (
        <>
          <textarea
            className="w-full text-[calc(12.5px*var(--font-scale))] leading-relaxed p-2.5 mb-2 outline-none"
            style={{
              background: "var(--canvas)",
              border: "1px solid var(--hairline-strong)",
              borderRadius: 10,
              color: "var(--text-primary)",
              minHeight: 60,
            }}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            data-testid="memory-edit-textarea"
          />
          <div className="flex justify-end gap-2">
            <button
              onClick={handleCancel}
              className="text-[calc(11px*var(--font-scale))] text-secondary px-2.5 py-1 rounded-md"
              style={{
                border: "1px solid var(--hairline)",
                background: "transparent",
              }}
              data-testid="memory-edit-cancel"
            >
              {t("memoryCard.cancelButton")}
            </button>
            <button
              onClick={handleSave}
              className="text-[calc(11px*var(--font-scale))] font-semibold text-white px-3.5 py-1 rounded-md"
              style={{ background: "var(--accent)", border: "none" }}
              data-testid="memory-edit-save"
            >
              {t("memoryCard.saveButton")}
            </button>
          </div>
        </>
      ) : (
        <>
          {title && (
            <p
              className="text-[calc(12px*var(--font-scale))] font-semibold text-primary m-0 mb-1"
              data-testid="memory-entry-title"
            >
              {title}
            </p>
          )}
          <p className="text-[calc(12.5px*var(--font-scale))] leading-relaxed text-primary m-0 mb-2">
            {entry.text}
          </p>
          {(entry.tags?.length || sourceLabel || (entry.useCount ?? 0) > 0) && (
            <div
              className="flex items-center flex-wrap gap-1.5 mb-2"
              data-testid="memory-entry-meta"
            >
              {(entry.tags ?? []).map((tag) => (
                <span
                  key={tag}
                  className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
                  style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
                  data-testid="memory-entry-tag"
                >
                  {tag}
                </span>
              ))}
              {sourceLabel && (
                <span
                  className="text-[calc(10px*var(--font-scale))] text-tertiary"
                  data-testid="memory-entry-source"
                >
                  {sourceLabel}
                </span>
              )}
              {(entry.useCount ?? 0) > 0 && (
                <span
                  className="text-[calc(10px*var(--font-scale))] text-tertiary"
                  data-testid="memory-entry-use-count"
                >
                  {t("memoryCard.useCount", { count: entry.useCount })}
                </span>
              )}
            </div>
          )}
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2">
              <span className="text-[calc(10.5px*var(--font-scale))] text-tertiary">
                {isArchived
                  ? t("memoryCard.archivedAt", {
                      date:
                        (entry as ArchivedMemory).archivedAt?.slice(0, 10) ?? "",
                    })
                  : (entry.updatedAt?.slice(0, 10) ?? "")}
              </span>
              {readOnly && (
                <span
                  className="text-[calc(10px*var(--font-scale))] text-tertiary"
                  data-testid="memory-card-snippet-hint"
                >
                  {t("memoryCard.snippetHint")}
                </span>
              )}
            </span>
            <div className="flex gap-1.5">
              {isArchived ? (
                <>
                  <CardButton
                    onClick={onRestore}
                    testId="memory-restore"
                    text={t("memoryCard.restoreButton")}
                    color="var(--accent)"
                    borderColor="var(--accent)"
                  />
                  <CardButton
                    onClick={onPurge}
                    testId="memory-purge"
                    text={t("memoryCard.purgeButton")}
                    color="var(--danger)"
                    borderColor="var(--danger)"
                  />
                </>
              ) : (
                <>
                  {!readOnly && (
                    <CardButton
                      onClick={() => setEditing(true)}
                      testId="memory-edit"
                      text={t("memoryCard.editButton")}
                    />
                  )}
                  <CardButton
                    onClick={onArchive}
                    testId="memory-archive"
                    text={t("memoryCard.archiveButton")}
                  />
                </>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function CardButton({
  onClick,
  testId,
  text,
  color,
  borderColor,
}: {
  onClick?: () => void;
  testId: string;
  text: string;
  color?: string;
  borderColor?: string;
}) {
  return (
    <button
      onClick={onClick}
      data-testid={testId}
      className="text-[calc(11px*var(--font-scale))] px-2.5 py-1 rounded-md"
      style={{
        color: color ?? "var(--text-secondary)",
        border: `1px solid ${borderColor ?? "var(--hairline)"}`,
        background: "transparent",
      }}
    >
      {text}
    </button>
  );
}
