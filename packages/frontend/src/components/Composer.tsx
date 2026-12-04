import { useState, useRef, useEffect, useMemo } from "react";
import type { AgentName, AttachmentDraft, ThinkingLevel } from "@wa-pi/shared";
import {
  buildHostDelegationUserText,
  isModelAvailable,
  resolveProviderSlug,
} from "@wa-pi/shared";
import { api } from "../api-client";
import { useProjectsStore } from "../store/projects";
import { useProvidersStore } from "../store/providers";
import { useAgentsStore } from "../store/agents";
import {
  resolveThinking,
  toDelegationSpec,
  useComposerPrefsStore,
  type DelegationDraft,
} from "../store/composer-prefs";
import { useCommandsStore } from "../store/commands";
import { useSessionStore } from "../store/session";
import { useToastStore } from "../store/toast";
import { expandTokens } from "../quick-invoke/tokens";
import { ComposerInput } from "./ui/ComposerInput";
import type { MenuItem } from "./ui/QuickInvokeMenu";
import { DelegationDialog } from "./delegation/DelegationDialog";
import {
  findAgentMenuItem,
} from "./delegation/agent-menu-item";
import { useTranslation } from "../i18n/useTranslation";

interface Props {
  sessionId: string;
  agentName: AgentName;
  isRunning?: boolean;
  isNewSession?: boolean;
  disabled?: boolean;
}

/** 发送锁窗口（ms）：距上次发送不足此时长的再次点击视为连点，拦截。与 NewSessionPane 同口径 */
const SEND_LOCK_MS = 500;

