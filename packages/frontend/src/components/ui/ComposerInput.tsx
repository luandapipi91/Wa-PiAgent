import {
	useRef,
	useCallback,
	useState,
	useEffect,
	useLayoutEffect,
	useMemo,
} from "react";

/** 外部插入（文件树拖拽 / 元素拾取）携带的落点坐标 */
export interface InsertPoint {
	x?: number;
	y?: number;
}

/**
 * 解析外部插入在编辑器中的目标位置（优先级从高到低）：
 * ① 失焦前缓存的编辑器内选区 —— 对齐「先把光标放好，再把文件拖进来」的心智；
 * ② 拖拽落点（caretRangeFromPoint）—— 没有光标时按鼠标释放位置；
 * ③ null —— 调用方回退到末尾追加。
 * 缓存 range 的节点必须仍挂在文档中（输入框内容被重写/清空后 cloneRange 会失联）。
 */
export function resolveInsertRange(
	editor: HTMLElement,
	point: InsertPoint,
	cached: Range | null,
): Range | null {
	if (
		cached &&
		cached.startContainer.isConnected &&
		editor.contains(cached.startContainer)
	) {
		return cached;
	}
	if (typeof point.x === "number" && typeof point.y === "number") {
		const doc = editor.ownerDocument as Document & {
			caretRangeFromPoint?: (x: number, y: number) => Range | null;
		};
		const hit = doc.caretRangeFromPoint?.(point.x, point.y) ?? null;
		if (hit && editor.contains(hit.startContainer)) return hit;
	}
	return null;
}
import type { AttachmentDraft, ThinkingLevel } from "@wa-pi/shared";
import {
	isModelAvailable,
	resolveProviderSlug,
	SUBAGENT_TYPES,
	HOST_DELEGATION_MAX,
} from "@wa-pi/shared";
import { useTranslation } from "../../i18n/useTranslation";
import { searchFilesStream, pathToUploadUrl } from "../../fs-client";
import { useProjectsStore } from "../../store/projects";
import { useProvidersStore } from "../../store/providers";
import {
	selectAvailableSkillsForProject,
	useSkillsStore,
} from "../../store/skills";
import { useCommandsStore } from "../../store/commands";
import { useAgentsStore } from "../../store/agents";
import type { DelegationDraft } from "../../store/composer-prefs";
import { DelegationCard } from "../delegation/DelegationCard";
import { MainAgentSelector } from "./MainAgentSelector";
import { DelegateSelector } from "./DelegateSelector";
import { AttachmentChip } from "./AttachmentChip";
import { imageOrdinals } from "./attachment-labels";
import { FilePicker } from "./FilePicker";
import { Icon } from "./Icon";
import { RecordButton } from "./RecordButton";
import { ComposerTextarea } from "./ComposerTextarea";
import { ComposerResizeHandle } from "./ComposerResizeHandle";
import { useComposerHeight } from "./useComposerHeight";
import { useAttachmentInput } from "./use-attachment-input";
import { QuickInvokeMenu, type MenuItem } from "./QuickInvokeMenu";
import { AgentPickerPanel } from "./AgentPickerPanel";
import {
	detectTrigger,
	filterItems,
	type TriggerResult,
} from "../../quick-invoke/trigger";
import {
	registerAgentMeta,
	registerContactMeta,
	textToHtml,
} from "../../quick-invoke/tokens";
import { imPushToken } from "../automation/prompt-tokens";
import { ContactPickerDialog, type ImPushTarget } from "./ContactPickerDialog";
import {
	McpConnectorPickerDialog,
	type McpConnectorPick,
} from "./McpConnectorPickerDialog";
import { openFileOrPreview } from "../../open-file-preview";
import { resolveAbsolutePath } from "../blocks/FilePill";
import { useImageRevisionStore } from "../../store/image-revision";
import { useContactsStore } from "../../store/contacts";

interface Props {
	text: string;
	setText: (text: string) => void;
	model: string | null;
	setModel: (model: string) => void;
	thinking: ThinkingLevel;
	setThinking: (thinking: ThinkingLevel) => void;
	attachments: AttachmentDraft[];
	setAttachments: (
		value: AttachmentDraft[] | ((prev: AttachmentDraft[]) => AttachmentDraft[]),
	) => void;
	projectId?: string;
	sessionId: string;
	onSend: () => void;
	/** Ctrl/Cmd+Enter 引导发送回调（运行中走 steering，空闲等同普通发送）；不传则回退普通发送（Ctrl+Enter 仍=发送） */
	onSendSteer?: () => void;
	sendDisabled?: boolean;
	disabled?: boolean;
	placeholder?: string;
	isRunning?: boolean;
	isNewSession?: boolean;
	/** @ 选中智能体时回调（参数为智能体 name） */
	onAgentMention?: (name: string) => void;
	/** 当前主智能体 displayName，用于过滤 @ 候选菜单（只显示其 askTo 名单内 + 排除自身） */
	currentAgentName?: string;
	/** 会话 prefs 是否已加载完（未加载完时禁止 MainAgentSelector auto-select，防覆盖存储值） */
	modelAutoSelectEnabled?: boolean;
	/** 会话级委派设置：当前委派模型（undefined/null = 跟随主代理） */
	delegateModel?: string | null;
	/** 会话级委派设置：当前委派思考强度（undefined/null = 跟随主代理） */
	delegateThinking?: ThinkingLevel | null;
	/** 委派两栏修改回调（字段级 patch 原样透传，写入 store 由调用方负责）；未传时面板仍可交互但回调静默 */
	onDelegateChange?: (patch: {
		model?: string | null;
		thinking?: ThinkingLevel | null;
	}) => void;
	/** @ 智能体直达委派的卡片草稿（存在时输入框锁定 + 托盘渲染卡片）；缺省视为 [] */
	delegations?: DelegationDraft[];
	/** 委派卡片增删回调（删卡片时透传过滤后列表；持久化由调用方负责）；未传时删除静默 */
	onDelegationsChange?: (next: DelegationDraft[]) => void;
	/** 点卡片「编辑」回调（由 Composer 传入打开委派弹窗；托盘不自行改列表，任务 13 接线） */
	onEditDelegation?: (draft: DelegationDraft) => void;
}

/** 未传 onDelegateChange 时的静默 fallback（保持 DelegateSelector onChange 必填契约） */
const noopDelegateChange = () => {};

