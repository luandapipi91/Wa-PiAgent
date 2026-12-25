// ProfileSummaryPanel.tsx — 全局画像摘要面板（任务 10）
// 「全局画像摘要」= 整理器自动正文，只读；「我的补充」= 用户备注，展示态/编辑态两态可编辑，
// 写入走 PUT /api/memories/docs/notes（locked 语义，整理器永不改写）。
import { useMemoryStore } from "../../store/memory";
import { useTranslation } from "../../i18n/useTranslation";
import { NotesEditor } from "./NotesEditor";
import { ResetSummaryButton } from "./ResetSummaryButton";

export function ProfileSummaryPanel() {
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
			data-testid="profile-summary-panel"
		>
			<div className="flex items-center gap-2 mb-2">
				<span className="text-[calc(11px*var(--font-scale))] font-bold text-primary">
					{t("memory.profilePanelTitle")}
				</span>
				{docs?.global.profile && docs.global.profileCreatedAt != null && docs.global.profileUpdatedAt != null && (
					<span className="text-[calc(10px*var(--font-scale))] text-tertiary" data-testid="profile-summary-times">
						{t("memory.docTimes", {
							created: new Date(docs.global.profileCreatedAt).toLocaleString("zh-CN"),
							updated: new Date(docs.global.profileUpdatedAt).toLocaleString("zh-CN"),
						})}
					</span>
				)}
			</div>
			{/* 自动整理正文：只读；可删除（只删除，不触发重建；用户备注不受影响） */}
			{docs?.global.profile ? (
				<div className="mb-3">
					<div className="flex justify-end mb-1">
						<ResetSummaryButton scope="global" projectId={null} testId="profile-summary-reset" />
					</div>
					<p className="text-[calc(12px*var(--font-scale))] leading-relaxed text-primary m-0 whitespace-pre-wrap">
										{docs.global.profile}
					</p>
				</div>
			) : (
				<p
					className="text-[calc(11px*var(--font-scale))] text-tertiary m-0 mb-3"
					data-testid="profile-summary-empty"
				>
					{t("memory.profileEmpty")}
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
				scope="global"
				notes={docs?.global.notes ?? ""}
				content={{
					profile: docs?.global.profile ?? "",
					globalNotes: "",
					projectSummary: docs?.project?.summary ?? "",
					projectNotes: docs?.project?.notes ?? "",
				}}
				onSave={async (content) => {
					const ok = await saveNotes("global", null, content);
					// 成功后回读刷新（fetchDocs(null) 只刷新全局段，不碰项目段）
					if (ok) fetchDocs(null);
					return ok;
				}}
				testIdPrefix="profile"
			/>
		</div>
	);
}
