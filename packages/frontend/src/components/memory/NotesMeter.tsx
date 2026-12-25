// NotesMeter.tsx — 备注字数与「还可写多少字」（2026-12-25 改口径）
// 旧实现显示「注入剩余额度约 4857 字符」：那个数减的是画像/摘要/另一段备注，
// 既没减本备注自身、也不随输入变化，且与 800 单段上限并存时自相矛盾。
// 现在统一为「本备注还能写多少字」= min(800 − 已用, 注入总预算剩余)，
// 注入剩余用 shared 的 memoryInjectionRemaining 精确计算（按实际出现的段算标题开销）。
import { MEMORY_NOTES_MAX_CHARS } from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";

export function NotesMeter({
	used,
	remaining,
	testId,
}: {
	used: number;
	remaining: number;
	testId: string;
}) {
	const { t } = useTranslation();
	const over = used > MEMORY_NOTES_MAX_CHARS;
	return (
		<div
			className="text-[calc(10px*var(--font-scale))] mt-1"
			style={{ color: over ? "var(--danger)" : "var(--text-tertiary)" }}
			data-testid={testId}
			data-remaining={String(remaining)}
			data-over={over ? "true" : "false"}
		>
			{over
				? t("memory.notesOverLimit", { used, limit: MEMORY_NOTES_MAX_CHARS })
				: t("memory.notesMeter", { used, limit: MEMORY_NOTES_MAX_CHARS, remaining })}
		</div>
	);
}
