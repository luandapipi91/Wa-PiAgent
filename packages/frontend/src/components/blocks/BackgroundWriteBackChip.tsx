// 后台任务回写消息的「隐式」展示——历史会话里已有的 user 形式回写消息仍能在
// 消息流里渲染为一行小字，点开才看全文（模型侧收到的是全文，见
// background-task-deliver.ts formatWriteBackText）。
// 引导槽/排队列表不再出现回写（结果走 pi 定制消息通道），面板/弹窗均不引用本组件，
// 只有 MessageList 的历史消息渲染使用。
import { useState } from "react";
import { useTranslation } from "../../i18n/useTranslation";

const RE = /^\[后台任务结束\] (bg-[A-Za-z0-9-]+)\n命令：([^\n]*)/;

/** 识别 kernel 回写文本（见 background-task-deliver.ts formatWriteBackText）；非回写返回 null */
export function parseBackgroundWriteBack(text: string): { id: string; command: string } | null {
	const m = RE.exec(text);
	return m ? { id: m[1]!, command: m[2]! } : null;
}

export function BackgroundWriteBackChip({ text }: { text: string }) {
	const [open, setOpen] = useState(false);
	const { t } = useTranslation();
	const parsed = parseBackgroundWriteBack(text);
	return (
		<div data-testid="bg-writeback-chip" className="min-w-0">
			<button
				type="button"
				data-testid="bg-writeback-toggle"
				onClick={() => setOpen((v) => !v)}
				className="inline-flex items-center gap-1.5 max-w-full text-[calc(11.5px*var(--font-scale))] text-tertiary hover:text-secondary transition-colors"
				title={parsed?.command}
			>
				<span aria-hidden>⏳</span>
				<span className="whitespace-nowrap">{t("background.writeBack.title")}</span>
				<span className="font-mono truncate">{parsed?.id ?? text.slice(0, 16)}</span>
				<span className="whitespace-nowrap">{t("background.writeBack.delivered")}</span>
				<span aria-hidden className="text-[calc(10px*var(--font-scale))]">
					{open ? "▾" : "▸"}
				</span>
			</button>
			{open && (
				<pre
					data-testid="bg-writeback-full"
					className="mt-1 p-2 rounded border border-hairline bg-surface text-[calc(11px*var(--font-scale))] font-mono text-secondary whitespace-pre-wrap break-all m-0 max-h-48 overflow-y-auto"
				>
					{text}
				</pre>
			)}
		</div>
	);
}
