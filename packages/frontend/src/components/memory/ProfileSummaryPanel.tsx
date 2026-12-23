// ProfileSummaryPanel.tsx — 全局画像摘要面板（任务 10）
// 「全局画像摘要」= 整理器自动正文，只读；「我的补充」= 用户备注，可编辑保存，
// 写入走 PUT /api/memories/docs/notes（locked 语义，整理器永不改写）。
import { useState } from "react";
import { useMemoryStore } from "../../store/memory";
import { useTranslation } from "../../i18n/useTranslation";

export function ProfileSummaryPanel() {
	const { t } = useTranslation();
	const docs = useMemoryStore((s) => s.docs);
	const saveNotes = useMemoryStore((s) => s.saveNotes);
	const fetchDocs = useMemoryStore((s) => s.fetchDocs);
	const notesSaveState = useMemoryStore((s) => s.notesSaveState);
	// null = 未开始编辑（跟随 docs.notes）；编辑中用户输入优先，docs 重拉不覆盖草稿
	const [draft, setDraft] = useState<string | null>(null);
	const notesValue = draft ?? docs?.global.notes ?? "";

	const handleSave = async () => {
		const ok = await saveNotes("global", null, notesValue);
		// 成功后回读刷新（fetchDocs(null) 只刷新全局段，不碰项目段）
		if (ok) fetchDocs(null);
	};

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
			</div>
			{/* 自动整理正文：只读 */}
			{docs?.global.profile ? (
				<p className="text-[calc(12px*var(--font-scale))] leading-relaxed text-primary m-0 mb-3 whitespace-pre-wrap">
					{docs.global.profile}
				</p>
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
			<textarea
				className="w-full text-[calc(12px*var(--font-scale))] leading-relaxed p-2.5 rounded-lg resize-none outline-none"
				style={{
					background: "var(--canvas)",
					border: "1px solid var(--hairline)",
					color: "var(--text-primary)",
					minHeight: 56,
				}}
				placeholder={t("memory.notesPlaceholder")}
				value={notesValue}
				onChange={(e) => setDraft(e.target.value)}
				data-testid="profile-notes-input"
			/>
			<div className="flex items-center justify-end gap-2 mt-1.5">
				{notesSaveState === "error" && (
					<span
						className="text-[calc(11px*var(--font-scale))]"
						style={{ color: "var(--danger)" }}
						data-testid="profile-notes-error"
					>
						{t("memory.notesSaveError")}
					</span>
				)}
				<button
					type="button"
					onClick={handleSave}
					className="text-[calc(11px*var(--font-scale))] font-semibold px-3 py-1 rounded-md text-white"
					style={{ background: "var(--accent)", border: "none" }}
					data-testid="profile-notes-save"
				>
					{t("memory.notesSave")}
				</button>
			</div>
		</div>
	);
}
