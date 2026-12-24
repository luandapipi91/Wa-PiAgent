// ProjectMemoryPanel.tsx — 项目摘要面板（任务 10）
// 「项目摘要」= 整理器自动正文，只读；项目备注可编辑保存
// （PUT /api/memories/docs/notes，scope=project + projectId）。
// 活跃知识列表复用页面已有卡片列表（标题/摘要/tags/来源/使用次数/更新时间/状态
// 由 MemoryCard 展示），归档/恢复走既有归档 tab。
import { useState } from "react";
import { MEMORY_NOTES_MAX_CHARS } from "@wa-pi/shared";
import { useMemoryStore } from "../../store/memory";
import { useTranslation } from "../../i18n/useTranslation";
import { NotesMeter, notesRemaining } from "./NotesMeter";
import { ResetSummaryButton } from "./ResetSummaryButton";

export function ProjectMemoryPanel({ projectId }: { projectId: string }) {
	const { t } = useTranslation();
	const docs = useMemoryStore((s) => s.docs);
	const saveNotes = useMemoryStore((s) => s.saveNotes);
	const fetchDocs = useMemoryStore((s) => s.fetchDocs);
	const notesSaveState = useMemoryStore((s) => s.notesSaveState);
	const regenerating = useMemoryStore((s) => s.regenerating);
	const regenerateWindowEmpty = useMemoryStore((s) => s.regenerateWindowEmpty);
	const [draft, setDraft] = useState<string | null>(null);
	const notes = docs?.project?.notes ?? "";
	const notesValue = draft ?? notes;
	const overLimit = notesValue.length > MEMORY_NOTES_MAX_CHARS;
	const remaining = notesRemaining({
		profile: docs?.global.profile ?? "",
		summary: docs?.project?.summary ?? "",
		otherNotes: docs?.global.notes ?? "",
	});

	const handleSave = async () => {
		const ok = await saveNotes("project", projectId, notesValue);
		// 成功后回读刷新当前项目段（顺带刷新全局段，两段一并拉回）
		if (ok) fetchDocs(projectId);
	};

	return (
		<div
			className="mb-3 p-3.5"
			style={{
				background: "var(--surface)",
				border: "1px solid var(--hairline)",
				borderRadius: 14,
			}}
			data-testid="project-memory-panel"
		>
			<div className="flex items-center gap-2 mb-2">
				<span className="text-[calc(11px*var(--font-scale))] font-bold text-primary">
					{t("memory.projectPanelTitle")}
				</span>
			</div>
			{/* 自动整理正文：只读；可删除并重新生成（项目备注不受影响） */}
			{docs?.project?.summary ? (
				<div className="mb-3">
					<div className="flex justify-end mb-1">
						<ResetSummaryButton scope="project" projectId={projectId} testId="project-summary-reset" />
					</div>
					<p className="text-[calc(12px*var(--font-scale))] leading-relaxed text-primary m-0 whitespace-pre-wrap">
					{docs.project.summary}
					</p>
				</div>
			) : regenerateWindowEmpty === "project" ? (
				<p
					className="text-[calc(11px*var(--font-scale))] text-tertiary m-0 mb-3"
					data-testid="project-summary-window-empty"
				>
					{t("memory.regenerateWindowEmpty")}
				</p>
			) : regenerating === "project" ? (
				<p
					className="text-[calc(11px*var(--font-scale))] text-tertiary m-0 mb-3"
					data-testid="project-summary-regenerating"
				>
					⟳ {t("memory.regenerating")}
				</p>
			) : (
				<p
					className="text-[calc(11px*var(--font-scale))] text-tertiary m-0 mb-3"
					data-testid="project-summary-empty"
				>
					{t("memory.projectSummaryEmpty")}
				</p>
			)}

			<div className="flex items-center gap-2 mb-1.5">
				<span className="text-[calc(11px*var(--font-scale))] font-bold text-primary">
					{t("memory.notesTitle")}
				</span>
				<span className="text-[calc(10px*var(--font-scale))] text-tertiary">
					{t("memory.notesHint")}
				</span>
			</div>
			<textarea
				className="w-full text-[calc(12px*var(--font-scale))] leading-relaxed p-2.5 rounded-lg resize-none outline-none"
				style={{
					background: "var(--canvas)",
					border: `1px solid ${overLimit ? "var(--danger)" : "var(--hairline)"}`,
					color: "var(--text-primary)",
					minHeight: 56,
				}}
				placeholder={t("memory.notesPlaceholder")}
				value={notesValue}
				onChange={(e) => setDraft(e.target.value)}
				data-testid="project-notes-input"
			/>
			<NotesMeter value={notesValue} remaining={remaining} testId="project-notes-meter" />
			<div className="flex items-center justify-end gap-2 mt-1.5">
				{notesSaveState === "error" && (
					<span
						className="text-[calc(11px*var(--font-scale))]"
						style={{ color: "var(--danger)" }}
						data-testid="project-notes-error"
					>
						{t("memory.notesSaveError")}
					</span>
				)}
				<button
					type="button"
					onClick={handleSave}
					disabled={overLimit}
					className="text-[calc(11px*var(--font-scale))] font-semibold px-3 py-1 rounded-md text-white disabled:opacity-50 disabled:cursor-not-allowed"
					style={{ background: "var(--accent)", border: "none" }}
					data-testid="project-notes-save"
				>
					{t("memory.notesSave")}
				</button>
			</div>
		</div>
	);
}
