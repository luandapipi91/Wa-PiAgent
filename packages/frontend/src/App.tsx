import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
	SYSTEM_PROJECT_ID,
	resolveSessionCwd,
	type AgentName,
} from "@wa-pi/shared";
import i18n from "i18next";
import { useTranslation } from "./i18n/useTranslation";
import { Sidebar, type SidebarTab, type SessionScope } from "./components/Sidebar";
import { TitleBar, shouldRenderTitleBar } from "./components/layout/TitleBar";
import { SidebarResizer } from "./components/SidebarResizer";
import { useSidebarStore } from "./store/sidebar";
import { NewSessionPane } from "./components/NewSessionPane";
import { SessionView } from "./components/SessionView";
import { EmptyState } from "./components/EmptyState";
import { AgentConfig } from "./components/AgentConfig";
import { AgentGalleryModal } from "./components/AgentGalleryModal";
import { AgentMissingModal } from "./components/AgentMissingModal";
import { DirTreePicker } from "./components/DirTreePicker";
import { SettingsModal } from "./components/SettingsModal";
import { OnboardingWizard } from "./components/onboarding/OnboardingWizard";
import { ThemeIntroModal } from "./components/theme/ThemeIntroModal";
import { shouldShowThemeIntro } from "./util/theme-intro";
import { useUpdaterStore } from "./store/updater";
import { useOnboardingStore } from "./store/onboarding";
import { useSettingsStore } from "./store/settings";
import { useProvidersStore } from "./store/providers";
import { useProjectsStore } from "./store/projects";
import { useExplorerStore } from "./store/explorer";
import { useNewSessionExplorerStore } from "./store/new-session-explorer";
import { useExplorerRevealStore } from "./store/explorer-reveal";
import { useSidebarRevealStore } from "./store/sidebar-reveal";
import { useProjectUiStore } from "./store/project-ui";
import { openFileOrPreview } from "./open-file-preview";
import { useSessionStore } from "./store/session";
import { useAgentsStore } from "./store/agents";
import { useSkillsStore } from "./store/skills";
import { useExtensionsStore } from "./store/extensions";
import { useCommandsStore } from "./store/commands";
import { useMcpStore } from "./store/mcp";
import { useMemoryStore } from "./store/memory";
import { useChannelsStore } from "./store/channels";
import { useContactsStore } from "./store/contacts";
import { useKnowledgeStore } from "./store/knowledge";
import { useToastStore } from "./store/toast";
import { formatKernelError } from "./util/kernel-error";
import {
	resolveThinking,
	useComposerPrefsStore,
} from "./store/composer-prefs";
import { useSubagentsStore } from "./store/subagents";
import { initUpdater } from "./store/updater";
import { handleNoticeAction, initUpdateNotice } from "./store/notice";
import { useUiPrefsStore } from "./store/ui-prefs";
// 后台任务 store：模块加载即订阅 SSE background-task:changed——应用启动即订阅，
// 不依赖会话视图挂载（否则启动时后台任务完成事件会丢）
import "./store/background-tasks";
import { onDesktopPetEvent } from "./util/desktop-pet";
import {
	onMessage,
	connectEvents,
	onReconnect,
	onConnectionChange,
	getConnectionState,
	type ConnectionState,
} from "./events";
import { api } from "./api-client";
import { ToastContainer } from "./components/ui/Toast";
import { RecordingCapsule } from "./components/ui/RecordingCapsule";
import { CommandPalette } from "./components/CommandPalette";
import { FilePreviewModal } from "./components/blocks/FilePreviewModal";
import { MediaPreviewModal } from "./components/blocks/MediaPreviewModal";
import { SubagentTranscriptModal } from "./components/blocks/SubagentTranscriptModal";
import { AnsiText } from "./components/ui/AnsiText";
import { useTrashStore } from "./store/trash";
import { useSchedulerStore } from "./store/scheduler";
import { AutomationMain } from "./components/automation/AutomationMain";
import { hasFilePreviewBridge, hasPreviewBridge, useBrowserStore } from "./store/browser";
import { BrowserPanel } from "./components/BrowserPanel";
import { FloatPreview } from "./components/FloatPreview";
import { usePreviewWindowDriver } from "./preview-window-driver";
import { useFilePreviewWindowDriver } from "./file-preview-window-driver";
import { useImSessionModelSync } from "./use-im-session-model-sync";
import { useAgentPreviewOpener } from "./agent-preview-opener";

export type View = "empty" | "new-session" | "session";

// 聊天侧容器样式：split 分屏按剩余宽度收窄；full 全屏预览时仅 display:none 视觉隐藏
// （聊天侧保持挂载，预览关闭/切模式不卸载子树，文件树展开等内部状态不丢）
function chatPaneStyle(
	browserOpen: boolean,
	browserMode: string,
	splitRatio: number,
): CSSProperties | undefined {
	if (browserOpen && browserMode === "full") return { display: "none" };
	if (browserOpen && browserMode === "split") {
		// 减去分隔条 2px：聊天侧 + 预览侧 + 分隔条合计才等于 100%，否则预览右缘被裁
		return { width: `calc(${(1 - splitRatio) * 100}% - 2px)`, flex: "none" };
	}
	return undefined;
}

