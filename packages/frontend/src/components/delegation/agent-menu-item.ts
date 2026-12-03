// 由 @ 菜单选中的 agent id 反查菜单条目（DelegationDialog 的 agent prop 形状）。
// 两类口径与 ComposerInput 的 agentItems 构造一致：
//   - 命名智能体：id = displayName，卡片显示也是 displayName；
//   - 内置 subagent 类型：id = 英文 name（决定 token @[Plan]），卡片显示用中文 displayName。
import { SUBAGENT_TYPES, type AgentConfig } from "@wa-pi/shared";

/** 委派弹窗的智能体条目（与 QuickInvokeMenu.MenuItem 同构，不引入 UI 依赖） */
export interface AgentMenuItem {
	id: string;
	name: string;
	description?: string;
	avatar?: string;
	avatarColor?: string;
}

/** 由 agent id 反查菜单条目；id 未知（智能体已删除等）时用 id 原样兜底展示 */
export function findAgentMenuItem(
	list: AgentConfig[],
	id: string,
): AgentMenuItem {
	const named = list.find((a) => a.displayName === id);
	if (named)
		return {
			id: named.displayName,
			name: named.displayName,
			description: named.description,
			avatar: named.avatar,
			avatarColor: named.avatarColor,
		};
	const builtin = SUBAGENT_TYPES.find((t) => t.name === id);
	if (builtin)
		return {
			id: builtin.name,
			name: builtin.displayName,
			description: builtin.description,
			avatar: builtin.emoji,
			avatarColor: `${builtin.gradient[0]}-${builtin.gradient[1]}`,
		};
	return { id, name: id };
}
