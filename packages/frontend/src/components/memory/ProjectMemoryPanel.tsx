// ProjectMemoryPanel.tsx — 项目摘要面板（任务 10）
// 「项目摘要」= 整理器自动正文，只读；项目备注展示态/编辑态两态可编辑保存
// （PUT /api/memories/docs/notes，scope=project + projectId）。
// 活跃知识列表复用页面已有卡片列表（标题/摘要/tags/来源/使用次数/更新时间/状态
// 由 MemoryCard 展示），归档/恢复走既有归档 tab。
import { useMemoryStore } from "../../store/memory";
import { useTranslation } from "../../i18n/useTranslation";
import { NotesEditor } from "./NotesEditor";
import { ResetSummaryButton } from "./ResetSummaryButton";

export function ProjectMemoryPanel({ projectId }: { projectId: string }) {
	const { t } = useTranslation();
	const docs = useMemoryStore((s) => s.docs);
	const saveNotes = useMemoryStore((s) => s.saveNotes);
	const fetchDocs = useMemoryStore((s) => s.fetchDocs);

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
				{docs?.project?.summary && docs.project.summaryCreatedAt != null && docs.project.summaryUpdatedAt != null && (
					<span className="text-[calc(10px*var(--font-scale))] text-tertiary" data-testid="project-summary-times">
						{t("memory.docTimes", {
							created: new Date(docs.project.summaryCreatedAt).toLocaleString("zh-CN"),
							updated: new Date(docs.project.summaryUpdatedAt).toLocaleString("zh-CN"),
						})}
					</span>
				)}
			</div>
			{/* 自动整理正文：只读；可删除（只删除，不触发重建；项目备注不受影响） */}
			{docs?.project?.summary ? (
				<div className="mb-3">
					<div className="flex justify-end mb-1">
						<ResetSummaryButton scope="project" projectId={projectId} testId="project-summary-reset" />
					</div>
					<p className="text-[calc(12px*var(--font-scale))] leading-relaxed text-primary m-0 whitespace-pre-wrap">
					{docs.project.summary}
					</p>
				</div>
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
			<NotesEditor
				scope="project"
				notes={docs?.project?.notes ?? ""}
				content={{
					profile: docs?.global.profile ?? "",
					globalNotes: docs?.global.notes ?? "",
					projectSummary: docs?.project?.summary ?? "",
					projectNotes: "",
				}}
				onSave={async (content) => {
					const ok = await saveNotes("project", projectId, content);
					// 成功后回读刷新当前项目段（顺带刷新全局段，两段一并拉回）
					if (ok) fetchDocs(projectId);
					return ok;
				}}
				testIdPrefix="project"
			/>
		</div>
	);
}
