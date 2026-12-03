/**
 * 委派卡片（样式 C）：@ 智能体直达委派的草稿卡片，渲染在输入框文字区下方、
 * 工具栏上方（ComposerInput 的委派托盘中，垂直堆叠间距 6px）。
 *
 * 视觉：左侧 4px 印章红竖条 + 圆形头像缩写（agentLabel 首字）；第一行
 * 「智能体名：任务」单行省略；第二行 pill：模型（跟随主代理 / 具体型号短名）、
 * 思考强度、附带（不附带 | 附带 N 轮）、有附件时「📎 N」。
 * hover 时边框变印章红并露出右上 ×；点主体进编辑（onEdit），点 × 移除（onRemove，
 * stopPropagation 避免误触编辑）。强调色统一走 var(--brand) token——报纸主题下
 * 即印章红（styles.css 主题变量，不硬编码色值）。
 */
import type { ReactElement } from "react";
import { useTranslation } from "../../i18n/useTranslation";
import type { DelegationDraft } from "../../store/composer-prefs";

export function DelegationCard(props: {
	draft: DelegationDraft;
	onEdit: () => void;
	onRemove: () => void;
}): ReactElement {
	const { draft, onEdit, onRemove } = props;
	const { t } = useTranslation();
	// 头像缩写：agentLabel 首字（空标签兜底 "？"）
	const initial = draft.agentLabel.trim().charAt(0) || "？";
	// 模型 pill：null = 跟随会话委派设置链；具体型号取短名（providerSlug/modelId → modelId）
	const modelText = draft.model
		? (draft.model.split("/").pop() || draft.model)
		: t("delegation.card.followMain");
	// 思考 pill：null = 跟随主代理；非空直接显示档位原名（与 DelegateSelector 口径一致）
	const thinkingText = draft.thinking ?? t("delegation.card.followMain");
	// 附带 pill：0 = 不附带；>0 显示附带轮数
	const attachText =
		draft.attachRounds > 0
			? t("delegation.card.attachRounds", { count: draft.attachRounds })
			: t("delegation.card.attachNone");
	return (
		<div
			data-testid="delegation-card"
			title={t("delegation.card.edit")}
			onClick={onEdit}
			className="group relative flex items-center gap-2 rounded-md border border-hairline bg-surface-hover/60 pl-3 pr-8 py-1.5 cursor-pointer hover:border-brand transition-colors select-none"
		>
			{/* 左侧 4px 印章红竖条（var(--brand)，报纸主题即印章红） */}
			<span
				aria-hidden
				className="absolute left-0 top-0 bottom-0 w-1 bg-brand rounded-l-md"
			/>
			{/* 圆形头像缩写 */}
			<span
				data-testid="delegation-card-avatar"
				className="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-medium text-on-brand bg-brand flex-shrink-0"
			>
				{initial}
			</span>
			<div className="min-w-0 flex-1">
				{/* 第一行「智能体名：任务」单行省略 */}
				<div
					data-testid="delegation-card-title"
					className="truncate text-[calc(12px*var(--font-scale))] text-primary leading-snug"
				>
					{draft.agentLabel}：{draft.task}
				</div>
				{/* 第二行 pill：模型 / 思考 / 附带 / 附件 */}
				<div className="flex items-center gap-1 mt-0.5 text-[10px] text-secondary flex-wrap">
					<span className="px-1.5 py-px rounded-full border border-hairline bg-surface whitespace-nowrap">
						{modelText}
					</span>
					<span className="px-1.5 py-px rounded-full border border-hairline bg-surface whitespace-nowrap">
						{thinkingText}
					</span>
					<span className="px-1.5 py-px rounded-full border border-hairline bg-surface whitespace-nowrap">
						{attachText}
					</span>
					{draft.attachments.length > 0 && (
						<span className="px-1.5 py-px rounded-full border border-hairline bg-surface whitespace-nowrap">
							{t("delegation.card.attachments", {
								count: draft.attachments.length,
							})}
						</span>
					)}
				</div>
			</div>
			{/* 右上 ×：hover 露出（opacity 由 group-hover 控制，DOM 恒在保证可点击） */}
			<button
				data-testid="delegation-card-remove"
				title={t("delegation.card.remove")}
				aria-label={t("delegation.card.remove")}
				onClick={(e) => {
					// 不冒泡：点 × 只移除，不触发卡片主体的编辑
					e.stopPropagation();
					onRemove();
				}}
				className="absolute right-1.5 top-1.5 w-5 h-5 rounded-full flex items-center justify-center text-xs border-0 cursor-pointer text-tertiary hover:text-danger bg-transparent opacity-0 group-hover:opacity-100 transition-opacity"
			>
				×
			</button>
		</div>
	);
}
