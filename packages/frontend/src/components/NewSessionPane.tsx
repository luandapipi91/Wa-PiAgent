import { useState, useRef, useEffect, useMemo } from "react";
import {
	buildHostDelegationUserText,
	isModelAvailable,
	randomSessionId,
	resolveProviderSlug,
	SYSTEM_PROJECT_ID,
} from "@wa-pi/shared";
import type { AgentName, AttachmentDraft, ThinkingLevel } from "@wa-pi/shared";
import type { DelegationDraft } from "../store/composer-prefs";
import { useProjectsStore } from "../store/projects";
import { useAgentsStore, topAgentsByRecency } from "../store/agents";
import { useProvidersStore } from "../store/providers";
import {
	resolveThinking,
	thinkingForModel,
	toDelegationSpec,
	useComposerPrefsStore,
} from "../store/composer-prefs";
import { useSessionStore } from "../store/session";
import { useNewSessionExplorerStore } from "../store/new-session-explorer";
import { useUiPrefsStore } from "../store/ui-prefs";
import { api } from "../api-client";
import { expandTokens } from "../quick-invoke/tokens";
import { ComposerInput } from "./ui/ComposerInput";
import type { MenuItem } from "./ui/QuickInvokeMenu";
import { DelegationDialog } from "./delegation/DelegationDialog";
import { findAgentMenuItem } from "./delegation/agent-menu-item";
import { AgentDropdown } from "./ui/AgentDropdown";
import { ExplorerPanel } from "./ExplorerPanel";
import { GitToolbar } from "./git/GitToolbar";
import { SidebarResizer } from "./SidebarResizer";
import { Icon } from "./ui/Icon";
import { useBrowserStore } from "../store/browser";
import { openFileOrPreview } from "../open-file-preview";
import { useTranslation } from "../i18n/useTranslation";

interface Props {
	/** 侧栏/宫格「新建会话」带过来的预选智能体；为空则取最近使用的智能体 */
	pendingAgent?: string | null;
	/** pendingAgent 已被取用为初始值后回调一次（App 侧清除，避免下次进新建页又预选旧值） */
	onConsumePendingAgent?: () => void;
}

/** 计算新建会话的默认智能体：
 *  pendingAgent → 当前所在会话的角色 → lastAgent（上次在新建页选的，持久化）
 *  → defaultAgent（向导设置）→ 最近使用者 → 列表第一项
 *
 *  优先级说明：前两项是「用户此刻最明确的选择」（显式点某个智能体 / 刚从哪个角色的会话过来），
 *  lastAgent 是「上次的选择」（比向导一次性配置更近），defaultAgent 再往后，
 *  最后才用「最近活跃」兜底。所有候选都必须仍在 agents 列表里（已删除的角色跳过）。
 */
export function pickDefaultAgent(
	agents: ReturnType<typeof useAgentsStore.getState>["list"],
	sessions: ReturnType<typeof useProjectsStore.getState>["sessions"],
	pendingAgent?: string | null,
	defaultAgent?: string | null,
	lastAgent?: string | null,
	currentAgent?: string | null,
): AgentName | null {
	if (pendingAgent) return pendingAgent as AgentName;
	const existing = (name?: string | null) =>
		name && agents.some((a) => a.displayName === name)
			? (name as AgentName)
			: null;
	const current = existing(currentAgent);
	if (current) return current;
	const last = existing(lastAgent);
	if (last) return last;
	const def = existing(defaultAgent);
	if (def) return def;
	if (sessions.length > 0) {
		const r = topAgentsByRecency(agents, sessions, 1)[0]?.displayName;
		if (r) return r;
	}
	return agents[0]?.displayName ?? null;
}

/** 发送锁窗口（ms）：与 Composer 同口径——按时间戳判定，不靠 setTimeout 复位 */
const SEND_LOCK_MS = 500;

