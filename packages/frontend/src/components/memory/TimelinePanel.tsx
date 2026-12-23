// TimelinePanel.tsx — 原料时间线面板（任务 10，只读）
// 展示会话摘要与旧 execution 原始记录；纯只读视图，
// 不提供任何「进注入/常驻」承诺（execution 与会话原料都不再进入系统提示词）。
import { useMemoryStore } from "../../store/memory";
import { useTranslation } from "../../i18n/useTranslation";

export function TimelinePanel() {
	const { t } = useTranslation();
	const items = useMemoryStore((s) => s.timelineItems);
	const loading = useMemoryStore((s) => s.timelineLoading);
	const hasMore = useMemoryStore((s) => s.timelineHasMore);

	if (loading && items.length === 0) {
		return (
			<div data-testid="timeline-panel">
				<div className="text-center py-6 text-[calc(11px*var(--font-scale))] text-tertiary">
					{t("memory.loadMoreHint")}
				</div>
			</div>
		);
	}

	return (
		<div data-testid="timeline-panel">
			{items.length === 0 ? (
				<div
					className="text-center py-6 text-[calc(11px*var(--font-scale))] text-tertiary"
					data-testid="timeline-empty"
				>
					{t("memory.timelineEmpty")}
				</div>
			) : (
				items.map((item) => (
					<div
						key={`${item.itemType}-${item.id}`}
						className="mb-2.5 p-3.5"
						style={{
							background: "var(--surface)",
							border: "1px solid var(--hairline)",
							borderRadius: 14,
							opacity: 0.9,
						}}
						data-testid={`timeline-item-${item.itemType}-${item.id}`}
					>
						<div className="flex items-center gap-2 mb-2">
							<span
								className="text-[calc(10px*var(--font-scale))] px-1.5 py-0.5 rounded"
								style={{
									background: "var(--canvas)",
									color: "var(--text-secondary)",
								}}
								data-testid="timeline-item-type"
							>
								{item.itemType === "session"
									? t("memory.timelineSession")
									: t("memory.timelineExecution")}
							</span>
							{item.status && (
								<span className="text-[calc(10px*var(--font-scale))] text-tertiary">
									{item.status}
								</span>
							)}
							<span className="ml-auto text-[calc(10.5px*var(--font-scale))] text-tertiary">
								{new Date(item.updatedAt).toISOString().slice(0, 10)}
							</span>
						</div>
						<p className="text-[calc(12px*var(--font-scale))] leading-relaxed text-primary m-0 whitespace-pre-wrap">
							{item.summary}
						</p>
					</div>
				))
			)}
			{hasMore && (
				<div className="text-center py-3 text-[calc(11px*var(--font-scale))] text-tertiary">
					{t("memory.timelineHasMore")}
				</div>
			)}
		</div>
	);
}
