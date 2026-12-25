// NotesEditor.tsx — 用户备注「展示态 / 编辑态」两态编辑器（2026-12-25）
// 展示态：备注按正文只读展示（空时「暂无补充」），点「编辑/添加」进入编辑态；
// 编辑态：输入框 + 字数计量（已用 X / 800 · 还可写 N 字）+ 保存 / 取消。
// 保存成功：toast「已保存」并回到展示态；失败：留在编辑态显示「保存失败，请重试」，草稿不丢。
// 编辑/保存错误状态都只属于本面板（旧实现把保存状态放 store，两个面板会互相串味）。
import { useState } from "react";
import {
	MEMORY_NOTES_MAX_CHARS,
	memoryInjectionRemaining,
	notesWritableChars,
	type MemoryInjectionContent,
} from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";
import { useToastStore } from "../../store/toast";
import { NotesMeter } from "./NotesMeter";

export function NotesEditor({
	scope,
	notes,
	content,
	onSave,
	testIdPrefix,
}: {
	/** 本段备注属于哪一段（global 全局备注 / project 项目备注） */
	scope: "global" | "project";
	/** 已保存的备注（展示态正文 / 编辑态初始值） */
	notes: string;
	/** 注入里除本段备注之外的其它内容（本段字段会被当前草稿覆盖，传入值不生效） */
	content: MemoryInjectionContent;
	/** 保存回调：返回是否成功（成功后由面板负责回读 docs） */
	onSave: (content: string) => Promise<boolean>;
	/** testid 前缀：profile / project（对应 profile-notes-input 等既有测试定位） */
	testIdPrefix: "profile" | "project";
}) {
	const { t } = useTranslation();
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [saveError, setSaveError] = useState(false);
	const [saving, setSaving] = useState(false);

	const startEdit = () => {
		setDraft(notes);
		setSaveError(false);
		setEditing(true);
	};

	const cancelEdit = () => {
		setSaveError(false);
		setEditing(false);
	};

	const handleSave = async () => {
		if (saving) return;
		setSaving(true);
		try {
			const ok = await onSave(draft);
			if (ok) {
				useToastStore.getState().add(t("memory.notesSaved"), "success");
				setEditing(false);
			} else {
				setSaveError(true);
			}
		} finally {
			setSaving(false);
		}
	};

	// 注入总预算剩余（含本备注草稿）：本段字段用草稿覆盖，其它段用已保存值
	const injectionRemaining = memoryInjectionRemaining({
		...content,
		...(scope === "global" ? { globalNotes: draft } : { projectNotes: draft }),
	});
	const overLimit = draft.length > MEMORY_NOTES_MAX_CHARS;
	const writable = notesWritableChars({ used: draft.length, injectionRemaining });
	const hasSavedNotes = notes.trim() !== "";

	if (!editing) {
		return (
			<div data-testid={`${testIdPrefix}-notes-view`}>
				{hasSavedNotes ? (
					<p
						className="text-[calc(12px*var(--font-scale))] leading-relaxed text-primary m-0 whitespace-pre-wrap"
						data-testid={`${testIdPrefix}-notes-display`}
					>
						{notes}
					</p>
				) : (
					<p
						className="text-[calc(11px*var(--font-scale))] text-tertiary m-0"
						data-testid={`${testIdPrefix}-notes-empty`}
					>
						{t("memory.notesEmpty")}
					</p>
				)}
				<div className="flex justify-end mt-1">
					<button
						type="button"
						onClick={startEdit}
						className="text-[calc(11px*var(--font-scale))] px-2.5 py-1 rounded-md border cursor-pointer"
						style={{
							borderColor: "var(--hairline)",
							color: "var(--text-secondary)",
							background: "transparent",
						}}
						data-testid={`${testIdPrefix}-notes-edit`}
					>
						{hasSavedNotes ? t("memory.notesEdit") : t("memory.notesAdd")}
					</button>
				</div>
			</div>
		);
	}

	return (
		<div data-testid={`${testIdPrefix}-notes-editor`}>
			<textarea
				className="w-full text-[calc(12px*var(--font-scale))] leading-relaxed p-2.5 rounded-lg resize-none outline-none"
				style={{
					background: "var(--canvas)",
					border: `1px solid ${overLimit ? "var(--danger)" : "var(--hairline)"}`,
					color: "var(--text-primary)",
					minHeight: 56,
				}}
				placeholder={t("memory.notesPlaceholder")}
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				autoFocus
				data-testid={`${testIdPrefix}-notes-input`}
			/>
			<NotesMeter used={draft.length} remaining={writable} testId={`${testIdPrefix}-notes-meter`} />
			<div className="flex items-center justify-end gap-2 mt-1.5">
				{saveError && (
					<span
						className="text-[calc(11px*var(--font-scale))]"
						style={{ color: "var(--danger)" }}
						data-testid={`${testIdPrefix}-notes-error`}
					>
						{t("memory.notesSaveError")}
					</span>
				)}
				<button
					type="button"
					onClick={cancelEdit}
					className="text-[calc(11px*var(--font-scale))] px-2.5 py-1 rounded-md border cursor-pointer"
					style={{
						borderColor: "var(--hairline)",
						color: "var(--text-secondary)",
						background: "transparent",
					}}
					data-testid={`${testIdPrefix}-notes-cancel`}
				>
					{t("memory.notesCancel")}
				</button>
				<button
					type="button"
					onClick={handleSave}
					disabled={overLimit || saving}
					className="text-[calc(11px*var(--font-scale))] font-semibold px-3 py-1 rounded-md text-white disabled:opacity-50 disabled:cursor-not-allowed"
					style={{ background: "var(--accent)", border: "none" }}
					data-testid={`${testIdPrefix}-notes-save`}
				>
					{t("memory.notesSave")}
				</button>
			</div>
		</div>
	);
}