export function App() {
	// 只订阅渲染所需的最小状态；actions 在回调里用 getState() 取，避免 stale closure
	const { t } = useTranslation();
	const projects = useProjectsStore((s) => s.projects);
	const currentSessionId = useProjectsStore((s) => s.currentSessionId);
	// 订阅 IM 会话列表，用于判定当前 session 是否来自 IM 接入（决定 SessionView 是否传 sourceLabel）
	const conversations = useChannelsStore((s) => s.conversations);
	const [view, setView] = useState<View>("empty");
	// 侧边栏分段标签：tasks | im | automation。提升到 App 级以驱动主内容区路由。
	const [sidebarTab, setSidebarTab] = useState<SidebarTab>("tasks");
	// 任务视图内次级维度：项目 | 最近。提升到 App 级（与 sidebarTab 同因）：
	// 打开会话时需强制切回「项目」并定位会话行。
	const [sessionScope, setSessionScope] = useState<SessionScope>("project");
	const [configAgent, setConfigAgent] = useState<AgentName | null>(null);
	const [galleryOpen, setGalleryOpen] = useState(false);
	// 命令面板：mode=all 搜全部，mode=files 只搜当前页面文件树的根目录
	const [palette, setPalette] = useState<{ open: boolean; mode: "all" | "files" }>({
		open: false,
		mode: "all",
	});
	// 命令面板「搜项目文件」的文件根：与会话页 / 新建页各自的文件树用同一套表达式，
	// 保证面板搜到的路径与文件树展开的是同一口径。全部用原始值选择器，避免因为
	// 订阅 sessions/projects 对象而随每次 message_end 重渲染 App。
	const sessionFileRoot = useProjectsStore((s) => {
		const sess = s.sessions.find((x) => x.id === s.currentSessionId);
		if (!sess || sess.projectId == null || sess.createdAt == null) return "";
		const project = s.projects.find((p) => p.id === sess.projectId);
		return resolveSessionCwd(
			{ projectId: sess.projectId, createdAt: sess.createdAt },
			{ cwd: project?.cwd ?? "" },
		);
	});
	const sessionFileScopeName = useProjectsStore(
		(s) =>
			s.projects.find(
				(p) =>
					p.id === s.sessions.find((x) => x.id === s.currentSessionId)?.projectId,
			)?.name,
	);
	// 新建页选中的项目：与 NewSessionPane 的 initialProject 同一优先级链
	const newSessionProjectId = useProjectsStore(
		(s) =>
			s.currentProjectId ??
			s.projects.find((p) => p.id === SYSTEM_PROJECT_ID)?.id ??
			s.projects[0]?.id ??
			null,
	);
	const newSessionProject = useProjectsStore((s) =>
		s.projects.find((p) => p.id === newSessionProjectId),
	);
	// 默认工作区的 cwd 是 workdir 父目录（海量内部会话目录），新建页不拿它当文件根
	const newSessionFileRoot =
		newSessionProject && newSessionProjectId !== SYSTEM_PROJECT_ID
			? (newSessionProject.cwd ?? "")
			: "";
	// 侧栏/宫格「新建会话」预选的智能体，传给 NewSessionPane
	const [pendingAgent, setPendingAgent] = useState<string | null>(null);
	// 主智能体已删除的会话 id：kernel 回 agent_missing 时打开重选弹窗
	const [agentMissingSessionId, setAgentMissingSessionId] = useState<
		string | null
	>(null);
	const [connState, setConnState] = useState<ConnectionState>(() =>
		getConnectionState(),
	);
	// Provider 连接状态：transient 网络错误（Connection error/timeout）时为 degraded，
	// 驱动「模型连接异常」状态条；与 SSE 通道的 connState 区分。
	const netDegraded = useSessionStore((s) =>
		currentSessionId ? !!s.netStatusBySession[currentSessionId] : false,
	);
	// degraded 的具体原因（kernel classifySdkError 清洗后的 message），状态条优先展示。
	const netMessage = useSessionStore((s) =>
		currentSessionId ? (s.netMessageBySession[currentSessionId] ?? null) : null,
	);
	// pi 自动重试进度：重试期间黄色状态条「正在自动重试 (n/m)」优先于红色 degraded 条。
	const retryInfo = useSessionStore((s) =>
		currentSessionId ? (s.retryBySession[currentSessionId] ?? null) : null,
	);
	// 扩展 setTitle：会话级标题，聊天窗顶部状态条展示（不写 document.title）。
	const extTitle = useSessionStore((s) =>
		currentSessionId ? (s.extTitleBySession[currentSessionId] ?? null) : null,
	);
	// 首次启动引导：providers 首次加载完成且为空时自动弹出初始化向导
	const providers = useProvidersStore((s) => s.providers);
	const providersLoaded = useProvidersStore((s) => s.loaded);

	// 浏览器预览：split 模式与聊天并排（可拖分隔条），full 模式占满主内容区；聊天侧保持挂载不再因预览重挂
	const browserOpen = useBrowserStore((s) => s.open);
	const browserModeRaw = useBrowserStore((s) => s.mode);
	// 无 Electron 桥时 float 没有承载者（主窗口只剩气泡、窗口驱动直接 return）：一律按
	// 分屏呈现，避免「打开 html 预览毫无反应」。有桥时原样。读侧/写侧已各自降级，
	// 这里是渲染兜底，覆盖 store 被外部置成 float 等异常路径
	const browserMode: string =
		browserModeRaw === "float" && !hasPreviewBridge() ? "split" : browserModeRaw;
	const splitRatio = useBrowserStore((s) => s.splitRatio);
	const mainRowRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => onConnectionChange(setConnState), []);

	// IM 接入会话：进入时把输入框模型同步为机器人对话实际使用的模型
	// IM 会话进入时输入框模型同步机器人实际用模（channel.model ?? agent.model，与 kernel
	// 入站解析一致；initSessionModel 不覆盖用户手选）。逻辑抽到独立 hook 以便单测，
	// 含冷启动 bots 补拉一次的守卫（防空 bots 无限请求循环）
	useImSessionModelSync();

	// 浮动预览的呈现是独立系统窗口（能移出主窗口、与主窗口并行显示）：
	// 这里只驱动窗口开关/显隐，并把独立窗口上报的动作翻译成 store 变更
	usePreviewWindowDriver();
	// 文件预览独立窗口驱动：有桥时 filePreview 直接进独立系统窗口（可拖出主窗口）
	useFilePreviewWindowDriver();

	// agent 请求打开预览（preview:open）：当前会话立即展示，非当前会话只记入该会话的预览记忆
	useAgentPreviewOpener();

	useEffect(() => {
		connectEvents();
		useProjectsStore.getState().load(); // getState() 取最新 action
		useProvidersStore.getState().load();
		useSkillsStore.getState().load();
		useExtensionsStore.getState().load();
		useAgentsStore.getState().loadAll();
		useSubagentsStore.getState().load();
		useContactsStore.getState().loadContacts();
		// 应用更新 IPC 桥接：desktop 下订阅 updater 事件、拉取版本信息，并应用主进程启动检查的
		// 最近事件（主进程装配时已并行发起检查，不等这里挂载）；浏览器 dev 下无 waPiUpdater 直接返回
		initUpdater();
		// 版本更新系统通知：订阅 available → 右下角卡片 + 自然日去重（桌面专属，浏览器版 no-op）
		const offUpdateNotice = initUpdateNotice();
		// 通知点击下行分发：store 副作用在 handleNoticeAction 内；返回 "session" 时补视图
		// 切换（setView 是 App 内部 state，只能在闭包里调）。浏览器版无桥，optional chaining 跳过
		const offNoticeAction = window.waPiNotice?.onAction((action) => {
			if (handleNoticeAction(action) === "session") setView("session");
		});
		// 桌面宠物窗口关闭回执（宠物右键菜单「关闭」）：设置开关同步置关，避免状态不一致
		const offPetClosed = onDesktopPetEvent((payload) => {
			if (payload?.type === "closed") {
				useUiPrefsStore.getState().setDesktopPet(false);
			}
		});
		const offReconnect = onReconnect(() => {
			// SSE 断线重连后刷新快照对齐状态。
			// kernel 可能经历崩溃重启（见 kernel-sidecar auto-respawn），重连后需把
			// mount 时加载的全部 store 重新拉一遍，确保 agents/providers/skills 等与
			// 重启后的 kernel 状态一致，避免前端显示陈旧数据。
			useProjectsStore.getState().load();
			useProvidersStore.getState().load();
			useSkillsStore.getState().load();
			useExtensionsStore.getState().load();
			useAgentsStore.getState().loadAll();
			useSubagentsStore.getState().load();
			// 知识库：重连后重拉清单——断连期间的 knowledge:progress 帧（含终态）可能丢失，
			// 靠清单回包的 status/progress 把徽章从「索引中 x%」拉回真实状态
			useKnowledgeStore.getState().listKbs();
			// 定时任务：重连后刷新任务列表 + 执行记录 + 状态点 + 详情页「最近执行」
			void useSchedulerStore.getState().refreshFromEvents();
			useContactsStore.getState().loadContacts();
			const sid = useProjectsStore.getState().currentSessionId;
			if (sid) useSessionStore.getState().setHistoryLoading(sid, true);
			if (sid) {
				// requestedAt：校准响应由 calibrateStatus 防乱序——早于最近终态发出的过期快照丢弃，
				// 防止迟到响应把 agent_end 已翻回 idle 的会话重新置 thinking（卡「思考中」bug）
				const requestedAt = Date.now();
				void fetch(`/api/sessions/${encodeURIComponent(sid)}/messages`)
					.then((r) => r.json())
					.then((body: any) => {
						useSessionStore.getState().setMessages(sid, body.messages);
						useSessionStore
							.getState()
							.calibrateStatus(sid, requestedAt, body.isActive, body.thinkingSince);
						useSessionStore.getState().setHistoryLoading(sid, false);
					});
			}
		});
		const off = onMessage((e) => {
			const ps = useProjectsStore.getState(); // 每次事件取最新，避免 stale
			switch (e.type) {
				case "projects:list":
					ps.setAll(e.projects, e.sessions);
					void useTrashStore.getState().refreshBadge();
					break;
				case "project:created":
					ps.addProject(e.project);
					break;
				case "session:created":
					ps.addSession(e.session);
					useComposerPrefsStore.getState().clearNewSessionId(e.session.projectId);
					useCommandsStore.getState().load(e.session.id);
					break;
				// 插件命令开关切换成功后：刷新当前会话的 / 菜单命令列表（开启/关闭立即生效）
				case "extension:commands:changed": {
					const sid = useProjectsStore.getState().currentSessionId;
					if (sid) useCommandsStore.getState().load(sid);
					break;
				}
				// kernel 每次 prompt 都回传用户消息；前端若已通过 Composer.doSend 乐观置入则跳过。
				// echoUser 在「标志仍在」之外再查「同内容 user 已存在」：标志会被 message_start /
				// agent_end / failTurn 提前清除，notify 穿插延长冷启动窗口致 echo_user 延迟到达时，
				// 单靠标志会重复追加第二条 user。收敛查重到 store.echoUser，与乐观发送口径一致。
				case "session:echo_user": {
					useSessionStore.getState().echoUser(e.sessionId, e.text, e.agentName);
					break;
				}
				// sdk:event：所有 SDK 流式事件统一走 store.handleSDKEvent 分发
				// （message_start/update/end、agent_start/end 等由 store 管理两态）
				case "sdk:event":
					useSessionStore.getState().handleSDKEvent(e.sessionId, e);
					break;
				// 会话进程冷启动预热完成：官方 stats 可用，重拉补齐 contextUsage（占比/进度条）
				case "session:activated":
					void useSessionStore.getState().refreshSessionStats(e.sessionId);
					break;
				// subagent:progress：子代理（delegate / 历史 fleet）执行进度，按 toolCallId→agent 写入 store，
				// 供统一后的 DelegateCard（历史 fleet 卡片已并入）实时渲染。结构与 bridge 流式帧对齐。
				case "subagent:progress":
					useSessionStore
						.getState()
						.handleSubagentProgress(e.sessionId, e.toolCallId, e.progress);
					break;
				case "error": {
					// kernel/pi 错误：注入出错的会话作为系统错误消息（红色显示）。
					// 优先用事件携带的 sessionId 精确路由；缺省回落 currentSessionId。
					const sid = e.sessionId ?? useProjectsStore.getState().currentSessionId;
					// 结构化错误（code/params/detail）按 kernelMsg 字典渲染；
					// 纯 message（未迁移模块）原样展示，行为不变。
					// detail 是技术细节：不混入主文案，仅记入控制台供排查。
					const { main, detail } = formatKernelError(e);
					if (detail) console.warn("[kernel error detail]", detail);
					// 会话主智能体已删除：打开重选弹窗（错误消息照常注入，提示用户重发）
					if (e.message === "agent_missing" && e.sessionId)
						setAgentMissingSessionId(e.sessionId);
					if (sid) {
						// @ 智能体直达委派校验失败（session.delegationsInvalid）：先回滚乐观渲染的
						// 委派卡片行（user + custom 两行），并把卡片草稿还回输入框——
						// 用户可直接修正后重发；错误消息照常 append（红色提示）
						if (e.code === "session.delegationsInvalid") {
							// 按错误携带的 delegationId 精确匹配凭据：过期批次/并发覆盖时不误还旧卡片
							const drafts =
								useSessionStore
									.getState()
									.rollbackHostDelegation(sid, e.delegationId);
							if (drafts && drafts.length > 0)
								useComposerPrefsStore
									.getState()
									.setSessionPrefs(sid, { delegations: drafts });
						}
						// agent 启动失败（如 No API key）：agent 从未启动、不会有 agent_end，
						// 必须手动复位 thinking 状态，否则会话永远卡在「思考中」且停止按钮无效
						useSessionStore.getState().failTurn(sid);
						// 构造 SessionMessage（新 append 签名：sessionId + SessionMessage）
						// error 不属于具体 agent，agentName 用任意合法默认；stopReason 标 "error" 供渲染层识别
						// 文本不加 ⚠️ 前缀：视觉上的错误区分由 MessageList 的 stopReason=error 红色渲染承担
						useSessionStore.getState().append(sid, {
							message: {
								role: "assistant",
								content: [{ type: "text", text: main }],
								model: "system",
								stopReason: "error",
								timestamp: Date.now(),
							},
							agentName: e.agentName ?? "dev",
							sessionId: sid,
						});
					} else {
						useToastStore.getState().add(main);
					}
					break;
				}
				case "net:status": {
					// transient 网络错误（Connection error / timeout 等）：不进对话流，
					// 不调用 failTurn：transient 后 pi 会发 agent_end 自然复位 thinking，
					// 让 pi 内部重试期间（busy=true）新消息继续排队（现有机制）。
					const sid = e.sessionId ?? useProjectsStore.getState().currentSessionId;
					// 结构化错误按 kernelMsg 字典渲染；纯 message 原样展示（兼容）
					const { main } = formatKernelError(e);
					if (sid) {
						useSessionStore.getState().setNetStatus(sid, "degraded", main);
					} else {
						useToastStore.getState().add(main);
					}
					break;
				}
				case "provider:list":
					useProvidersStore.getState().setProviders(e.providers, e.authStatuses);
					break;
				case "provider:changed": {
					useProvidersStore.getState().setProviders(e.providers, e.authStatuses);
					// provider 保存/删除（尤其改 model id）后，composer-prefs 里存的是旧 id 快照，
					// isModelAvailable 变 false 会静默置灰发送按钮。清除悬空引用让用户重选，
					// 而非一头雾水地卡在置灰。
					useComposerPrefsStore.getState().clearStaleModels(e.providers);
					break;
				}
				case "provider:login":
					// 登录会话的相位事件（prompt/device_code/auth_url/ok/error）
					useProvidersStore.getState().setLoginEvent(e);
					break;
				// kernel 在 agent:create/delete/config:save 后都会重新 broadcast agent:list，统一在此收口
				case "agent:list":
					useAgentsStore.getState().setList(e.agents);
					break;
				case "skill:list":
					useSkillsStore.getState().setAll(e);
					break;
				case "skill:changed":
					useSkillsStore.getState().setAll(e);
					break;
				case "extension:list":
					useExtensionsStore.getState().setAll(e);
					break;
				case "extension:changed": {
					useExtensionsStore.getState().setAll(e);
					// 安装/卸载/升级后：刷新当前会话 / 菜单。
					// kernel getCommands 脏感知：idle 的脏会话会先重建 pi 进程再返回新清单，
					// 因此插件命令在当前会话立即生效；busy 会话保持 deferred（下次交互生效）。
					const sid = useProjectsStore.getState().currentSessionId;
					if (sid) useCommandsStore.getState().load(sid);
					break;
				}
				case "extension:error":
					useExtensionsStore.getState().setError(e);
					break;
				case "extension:progress":
					useExtensionsStore.getState().applyProgress(e);
					break;
				case "extension:install:done":
					useExtensionsStore.getState().completeInstall(e);
					break;
				case "extension:upgrade:done":
					useExtensionsStore.getState().applyUpgradeDone(e);
					break;
				case "extension:repair:progress":
					useExtensionsStore.getState().applyRepairProgress(e);
					break;
				case "extension:repair:done":
					useExtensionsStore.getState().completeRepair();
					useToastStore
						.getState()
						.add(i18n.t("settings.extension.repairDone"), "success");
					break;
				case "memory:list":
				case "memory:changed":
					useMemoryStore.getState().setMemories(e as any);
					break;
				case "instruction:list":
					useMemoryStore.getState().setInstructions(e as any);
					break;
				case "memory:config":
					useMemoryStore.getState().setConfig(e as any);
					break;
				case "mcp:list":
				case "mcp:changed":
					useMcpStore.getState().setServers(e as any);
					break;
				case "mcp:testResult":
					useMcpStore.getState().setTestResult(e as any);
					break;
				// 列表并发池的逐台探测结果：完成一台亮一台，不等全部结束
				case "mcp:probe":
					useMcpStore.getState().applyProbe(e as any);
					break;
				case "mcp:tools":
					useMcpStore.getState().setToolsResult(e as any);
					break;
				// 登录进度 / 授权 URL / 结果：POST 只表示「已受理」，真正的回流全在这条事件上
				case "mcp:login":
					useMcpStore.getState().setLoginEvent(e as any);
					break;
				// 浏览器安装进度（内置 agent-browser）：start → line×N → done/error
				case "mcp:installProgress":
					useMcpStore.getState().setInstallProgress(e as any);
					break;
				case "channels:changed":
					void useChannelsStore.getState().loadBots();
					break;
				case "channel-conversations:changed":
					void useChannelsStore.getState().loadConversations();
					break;
				// 定时任务变更/执行记录追加：统一刷新（含「立即执行」落盘的 running 记录、
				// 执行结束的终态、悬空状态对账），详情页「最近执行」也在其中
				// 窗口不可见时跳过：恢复可见时由下方 visibilitychange 监听统一补拉
				case "scheduled-tasks:changed":
				case "scheduled-task:completed":
					if (document.hidden) break;
					void useSchedulerStore.getState().refreshFromEvents();
					break;
				// 调度注册失败（cron 非法等）：toast 提示 + 刷新任务列表
				case "scheduled-task:error":
					useToastStore
						.getState()
						.add(`定时任务调度失败：${e.error ?? "未知错误"}`, "error");
					void useSchedulerStore.getState().loadTasks();
					break;
				case "contacts:changed":
					void useContactsStore.getState().loadContacts();
					break;
			}
		});
		return () => {
			off();
			offReconnect();
			offPetClosed();
			offUpdateNotice();
			offNoticeAction?.();
		};
	}, []); // 空依赖：onMessage 用 getState，不需重订阅

	// 窗口从不可见恢复时，补拉被 hidden 跳过的数据（定时任务列表 + 执行记录 + 状态点）
	useEffect(() => {
		const onVisibility = () => {
			if (document.hidden) return;
			void useSchedulerStore.getState().refreshFromEvents();
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);

	// 派生 view
	useEffect(() => {
		if (projects.length === 0) {
			setView("empty");
			// 无项目（空视图）：无新建页锚点可恢复，直接关闭预览，避免 BrowserPanel 残留
			useBrowserStore.getState().activateSession(null);
		} else if (currentSessionId) {
			setView("session");
		} else {
			// 新建会话视图（无选中会话）：不在这里关预览。
			// 新建页自身是预览记忆锚点，由 NewSessionPane 挂载时 activateSession(自身sid) 负责：
			// 从会话切来（无自身预览）→ 落到空预览即关闭；切回（有自身预览）→ 恢复自身预览。
			// 若此处再调 activateSession(null)，父组件 effect 后执行会把新页刚恢复的预览又关掉。
			setView("new-session");
		}
	}, [projects.length, currentSessionId]);

	// 首次启动引导：无任何模型供应商时自动弹出初始化向导。
	// 等首次 load() 成功返回（loaded=true）再判定，避免 mount 即闪弹、
	// 也避免 load 前的 SSE provider:list 空事件误触发。
	useEffect(() => {
		if (providersLoaded && providers.length === 0) {
			useOnboardingStore.getState().openWizard();
		}
	}, [providersLoaded, providers]);

	// 老用户升级后的主题引导：只弹一次（记录见 ui-prefs.themeIntroSeenVersion）。
	// 新装用户（无 provider）由上面的新手引导承载，这里不弹。
	const appVersion = useUpdaterStore((s) => s.appVersion);
	const onboardingOpen = useOnboardingStore((s) => s.wizardOpen);
	const [themeIntroOpen, setThemeIntroOpen] = useState(false);
	useEffect(() => {
		if (!providersLoaded || !appVersion) return;
		const prefs = useUiPrefsStore.getState();
		const should = shouldShowThemeIntro({
			appVersion,
			seenVersion: prefs.themeIntroSeenVersion,
			hasProvider: providers.length > 0,
			onboardingOpen,
		});
		if (!should) return;
		// 与弹窗同步记录：即使用户直接关掉，也不会下次启动再弹
		prefs.setThemeIntroSeenVersion(appVersion);
		setThemeIntroOpen(true);
	}, [providersLoaded, providers.length, appVersion, onboardingOpen]);

	// 点智能体 → 带着预选切到新建会话视图（与 NewSessionButton 的视图切换一致）
	const chatWith = (name: string) => {
		setPendingAgent(name);
		setView("new-session");
	};

	// 把侧栏同步定位到该会话所在项目行：切回任务页签 + 项目视图，展开目标项目，
	// 并派发定位请求（ProjectList 订阅后负责滚动到会话行）。会话不在本地列表时不动作，
	// 由 openSession 的兜底路径在 load 完成后重试。
	const revealSessionInSidebar = (sessionId: string) => {
		const session = useProjectsStore
			.getState()
			.sessions.find((x) => x.id === sessionId);
		if (!session) return;
		setSidebarTab("tasks");
		setSessionScope("project");
		if (session.projectId) {
			useProjectUiStore.getState().setExpanded(session.projectId, true);
		}
		useSidebarRevealStore.getState().revealSession(sessionId);
	};

	// 打开会话（侧栏点会话 / 命令面板选中会话共用）：切到会话视图并恢复该会话的预览。
	// revealInSidebar：命令面板打开时把侧栏同步定位到该会话（切回任务/项目视图、展开
	// 目标项目、滚动到会话行）。侧栏（含「最近」/IM 列表）自己点会话时行本来就可见，
	// 不做定位——否则会把「最近」视图强行切走，还会留下滞留的滚动请求。
	const openSession = (id: string, entryId?: string, revealInSidebar = false) => {
		// 面板正文命中：先登记跳转目标，MessageList 在消息就绪后定位并高亮
		if (entryId) useSessionStore.getState().requestJump(id, entryId);
		useBrowserStore.getState().activateSession(id);
		const st = useProjectsStore.getState();
		if (st.sessions.some((x) => x.id === id)) {
			st.selectSession(id);
			if (revealInSidebar) revealSessionInSidebar(id);
		} else {
			// 兜底：会话不在本地列表（如 kernel 侧建的 IM 接入会话尚未同步）时先重拉再选中，
			// 否则 SessionView 找不到 session 渲染空白；定位放在 load 完成、select 之后，
			// 此时会话已在列表，侧栏才能找到目标行展开/滚动
			void st.load().then(() => {
				useProjectsStore.getState().selectSession(id);
				if (revealInSidebar) revealSessionInSidebar(id);
			});
		}
		setView("session");
	};

	// ⌘K / Ctrl+K 弹出命令调色板（总是回到 all 模式）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key === "k") {
				e.preventDefault();
				setPalette((s) => ({ open: !s.open, mode: "all" }));
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	// 监听来自 CommandPalette 和 SlashMenu 的自定义事件
	useEffect(() => {
		const handlers: Record<string, (e: Event) => void> = {
			// 统一搜索入口（侧栏 / 文件面板放大镜）：detail.mode 决定搜全部还是只搜文件
			"wa-pi:open-palette": (e) =>
				setPalette({
					open: true,
					mode: (e as CustomEvent).detail?.mode ?? "all",
				}),
			// 面板选中会话：与侧栏点会话同一入口
			"wa-pi:open-session": (e) => {
				const sessionId = (e as CustomEvent).detail?.sessionId as
					| string
					| undefined;
				const entryId = (e as CustomEvent).detail?.entryId as
					| string
					| undefined;
				// 第三个参数 true：面板打开会话时把侧栏同步定位到该会话
				if (sessionId) openSession(sessionId, entryId, true);
			},
			// 面板选中文件：与文件树双击同一入口（openFileOrPreview）；
			// 目录不当文件打开（预览窗会报「二进制文件不支持预览」），只让文件树定位；
			// 只在对应文件面板打开时定位，否则收起状态下会留下滞留请求，
			// 很久之后打开面板会突然展开到旧文件。
			"wa-pi:open-file": (e) => {
				const path = (e as CustomEvent).detail?.path as string | undefined;
				if (!path) return;
				const isDir = (e as CustomEvent).detail?.isDir === true;
				if (!isDir) {
					openFileOrPreview(
						path,
						useProjectsStore.getState().currentSessionId ?? "",
					);
				}
				const panelOpen =
					view === "session"
						? useExplorerStore.getState().open
						: view === "new-session"
							? useNewSessionExplorerStore.getState().open
							: false;
				if (panelOpen) useExplorerRevealStore.getState().revealPath(path);
			},
			// 打开智能体宫格：不关闭已打开的编辑弹窗（允许两者叠加：编辑框盖在列表上）
			"wa-pi:open-gallery": () => setGalleryOpen(true),
			"wa-pi:open-settings": () => useSettingsStore.getState().open(),
			"wa-pi:open-settings-skills": () => {
				useSettingsStore.getState().open();
				useSettingsStore.getState().setSection("skills");
			},
			"wa-pi:reload-config": async () => {
				const sid = useProjectsStore.getState().currentSessionId;
				if (!sid) {
					useToastStore.getState().add(t("app.noOpenSession"), "error");
					return;
				}
				const status = useSessionStore.getState().statusBySession[sid];
				if (status === "thinking") {
					useToastStore.getState().add(t("app.reloadWhileThinking"), "error");
					return;
				}
				const msgs = useSessionStore.getState().messagesBySession[sid] ?? [];
				if (msgs.length === 0) {
					useToastStore.getState().add(t("app.reloadNoMessage"), "error");
					return;
				}
				const ts = Date.now();
				useSessionStore.getState().setReloading(true);
				// 先显示过渡消息（用固定 timestamp 确保完成后替换而非追加）
				useSessionStore.getState().append(sid, {
					message: {
						type: "custom",
						customType: "reload_config",
						content: t("app.reloadingConfig"),
						timestamp: ts,
					} as any,
				});
				try {
					await api.post(`/api/sessions/${encodeURIComponent(sid)}/reload`);
					// reload 完成后替换过渡消息（同 timestamp → append 去重覆盖）
					useSessionStore.getState().append(sid, {
						message: {
							type: "custom",
							customType: "reload_config",
							content: t("app.configReloaded"),
							timestamp: ts,
						} as any,
					});
					useProvidersStore.getState().load();
					useSkillsStore.getState().load();
					useExtensionsStore.getState().load();
					useAgentsStore.getState().loadAll();
					useSubagentsStore.getState().load();
					useToastStore.getState().add(t("app.configReloaded"), "success");
				} catch (err: any) {
					useToastStore
						.getState()
						.add(
							t("app.reloadFailed", { error: err?.message ?? String(err) }),
							"error",
						);
				} finally {
					useSessionStore.getState().setReloading(false);
				}
			},
		};
		for (const [event, handler] of Object.entries(handlers)) {
			window.addEventListener(event, handler);
		}
		// pi 命令（/compact /goal 等）：把 /命令名 作为普通 prompt 发给当前会话的 pi 进程
		const onPiCommand = async (e: Event) => {
			const cmdText = (e as CustomEvent).detail?.text as string | undefined;
			if (!cmdText) return;
			const sid = useProjectsStore.getState().currentSessionId;
			if (!sid) {
				useToastStore.getState().add(t("app.noOpenSession"), "error");
				return;
			}
			const { sessions } = useProjectsStore.getState();
			const session = sessions.find((s) => s.id === sid);
			// 归属硬校验（任务组二 B2）：会话不在列表 = 归属未知，禁止回落全局项目
			// 发送（pid 带错 = 会话 2 操作会话 1 目录的前端根因之一）。宁可不发，不可发错。
			if (!session || !session.projectId) {
				useToastStore.getState().add(t("app.sessionNotFound"), "error");
				return;
			}
			const pid = session.projectId;
			const cmdStore = useComposerPrefsStore.getState();
			const prefs = cmdStore.bySession[sid];
			const cmdModel = prefs?.model ?? cmdStore.defaults.model;
			const cmdThinking = resolveThinking(
				cmdModel,
				prefs?.thinking,
				cmdStore.defaults.thinkingByModel,
			);
			if (!cmdModel) {
				useToastStore.getState().add(t("app.chooseModelFirst"), "error");
				return;
			}
			// 乐观显示用户消息（与 Composer.doSend 一致），再发 prompt
			useSessionStore
				.getState()
				.optimisticSend(sid, cmdText, session?.primaryAgent ?? "dev");
			api
				.post(
					`/api/agents/${encodeURIComponent(pid)}/${encodeURIComponent(sid)}/prompt`,
					{
						agentName: session?.primaryAgent ?? "dev",
						text: cmdText,
						model: cmdModel,
						thinking: cmdThinking,
					},
				)
				.catch((err) => {
					console.error("[pi-command] 发送失败:", err);
					useSessionStore.getState().failTurn(sid);
				});
		};
		window.addEventListener("wa-pi:pi-command", onPiCommand as EventListener);
		return () => {
			for (const [event, handler] of Object.entries(handlers)) {
				window.removeEventListener(event, handler);
			}
			window.removeEventListener("wa-pi:pi-command", onPiCommand as EventListener);
		};
		// 事件处理要按当前视图判断该定位哪一侧文件面板：视图切换时重订阅（开销可忽略）
	}, [view]);

	const hasTitleBar = shouldRenderTitleBar();

	return (
		<div className="flex h-screen bg-canvas flex-col">
			{hasTitleBar && <TitleBar />}
			<div className="flex flex-1 min-h-0" data-testid="app-body">
				<Sidebar
					onNewSession={() => setView("new-session")}
					onMore={() => setGalleryOpen(true)}
					onSelectSession={openSession}
					onNewSessionInProject={(pid) => {
						useProjectsStore.getState().selectProject(pid);
						useProjectsStore.getState().setCurrentSessionId(null);
						setView("new-session");
					}}
					onSelectProject={(pid) => {
						useProjectsStore.getState().selectProject(pid);
						useProjectsStore.getState().setCurrentSessionId(null);
						setView("new-session");
					}}
					onNewProject={() => {
						void useProjectsStore.getState().createProjectFromDir();
					}}
					currentView={view}
					tab={sidebarTab}
					onTabChange={setSidebarTab}
					sessionScope={sessionScope}
					onSessionScopeChange={setSessionScope}
				/>
				<SidebarResizer
					side="left"
					getWidth={() => useSidebarStore.getState().width}
					onResize={(w) => useSidebarStore.getState().setWidth(w)}
					testId="sidebar-resizer"
				/>
				<main className="flex-1 flex flex-col overflow-hidden">
					{connState === "reconnecting" && (
						<div className="flex items-center justify-center gap-2 px-4 py-1.5 text-xs bg-warning-soft text-warning border-b border-warning/20">
							<span
								className="inline-block w-2.5 h-2.5 rounded-full flex-shrink-0"
								style={{
									border: "2px solid var(--warning)",
									borderTopColor: "transparent",
									animation: "spin 0.8s linear infinite",
								}}
							/>
							{t("app.reconnecting")}
						</div>
					)}
					{retryInfo && (
						<div
							className="flex items-center justify-center gap-2 px-4 py-1.5 text-xs bg-warning-soft text-warning border-b border-warning/20"
							data-testid="retry-status-bar"
						>
							<span
								className="inline-block w-2.5 h-2.5 rounded-full flex-shrink-0"
								style={{
									border: "2px solid var(--warning)",
									borderTopColor: "transparent",
									animation: "spin 0.8s linear infinite",
								}}
							/>
							{retryInfo.attempt <= 2
								? t("app.retryWaiting")
								: t("app.retrying", {
										attempt: retryInfo.attempt,
										max: retryInfo.maxAttempts,
									})}
						</div>
					)}
					{netDegraded && !retryInfo && (
						<div
							className="flex items-center justify-center px-4 py-1.5 text-xs bg-danger-soft text-danger border-b border-danger/20"
							data-testid="net-status-bar"
						>
							{netMessage ?? t("app.netDegraded")}
						</div>
					)}
					{extTitle && (
						<div
							className="flex items-center justify-center gap-2 px-4 py-1.5 text-[calc(12px*var(--font-scale))] bg-surface-elevated text-secondary border-b border-hairline"
							data-testid="ext-title-bar"
						>
							<AnsiText text={extTitle} />
						</div>
					)}
					<div ref={mainRowRef} className="flex-1 flex overflow-hidden">
						{/* 聊天侧始终挂载：split 分屏按比例收窄；full 全屏时仅 display:none 视觉隐藏——
								预览任何模式切换/关闭都不卸载聊天子树，文件树展开、草稿、滚动位置等内部状态不丢 */}
						<div
							className="flex-1 flex flex-col overflow-hidden"
							style={chatPaneStyle(browserOpen, browserMode, splitRatio)}
						>
							{sidebarTab === "automation" ? (
								<AutomationMain />
							) : view === "empty" ? (
								<EmptyState
									onNewProject={() => {
										void useProjectsStore.getState().createProjectFromDir();
									}}
								/>
							) : null}
							{/* automation 页签独占主内容区：互斥渲染 new-session/session（view state 不动，切回 tasks 恢复原视图） */}
							{view === "new-session" && sidebarTab !== "automation" && (
								<NewSessionPane
									pendingAgent={pendingAgent}
									onConsumePendingAgent={() => setPendingAgent(null)}
								/>
							)}
							{view === "session" &&
								sidebarTab !== "automation" &&
								currentSessionId &&
								(() => {
									// IM 接入会话：来源文案拼到 header 状态行末尾；普通本地会话为 undefined。
									// 群聊会话按「群+用户」隔离，文案追加群与发送者，便于在会话详情区分。
									const imConv = conversations.find(
										(c) => c.sessionId === currentSessionId,
									);
									const label = imConv
										? imConv.chatType === "group"
											? t("app.imSourceGroup", {
													channel: imConv.channelName,
													chatId: imConv.chatId.slice(0, 8),
													from: imConv.fromUserId,
												})
											: t("app.imSourceSingle", { channel: imConv.channelName })
										: undefined;
									return (
										<SessionView
											sessionId={currentSessionId}
											sourceLabel={label}
											imConv={imConv}
										/>
									);
								})()}
						</div>
						{browserOpen && browserMode === "split" && (
							<>
								<SidebarResizer
									side="right"
									minWidth={320}
									maxRatio={0.8}
									getWidth={() =>
										useBrowserStore.getState().splitRatio *
										(mainRowRef.current?.clientWidth ?? window.innerWidth)
									}
									onResize={(w) => {
										// 分隔条给的是 px 宽，换算成主内容行内占比持久化
										const total = mainRowRef.current?.clientWidth ?? window.innerWidth;
										useBrowserStore.getState().setSplitRatio(w / total);
									}}
									testId="browser-split-resizer"
								/>
								<div
									className="flex flex-col overflow-hidden"
									style={{ width: `${splitRatio * 100}%`, flex: "none" }}
								>
									<BrowserPanel />
								</div>
							</>
						)}
						{browserOpen && browserMode === "full" && (
							<div className="flex-1 flex flex-col overflow-hidden">
								<BrowserPanel />
							</div>
						)}
					</div>
				</main>
				{galleryOpen && (
					<AgentGalleryModal
						onClose={() => setGalleryOpen(false)}
						onChatWith={(name) => {
							setGalleryOpen(false);
							chatWith(name);
						}}
						onEdit={(name) => {
							// 编辑弹窗叠加显示，列表保持打开（用户可在列表与编辑间对照）
							setConfigAgent(name);
						}}
						onCreated={(name) => {
							// 新建后打开编辑弹窗，列表保持打开
							setConfigAgent(name);
						}}
					/>
				)}
				{configAgent && (
					<AgentConfig agentName={configAgent} onClose={() => setConfigAgent(null)} />
				)}
				{agentMissingSessionId && (
					<AgentMissingModal
						sessionId={agentMissingSessionId}
						onClose={() => setAgentMissingSessionId(null)}
					/>
				)}
				{useProjectsStore((s) => s.dirPickerOpen) && (
					<DirTreePicker
						onPick={(cwd) => useProjectsStore.getState().createProjectFromPath(cwd)}
						onCancel={() => useProjectsStore.getState().closeDirPicker()}
					/>
				)}
				{useSettingsStore((s) => s.showSettings) && (
					<SettingsModal onClose={() => useSettingsStore.getState().close()} />
				)}
				{themeIntroOpen && (
					<ThemeIntroModal onClose={() => setThemeIntroOpen(false)} />
				)}
				{useOnboardingStore((s) => s.wizardOpen) && (
					<OnboardingWizard
						onClose={() => useOnboardingStore.getState().closeWizard()}
					/>
				)}
				{/* 命令面板：files 模式的文件根与当前页面文件树同源（无目录时面板提示无目录） */}
				{palette.open && (
					<CommandPalette
						open={palette.open}
						mode={palette.mode}
						fileRoot={view === "session" ? sessionFileRoot : newSessionFileRoot}
						fileScopeName={
							view === "session" ? sessionFileScopeName : newSessionProject?.name
						}
						onClose={() => setPalette((s) => ({ ...s, open: false }))}
					/>
				)}
				{/* 浮动模式：预览由独立窗口承载（能拖出主窗口），主窗口这里只剩最小化后的气泡入口 */}
				{browserOpen && browserMode === "float" && <FloatPreview />}
				{/* 文件预览 Modal 仅无桥（纯浏览器）时渲染：桌面端有桥时由独立窗口承载，
					双份渲染会闪现两个预览（store 驱动 driver 开窗的同时 Modal 也会弹出） */}
				{!hasFilePreviewBridge() && <FilePreviewModal />}
				<MediaPreviewModal />
				{/* 子代理转录弹窗（单例）：目标实例由委托卡写 store；常驻挂载，卡片卸载不连带关闭 */}
				<SubagentTranscriptModal
					open={useSessionStore((s) => s.transcript)}
					onClose={() => useSessionStore.getState().closeTranscript()}
				/>
				{/* 扩展 dialog 弹窗（select/confirm/input/editor）已移到 SessionView 内挂载：
				    按 sessionId 过滤 + 只在当前会话视图渲染，与 ask 同款会话锁定，
				    其它会话的 pending 不再盖住整个窗口 */}
				{/* 扩展 TUI 面板（ctx.ui.custom）三态浮窗已移到 SessionView 的聊天列容器内：
				    absolute 定位要相对聊天区域，挂在根节点会贴到整个窗口/盖住右侧面板 */}
				<ToastContainer />
				<RecordingCapsule />
			</div>
		</div>
	);
}
