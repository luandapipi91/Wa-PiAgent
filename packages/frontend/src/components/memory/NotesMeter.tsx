// NotesMeter.tsx — 备注字数与注入剩余额度（2026-12-23 后续改进）
// 用户备注是注入预算的一部分：全局 / 项目备注各 ≤ MEMORY_NOTES_MAX_CHARS（超限后端 400、前端禁保存）；
// 剩余额度 = 注入总量 − 固定开销 − 画像 − 当前项目摘要 − 另一段备注，三个数都来自 shared 常量，
// 前后端共用，不在前端各算各的。
import { MEMORY_INJECTION_MAX_CHARS, MEMORY_INJECTION_OVERHEAD_CHARS, MEMORY_NOTES_MAX_CHARS } from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";

/** 注入预算里还给这段备注剩多少字符（可为负：表示已超） */
export function notesRemaining(input: { profile: string; summary: string; otherNotes: string }): number {
	return (
		MEMORY_INJECTION_MAX_CHARS -
		MEMORY_INJECTION_OVERHEAD_CHARS -
		input.profile.length -
		input.summary.length -
		input.otherNotes.length
	);
}

export function NotesMeter({
	value,
	remaining,
	testId,
}: {
	value: string;
	remaining: number;
	testId: string;
}) {
	const { t } = useTranslation();
	const used = value.length;
	const over = used > MEMORY_NOTES_MAX_CHARS;
	return (
		<div
			className="text-[calc(10px*var(--font-scale))] mt-1"
			style={{ color: over ? "var(--danger)" : "var(--text-tertiary)" }}
			data-testid={testId}
			data-remaining={String(Math.max(remaining, 0))}
			data-over={over ? "true" : "false"}
		>
			{over
				? t("memory.notesOverLimit", { used, limit: MEMORY_NOTES_MAX_CHARS })
				: t("memory.notesMeter", { used, limit: MEMORY_NOTES_MAX_CHARS, remaining: Math.max(remaining, 0) })}
		</div>
	);
}