export function NewSessionPane({
	pendingAgent = null,
	onConsumePendingAgent,
}: Props) {
	const { t } = useTranslation();
	const { projects, currentProjectId, sessions } = useProjectsStore();
	const agents = useAgentsStore((s) => s.list);
	const defaultAgent = useUiPrefsStore((s) => s.defaultAgent);
	// 上次在新建会话页选的角（持久化在 ui-prefs）：比「最近活跃」更贴近用户意图
	const lastAgent = useUiPrefsStore((s) => s.lastAgent);
	// 从已有会话进入新建页时沿用该会话的角色（此时 currentSessionId 仍指向该会话）
	const currentAgent = useProjectsStore((s) =>
		s.currentSessionId
			? (s.sessions.find((x) => x.id === s.currentSessionId)?.primaryAgent ??
				null)
			: null,
	);
	const explorerOpen = useNewSessionExplorerStore((s) => s.open);
	const explorerWidth = useNewSessionExplorerStore((s) => s.width);
	// 默认选中：最近使用的智能体（pendingAgent 优先）；空列表时为 null（发送前置条件拦截）
	const [agentName, setAgentName] = useState<AgentName | null>(
		pickDefaultAgent(
			agents,
			sessions,
			pendingAgent,
			defaultAgent,
			lastAgent,
			currentAgent,
		),
	);
	const [text, setText] = useState("");
	const initialProject =
		currentProjectId ??
		projects.find((p) => p.id === SYSTEM_PROJECT_ID)?.id ??
		projects[0]?.id ??
		null;
	const [projectId, setProjectId] = useState<string | null>(initialProject);
	// 用户是否手动改过项目下拉：手动选择后 currentProjectId 变化不再覆盖（
	// 否则侧栏/导航把用户选的 HiAgent 冲回旧项目，会话归错项目——bug 根因）
	const [projectTouched, setProjectTouched] = useState(false);
	// 文件浏览侧栏根目录：跟随当前选中项目的 cwd（未选项目为空 → 入口禁用 + 空态兜底）。
	// 默认工作区（__system__）的 cwd 是 workdir 父目录——存放每个会话的独立内部目录，
	// 可能积累数千个子目录；既非用户可用的「项目文件」，一次性列出还会卡死 UI。
	// 因此对默认工作区返回空，让侧栏走空态（空态文案按 projectId 有无区分）。
	const workspaceDir =
		projectId === SYSTEM_PROJECT_ID
			? ""
			: (projects.find((p) => p.id === projectId)?.cwd ?? "");
	// Git 工具栏目标项目：仅普通项目（默认工作区无固定仓库，不展示 git 操作）
	const gitProject =
		projectId && projectId !== SYSTEM_PROJECT_ID
			? projects.find((p) => p.id === projectId)
			: undefined;
	// currentProjectId 变化时同步（点项目旁 + 号时可能已在新建页，不会重新挂载）；
	// 用户已手动选择过项目则不再覆盖（保持用户选择）
	useEffect(() => {
		if (currentProjectId && !projectTouched) setProjectId(currentProjectId);
	}, [currentProjectId, projectTouched]);
	// pendingAgent 变化时同步（已停在新建页再点侧栏/宫格智能体，组件不会重新挂载）；
	// 同时立即消费——只在挂载时消费会让 App 侧 pendingAgent 残留，
	// 下次进新建页被旧值钉住，把 lastAgent/recency 全部压掉。
	// 不写 lastAgent：pendingAgent 是「一次性预选」（既有契约），记「上次选择」只认
	// 下拉里的手动选择与发送时实际使用的角色。
	useEffect(() => {
		if (!pendingAgent) return;
		setAgentName(pendingAgent as AgentName);
		onConsumePendingAgent?.();
	}, [pendingAgent]);
	// 首载 agent:list 回包晚于挂载：list 空转非空且 agentName 仍为 null 时回填（沿用同一优先级链）；已选中则不干预
	useEffect(() => {
		if (!agentName && agents.length > 0)
			setAgentName(
				pickDefaultAgent(
					agents,
					sessions,
					pendingAgent,
					defaultAgent,
					lastAgent,
					currentAgent,
				),
			);
	}, [
		agents,
		agentName,
		pendingAgent,
		sessions,
		defaultAgent,
		lastAgent,
		currentAgent,
	]);
	// 向导重设默认智能体后同步已挂载面板的选择（defaultAgent 只有向导会写，覆盖当前选择语义正确）
	useEffect(() => {
		if (defaultAgent && agents.some((a) => a.displayName === defaultAgent)) {
			setAgentName(defaultAgent as AgentName);
		}
	}, [defaultAgent]);
	// 新建会话的 sessionId 按当前项目持久化，切换再回来仍能对应同一组 composer 附件/录音
	const newSessionKey = projectId ?? "__global__";
	const newSessionIds = useComposerPrefsStore((s) => s.newSessionIds);
	const setNewSessionId = useComposerPrefsStore((s) => s.setNewSessionId);
	const [sessionId, setSessionId] = useState(
		() => newSessionIds[newSessionKey] ?? randomSessionId(),
	);
	// 发送锁按时间戳判定（见 Composer.sendingAtRef 说明）
	const sendingAtRef = useRef(0);
	// === 草稿持久化 ===
	const draftRestoredRef = useRef(false); // 当前草稿 session 是否已尝试恢复（按 sessionId 重置）
	const textRef = useRef(""); // 始终同步最新 text，供 cleanup flush
	const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const prevSessionIdRef = useRef(sessionId);

	useEffect(() => {
		const stored = newSessionIds[newSessionKey];
		if (stored && stored !== sessionId) {
			setSessionId(stored);
		} else if (!stored) {
			const fresh = randomSessionId();
			setSessionId(fresh);
			setNewSessionId(newSessionKey, fresh);
		}
	}, [newSessionKey, newSessionIds[newSessionKey], setNewSessionId, sessionId]);

	const defaults = useComposerPrefsStore((s) => s.defaults);
	const setDefaults = useComposerPrefsStore((s) => s.setDefaults);
	const loadDefaults = useComposerPrefsStore((s) => s.loadDefaults);
	const loadSession = useComposerPrefsStore((s) => s.loadSession);

	useEffect(() => {
		void loadDefaults();
	}, [loadDefaults]);
	// 草稿会话也走 loadSession：①setSessionPrefs 的会话级 hydration 守卫要求先 load 才直写 IDB；
	// ②顺带让 IDB 里持久化的草稿附件在 reload 后恢复（此前写入后无人读取，reload 即丢）
	useEffect(() => {
		void loadSession(sessionId);
	}, [sessionId, loadSession]);

	// 新建会话页自身也是预览记忆的锚点（同草稿按 newSessionKey 持久化）：
	// 挂载/切回时激活自身 preview（若 bySession 有记录则恢复“切走关、切回恢复”语义；
	// 若从未开过预览则落到空预览 open=false，与切走关闭一致）。
	useEffect(() => {
		useBrowserStore.getState().activateSession(sessionId);
	}, [sessionId]);

	const [model, setModel] = useState<string | null>(defaults.model);
	// 新建页的思考档跟当前模型走：该模型的记录 → default（草稿会话没有历史会话值）
	const [thinking, setThinking] = useState<ThinkingLevel>(
		resolveThinking(defaults.model, undefined, defaults.thinkingByModel),
	);
	// 会话级委派设置（本地两栏独立；随发送请求体显式携带——
	// 新会话创建后落到 finalId 的会话级 prefs，后续发送由会话 prefs 接管）。
	// 初始值从全局 defaults 读「最后一次手动选择」，新会话自动带上次选择；缺省 null=跟随
	const [delegateModel, setDelegateModel] = useState<string | null>(
		defaults.delegateModel ?? null,
	);
	const [delegateThinking, setDelegateThinking] =
		useState<ThinkingLevel | null>(defaults.delegateThinking ?? null);
	const providers = useProvidersStore((s) => s.providers);
	const prefs = useComposerPrefsStore((s) => s.bySession[sessionId]);
	const attachments = prefs?.attachments ?? [];
	// @ 智能体直达委派卡片（任务 13）：与详情页 Composer 同存 prefs（草稿持久化），
	// 存在时锁定输入框；发送时映射为 DelegationSpec 构造本批次 host
	const delegations = prefs?.delegations ?? [];
	// 委派弹窗的模型列表：与 ComposerInput 的 delegateModels 同源同形状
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
	// 委派弹窗：agent（@ 菜单选中反查）+ 正在编辑的草稿（null = 新建）
	const [dlg, setDlg] = useState<{
		agent: MenuItem;
		draft: DelegationDraft | null;
	} | null>(null);
	const setAttachments = (
		next: AttachmentDraft[] | ((prev: AttachmentDraft[]) => AttachmentDraft[]),
	) => {
		// prev 必须基于 store 现读值：一次选/粘贴多个文件时上传是串行 await，
		// 每个文件回来都追加一项；用渲染期快照当 prev 会让同一批次互相覆盖（只剩最后一个）。
		// 与已有会话的 Composer.tsx 同口径。
		const current =
			useComposerPrefsStore.getState().bySession[sessionId]?.attachments ?? [];
		const resolved = typeof next === "function" ? next(current) : next;
		useComposerPrefsStore
			.getState()
			.setSessionPrefs(sessionId, { attachments: resolved });
	};

	const prefsLoaded = useComposerPrefsStore(
		(s) => !!s.loadedBySession[sessionId],
	);
	const draftText = prefs?.text;

	// 渲染期：草稿 sessionId 变化（切换项目）→ 清空 + 重置恢复标记
	if (prevSessionIdRef.current !== sessionId) {
		prevSessionIdRef.current = sessionId;
		draftRestoredRef.current = false;
		setText("");
	}
	useEffect(() => {
		textRef.current = text;
	}, [text]);

	// 草稿恢复：prefs 加载完成且有草稿时恢复一次（draftRestoredRef 防止恢复后又被覆盖）。
	// 仅当用户尚未输入（textRef 为空）才恢复——冷加载间隙用户输入的内容不能被存储旧草稿覆盖
	useEffect(() => {
		if (!draftRestoredRef.current && prefsLoaded) {
			draftRestoredRef.current = true;
			if (draftText && textRef.current === "") setText(draftText);
		}
	}, [prefsLoaded, draftText, sessionId]);

	// 防抖写回：输入变化 300ms 后持久化（含清空 → 写空串 = 放弃草稿）
	const handleTextChange = (next: string) => {
		setText(next);
		if (debounceRef.current) clearTimeout(debounceRef.current);
		debounceRef.current = setTimeout(() => {
			debounceRef.current = null;
			useComposerPrefsStore.getState().setSessionPrefs(sessionId, { text: next });
		}, 300);
	};

	// 切走/卸载前 flush：仅当存在未触发的防抖（用户输入过且尚未持久化）时才写回；
	// 未编辑过不写——否则冷加载间隙切走会用空串覆盖 loadSession 尚未恢复的旧草稿
	useEffect(() => {
		const mySessionId = sessionId;
		return () => {
			if (debounceRef.current) {
				clearTimeout(debounceRef.current);
				debounceRef.current = null;
				useComposerPrefsStore
					.getState()
					.setSessionPrefs(mySessionId, { text: textRef.current });
			}
		};
	}, [sessionId]);

	useEffect(() => {
		setModel(defaults.model);
		setThinking(
			resolveThinking(defaults.model, undefined, defaults.thinkingByModel),
		);
		// 委派两栏同口径：defaults 异步加载（loadDefaults）晚到时把最后一次手动选择
		// 刷进本地初始值（与 model/thinking 的同步时序一致）
		setDelegateModel(defaults.delegateModel ?? null);
		setDelegateThinking(defaults.delegateThinking ?? null);
	}, [
		defaults.model,
		defaults.thinkingByModel,
		defaults.delegateModel,
		defaults.delegateThinking,
	]);

	const handleSend = () => {
		// model 必须是当前 providers 中真实存在的模型（prefs 可能残留已删除 provider 的过期 model）
		// 附件即可独立成消息：空文字 + 附件可发（kernel 拼 Attachments 段）；纯空格且无附件仍拦。
		// 委派卡片也算内容（任务 13）：仅卡片可发送（有卡片时文字被锁定，二者不共存）
		if (
			!projectId ||
			(!text.trim() && attachments.length === 0 && delegations.length === 0) ||
			!isModelAvailable(model, providers) ||
			!agentName ||
			Date.now() - sendingAtRef.current < SEND_LOCK_MS
		)
			return;
		sendingAtRef.current = Date.now();
		// @ 智能体直达委派（任务 13）：有卡片时构造本批次 host。
		// 卡片存在时输入框文本一律视为空：text 用构造的委派消息文本
		const specs = delegations.map(toDelegationSpec);
		const host =
			specs.length > 0
				? {
						delegationId: `host_${crypto.randomUUID()}`,
						delegations: specs,
					}
				: undefined;
		// 实际使用的角色也记为「上次选择」：用户没动手选、直接用默认值发送时，下次仍应记得
		useUiPrefsStore.getState().setLastAgent(agentName);
		// newSessionIds 可能残留一个已发送过的会话 id（session:created 未及时清除 / app 重启后从 IndexedDB 读出），
		// 复用会导致 addSession 去重 no-op、selectSession 跳回那个旧会话（「跳到上一个会话」bug）。
		// 这里检测到 sessionId 已被占用时，生成全新 id 并回填 newSessionIds，确保每次发送都是新会话。
		const existed = useProjectsStore
			.getState()
			.sessions.some((s) => s.id === sessionId);
		const finalId = existed ? randomSessionId() : sessionId;
		if (existed && projectId) setNewSessionId(projectId, finalId);
		// primaryAgent = 顶部 dropdown 选中的 agentName（不变）
		// @[xxx] 原样发给主智能体，由 systemPrompt 规则触发 delegate
		const expandedText = expandTokens(text);
		// 有卡片时 sendText 是构造的委派消息文本（输入框文本视为空，见上方 host 构造处）
		const sendText = host ? buildHostDelegationUserText(specs) : expandedText;
		// 乐观 UI：立即创建会话触发导航，消除白屏等待。
		// 用户消息由 kernel session:echo_user 回传后 App.tsx 调 optimisticSend 秒显示。
		// kernel _promptLocks 串行锁防并发竞态。
		useProjectsStore.getState().addSession({
			id: finalId,
			projectId,
			primaryAgent: agentName,
			// 仅卡片发送时标题取构造文本前 20 字（裁定：不以空输入框文本为题）
			title: sendText.slice(0, 20),
			createdAt: Date.now(),
			lastActivity: Date.now(),
			piSessionFile: "",
		});
		// 确保导航到目标会话（addSession 遇去重时会 no-op，currentSessionId 需显式设置）
		useProjectsStore.getState().selectSession(finalId);
		// 标记 pending：发送 prompt 时刻戳，MessageList 在收到服务器回调前显示「会话新建中」加载页；
		// 时间戳+窗口方案：回调到达后消息出现、条件自然失效，无需显式清除；无回调时窗口到期自动隐藏。
		useSessionStore.getState().setPendingPromptAt(finalId, Date.now());
		// 发送即消费草稿 id：placeholder 会话首发消息时 kernel 走 isNew=false 分支，不广播
		// session:created——若只依赖 App.tsx 里那一个 clearNewSessionId 清除点，草稿 id 会
		// 永久残留（localStorage/IDB 持久化），下次进新建页复用同一 id，消息全落进同一会话。
		// 这里主动清除；挂载同步 effect 会按需重新生成全新草稿 id。
		useComposerPrefsStore.getState().clearNewSessionId(newSessionKey);
		// 新建会话不走 optimisticSend（用户消息由 echo_user 回传）：仅补写回滚凭据，
		// 校验失败时卡片才能还回输入框（记 finalId——error 事件路由的就是它）
		if (host)
			useSessionStore
				.getState()
				.recordHostDelegationEcho(finalId, host.delegationId, delegations);
		void api
			.post(
				`/api/agents/${encodeURIComponent(projectId)}/${encodeURIComponent(finalId)}/prompt`,
				{
					agentName,
					text: sendText,
					model,
					thinking,
					// 委派两栏显式携带（null=跟随/重置）：kernel 侧仅 scheduler/IM 才允许省略字段
					delegateModel,
					delegateThinking,
					attachments: attachments.length > 0 ? attachments : undefined,
					// @ 智能体直达委派批次（有卡片时携带）
					delegationId: host?.delegationId,
					delegations: host ? host.delegations : undefined,
				},
			)
			.catch((err: unknown) => {
				// 请求失败/超时：记录错误，MessageList 显示「发送失败」。
				// 服务器后续若仍有事件到达（echoUser/handleSDKEvent）会自动清错误，
				// 避免 HTTP 超时但 pi 实际继续处理时的误报。
				const msg = err instanceof Error ? err.message : String(err);
				useSessionStore.getState().setPromptError(finalId, msg || "request failed");
			});
		if (debounceRef.current) {
			clearTimeout(debounceRef.current);
			debounceRef.current = null;
		}
		// 发送后清理（B 轮规则）：卡片与附件两个分支都清空；text 仅无卡片时清空——
		// 带卡片发送只触发委托（请求体 text 已是委派摘要、标题取摘要前 20 字），
		// 用户文字保留（裸「@」/纯空白/空视为空清掉）。保留分支显式写回原文：
		// 防抖已被上方取消，不写回则草稿会落后于输入框显示的内容。
		setAttachments([]);
		// 卡片已随消息发出，清空草稿（校验失败时由 App.tsx 回滚还回）
		useComposerPrefsStore.getState().setSessionPrefs(sessionId, { delegations: [] });
		if (host) {
			const raw = text.trim();
			if (raw === "" || raw === "@") {
				setText("");
				useComposerPrefsStore.getState().setSessionPrefs(sessionId, { text: "" });
			} else {
				useComposerPrefsStore.getState().setSessionPrefs(sessionId, { text });
			}
		} else {
			setText("");
			useComposerPrefsStore.getState().setSessionPrefs(sessionId, { text: "" });
		}
		// thinking 在用户改档位时已写入 thinkingByModel[当前模型]，这里只记 model
		setDefaults({ model });
		// existed 分支下 finalId 与草稿 sessionId 分叉（草稿 id 残留已发送会话）：
		// 选模型时写入的是草稿 id，详情页 Composer 读 bySession[finalId] 会拿到空值、
		// 回退 defaults 显示上一次使用的旧模型。这里把用户选的模型显式落到 finalId 的会话级 prefs。
		useComposerPrefsStore.getState().setSessionPrefs(finalId, { model });
		// 委派两栏对齐 model 的 existed 分叉处理：用户在新建页选的值显式落到 finalId
		//（草稿 id 与 finalId 分叉时，详情页 Composer 读 bySession[finalId] 才能拿到）
		useComposerPrefsStore
			.getState()
			.setSessionPrefs(finalId, { delegateModel, delegateThinking });
	};

	return (
		<div className="flex-1 flex min-w-0 min-h-0" data-testid="new-session-pane">
			{/* 主列：居中内容 + 右上角文件树开关 */}
			{/* 主列：居中内容 + 右上角文件树开关。
				居中用对称 auto-margin spacer（而非 justify-center）：空间不足时 margin 归零退化为顶对齐，
				配合纵向滚动保证文件树挤窄/小视口下输入框仍可达，不再被祖先裁出屏 */}
			<div
				className="relative flex-1 flex flex-col items-center overflow-y-auto p-10 min-w-0"
				data-testid="new-session-scroll"
			>
				{/* 默认工作区（__system__）的 cwd 是 workdir 父目录（内部会话目录，非项目文件），
				    无文件可浏览 → 隐藏入口按钮（而非禁用），避免误导点击展开空态。 */}
				{/* Git 工具栏：右上角（浏览器预览/文件树按钮左侧），与会话视图 header 一致靠右 */}
				{gitProject && (
					<div className="absolute top-4 right-24 z-10 max-w-[calc(100%-12rem)]">
						<GitToolbar project={gitProject} />
					</div>
				)}
				{/* 浏览器预览入口（打开空预览窗口；归属到新建会话锚点 sessionId，按会话记忆） */}
				<button
					type="button"
					className="fv-btn fv-btn--icon absolute top-4 right-14"
					data-testid="btn-browser-preview"
					onClick={() =>
						useBrowserStore.getState().openBrowser(undefined, sessionId)
					}
					title={t("session.browserPreview")}
					style={{ color: "var(--text-tertiary)" }}
				>
					<Icon
						name="globe"
						size="1em"
						className="text-[calc(18px*var(--font-scale))]"
					/>
				</button>
				{projectId !== SYSTEM_PROJECT_ID && (
					<button
						type="button"
						className="fv-btn fv-btn--icon absolute top-4 right-4 disabled:opacity-40 disabled:cursor-not-allowed"
						data-testid="btn-new-session-explorer"
						data-active={explorerOpen ? "true" : "false"}
						aria-expanded={explorerOpen}
						aria-label={t("session.projectFiles")}
						onClick={() => useNewSessionExplorerStore.getState().toggle()}
						disabled={!projectId}
						title={
							projectId ? t("session.projectFiles") : t("newSession.noProjectOption")
						}
						style={
							explorerOpen
								? { color: "var(--accent)" }
								: { color: "var(--text-tertiary)" }
						}
					>
						<Icon
							name="folder"
							size="1em"
							className="text-[calc(18px*var(--font-scale))]"
						/>
					</button>
				)}

				<div className="mt-auto shrink-0" />

				<h2 className="text-[calc(26px*var(--font-scale))] font-extrabold tracking-tight text-primary mb-2">
					{t("newSession.title")}
				</h2>
				<p className="text-sm text-secondary mb-7">{t("newSession.subtitle")}</p>
				<div className="w-full max-w-2xl mb-4 flex gap-2 items-center">
					<select
						value={projectId ?? ""}
						onChange={(e) => {
							setProjectTouched(true);
							const next = e.target.value || null;
							setProjectId(next);
							// 同步「当前项目」：标题栏等「我在哪个项目」的展示只认 currentProjectId，
							// 不同步的话下拉换了项目、标题栏还停在上一个
							if (next) useProjectsStore.getState().selectProject(next);
						}}
						className="flex-1 min-w-0 bg-surface border border-hairline rounded-sm text-primary px-2.5 py-1.5 text-[calc(12.5px*var(--font-scale))]"
						data-testid="project-select"
					>
						{projects.length === 0 && (
							<option value="">{t("newSession.noProjectOption")}</option>
						)}
						{projects.map((p) => (
							<option key={p.id} value={p.id}>
								{p.id === SYSTEM_PROJECT_ID
									? `🏠 ${t("projectList.systemProjectName")}`
									: `${p.name} ${p.cwd}`}
							</option>
						))}
					</select>
					<AgentDropdown
						agents={agents}
						value={agentName}
						onPick={(name) => {
							setAgentName(name);
							// 用户的手动选择立即持久化：下次进新建页默认还是它（不依赖是否发过消息）
							useUiPrefsStore.getState().setLastAgent(name);
						}}
					/>
				</div>
				{/* 归属显式化（任务组二 B1）：发送前归属项目常驻可见，实时跟随下拉——
				 默认值静默跟随全局是「会话 2 归错项目」的头号根因，归属错了要看得见 */}
				<div
					className="w-full max-w-2xl mb-4 text-[calc(12px*var(--font-scale))] text-tertiary"
					data-testid="new-session-project-tag"
				>
					{t("newSession.ownershipTag", {
						project:
							projects.find((p) => p.id === projectId)?.name ??
							t("newSession.noProjectOption"),
					})}
				</div>
				<ComposerInput
					text={text}
					setText={handleTextChange}
					model={model}
					setModel={(m) => {
						setModel(m);
						// 切模型 = 换一套档位（按目标模型记录，无记录即默认）
						useComposerPrefsStore.getState().setSessionModel(sessionId, m);
						setThinking(
							thinkingForModel(
								m,
								useComposerPrefsStore.getState().defaults.thinkingByModel,
							),
						);
					}}
					thinking={thinking}
					setThinking={(t) => {
						setThinking(t);
						// 写会话 + 记到当前模型名下（thinkingByModel）
						useComposerPrefsStore
							.getState()
							.setSessionPrefs(sessionId, { thinking: t });
					}}
					delegateModel={delegateModel}
					delegateThinking={delegateThinking}
					onDelegateChange={(patch) => {
						// DelegateSelector 发字段级 patch（未触碰的栏键不存在），本地两栏独立更新；
						// 显式 null（改回「跟随」）也要写入——发送时请求体必须携带 null 才能重置句柄
						if (patch.model !== undefined) setDelegateModel(patch.model);
						if (patch.thinking !== undefined)
							setDelegateThinking(patch.thinking);
					}}
					attachments={attachments}
					setAttachments={setAttachments}
					delegations={delegations}
					onDelegationsChange={(next) => {
						useComposerPrefsStore
							.getState()
							.setSessionPrefs(sessionId, { delegations: next });
					}}
					onAgentMention={(id) =>
						setDlg({ agent: findAgentMenuItem(agents, id), draft: null })
					}
					onEditDelegation={(d) =>
						setDlg({ agent: findAgentMenuItem(agents, d.agent), draft: d })
					}
					projectId={projectId ?? undefined}
					sessionId={sessionId}
					onSend={handleSend}
					sendDisabled={!projectId || !agentName}
					placeholder={t("newSession.placeholder", {
						agent: agentName ?? t("newSession.defaultAgent"),
					})}
					currentAgentName={agentName ?? undefined}
					isRunning={false}
					isNewSession={true}
				/>
				{/* @ 智能体直达委派弹窗（任务 13）：草稿切换重挂载；新会话无历史，
					isHistoryAvailable=false（「附带历史」入口不可用） */}
				{dlg && (
					<DelegationDialog
						key={dlg.draft?.id ?? dlg.agent.id}
						agent={dlg.agent}
						draft={dlg.draft}
						defaults={{ model: delegateModel, thinking: delegateThinking }}
						models={delegateModels}
						history={[]}
						isHistoryAvailable={false}
						projectId={projectId ?? undefined}
						sessionId={sessionId}
						onConfirm={(next) => {
							// 编辑保留原草稿 id（原位替换）；新建分配新 id 后追加
							const confirmed: DelegationDraft = {
								...next,
								id: dlg.draft ? dlg.draft.id : crypto.randomUUID(),
							};
							const current =
								useComposerPrefsStore.getState().bySession[sessionId]
									?.delegations ?? [];
							const replaced = dlg.draft
								? current.map((d) =>
										d.id === dlg.draft!.id ? confirmed : d,
									)
								: [...current, confirmed];
							useComposerPrefsStore
								.getState()
								.setSessionPrefs(sessionId, { delegations: replaced });
							setDlg(null);
						}}
						onCancel={() => setDlg(null)}
					/>
				)}
				<div className="mt-auto shrink-0" />
			</div>

			{/* 右侧文件树侧栏：开关由 new-session-explorer store 控制；双击文件弹窗预览 */}
			{explorerOpen && (
				<>
					<SidebarResizer
						side="right"
						getWidth={() => useNewSessionExplorerStore.getState().width}
						onResize={(w) => useNewSessionExplorerStore.getState().setWidth(w)}
						testId="new-session-explorer-resizer"
					/>
					<aside
						className="flex flex-col border-l border-hairline bg-surface"
						style={{ width: explorerWidth, flexShrink: 0 }}
						data-testid="new-session-explorer-aside"
					>
						<div className="flex items-center gap-1 px-3 py-2 border-b border-hairline">
							<span className="text-[calc(12px*var(--font-scale))] font-semibold text-primary flex-1">
								{t("session.projectFiles")}
							</span>
							<button
								className="fv-btn"
								data-testid="explorer-search"
								title={t("commandPalette.searchFilesTitle")}
								aria-label={t("commandPalette.searchFilesTitle")}
								onClick={() =>
									window.dispatchEvent(
										new CustomEvent("wa-pi:open-palette", {
											detail: { mode: "files" },
										}),
									)
								}
							>
								<Icon name="search" size={12} />
							</button>
							<button
								className="fv-btn"
								onClick={() => useNewSessionExplorerStore.getState().toggle()}
								title={t("session.collapsePanel")}
								aria-label={t("session.collapsePanel")}
							>
								›
							</button>
						</div>
						<div className="flex-1 overflow-auto">
							{workspaceDir ? (
								<ExplorerPanel
									workspaceDir={workspaceDir}
									projectName={projects.find((p) => p.id === projectId)?.name}
									onOpenFile={(path) => openFileOrPreview(path, sessionId)}
								/>
							) : (
								<div className="ep-empty">
									{projectId
										? t("explorer.emptyNoWorkspace")
										: t("newSession.noProjectOption")}
								</div>
							)}
						</div>
					</aside>
				</>
			)}
		</div>
	);
}
