import { useTranslation } from "../../i18n/useTranslation";
import { filterItems } from "../../quick-invoke/trigger";
import { AgentMenuItem } from "./AgentMenuItem";

export interface AgentPickerItem {
	name: string;
	description?: string;
	avatar?: string;
	avatarColor?: string;
}

interface Props {
	items: AgentPickerItem[];
	/** 当前已选项的名字（列表项显示勾选态）；无则不勾选 */
	selectedName?: string | null;
	/** 点击列表项；点击顶部固定的「默认」项时回调空串 */
	onPick: (name: string) => void;
	query: string;
	onQueryChange: (q: string) => void;
	/** 搜索框/列表项 testid 前缀（衍生 `${prefix}-search` / `${prefix}-item-${name}` / `${prefix}-item-default`） */
	testIdPrefix: string;
	/** 列表顶部固定的「默认」项文案（如不绑定具体智能体的场景）；不传则不显示 */
	defaultLabel?: string;
	/** 挂载后自动聚焦搜索框（作为独立弹层打开时开启） */
	autoFocusSearch?: boolean;
}

/**
 * 智能体选择面板：搜索框 + 列表（列表项复用 AgentMenuItem）。
 * 从 AgentDropdown（主智能体切换器）里抽出来的纯展示受控组件，
 * 供 AgentDropdown 与输入框「派遣」智能体列表共用——两者视觉与交互完全一致。
 * 宿主负责弹层容器（定位 / 层级 / 外点关闭 / Esc），本组件只负责搜索与列表。
 */
export function AgentPickerPanel({
	items,
	selectedName,
	onPick,
	query,
	onQueryChange,
	testIdPrefix,
	defaultLabel,
	autoFocusSearch = false,
}: Props) {
	const { t } = useTranslation();
	const filtered = filterItems(
		items.map((a) => ({ item: a, name: a.name, description: a.description })),
		query,
	).map(({ item }) => item);
	// 「默认」项只在无查询词或文案本身匹配查询词时显示
	const showDefault =
		!!defaultLabel &&
		(!query || defaultLabel.toLowerCase().includes(query.toLowerCase()));

	return (
		<>
			<div className="flex items-center gap-1.5 bg-surface border border-hairline rounded-sm px-2 py-1.5 mx-0.5 mb-1 text-tertiary">
				<span aria-hidden>🔍</span>
				<input
					data-testid={`${testIdPrefix}-search`}
					value={query}
					onChange={(e) => onQueryChange(e.target.value)}
					placeholder={t("ui.agentDropdown.searchPlaceholder")}
					autoFocus={autoFocusSearch}
					className="flex-1 bg-transparent border-0 outline-none text-[calc(12px*var(--font-scale))] text-primary"
				/>
			</div>
			<div className="max-h-[280px] overflow-y-auto">
				{showDefault && (
					<AgentMenuItem
						name={defaultLabel}
						avatar="✨"
						selected={!selectedName}
						onClick={() => onPick("")}
						testId={`${testIdPrefix}-item-default`}
					/>
				)}
				{filtered.map((a) => (
					<AgentMenuItem
						key={a.name}
						name={a.name}
						description={a.description}
						avatar={a.avatar}
						avatarColor={a.avatarColor}
						selected={a.name === selectedName}
						onClick={() => onPick(a.name)}
						testId={`${testIdPrefix}-item-${a.name}`}
					/>
				))}
				{filtered.length === 0 && (
					<div className="px-3 py-3.5 text-center text-tertiary text-[calc(12px*var(--font-scale))]">
						{t("ui.agentDropdown.empty")}
					</div>
				)}
			</div>
		</>
	);
}