export function ComposerInput({
	text,
	setText,
	model,
	setModel,
	thinking,
	setThinking,
	attachments,
	setAttachments,
	projectId,
	sessionId,
	onSend,
	onSendSteer,
	sendDisabled,
	disabled,
	placeholder,
	onAgentMention,
	currentAgentName,
	isRunning,
	isNewSession,
	modelAutoSelectEnabled,
	delegateModel,
	delegateThinking,
	onDelegateChange,
	delegations,
	onDelegationsChange,
	onEditDelegation,
}: Props) {
	const fileInputRef = useRef<HTMLInputElement>(null);
	const textareaRef = useRef<HTMLDivElement | null>(null);
	// 根容器 ref：显式入口列表的外点关闭判定（点容器外才关，菜单/锚点都在容器内）
	const containerRef = useRef<HTMLDivElement | null>(null);
	// 编辑器内最后一次选区（失焦后仍可用）：拖拽时点文件树会让输入框失焦，
	// 但用户的心智是「先把光标放在目标位置，再把文件拖进来」——插入位置以它为准。
	const lastRangeRef = useRef<Range | null>(null);
	const {
		height: composerHeight,
		setHeight: setComposerHeight,
		resetHeight,
	} = useComposerHeight();
	// 附件输入（回形针选择/拖入/粘贴/文件树）逻辑已抽入 useAttachmentInput 共用 hook，
	// 行为与抽取前一致；委派弹窗后续复用同一 hook
	const att = useAttachmentInput({
		projectId,
		sessionId,
		attachments,
		setAttachments,
	});
	const [sendImOpen, setSendImOpen] = useState(false);
	// 「连接器」命令的 MCP 选择弹窗（本地 state，与 send-im 同构，不走 window 事件）
	const [mcpPickerOpen, setMcpPickerOpen] = useState(false);
	const uploading = att.pendingUploads > 0;
	const { t } = useTranslation();

	// === @ 智能体直达委派（任务 12/1）：锁定态 / 满额态 / 触发阻断提示 ===
	const delegationList = delegations ?? [];
	// 锁定：已有委派卡片 → 编辑器 contenteditable=false（真实浏览器下输入法/键盘/粘贴一律写不进），
	// 文字置灰但可选中复制；依赖 beforeinput 逐事件拦截的旧方案在真实浏览器/IME 下不可靠，已废弃
	const delegationLocked = delegationList.length > 0;
	// 满额：达到 HOST_DELEGATION_MAX → 「+」卡片不渲染、@ 不再弹选择器（不展示文字提示）
	const delegationAtMax = delegationList.length >= HOST_DELEGATION_MAX;
	// 锁定态下拖入/粘贴文件的冲突提示（渲染条件叠加 locked：删除卡片解锁后提示随之消失）
	const [delegateAttachmentBlocked, setDelegateAttachmentBlocked] = useState(false);
	// 图片序号（仅图片计数）：剪贴板图片都被命名为 image.png，展示层用「图片1/图片2」区分
	const imageOrdinalList = useMemo(() => imageOrdinals(attachments), [attachments]);
	// 标注保存后 revision 变化 → 缩略图换 URL，避开浏览器对同路径图片的缓存
	const imageRevisions = useImageRevisionStore((s) => s.revisions);
	// 附件选择器默认定位到当前项目目录（cwd），方便就近选取项目内文件
	const projectCwd = useProjectsStore(
		(s) => s.projects.find((p) => p.id === projectId)?.cwd,
	);

	// === Quick Invoke 状态 ===
	const [highlightedIndex, setHighlightedIndex] = useState(-1);
	const [fileResults, setFileResults] = useState<MenuItem[]>([]);
	const [dismissed, setDismissed] = useState(false);
	const cancelSearchRef = useRef<(() => void) | null>(null);
	// 智能体列表的「显式打开」锚点（「+」卡片 / 工具栏派遣按钮）：非 null 时渲染独立列表；
	// 与 @ 触发的列表互斥（同时只开一个），Esc/外点/输入变化时关闭
	const [agentMenuAnchor, setAgentMenuAnchor] = useState<
		"plus" | "toolbar" | null
	>(null);
	const [explicitQuery, setExplicitQuery] = useState("");
	// 显式列表锚点定位：量入口（派遣按钮 / 「+」卡片）相对根容器的坐标，
	// 菜单 absolute 渲染在根容器（根容器 relative 且不受圆角盒 overflow-hidden 裁剪），
	// 底边贴入口顶边、左边缘对齐入口左边缘
	const delegateBtnRef = useRef<HTMLButtonElement | null>(null);
	const addCardRef = useRef<HTMLButtonElement | null>(null);
	const [agentMenuPos, setAgentMenuPos] = useState<{
		bottom: number;
		left: number;
	} | null>(null);
	// useLayoutEffect：paint 前定位，避免菜单一帧闪现在默认位置
	useLayoutEffect(() => {
		if (agentMenuAnchor === null) {
			setAgentMenuPos(null);
			return;
		}
		const root = containerRef.current;
		const entry =
			agentMenuAnchor === "toolbar"
				? delegateBtnRef.current
				: addCardRef.current;
		if (!root || !entry) return;
		const rootRect = root.getBoundingClientRect();
		const entryRect = entry.getBoundingClientRect();
		setAgentMenuPos({
			bottom: rootRect.height - (entryRect.top - rootRect.top),
			left: entryRect.left - rootRect.left,
		});
	}, [agentMenuAnchor]);
	// 每次打开显式列表都从空查询开始
	useEffect(() => {
		setExplicitQuery("");
	}, [agentMenuAnchor]);

	const allSkills = useSkillsStore((s) => s.allSkills);
	// 当前会话所属项目的实际可用技能（排除他项目技能与同名被遮蔽者，与会话实际传给 pi 的技能一致）。
	// 优先用 projectId prop（会话/新会话面板选中的项目——新会话面板的项目选择是局部 state，
	// 不写回 store），仅在未传时回退 store 的当前项目。
	const currentProjectId = useProjectsStore((s) => s.currentProjectId);
	const effectiveProjectId = projectId ?? currentProjectId;
	const availableSkills = useMemo(
		() => selectAvailableSkillsForProject(allSkills, effectiveProjectId),
		[allSkills, effectiveProjectId],
	);
	const allAgents = useAgentsStore((s) => s.list);
	// pi 运行时 slash 命令（插件贡献 / prompt 模板；skill 类已在 store 过滤）
	const piCommands = useCommandsStore((s) => s.commands);

	// sessionId 变化时拉取该会话可用的 pi 命令（extensionRunner 是 per-session 的）
	// 新会话页面传入 projectId/currentAgentName 让后端自动创建 session + 启动 pi 进程
	useEffect(() => {
		if (sessionId)
			useCommandsStore
				.getState()
				.load(sessionId, projectId || undefined, currentAgentName || undefined);
	}, [sessionId, projectId, currentAgentName]);

	// 挂载时拉取联系人并注册 chip 渲染 meta（历史消息里的 chip-im 依赖注册表；
	// store 内部做 loadContacts → 注册，重复调用幂等）
	useEffect(() => {
		void useContactsStore.getState().loadContacts();
	}, []);

	// 检测当前 text 的触发状态。
	// @ 智能体触发（委派直达规则，任务 12）仅当「整框只有 @查询词且无附件」时生效：
	// - 附件存在同样算「有内容」（发附件的普通消息流程，不允许混入委派卡片）
	// - 已有委派卡片且达到 HOST_DELEGATION_MAX 时 @ 不再弹选择器
	// 其余情况若末尾仍是 @查询词（前面有文字/附件），触发被阻断并显示 delegateBlockedHint
	// （由下方 agentTriggerBlocked 派生；@ 被删掉或补上空格后提示自然消失）
	const trigger: TriggerResult | null = useMemo(
		() => {
			const detected = detectTrigger(text);
			if (detected?.type !== "agent") return detected;
			if (delegationAtMax) return null;
			if (/^@\S*$/.test(text) && attachments.length === 0) return detected;
			return null;
		},
		[text, attachments.length, delegationAtMax],
	);

	// @ 触发被内容阻断：末尾是 @查询词但触发未生效（@ 前有文字，或有附件）。
	// 满额态 @ 不触发选择器，也不显示 blocked 提示（满额不展示任何文字提示）。
	// 函数式 chip token（@use-mcp(...) / @im-push-to(...)）是程序插入的点名标记，
	// 不是用户的 @ 委派意图——判定前先移除，否则 token 尾部无空格时（contenteditable
	// 还原会吞尾部空格）会被误判为「末尾 @查询词」而误报提示
	const agentTriggerBlocked = useMemo(() => {
		const withoutFnTokens = text
			.replace(/@use-mcp\([^)]*\)/g, " ")
			.replace(/@im-push-to\([^)]*\)/g, " ");
		if (!/@\S*$/.test(withoutFnTokens)) return false;
		return trigger?.type !== "agent";
	}, [text, trigger]);
	// 触发类型
	const triggerType = trigger?.type ?? null;

	// text 变化时重置 dismissed（让面板有机会在新一次触发时再次出现），
	// 并关闭显式入口列表（用户转向输入 = 放弃菜单）
	useEffect(() => {
		setDismissed(false);
		setAgentMenuAnchor(null);
	}, [text]);

	// 显式入口列表的 Esc / 外点关闭：菜单与两个锚点都在根容器内，点容器外才关；
	// 点锚点本身由 onClick 的 toggle 逻辑处理，点菜单项由 onSelect 处理
	useEffect(() => {
		if (agentMenuAnchor === null) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setAgentMenuAnchor(null);
		};
		const onMouseDown = (e: MouseEvent) => {
			const root = containerRef.current;
			if (root && e.target instanceof Node && root.contains(e.target)) return;
			setAgentMenuAnchor(null);
		};
		document.addEventListener("keydown", onKeyDown);
		document.addEventListener("mousedown", onMouseDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("mousedown", onMouseDown);
		};
	}, [agentMenuAnchor]);

	// 文件搜索：# 触发且有 projectCwd 时调用 searchFilesStream
	useEffect(() => {
		if (triggerType !== "file" || !projectCwd) {
			setFileResults([]);
			return;
		}
		// 取消上一次搜索
		cancelSearchRef.current?.();
		cancelSearchRef.current = null;

		const query = trigger!.query;
		const cancel = searchFilesStream(
			query,
			{ roots: [projectCwd], maxResults: 50 },
			{
				onProgress: (matches) => {
					setFileResults(
						matches.map((m) => ({
							id: m.path,
							name: m.name,
							path: m.path.startsWith(projectCwd)
								? m.path.slice(projectCwd.length + 1)
								: m.path,
							isDir: m.isDir,
						})),
					);
				},
				onDone: () => {},
			},
		);
		cancelSearchRef.current = cancel;
		return () => {
			cancel();
		};
	}, [triggerType, trigger?.query, projectCwd]);

	// @ 候选菜单无内容的根因：askTo 本身为空 vs 查询无匹配（用于 emptyText 提示文案区分）
	const agentAskToEmpty = useMemo(() => {
		if (triggerType !== "agent") return false;
		const primaryConfig = allAgents.find(
			(a) => a.displayName === currentAgentName,
		);
		if (!primaryConfig) return false; // 当前智能体不在列表中，不算 askTo 为空
		return primaryConfig.partners.askTo.length === 0;
	}, [triggerType, allAgents, currentAgentName]);

	// @ 智能体候选（与 @ 列表同源，无查询词）：askTo 名单内 + 排除自身 + 内置 subagent。
	// @ 触发与显式入口（「+」卡片 / 派遣按钮）共用同一候选集，只差查询词过滤
	const agentCandidates: MenuItem[] = useMemo(() => {
		const primaryConfig = allAgents.find(
			(a) => a.displayName === currentAgentName,
		);
		const askToSet = new Set(primaryConfig?.partners?.askTo ?? []);
		const namedItems: MenuItem[] = allAgents
			.filter(
				(a) =>
					askToSet.has(a.displayName) && a.displayName !== currentAgentName,
			)
			.map((agent) => ({
				id: agent.displayName,
				name: agent.displayName,
				description: agent.description,
				avatar: agent.avatar,
				avatarColor: agent.avatarColor,
			}));
		// 内置 subagent 类型：所有主智能体可见，按中文 displayName 模糊匹配
		// 卡片显示用中文 displayName，但 token 插入用英文 name（@[Plan]）——
		// 与 delegate 工具/提示词里的内置类型名一致，避免 LLM 把中文名误当成命名智能体
		const builtinItems: MenuItem[] = SUBAGENT_TYPES.map((t) => ({
			id: t.name, // 英文 name → 决定 token @[Plan]
			name: t.displayName, // 中文 → 卡片显示文本
			description: t.description,
			avatar: t.emoji,
			avatarColor: `${t.gradient[0]}-${t.gradient[1]}`,
		}));
		return [...namedItems, ...builtinItems];
	}, [allAgents, currentAgentName]);

	// @ 智能体列表过滤（查询词来自触发文本）：与 @ 列表同源 candidate + filterItems
	const agentItems: MenuItem[] = useMemo(() => {
		if (triggerType !== "agent") return [];
		return filterItems(agentCandidates, trigger!.query);
	}, [triggerType, trigger, agentCandidates]);

	// $ 技能列表过滤
	const skillItems: MenuItem[] = useMemo(() => {
		if (triggerType !== "skill") return [];
		const filtered = filterItems(availableSkills, trigger!.query);
		return filtered.map((s) => ({
			id: s.name,
			name: s.name,
			description: s.description,
			source: s.source,
		}));
	}, [triggerType, trigger, availableSkills]);

	// / 命令菜单：前端 handler 命令 + pi 框架命令 + pi 动态命令(插件/prompt) + 技能
	const commandItems: MenuItem[] = useMemo(() => {
		if (triggerType !== "command") return [];
		const q = trigger!.query;
		// 前端有 handler 的命令（选中执行动作，优先级最高）
		// 注：「连接器」置顶（用户裁决 2026-12-14：/ 菜单第一位），「发送给 IM 联系人」紧随其后
		const builtinCommands: MenuItem[] = [
			{
				// 「连接器」第一位（用户裁决 2026-12-14）
				id: "cmd:mcp",
				name: t("composer.cmdMcp"),
				description: t("composer.cmdMcpDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
				// 与 send-im 同款：仅运行中禁用，避免运行中插入命令干扰
				disabled: isRunning,
			},
			{
				id: "cmd:send-im",
				name: t("composer.cmdSendIm"),
				description: t("composer.cmdSendImDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
				// 新建会话也可用：推送走全局执行器（channelManager 长连接），不依赖会话状态；
				// 仅运行中禁用（与 reload/compact 一致，避免运行中插入命令干扰）
				disabled: isRunning,
			},
			{
				id: "cmd:settings",
				name: t("composer.cmdSettings"),
				description: t("composer.cmdSettingsDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
			},
			{
				id: "cmd:agents",
				name: t("composer.cmdAgents"),
				description: t("composer.cmdAgentsDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
			},
			{
				id: "cmd:skills",
				name: t("composer.cmdSkills"),
				description: t("composer.cmdSkillsDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
			},
			{
				id: "cmd:reload",
				name: t("composer.cmdReload"),
				description: t("composer.cmdReloadDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
				disabled: isRunning || isNewSession,
			},
			{
				id: "cmd:compact",
				name: t("composer.cmdCompact"),
				description: t("composer.cmdCompactDesc"),
				source: { type: "builtin", name: t("composer.sourceCommand") },
				disabled: isRunning || isNewSession,
			},
		];
		// pi 框架内置命令（选中后发 /命令名 给 pi 解析执行）。
		// 来源：pi 的 BUILTIN_SLASH_COMMANDS，去掉已有前端 handler 的(settings/reload)，
		// 以及在 GUI 下无意义或有破坏性的(quit 会让 pi 进程退出)。
		// 注：pi 升级新增内置命令时需同步此表（频率极低）。
		const PI_FRAMEWORK_COMMANDS: { name: string; description: string }[] = [
			// { name: "model", description: "选择模型" },
			// { name: "scoped-models", description: "启用/禁用 Ctrl+P 模型循环" },
			// { name: "export", description: "导出会话（HTML/JSONL）" },
			// { name: "import", description: "从 JSONL 导入并恢复会话" },
			// { name: "share", description: "以 GitHub gist 分享会话" },
			// { name: "copy", description: "复制最近一条 AI 消息到剪贴板" },
			// { name: "name", description: "设置会话显示名" },
			// { name: "session", description: "查看会话信息与统计" },
			// { name: "changelog", description: "查看更新日志" },
			// { name: "hotkeys", description: "查看所有快捷键" },
			// { name: "fork", description: "从历史消息创建分支" },
			// { name: "clone", description: "在当前位置复制会话" },
			// { name: "tree", description: "导航会话树（切换分支）" },
			// { name: "trust", description: "保存项目信任决策" },
			// { name: "login", description: "配置 provider 认证" },
			// { name: "logout", description: "移除 provider 认证" },
			// { name: "new", description: "开始新会话" },
			// { name: "compact", description: "手动压缩会话上下文" },
			// { name: "resume", description: "恢复其他会话" },
		];
		const frameworkItems: MenuItem[] = PI_FRAMEWORK_COMMANDS.map((c) => ({
			id: `pi:${c.name}`,
			name: c.name,
			description: c.description,
			source: { type: "builtin", name: "pi" },
		}));
		// pi 动态命令（插件贡献如 /goal、prompt 模板）— 来自 pi 运行时，完全动态
		const dynamicItems: MenuItem[] = piCommands.map((c) => ({
			id: `pi:${c.name}`,
			name: c.name,
			description: c.description,
			source:
				c.source === "extension"
					? { type: "extension" as const, name: t("composer.sourcePlugin") }
					: c.source === "prompt"
						? { type: "builtin" as const, name: "prompt" }
						: { type: "builtin" as const, name: "pi" },
		}));
		// 技能列表（支持 / 触发技能引用）
		const filteredSkills = filterItems(availableSkills, q);
		const skillEntries: MenuItem[] = filteredSkills.map((s) => ({
			id: s.name,
			name: s.name,
			description: s.description,
			source: s.source,
		}));
		// 根据查询过滤命令
		const filteredCommands = q
			? filterItems(builtinCommands, q)
			: builtinCommands;
		const filteredPi = q
			? filterItems([...frameworkItems, ...dynamicItems], q)
			: [...frameworkItems, ...dynamicItems];
		return [...filteredCommands, ...filteredPi, ...skillEntries];
	}, [triggerType, trigger, availableSkills, piCommands, isRunning, isNewSession, t]);

	// 当前面板列表项
	const menuItems =
		triggerType === "agent"
			? agentItems
			: triggerType === "file"
				? fileResults
				: triggerType === "skill"
					? skillItems
					: triggerType === "command"
						? commandItems
						: [];

	// 面板是否打开：有触发类型且未被 Esc 关闭；显式入口列表打开时压制（互斥，同时只开一个）
	const menuOpen = triggerType !== null && !dismissed && agentMenuAnchor === null;

	// highlightedIndex 重置（触发类型或查询变化时；menuItems.length 变化覆盖异步文件结果到达场景）
	useEffect(() => {
		setHighlightedIndex(menuItems.length > 0 ? 0 : -1);
	}, [triggerType, trigger?.query, menuItems.length]);

	// 持续缓存编辑器内的选区（含折叠光标）：selectionchange 在失焦时也会触发，
	// 此时选区已跑到文件树等容器里，用 contains 判定跳过——缓存保留最后一次编辑器内位置。
	useEffect(() => {
		const onSelectionChange = () => {
			const editor = textareaRef.current;
			const sel = window.getSelection();
			if (!editor || !sel || sel.rangeCount === 0) return;
			const range = sel.getRangeAt(0);
			if (!editor.contains(range.commonAncestorContainer)) return;
			lastRangeRef.current = range.cloneRange();
		};
		document.addEventListener("selectionchange", onSelectionChange);
		return () =>
			document.removeEventListener("selectionchange", onSelectionChange);
	}, []);

	// 监听文件树拖拽释放的 @提及事件：插到编辑器光标处，无光标时按落点，最后兜底追加末尾
	useEffect(() => {
		const onInsert = (e: Event) => {
			const detail = (e as CustomEvent).detail as
				| { text: string; x?: number; y?: number }
				| undefined;
			if (!detail?.text) return;
			const token = detail.text;
			const editor = textareaRef.current;
			const range = editor
				? resolveInsertRange(editor, detail, lastRangeRef.current)
				: null;
			if (editor && range) {
				editor.focus();
				const sel = window.getSelection();
				sel?.removeAllRanges();
				sel?.addRange(range);
				// 与粘贴同一条链路：insertHTML 由浏览器负责把光标停在插入内容之后、保留 undo 栈，
				// 原生插入触发的 input 事件再经 extractText 同步 state（token 由 textToHtml 渲染成 chip）。
				if (document.execCommand("insertHTML", false, textToHtml(token))) {
					// 原光标位置已被新内容占据，下一次插入不应复用它
					lastRangeRef.current = null;
					return;
				}
			}
			// 兜底：无缓存光标 / 落点不在编辑器内 / 浏览器不支持 execCommand → 末尾追加
			setText(text + token);
		};
		window.addEventListener("wa-pi:insert-mention", onInsert as EventListener);
		return () =>
			window.removeEventListener(
				"wa-pi:insert-mention",
				onInsert as EventListener,
			);
	}, [text, setText]);

	// cmd+k 全局命令面板联动：面板里的「连接器」/「发送给 IM 联系人」命令经 window
	// 事件打开本组件的弹窗（弹窗 onPick 依赖输入框插入逻辑，无法搬到面板）。
	// 收到事件时若 / 菜单已开先关闭（setDismissed），再打开对应弹窗。
	useEffect(() => {
		const openMcpPicker = () => {
			setDismissed(true);
			setMcpPickerOpen(true);
		};
		const openSendIm = () => {
			setDismissed(true);
			setSendImOpen(true);
		};
		window.addEventListener("wa-pi:open-mcp-picker", openMcpPicker);
		window.addEventListener("wa-pi:open-send-im", openSendIm);
		return () => {
			window.removeEventListener("wa-pi:open-mcp-picker", openMcpPicker);
			window.removeEventListener("wa-pi:open-send-im", openSendIm);
		};
	}, []);

	// 粘贴入口：文件 / 超 30 行长文本由 hook 的 handlePaste 处理（返回 true = 已处理，
	// 内部已 preventDefault），跳过文本粘贴逻辑；富文本粘贴净化仍留在此处——
	// 它要把 textToHtml 产物插到编辑器光标处，依赖组件内光标状态，无法搬进 hook。
	const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
		// 委派锁定态（已有卡片）：粘贴一律拦截——含文件 → 阻止 + 附件冲突提示；
		// 纯文本 → 仅阻止（锁定语义：卡片存在时只允许 @ 触发进入）
		if (delegationLocked) {
			e.preventDefault();
			if (e.clipboardData.files.length > 0) {
				setDelegateAttachmentBlocked(true);
			}
			return;
		}
		if (att.handlePaste(e)) return;
		// 富文本粘贴净化：contenteditable 默认会把剪贴板 HTML（带网页样式）插入 DOM。
		// 这里拦截，改为在光标处原生插入 textToHtml 渲染产物（token 立即 chip 化、源样式丢弃），
		// 而非拼接 text 走 setText 全量重写——重写会把光标强推到输入框末尾，
		// 且清空原生 undo 栈。原生插入后光标自然停在粘贴内容之后，粘贴可 Ctrl+Z 撤销；
		// 后续 input 事件照常经 extractText 同步 state。
		const getData = (type: string) =>
			typeof e.clipboardData.getData === "function"
				? e.clipboardData.getData(type)
				: "";
		const plainText = getData("text/plain");
		if (getData("text/html")) {
			e.preventDefault();
			document.execCommand("insertHTML", false, textToHtml(plainText));
		}
	};

	// 委派锁定态的拖放拦截：含文件 → 阻止 + 附件冲突提示（提示与粘贴共用）；
	// 无文件拖放同样阻止（防止文本拖入破坏锁定态），但不弹提示
	const handleDropLocked = (e: React.DragEvent<HTMLDivElement>) => {
		if (!delegationLocked) {
			att.handleDrop(e);
			return;
		}
		e.preventDefault();
		if ((e.dataTransfer?.files?.length ?? 0) > 0) {
			setDelegateAttachmentBlocked(true);
		}
	};

	// model 必须真实存在于当前 providers 中：prefs 里可能残留已删除 provider 的过期 model，
	// 仅判"非 null"会让"未配置模型"状态下消息照样发出（后端才报错）。
	const providers = useProvidersStore((s) => s.providers);
	// 委派面板的模型列表：与 MainAgentSelector 同源同形状（id = "providerSlug/modelId"，
	// label = "providerName/modelId"），保证委派面板与主模型下拉选项一致
	const delegateModels = useMemo(() => {
		const slugs: string[] = [];
		return providers.flatMap((p) => {
			const slug = resolveProviderSlug(p, slugs);
			slugs.push(slug);
			return p.models.map((m) => ({
				id: `${slug}/${m.id}`,
				label: `${p.name}/${m.id}`,
			}));
		});
	}, [providers]);
	// 附件即可独立成消息：空文字 + 附件可发；纯空格且无附件仍拦截。
	// 委派卡片也算内容（任务 13）：仅卡片可发送；卡片存在时文字被锁定，二者不共存
	const canSend =
		!sendDisabled &&
		!disabled &&
		(!!text.trim() || attachments.length > 0 || delegationList.length > 0) &&
		isModelAvailable(model, providers);

	// 选中项处理：生成 chip token 插入 text，替换末尾的触发符 + 查询文本
	const handleSelect = useCallback(
		(item: MenuItem) => {
			// 禁用项不响应
			if (item.disabled) return;
			// / 命令触发选中内置命令（如系统设置）时执行动作而非插入 token
			if (triggerType === "command" && item.id.startsWith("cmd:")) {
				setDismissed(true);
				const cmd = item.id.slice(4); // 去掉 "cmd:" 前缀
				// 压缩上下文：插入 /[compact] chip（可追加自定义指令），发送时展开为 /compact
				if (cmd === "compact") {
					const token = "/[compact] ";
					if (trigger) {
						const triggerRe = new RegExp(
							`/${trigger.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
						);
						setText(text.replace(triggerRe, token));
					} else {
						setText(token);
					}
					return;
				}
				// 清除输入框中的 / 命令文本
				if (trigger) {
					const triggerRe = new RegExp(
						`/${trigger.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
					);
					setText(text.replace(triggerRe, ""));
				}
				if (cmd === "settings") {
					window.dispatchEvent(new CustomEvent("wa-pi:open-settings"));
				} else if (cmd === "agents") {
					window.dispatchEvent(new CustomEvent("wa-pi:open-gallery"));
				} else if (cmd === "skills") {
					window.dispatchEvent(new CustomEvent("wa-pi:open-settings-skills"));
				} else if (cmd === "reload") {
					window.dispatchEvent(new CustomEvent("wa-pi:reload-config"));
				} else if (cmd === "send-im") {
					// 打开联系人选择弹窗（本地 state，不走 window 事件）；
					// / 触发文本已在上方统一清除
					setSendImOpen(true);
				} else if (cmd === "mcp") {
					// 打开连接器选择弹窗（本地 state，不走 window 事件）；
					// / 触发文本已在上方统一清除
					setMcpPickerOpen(true);
				}
				return;
			}
			// pi 命令（如 /compact /goal）
			if (triggerType === "command" && item.id.startsWith("pi:")) {
				const cmdName = item.id.slice(3); // 去掉 "pi:" 前缀
				// 插件命令：插入 /[命令名] chip token 到输入框，用户可继续输入参数
				if (item.source?.type === "extension") {
					setDismissed(true);
					if (trigger) {
						const triggerRe = new RegExp(
							`/${trigger.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
						);
						setText(text.replace(triggerRe, `/[${cmdName}] `));
					} else {
						setText(`/[${cmdName}] `);
					}
					return;
				}
				// 框架命令 / prompt 模板：清除 / 触发文本，发送到后端执行
				setDismissed(true);
				if (trigger) {
					const triggerRe = new RegExp(
						`/${trigger.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
					);
					setText(text.replace(triggerRe, ""));
				}
				window.dispatchEvent(
					new CustomEvent("wa-pi:pi-command", {
						detail: { text: `/${cmdName}` },
					}),
				);
				return;
			}
			// @ 智能体 + 已传 onAgentMention：委派直达模式（任务 12）——
			// 不插 @[id] token，清空输入框，回调上层（由 Composer 打开委派弹窗）；
			// 未传时走下方原有路径（插入 token，普通 @提及流程不变）
			if (triggerType === "agent" && onAgentMention) {
				onAgentMention(item.id);
				setText("");
				return;
			}
			const token =
				triggerType === "agent"
					? `@[${item.id}]`
					: triggerType === "file"
						? `#[${item.path ?? item.name}]`
						: triggerType === "command"
							? `$[${item.id}]` // / 触发选中技能时插入 $[技能名] token
							: `$[${item.name}]`;
			if (triggerType === "agent") {
				// item.id 是英文 type name（内置 subagent，如 "Plan"）或 displayName（命名智能体）。
				// 对内置 subagent，item.name 是中文 displayName，传入让 chip 显示中文名而非英文 token。
				registerAgentMeta(item.id, {
					avatar: item.avatar,
					avatarColor: item.avatarColor,
					displayName: item.name,
				});
			}
			// 技能触发符支持 $ 和 ¥，命令触发符为 /，从文本末尾检测实际使用的符号
			const triggerSymbol =
				triggerType === "agent"
					? "@"
					: triggerType === "file"
						? "#"
						: triggerType === "command"
							? "/"
							: ((text.match(/(?:^|\s)([¥$])[^\s]*$/) ?? [])[1] ?? "$");
			const query = trigger?.query ?? "";
			// 从 text 末尾去掉触发符 + 查询文本，替换为 chip token + 空格
			const triggerRe = new RegExp(
				`${triggerSymbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
			);
			const newText = triggerRe.test(text)
				? text.replace(triggerRe, token + " ")
				: text + token + " "; // fallback：直接追加
			setText(newText);
			if (triggerType === "agent") onAgentMention?.(item.id);
		},
		[triggerType, trigger, text, setText, onAgentMention],
	);

	// 联系人弹窗确认：注册全部 chip 渲染 meta + 插入多个 @im-push-to token（与自动化任务同构）
	const handleSendImPick = useCallback(
		(targets: ImPushTarget[]) => {
			for (const target of targets) {
				registerContactMeta(target.contactId, {
					label: target.label,
					kind: target.kind,
				});
			}
			const tokens = targets
				.map((target) => imPushToken(target.channelId, target.contactId))
				.join(" ");
			const sep = text.length > 0 && !text.endsWith(" ") ? " " : "";
			setText(`${text}${sep}${tokens} `);
			setSendImOpen(false);
		},
		[text, setText],
	);

	// 连接器弹窗确认：@use-mcp token 自描述（serverName 即显示名），无需像联系人 chip 那样
	// 注册渲染元数据；逐台拼 token 追加到当前文本（与 handleSendImPick 同构的追加模式）
	const handleMcpPick = useCallback(
		(picks: McpConnectorPick[]) => {
			const tokens = picks.map((p) => `@use-mcp(${p.name})`).join(" ");
			const sep = text.length > 0 && !text.endsWith(" ") ? " " : "";
			setText(`${text}${sep}${tokens} `);
			setMcpPickerOpen(false);
		},
		[text, setText],
	);

	// 键盘事件处理（面板打开时拦截导航键）
	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			// IME 组词中（拼音选词等）的按键一律不拦截、不发送：
			// 用户按 Enter 是确认候选词，不是发送消息。
			if (e.nativeEvent.isComposing || e.keyCode === 229) return;

			// 面板打开时拦截导航键
			if (menuOpen && menuItems.length > 0) {
				if (e.key === "ArrowDown") {
					e.preventDefault();
					setHighlightedIndex((i) => (i + 1) % menuItems.length);
					return;
				}
				if (e.key === "ArrowUp") {
					e.preventDefault();
					setHighlightedIndex((i) => (i - 1 + menuItems.length) % menuItems.length);
					return;
				}
				if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
					e.preventDefault();
					const item = menuItems[highlightedIndex];
					if (item) handleSelect(item);
					return;
				}
				if (e.key === "Escape") {
					e.preventDefault();
					// 关闭面板但保留 @/$ 文本：设 dismissed=true（text 变化时会自动重置）
					setDismissed(true);
					return;
				}
			}
			// Ctrl/Cmd+Enter：引导发送（运行中走 steering，空闲等同普通发送）。
			// 未传 onSendSteer（如 NewSessionPane）时回退普通发送，保持改动前
			// "Ctrl+Enter = 发送" 行为；Ctrl+Shift+Enter 也会命中此分支（有意行为：
			// Ctrl 系 + Enter 均视为发送/引导）。
			if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
				e.preventDefault();
				// 括号包裹三元表达式语句（biome no-unused-expressions）：语义不变
				if (canSend) onSendSteer ? onSendSteer() : onSend();
				return;
			}
			// 正常 Enter 发送
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				if (canSend) onSend();
			}
		},
		[
			menuOpen,
			menuItems,
			highlightedIndex,
			handleSelect,
			canSend,
			onSend,
			onSendSteer,
		],
	);

	// 显式入口列表（「+」卡片 / 派遣按钮）选中：与 @ 触发的委派直达同款语义——
	// 回调上层打开委派弹窗、清空输入框（委派模式下输入框应为空）、关闭列表
	const handleExplicitSelect = useCallback(
		(item: MenuItem) => {
			if (item.disabled) return;
			onAgentMention?.(item.id);
			// 与 @ 直达一致：仅当 text 是纯 @ 查询词形态时清空（选中后 @ 查询词已无意义）；
			// 普通草稿文字保留（有文字时插卡片，文字置灰共存，不再清空用户输入）
			if (/^@\S*$/.test(text)) setText("");
			setAgentMenuAnchor(null);
		},
		[onAgentMention, setText, text],
	);

	// 锁定占位覆盖（裁定 3）：有委派卡片时输入框提示改为「只能继续 @ 智能体」
	const effectivePlaceholder = delegationLocked
		? t("composer.delegateLockedPlaceholder", { count: delegationList.length })
		: placeholder;

	return (
		<div
			ref={containerRef}
			className="w-full max-w-[860px] mx-auto relative"
			data-testid="composer-input"
			// 拖放监听挂根容器而非圆角盒：手柄/菜单也在容器内，拖文件到这些区域同样触发上传；
			// 委派锁定态由 handleDropLocked 拦截（含文件 → 提示附件冲突）
			onDragOver={(e) => e.preventDefault()}
			onDrop={handleDropLocked}
		>
			{menuOpen && (
				<QuickInvokeMenu
					type={triggerType!}
					items={menuItems}
					highlightedIndex={highlightedIndex}
					onSelect={handleSelect}
					onHover={setHighlightedIndex}
					emptyText={
						triggerType === "agent"
							? agentAskToEmpty
								? t("composer.emptyAgentNoAskTo")
								: t("composer.emptyAgent")
							: triggerType === "file"
								? t("composer.emptyFile")
								: triggerType === "skill"
									? t("composer.emptySkill")
									: t("composer.emptyCommand")
					}
				/>
			)}
			{agentMenuAnchor !== null && (
				// 显式入口（「+」卡片 / 派遣按钮）的智能体列表：与主智能体切换器共用同一个
				// 带搜索框的选择面板（AgentPickerPanel），容器坐标由 agentMenuPos 给出
				<div
					data-testid="delegate-agent-picker"
					className="absolute z-50 w-[560px] max-w-[calc(100vw-2rem)] overflow-y-auto bg-surface border border-hairline rounded-xl shadow-xl p-1.5"
					style={
						agentMenuPos
							? { bottom: agentMenuPos.bottom, left: agentMenuPos.left }
							: undefined
					}
				>
					<AgentPickerPanel
						items={agentCandidates}
						onPick={(name) => {
							const item = agentCandidates.find((c) => c.name === name);
							if (item) handleExplicitSelect(item);
						}}
						query={explicitQuery}
						onQueryChange={setExplicitQuery}
						testIdPrefix="delegate-agent"
						autoFocusSearch
					/>
				</div>
			)}
			<ComposerResizeHandle
				targetRef={textareaRef}
				onResize={setComposerHeight}
				onReset={resetHeight}
				testId="composer-resize-handle"
			/>
			<div className="rounded-2xl bg-surface border border-hairline shadow-md overflow-hidden focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft),var(--shadow-md)] transition-all duration-150">
				<ComposerTextarea
					text={text}
					onTextChange={(next) => {
						// 用户开始输入 = 放弃显式入口列表：同步关闭（不依赖 effect 时序），
						// 保证与 @ 触发列表互斥不出现闪烁
						setAgentMenuAnchor(null);
						setText(next);
					}}
					onKeyDown={handleKeyDown}
					onPaste={handlePaste}
					placeholder={effectivePlaceholder}
					disabled={disabled}
					// 委派锁定态：编辑器不可编辑（contenteditable=false），文字置灰但可选中复制
					editable={!delegationLocked}
					className={delegationLocked ? "opacity-60 select-text cursor-default" : undefined}
					height={composerHeight}
					rootElRef={textareaRef}
				/>
				{/* 委派卡片托盘（任务 12）：文字区下方、工具栏上方，垂直堆叠间距 6px。
					onEdit 不改列表，只回调 onEditDelegation（由 Composer 打开弹窗，任务 13 接线）；
					点 × 从列表移除（onDelegationsChange 未传时静默） */}
				{delegationList.length > 0 && (
					<div
						className="flex flex-col gap-[6px] px-3 pb-2"
						data-testid="delegation-tray"
					>
						{delegationList.map((d) => (
							<DelegationCard
								key={d.id}
								draft={d}
								onEdit={() => onEditDelegation?.(d)}
								onRemove={() =>
									onDelegationsChange?.(
										delegationList.filter((x) => x.id !== d.id),
									)
								}
							/>
						))}
						{/* 「+」卡片入口（未满额时）：虚线边框，点击弹智能体列表（与 @ 列表同源）；
							满额时不渲染，且不显示文字提示 */}
						{!delegationAtMax && (
							<button
								ref={addCardRef}
								type="button"
								onClick={() =>
									setAgentMenuAnchor((prev) =>
										prev === "plus" ? null : "plus",
									)
								}
								data-testid="delegation-add-card"
								className="rounded-lg border border-dashed border-hairline py-2 text-center text-sm text-secondary hover:text-primary hover:border-accent cursor-pointer transition-colors"
							>
								{t("composer.delegateAddCard")}
							</button>
						)}
					</div>
				)}
				<div className="flex items-center justify-between px-3 py-2 border-t border-hairline">
					<div className="flex items-center gap-3">
						<button
							onClick={() => void att.handlePickFiles()}
							// 附件与委派卡片互斥（裁定）：锁定态禁用回形针——系统选文件对话框与
							// 内置文件树选目录入口都走本按钮，禁用即一并拦截
							disabled={uploading || delegationLocked}
							className="text-lg inline-flex items-center justify-center text-secondary hover:text-primary disabled:opacity-50"
							title={t("composer.addAttachment")}
							data-testid="composer-attach-btn"
						>
							<Icon name="paperclip" size={28} />
						</button>
						{/* 派遣按钮：回形针右侧同款样式，任意状态点击都弹智能体列表（与 @ 列表同源） */}
						<button
							ref={delegateBtnRef}
							onClick={() =>
								setAgentMenuAnchor((prev) =>
									prev === "toolbar" ? null : "toolbar",
								)
							}
							className="text-lg inline-flex items-center justify-center text-secondary hover:text-primary"
							title={t("composer.delegateBtnTitle")}
							data-testid="composer-delegate-btn"
						>
							<Icon name="delegate" size={28} />
						</button>
						<RecordButton sessionId={sessionId} projectId={projectId} />
						<input
							ref={fileInputRef}
							type="file"
							className="hidden"
							onChange={att.handleFileSelect}
						/>
						{att.pickerOpen && projectId && (
							<FilePicker
								onPick={att.handlePick}
								onCancel={() => att.setPickerOpen(false)}
								multiSelect
								defaultPath={projectCwd}
							/>
						)}
						{sendImOpen && (
							<ContactPickerDialog
								onPick={handleSendImPick}
								onCancel={() => setSendImOpen(false)}
							/>
						)}
						{mcpPickerOpen && (
							<McpConnectorPickerDialog
								projectId={effectiveProjectId ?? undefined}
								onPick={handleMcpPick}
								onCancel={() => setMcpPickerOpen(false)}
							/>
						)}
						{/* 主代理「模型 + 思考强度」一体式选择器（原两个分离下拉已合并）；
							autoSelect 受会话 prefs 冷加载门控（modelAutoSelectEnabled） */}
						<MainAgentSelector
							value={model}
							thinking={thinking}
							onModelChange={setModel}
							onThinkingChange={setThinking}
							autoSelectEnabled={modelAutoSelectEnabled}
						/>
						{/* 会话级委派设置（原型方案 A：主选择器之后的最后一个入口）；
							onDelegateChange 未传时静默 noop，不阻断面板交互 */}
						<DelegateSelector
							model={delegateModel}
							thinking={delegateThinking}
							models={delegateModels}
							onChange={onDelegateChange ?? noopDelegateChange}
						/>
						{uploading && (
							<span className="text-xs text-tertiary" data-testid="upload-spinner">
								{t("composer.uploading")}
							</span>
						)}
					</div>
					<button
						data-testid="composer-send"
						onClick={onSend}
						disabled={!canSend}
						className="w-8 h-8 rounded-full flex items-center justify-center text-sm flex-shrink-0 transition-transform enabled:hover:scale-105 border-0 cursor-pointer disabled:cursor-not-allowed"
						style={{
							background: canSend ? "var(--brand)" : "var(--fill-muted)",
							color: "var(--on-brand)",
						}}
					>
						↑
					</button>
				</div>
			</div>
			{att.uploadError && (
				<div className="text-xs text-danger mt-2 px-1" data-testid="upload-error">
					{att.uploadError}
				</div>
			)}
			{/* 委派触发提示：满额时不展示任何文字提示（裁定：只隐藏「+」卡片），故 blocked 提示在满额时被抑制；
			锁定态附件冲突提示独立展示 */}
			{!delegationAtMax && agentTriggerBlocked && (
				<div
					className="text-xs text-danger mt-2 px-1"
					data-testid="delegate-blocked-hint"
				>
					{t("composer.delegateBlockedHint")}
				</div>
			)}
			{delegationLocked && delegateAttachmentBlocked && (
				<div
					className="text-xs text-danger mt-2 px-1"
					data-testid="delegate-attachment-blocked-hint"
				>
					{t("composer.delegateAttachmentBlockedHint")}
				</div>
			)}
			{attachments.length > 0 && (
				// items-start：图片 chip（56 缩略图 + 标签）比文件胶囊高得多；不显式顶部对齐时，
				// flex-wrap 行内交叉轴 stretch 会把文件胶囊连同背景拉伸成一个大灰块
				<div
					className="flex flex-wrap items-start gap-2 mt-2 px-1"
					data-testid="attachment-list"
				>
					{attachments.map((a, i) => (
						<AttachmentChip
							key={i}
							attachment={a}
							imageOrdinal={imageOrdinalList[i]}
							thumbnailSrc={
								a.kind === "image" && a.path
									? pathToUploadUrl(
											resolveAbsolutePath(a.path, sessionId),
											imageRevisions[resolveAbsolutePath(a.path, sessionId)] ?? 0,
										)
									: undefined
							}
							onRemove={() => att.removeAttachment(i)}
							onClick={
								a.kind !== "snippet" && a.path
									? () =>
											openFileOrPreview(a.path!, sessionId, {
												annotatable: a.kind === "image",
												// 上传截图后点缩略图：直接进标注态（用户主场景就是圈注后发给 AI）
												edit: a.kind === "image",
											})
									: undefined
							}
						/>
					))}
				</div>
			)}
		</div>
	);
}
