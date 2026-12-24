// ResetSummaryButton.tsx — 删除自动生成的摘要并重新生成（2026-12-23 后续改进）
// 只对自动正文有效（画像 / 项目摘要）；用户备注不受影响。确认后走 store.resetSummary：
// 后端删文档 + 标记待重生成 + 清合并游标（下次合并纳入全部已提取会话、只重写摘要），
// 前端立即触发一次整理并轮询到新摘要出现。
import { useState } from "react";
import { useMemoryStore } from "../../store/memory";
import { useToastStore } from "../../store/toast";
import { useTranslation } from "../../i18n/useTranslation";
import { ConfirmDialog } from "../ui/ConfirmDialog";

export function ResetSummaryButton({
	scope,
	projectId,
	testId,
}: {
	scope: "global" | "project";
	projectId: string | null;
	testId: string;
}) {
	const { t } = useTranslation();
	const resetSummary = useMemoryStore((s) => s.resetSummary);
	const [confirmOpen, setConfirmOpen] = useState(false);

	const onConfirm = async () => {
		setConfirmOpen(false);
		const ok = await resetSummary(scope, projectId);
		useToastStore
			.getState()
			.add(ok ? t("memory.resetSummaryDone") : t("memory.resetSummaryFailed"), ok ? "info" : "error");
	};

	return (
		<>
			<button
				type="button"
				onClick={() => setConfirmOpen(true)}
				className="text-[calc(10px*var(--font-scale))] px-2 py-0.5 rounded-md border cursor-pointer hover:bg-surface-hover"
				style={{ borderColor: "var(--hairline)", color: "var(--text-secondary)", background: "transparent" }}
				data-testid={testId}
				title={t("memory.resetSummaryHint")}
			>
				{t("memory.resetSummary")}
			</button>
			{confirmOpen && (
				<ConfirmDialog
					title={t("memory.resetSummaryConfirmTitle")}
					message={t("memory.resetSummaryConfirmMessage")}
					danger
					onConfirm={onConfirm}
					onCancel={() => setConfirmOpen(false)}
				/>
			)}
		</>
	);
}
