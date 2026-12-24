// ResetSummaryButton.tsx — 删除自动生成的摘要（只删除，不触发重新生成）
// 只对自动正文有效（画像 / 项目摘要）；用户备注不受影响。确认后走 store.resetSummary：
// 后端拍一版 manual 修订（删前快照，可在修订历史回滚找回）后删文档；
// 前端只回读刷新为空态，不触发整理、不轮询（之后定时整理照常按窗口生成）。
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