export function Composer({
  sessionId,
  agentName,
  isRunning,
  isNewSession,
  disabled,
}: Props) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  // === 草稿持久化 ===
  const draftRestoredRef = useRef(false); // 当前 session 是否已尝试恢复草稿（按 sessionId 重置）
  const textRef = useRef(""); // 始终同步最新 text，供 cleanup flush
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevSessionIdRef = useRef(sessionId);
  // 发送锁：按时间戳判定而非 setTimeout 复位——后台/无头页面里定时器会被延迟，
  // 复位前的下一次发送会被静默吞掉（E2E 实测紧接着的第二次发送没发出请求）
  const sendingAtRef = useRef(0);
  const { sessions, currentProjectId } = useProjectsStore();
  const session = sessions.find((s) => s.id === sessionId);
  const projectId = session?.projectId ?? currentProjectId ?? "";

  const prefs = useComposerPrefsStore((s) => s.bySession[sessionId]);
  const setSessionPrefs = useComposerPrefsStore((s) => s.setSessionPrefs);
  const loadSession = useComposerPrefsStore((s) => s.loadSession);
  // 会话 prefs 冷加载完成前禁止 auto-select：间隙内 model=null 会触发 ModelSelector
  // 自动选第一个模型并写进 prefs/defaults（"切几个会话后模型被重置为第一个"的根因）
  const prefsLoaded = useComposerPrefsStore(
    (s) => !!s.loadedBySession[sessionId],
  );

  const draftText = prefs?.text;

  // pi 扩展 setEditorText：替换输入框内容并写入草稿（ts 去重，同一次注入只应用一次）
  const injection = useSessionStore((s) => s.editorTextInjection[sessionId]);
  const appliedInjectionTsRef = useRef(0);
  useEffect(() => {
    if (injection && injection.ts !== appliedInjectionTsRef.current) {
      appliedInjectionTsRef.current = injection.ts;
      setText(injection.text);
      setSessionPrefs(sessionId, { text: injection.text });
      // 应用后立即清除 store 里的注入记录：appliedInjectionTsRef 随卸载重置，
      // 不清除则 Composer 重挂载（切「新会话」视图再切回）会重放旧注入、覆盖用户草稿
      useSessionStore.setState((s) => {
        const next = { ...s.editorTextInjection };
        delete next[sessionId];
        return { editorTextInjection: next };
      });
    }
  }, [injection, sessionId, setSessionPrefs]);

  // 渲染期：sessionId 变化 → 立即清空输入框（消除旧会话文本残留一帧）+ 重置恢复标记
  if (prevSessionIdRef.current !== sessionId) {
    prevSessionIdRef.current = sessionId;
    draftRestoredRef.current = false;
    setText("");
  }
  // textRef 始终同步最新 text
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
      setSessionPrefs(sessionId, { text: next });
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
        setSessionPrefs(mySessionId, { text: textRef.current });
      }
    };
  }, [sessionId, setSessionPrefs]);

  useEffect(() => {
    void loadSession(sessionId);
  }, [sessionId, loadSession]);

  const model = prefs?.model ?? null;
  // thinking 显示值：该模型的记录 → 会话值 → default（见 resolveThinking 注释）
  const defaults = useComposerPrefsStore((s) => s.defaults);
  const setSessionModel = useComposerPrefsStore((s) => s.setSessionModel);
  const thinking = resolveThinking(
    model,
    prefs?.thinking,
    defaults.thinkingByModel,
  );
  const attachments = prefs?.attachments ?? [];
  // @ 智能体直达委派卡片（任务 13）：存在时锁定输入框（ComposerInput 内部处理），
  // 发送时映射为 DelegationSpec 构造本批次 host
  const delegations = prefs?.delegations ?? [];
  const providers = useProvidersStore((s) => s.providers);
  // 委派弹窗的模型列表：与 ComposerInput 传给 DelegateSelector 的 delegateModels 同源同形状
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
  const agents = useAgentsStore((s) => s.list);
  // 弹窗的历史候选：本会话已有消息（用于「附带历史」预览）；NewSessionPane 无历史传 []
  const history = useSessionStore((s) => s.messagesBySession[sessionId]);

  const doSend = (targetAgent: AgentName, expandedText: string) => {
    // 归属硬校验（任务组二 B2）：会话不在列表 = 归属未知（切换竞态/快照滞后），
    // 禁止回落全局项目发送——pid 带错会让 kernel 按错误项目建会话/定位进程
    //（「会话 2 操作会话 1 工作目录」的前端根因之一）。宁可不发，不可发错。
    if (!session) {
      useToastStore.getState().add(t("app.sessionNotFound"), "error");
      return;
    }
    sendingAtRef.current = Date.now();
    // 已注册扩展命令（如 /uidemo、内置插件的 /goal）：pi 拦截直接执行 handler、不产生
    // user 回声，跳过乐观插入——否则聊天窗会多出一条并不存在的用户消息
    // （与 kernel 侧 session:echo_user 抑制规则一致）。
    // 注意用未过滤的 allCommands：开关关闭的命令不出现在 / 菜单，但 pi 只要注册了
    // 就仍会拦截执行，回显抑制必须与 kernel 口径一致。
    const trimmed = expandedText.trim();
    const isExtCmd =
      trimmed.startsWith("/") &&
      useCommandsStore
        .getState()
        .allCommands.some(
          (c) =>
            c.source === "extension" &&
            c.name === trimmed.slice(1).split(/\s/, 1)[0],
        );
    // @ 智能体直达委派（任务 13）：有卡片时构造本批次 host。
    // 卡片存在时输入框文本必为空或裸「@」/纯空白（ComposerInput 锁定态保证），一律视为空：
    // text 用构造的委派消息文本，不把「@」发出去；请求体带 delegationId/delegations。
    const specs = delegations.map(toDelegationSpec);
    const host =
      specs.length > 0
        ? {
            delegationId: `host_${crypto.randomUUID()}`,
            delegations: specs,
            drafts: delegations,
          }
        : undefined;
    const sendText = host ? buildHostDelegationUserText(specs) : expandedText;
    // 空闲时：乐观 UI 立即显示用户消息 + AI loading，不等 SDK 回声。
    // 运行中：消息发给 kernel 入队（followUp），立即显示在顶部队列面板。
    if (isRunning) {
      // 排队路径不落 optimistic 行（optimisticSend 不适用）：仅补写回滚凭据，
      // 校验失败时卡片才能还回输入框（凭据按 delegationId 精确匹配）
      if (host)
        useSessionStore
          .getState()
          .recordHostDelegationEcho(sessionId, host.delegationId, delegations);
      // 乐观追加到排队列表，同时标记 optimisticEcho 防止 kernel 的 session:echo_user
      // 把 followUp 消息重复注入到会话列表（echo_user 会对每条 prompt 回传）
      useSessionStore.setState((s) => {
        const cur = s.queueBySession[sessionId];
        return {
          queueBySession: {
            ...s.queueBySession,
            [sessionId]: {
              steering: cur?.steering ?? [],
              followUp: cur ? [...cur.followUp, sendText] : [sendText],
            },
          },
          optimisticEchoBySession: {
            ...s.optimisticEchoBySession,
            [sessionId]: true,
          },
        };
      });
    } else if (!isExtCmd) {
      // 附件一并随乐观消息保留：发送失败（请求未达 kernel、无回声）后
      // 点「重新发送」时靠它把附件重发，否则附件静默丢失。
      // host 存在时额外追加委派卡片行（role=custom），校验失败可整行回滚
      useSessionStore
        .getState()
        .optimisticSend(
          sessionId,
          sendText,
          targetAgent,
          attachments.length > 0 ? attachments : undefined,
          host,
        );
    }
    // 发送消息视为活跃：刷新该会话 lastActivity（点击查看不更新，发消息/收回复才更新）
    useProjectsStore.getState().touchSession(sessionId);
    api
      .post(
        `/api/agents/${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}/prompt`,
        {
          agentName: targetAgent,
          text: sendText,
          model: model!,
          thinking,
          // 委派两栏显式携带（undefined 归一为 null=跟随）：会话里改回「跟随」必须
          // 能让 kernel 重置句柄旧值；省略字段会让 kernel 不变更（那是 scheduler/IM 语义）
          delegateModel: prefs?.delegateModel ?? null,
          delegateThinking: prefs?.delegateThinking ?? null,
          attachments: attachments.length > 0 ? attachments : undefined,
          // @ 智能体直达委派批次（有卡片时携带）
          delegationId: host?.delegationId,
          delegations: host ? host.delegations : undefined,
        },
      )
      .catch((err) => {
        // HTTP 发送失败（网络等，请求未达 kernel）时 host 批次一并回滚（P-F5）：
        // 乐观卡片行 + 其前的乐观 user 行移除、卡片草稿还回输入框——否则卡片行
        // 悬挂恒「执行中」。rollback 按 delegationId 凭据精确匹配，排队/并发下
        // 过期批次不误还；排队路径无乐观行，仅清凭据并还回 drafts。
        if (host) {
          const drafts = useSessionStore
            .getState()
            .rollbackHostDelegation(sessionId, host.delegationId);
          if (drafts) setSessionPrefs(sessionId, { delegations: drafts });
        }
        console.error("[composer] 发送失败:", err);
        useSessionStore.getState().failTurn(sessionId);
      });
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    // 发送后清理（B 轮规则）：卡片与附件两个分支都清空；text 仅无卡片时清空——
    // 带卡片发送只触发委托（请求体 text 已是委派摘要），用户文字保留并恢复可编辑，
    // 可继续输入；裸「@」/纯空白/空视为空清掉。保留分支显式写回原文：
    // 防抖已被上方取消，不写回则草稿会落后于输入框显示的内容。
    if (host) {
      const raw = textRef.current.trim();
      if (raw === "" || raw === "@") {
        setText("");
        setSessionPrefs(sessionId, { text: "" });
      } else {
        setSessionPrefs(sessionId, { text: textRef.current });
      }
      setSessionPrefs(sessionId, { attachments: [] });
      // 卡片已随消息发出，清空草稿（校验失败时由 App.tsx 回滚还回）
      setSessionPrefs(sessionId, { delegations: [] });
    } else {
      setText("");
      setSessionPrefs(sessionId, { text: "" });
      setSessionPrefs(sessionId, { attachments: [] });
      setSessionPrefs(sessionId, { delegations: [] });
    }
  };

  const handleSend = () => {
    if (disabled) return;
    // @[xxx] 不剥离，原样保留给主智能体识别（由 WA_PI_DEFAULT_SYSTEM_PROMPT 中的规则触发 delegate）
    const expandedText = expandTokens(text);
    // 附件即可独立成消息：空文字 + 附件可发（kernel 拼 Attachments 段）；纯空格且无附件仍拦。
    // 委派卡片也算内容（任务 13）：仅卡片可发送（有卡片时文字被锁定，二者不共存）
    const hasContent =
      !!expandedText.trim() ||
      attachments.length > 0 ||
      delegations.length > 0;
    if (
      !hasContent ||
      !isModelAvailable(model, providers) ||
      Date.now() - sendingAtRef.current < SEND_LOCK_MS ||
      !projectId
    )
      return;
    doSend(agentName, expandedText);
  };

  const handleSendSteer = () => {
    if (disabled) return;
    const expandedText = expandTokens(text);
    const hasContent =
      !!expandedText.trim() ||
      attachments.length > 0 ||
      delegations.length > 0;
    if (
      !hasContent ||
      !isModelAvailable(model, providers) ||
      Date.now() - sendingAtRef.current < SEND_LOCK_MS ||
      !projectId
    )
      return;
    // 有卡片：直接走 doSend（prompt 排队语义），不走 /steer——
    // 委派批次必须由 kernel prompt 链路统一处理（校验/落盘/回执）
    if (delegations.length > 0) {
      doSend(agentName, expandedText);
      return;
    }
    if (!isRunning) {
      // 空闲：等同普通发送（走 doSend 完整清理逻辑）
      doSend(agentName, expandedText);
      return;
    }
    // 运行中：若已有一条引导中（steering 非空），同一会话同时只允许一条引导——
    // 再按 Ctrl+Enter 降级为排队（走 doSend），不叠加第二个引导。
    const hasActiveSteer =
      (useSessionStore.getState().queueBySession[sessionId]?.steering?.length ??
        0) > 0;
    if (hasActiveSteer) {
      doSend(agentName, expandedText);
      return;
    }
    // 运行中：无引导中 → 乐观加入 steering 队列 + 调 /steer（复刻 SessionView.handlePromote 模式，
    // 不设 optimisticEcho——/steer 不触发 session:echo_user，与 handlePromote 一致）
    useSessionStore.setState((s) => {
      const cur = s.queueBySession[sessionId];
      return {
        queueBySession: {
          ...s.queueBySession,
          [sessionId]: {
            steering: cur?.steering?.includes(expandedText)
              ? cur.steering
              : [...(cur?.steering ?? []), expandedText],
            followUp: cur?.followUp ?? [],
          },
        },
      };
    });
    api
      .post(`/api/sessions/${encodeURIComponent(sessionId)}/steer`, {
        text: expandedText,
        attachments: attachments.length > 0 ? attachments : undefined,
      })
      .catch((err) => {
        console.error("[composer] 引导发送失败:", err);
        // 回滚乐观入队的引导条目（2026-10-08 任务 2：失败必须回执）：kernel 未收到，
        // 条目留在面板会永远悬着误导用户「引导已发出」
        useSessionStore.setState((s) => {
          const cur = s.queueBySession[sessionId];
          if (!cur) return {};
          return {
            queueBySession: {
              ...s.queueBySession,
              [sessionId]: {
                steering: (cur.steering ?? []).filter((t) => t !== expandedText),
                followUp: cur.followUp ?? [],
              },
            },
          };
        });
        // 失败回执：提示区可见，用户可重新发送（复用 toast 既有通道）
        useToastStore.getState().add(t("composerExtra.steerFailed"), "error");
      });
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setText("");
    setSessionPrefs(sessionId, { text: "" });
    // 附件已随引导发出，与 doSend 一致清空（此前漏清导致附件残留在输入框）
    setSessionPrefs(sessionId, { attachments: [] });
  };

  return (
    <div className="px-6 py-3 pb-5" data-testid="composer">
      <ComposerInput
        text={text}
        setText={handleTextChange}
        model={model}
        setModel={(m) => setSessionModel(sessionId, m)}
        thinking={thinking}
        setThinking={(t) => setSessionPrefs(sessionId, { thinking: t })}
        delegateModel={prefs?.delegateModel ?? null}
        delegateThinking={prefs?.delegateThinking ?? null}
        onDelegateChange={(patch) => {
          // DelegateSelector 发字段级 patch（未触碰的栏键不存在）：按存在性映射进
          // SessionPrefs——显式 undefined 直接展开会覆盖另一栏已设值（抹掉它）
          setSessionPrefs(sessionId, {
            ...(patch.model !== undefined
              ? { delegateModel: patch.model }
              : {}),
            ...(patch.thinking !== undefined
              ? { delegateThinking: patch.thinking }
              : {}),
          });
        }}
        attachments={attachments}
        setAttachments={(updater) => {
          const current =
            useComposerPrefsStore.getState().bySession[sessionId]
              ?.attachments ?? [];
          const next =
            typeof updater === "function"
              ? (updater as (prev: AttachmentDraft[]) => AttachmentDraft[])(
                  current,
                )
              : updater;
          setSessionPrefs(sessionId, { attachments: next });
        }}
        delegations={delegations}
        onDelegationsChange={(next) =>
          setSessionPrefs(sessionId, { delegations: next })
        }
        onAgentMention={(id) =>
          setDlg({ agent: findAgentMenuItem(agents, id), draft: null })
        }
        onEditDelegation={(d) =>
          setDlg({ agent: findAgentMenuItem(agents, d.agent), draft: d })
        }
        projectId={projectId}
        sessionId={sessionId}
        onSend={handleSend}
        onSendSteer={handleSendSteer}
        sendDisabled={!projectId}
        disabled={disabled}
        placeholder={
          disabled
            ? t("composerExtra.placeholderBlocked")
            : isRunning
              ? t("composerExtra.placeholderQueued")
              : t("newSession.placeholder", { agent: agentName })
        }
        isRunning={isRunning}
        isNewSession={isNewSession}
        currentAgentName={agentName}
        modelAutoSelectEnabled={prefsLoaded}
      />
      {/* @ 智能体直达委派弹窗（任务 13）：草稿切换重挂载（key 变化）确保编辑态回填正确。
        onConfirm：编辑保留原草稿 id（原位替换）；新建分配新 id 后追加 */}
      {dlg && (
        <DelegationDialog
          key={dlg.draft?.id ?? dlg.agent.id}
          agent={dlg.agent}
          draft={dlg.draft}
          defaults={{
            model: prefs?.delegateModel ?? null,
            thinking: prefs?.delegateThinking ?? null,
          }}
          models={delegateModels}
          history={history ?? []}
          // P-F4：按会话实际有无消息决定「附带历史」开关可用性（NewSessionPane 保持 false）；
          // 刚创建还没有消息的已有会话里开关禁用，避免拿到空摘录
          isHistoryAvailable={(history ?? []).length > 0}
          projectId={projectId}
          sessionId={sessionId}
          onConfirm={(next) => {
            const confirmed: DelegationDraft = {
              ...next,
              id: dlg.draft ? dlg.draft.id : crypto.randomUUID(),
            };
            const current =
              useComposerPrefsStore.getState().bySession[sessionId]
                ?.delegations ?? [];
            const replaced = dlg.draft
              ? current.map((d) => (d.id === dlg.draft!.id ? confirmed : d))
              : [...current, confirmed];
            setSessionPrefs(sessionId, { delegations: replaced });
            setDlg(null);
          }}
          onCancel={() => setDlg(null)}
        />
      )}
    </div>
  );
}
