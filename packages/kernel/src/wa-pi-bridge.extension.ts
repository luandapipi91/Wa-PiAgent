// SPDX-License-Identifier: MIT
// wa-pi-bridge.extension.ts —— WaPi RPC 模式宿主工具桥（静态扩展文件）
//
// 本文件由 ensureBridgeExtension() 复制到 GENERATED_DIR/wa-pi-bridge.ts，
// Pi 进程经 -e 加载。所有工具的 execute 经 HTTP 回调 kernel 的 /bridge/tool 端点。
//
// 工具文案与 Schema 来源于 @wa-pi/shared/tool-schemas.ts（复制到同目录下）。
// 不再动态生成——文案统一来源，kernel 侧与 bridge 侧引用同一份定义。

import type {
	ExtensionAPI,
	MessageEndEvent,
	ToolCallEvent,
	ToolExecutionEndEvent,
	UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Type } from "typebox";
import {
	ASK_DESCRIPTION,
	ASK_PROMPT_GUIDELINES,
	AskParamsSchema,
	MEM_SCOPE_DESC,
	MEM_ADD_DESC,
	MEM_ADD_SNIPPET,
	MEM_REPLACE_DESC,
	MEM_REPLACE_SNIPPET,
	MEM_REMOVE_DESC,
	MEM_REMOVE_SNIPPET,
	MEM_READ_DESC,
	MEM_READ_SNIPPET,
	MEM_SEARCH_DESC,
	MEM_SEARCH_SNIPPET,
	MemoryTargetSchema,
	MemoryScopeSchema,
	MemoryKindSchema,
	MemorySearchParamsSchema,
	KB_SEARCH_DESCRIPTION,
	KB_SEARCH_SNIPPET,
	KB_READ_DESCRIPTION,
	KB_READ_PARAMS_SCHEMA,
	KB_READ_SNIPPET,
	KB_SEARCH_PARAMS_SCHEMA,
	DELEGATE_DESCRIPTION,
	DelegateParamsSchema,
	PREVIEW_OPEN_DESCRIPTION,
	PreviewOpenParamsSchema,
	BACKGROUND_RUN_DESCRIPTION,
	BACKGROUND_STATUS_DESCRIPTION,
	BACKGROUND_CANCEL_DESCRIPTION,
	BackgroundRunParamsSchema,
	BackgroundStatusParamsSchema,
	BackgroundCancelParamsSchema,
} from "./tool-schemas.ts";
import type { HostDelegationCustomMessage } from "./tool-schemas.ts";
import {
	applySizeLimit,
	markMissingFiles,
	recordAfter,
	recordBefore,
	serializeSnapshots,
} from "./file-snapshot.ts";
import type {
	FileSnapshotRecord,
	SnapshotReadResult,
} from "./file-snapshot.ts";
import {
	buildDateContextContent,
	DATE_CONTEXT_CUSTOM_TYPE,
	localDateStr,
	shouldInjectDateContext,
} from "./date-context.ts";
import {
	buildResultMessage,
	fetchPendingResults,
} from "./background-notify.ts";

// =========================================================================
// kernel spawn pi 时注入的三个环境变量
// =========================================================================

const BRIDGE_URL = process.env.WA_PI_BRIDGE_URL;
const BRIDGE_TOKEN = process.env.WA_PI_BRIDGE_TOKEN;
const BRIDGE_SESSION_ID = process.env.WA_PI_SESSION_ID;

const DEFAULT_TIMEOUT_MS = 60_000; // 普通工具 60s
const AGENT_END_REPORT_TIMEOUT_MS = 10_000; // agent_end 文件修改上报：本地请求，10s 足够
const ASK_TIMEOUT_MS = 600_000; // ask 等用户回答，放宽到 10 分钟
const DELEGATE_TIMEOUT_MS = 600_000; // delegate：10 分钟无任何帧才判死（流式后"无帧"才是真卡死）
// 用户停止（delegate）：kernel 侧中止快照轮询——500ms × 最多 10 次 = 5 秒窗口
const SNAPSHOT_POLL_INTERVAL_MS = 500;
const SNAPSHOT_POLL_MAX_ATTEMPTS = 10;
// 单条 assistant 消息允许的工具调用上限（异常输出风暴防护，见下方 message_end 钩子）。
// 注意阈值必须远高于正常并行量：一轮回复并行调几十个工具（批量读文件/搜索/子代理）很常见，
// 不能被当成异常。256 在正常并行上限之上留足余量，又能兜住模型复读式输出（本次事故 5200 个）。
const MAX_TOOL_CALLS_PER_MESSAGE = 256;

// bridge 偶发断开重试：pi 侧 fetch 的 socket 可能被 Bun 非确定性清理（GC/keep-alive），
// 断开后重试能恢复长连接（ask 等用户回答期间尤其需要）。重试前校验 signal 未 abort
// （ask 仍有效），避免用户已取消/工具已中止时无谓重试。
const MAX_BRIDGE_RETRIES = 5;
const BRIDGE_RETRY_DELAY_MS = 1_000;

type BridgeToolResult = {
	content: Array<{ type: "text"; text: string }>;
	// pi 0.82 起 AgentToolResult.details 为必填（类型层面对齐；运行期 undefined 行为不变）
	details: unknown;
	/** 子代理用量记录（delegate）：pi 侧薄壳逐条 pi.appendUsage() */
	usageRecords?: unknown;
};

function missingEnvError(): string | null {
	if (!BRIDGE_URL || !BRIDGE_TOKEN || !BRIDGE_SESSION_ID) {
		return "bridge 环境变量缺失（WA_PI_BRIDGE_URL / WA_PI_BRIDGE_TOKEN / WA_PI_SESSION_ID）：该工具只在 wa-pi 宿主下可用";
	}
	return null;
}

function failResult(text: string, error: string): BridgeToolResult {
	return { content: [{ type: "text", text }], details: { error } };
}

/** delegate 中止快照路径（kernel 侧修法 A 落盘，本进程轮询读取）：
 *  WA_PI_DIR/subagent-results/<toolCallId>.json。kernel spawn pi 时 env 必注入
 *  PI_CODING_AGENT_DIR=WA_PI_DIR，双源兕底。 */
function snapshotFilePath(toolCallId: string): string {
	const dir = process.env.WA_PI_DIR || process.env.PI_CODING_AGENT_DIR || ".";
	return resolve(dir, "subagent-results", `${toolCallId}.json`);
}

/** 判断是否「用户主动停止」类错误：工具 signal 已 abort（ctrl 级联中止）或错误名/消息
 *  含 abort 标记。bridge 空闲超时不是用户停止，由 isIdleTimeoutError 单独识别。 */
function isUserAbortError(
	err: unknown,
	signal: AbortSignal | undefined,
): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	if (signal?.aborted) return true;
	const name = (err as any)?.name;
	return (
		(typeof name === "string" && name.includes("Abort")) || /abort/i.test(msg)
	);
}

/** bridge 空闲超时（600s 无帧判死）：链路假死或双看门狗叠加时触发。pi 断连会被
 *  kernel 感知并级联中止子代理、在 abort 瞬间落盘快照——与用户停止同走快照回收
 *  通道，否则部分进度全部丢失（2026-09-21 生产事故：98 分钟任务、347 次工具
 *  调用的部分进度躺在快照里无人读取）。 */
function isIdleTimeoutError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.includes("bridge 空闲超时");
}

/** 轮询读 kernel 中止快照：读到 final 立即返回；partial 记下继续等（kernel settle
 *  收尾后可能升级为 final）；窗口耗尽返回最后见到的 partial 或 null。读不到或
 *  JSON 损坏继续轮询。 */
async function pollAbortSnapshot(toolCallId: string): Promise<any | null> {
	let partial: any = null;
	for (let i = 0; i < SNAPSHOT_POLL_MAX_ATTEMPTS; i++) {
		if (i > 0) {
			await new Promise((r) => setTimeout(r, SNAPSHOT_POLL_INTERVAL_MS));
		}
		try {
			const parsed = JSON.parse(
				readFileSync(snapshotFilePath(toolCallId), "utf8"),
			);
			if (parsed?.phase === "final") return parsed;
			if (parsed?.phase === "partial") partial = parsed;
		} catch {
			/* 未落盘或损坏：继续轮询 */
		}
	}
	return partial;
}

/** 判断错误是否属于可重试的"连接断开"（区别于 token 错误、参数错误等永久失败）。 */
function isRetryableDisconnect(msg: string): boolean {
	return (
		msg.includes("socket connection was closed unexpectedly") ||
		msg.includes("socket hang up")
	);
}

// 经 HTTP 回调 kernel /bridge/tool。任何失败（网络/非 2xx/超时/格式非法）都转成
// 文本结果返回，绝不抛出——避免异常导致 pi 进程崩溃。
async function callBridge(
	tool: string,
	toolCallId: string,
	params: unknown,
	signal: AbortSignal | undefined,
	// 默认 60s 空闲兜底：下面 timeout:false 已关掉 Bun 300s 原生硬超时，
	// 若允许省略，未来新增工具忘传时将无任何兜底、永久挂起。传 0 可显式关闭。
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
	retryCount: number = 0,
): Promise<BridgeToolResult> {
	const missing = missingEnvError();
	if (missing) return failResult(missing, "missing_env");
	const ctrl = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	// 空闲超时：每收到一个数据块就重置。只有"长时间无任何帧"才判死——
	// 子代理跑得久但持续有进度帧时不应被掐断。timeoutMs <= 0 为显式关闭。
	const armIdleTimer = () => {
		if (timeoutMs <= 0) return;
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(
			() => ctrl.abort(new Error(`bridge 空闲超时 (${timeoutMs}ms 无任何帧)`)),
			timeoutMs,
		);
	};
	armIdleTimer();
	const onToolAbort = () =>
		ctrl.abort((signal && signal.reason) || new Error("aborted"));
	if (signal) {
		if (signal.aborted) onToolAbort();
		else signal.addEventListener("abort", onToolAbort, { once: true });
	}
	try {
		// timeout:false —— Bun 原生 fetch 有 300s 硬超时（TimeoutError "The operation timed out."，
		// code 23），与 signal 无关、无法被 AbortSignal 延长（bun 1.3.14 实证 ~300,003ms 触发；
		// bun 1.4 已尊重 timeout 参数（oven-sh/bun#16682），但默认硬超时仍存在，timeout:false
		// 依然是关闭它的必要方式）。必须关掉它，否则下面 600s 的空闲超时永远轮不到生效。
		// Bun 专属选项，Node/undici 会忽略。
		const init: RequestInit & { timeout?: boolean } = {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: BRIDGE_TOKEN,
				sessionId: BRIDGE_SESSION_ID,
				toolCallId,
				tool,
				params,
			}),
			signal: ctrl.signal,
			timeout: false,
		};
		const res = await fetch(`${BRIDGE_URL}/bridge/tool`, init);
		// 流式协议：delegate 返回 NDJSON，逐帧解析 started/progress/ping/final。
		// started/progress/ping 帧仅证明存活（刷新空闲超时），进度已由 kernel SSE 直推前端，
		// 这里只关心 final 帧来组装结果。
		const isStream = (res.headers.get("content-type") ?? "").includes("x-ndjson");
		if (isStream && res.body) {
			const reader = res.body.getReader();
			const dec = new TextDecoder();
			let buf = "";
			let finalFrame: any = null;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				armIdleTimer(); // 收到数据块 → 刷新空闲超时（有帧即存活）
				buf += dec.decode(value, { stream: true });
				// 按行切分：最后一行可能不完整（无尾随 \n），留到下一轮拼接
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					let frame: any;
					try {
						frame = JSON.parse(line);
					} catch {
						// 单行解析失败：跳过坏帧，不打断流
						continue;
					}
					if (frame.type === "final") {
						finalFrame = frame;
						break;
					}
					// started/progress/ping 帧仅证明存活，不消费
				}
				if (finalFrame) break;
			}
			if (finalFrame) {
				if (finalFrame.ok) {
					return {
						content: finalFrame.result.content,
						details: finalFrame.result.details,
						// 子代理用量记录（delegate）：透传给 pi 侧薄壳，逐条 pi.appendUsage()
						usageRecords: finalFrame.result.usageRecords,
					};
				}
				const err = finalFrame.error ?? "unknown";
				return failResult(`bridge 调用失败: ${err}`, err);
			}
			// 流结束但无 final 帧：连接中断（kernel 侧异常关闭流，可能是偶发断开）
			if (retryCount < MAX_BRIDGE_RETRIES && !signal?.aborted) {
				await new Promise((r) => setTimeout(r, BRIDGE_RETRY_DELAY_MS));
				return callBridge(
					tool,
					toolCallId,
					params,
					signal,
					timeoutMs,
					retryCount + 1,
				);
			}
			return failResult(
				"bridge 调用失败: 连接中断（未收到 final 帧）",
				"stream_interrupted",
			);
		}
		// 降级：非流式响应（老 kernel 或 ask/memory），走旧 JSON 解析
		const data = (await res.json().catch(() => null)) as any;
		if (!res.ok) {
			const errMsg =
				data && typeof data.error === "string" ? data.error : `http_${res.status}`;
			return failResult(`bridge 调用失败: ${errMsg}`, errMsg);
		}
		if (!data || !Array.isArray(data.content)) {
			return failResult("bridge 调用失败: 响应格式非法", "invalid_response");
		}
		return { content: data.content, details: data.details };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		// 偶发断开（socket 被对端关闭）+ 还有重试次数 + ask 仍有效（signal 未 abort）
		// → 间隔 1 秒后递归重试，让长连接（ask 等用户）在偶发断开后能续上。
		if (
			retryCount < MAX_BRIDGE_RETRIES &&
			isRetryableDisconnect(msg) &&
			!signal?.aborted
		) {
			await new Promise((r) => setTimeout(r, BRIDGE_RETRY_DELAY_MS));
			return callBridge(
				tool,
				toolCallId,
				params,
				signal,
				timeoutMs,
				retryCount + 1,
			);
		}
		// 用户主动停止或 bridge 空闲超时：bridge 流已死、final 帧到不了，
		// 经 kernel 侧快照文件中转部分结果（修法 B）。空闲超时时 pi 断连已触发
		// kernel 级联中止并在 abort 瞬间落盘快照（writeImmediateFinal），轮询窗口足够。
		const idleTimeout = isIdleTimeoutError(err);
		if (
			tool === "delegate" &&
			(isUserAbortError(err, signal) || idleTimeout)
		) {
			const snap = await pollAbortSnapshot(toolCallId);
			// 文案区分「已停止」（用户意图）与「空闲超时」（链路/看门狗判死），
			// 父模型据此决定续派还是收尾
			const prefix = idleTimeout
				? "bridge 空闲超时，已回收部分进度。"
				: "已停止。";
			if (snap?.phase === "final") {
				return {
					content: [{ type: "text", text: `${prefix}${snap.text ?? ""}` }],
					details: snap.details,
				};
			}
			if (snap?.phase === "partial") {
				const tasks = Array.isArray(snap.tasks) ? snap.tasks : [];
				const summary = tasks
					.map((t: any) => `#${t.index ?? "?"} ${t.agent ?? "?"}`)
					.join("、");
				return {
					content: [
						{
							type: "text",
							text: `${prefix}部分进度：${summary || "（无任务信息）"}`,
						},
					],
					details: { interrupted: true },
				};
			}
			// 窗口内没读到快照 → 落到下方维持现状错误文案
		}
		return failResult(`bridge 调用失败: ${msg}`, msg);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (signal) signal.removeEventListener("abort", onToolAbort);
	}
}

// =========================================================================
// 工具注册
// =========================================================================

// ———— Codemode only 档与第三方工具 ————
// bridge 自身 14 个工具注册为 model-only（下方各 registerTool），only 档保持直接
// 声明不失效。第三方扩展（用户 packages）的工具曝光由其注册时
// 的 definition 决定（默认 direct），pi 扩展 API 未暴露 getToolDefinition（完整
// 定义含 execute 仅存于 AgentSession 内部），事后无法重注册换曝光——第三方工具
// 在 only 档走脚本（pi 1.9.0 起可调工具清单见系统提示的 codemode 段，属 only 正常语义，非失效）。
// 曾尝试 session_start 时遍历 getAllTools 重注册，真机报 getToolDefinition is
// not a function 已回滚；且 getAllTools 为 runtime action 方法，加载期禁调。

export default function (pi: ExtensionAPI) {
	// model-only：模型可直调、codemode 脚本不可调（pi 对交互式工具的官方语义）。
	// 脚本调用 ask_user_question 会永久挂死：嵌套调用不进 transcript → 前端无
	// 提问卡片可答 → ask 无硬超时。仅豁免真正等待用户交互的工具。
	pi.registerTool({
		exposure: "model-only",
		name: "ask_user_question",
		label: "Ask User",
		description: ASK_DESCRIPTION,
		promptGuidelines: ASK_PROMPT_GUIDELINES,
		parameters: AskParamsSchema,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"ask_user_question",
				toolCallId,
				params,
				signal,
				ASK_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "memory_add",
		label: "Memory",
		description: MEM_ADD_DESC,
		promptSnippet: MEM_ADD_SNIPPET,
		parameters: Type.Object({
			target: MemoryTargetSchema,
			scope: Type.Optional(MemoryScopeSchema),
			content: Type.String({ description: "The entry content to append." }),
			kind: Type.Optional(MemoryKindSchema),
			title: Type.Optional(
				Type.String({
					description: "Optional short title; derived from content when omitted.",
				}),
			),
			tags: Type.Optional(
				Type.Array(Type.String(), {
					description: "Optional keywords for retrieval.",
				}),
			),
		}),
		async execute(toolCallId, params, signal) {
			return callBridge(
				"memory_add",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "memory_replace",
		label: "Memory",
		description: MEM_REPLACE_DESC,
		promptSnippet: MEM_REPLACE_SNIPPET,
		parameters: Type.Object({
			id: Type.Optional(
				Type.String({
					description: "Entry id from memory_search (preferred).",
				}),
			),
			target: Type.Optional(MemoryTargetSchema),
			scope: Type.Optional(MemoryScopeSchema),
			oldText: Type.Optional(
				Type.String({
					description:
						"Substring uniquely identifying the entry when id is unknown.",
				}),
			),
			newContent: Type.String({
				description: "The replacement entry content.",
			}),
		}),
		async execute(toolCallId, params, signal) {
			return callBridge(
				"memory_replace",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "memory_remove",
		label: "Memory",
		description: MEM_REMOVE_DESC,
		promptSnippet: MEM_REMOVE_SNIPPET,
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Entry id (preferred)." })),
			target: Type.Optional(MemoryTargetSchema),
			scope: Type.Optional(MemoryScopeSchema),
			oldText: Type.Optional(
				Type.String({
					description:
						"Substring uniquely identifying the entry when id is unknown.",
				}),
			),
		}),
		async execute(toolCallId, params, signal) {
			return callBridge(
				"memory_remove",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "memory_read",
		label: "Memory",
		description: MEM_READ_DESC,
		promptSnippet: MEM_READ_SNIPPET,
		parameters: Type.Object({
			id: Type.String({
				description: "Entry id from memory_search (required).",
			}),
		}),
		async execute(toolCallId, params, signal) {
			return callBridge(
				"memory_read",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "memory_search",
		label: "Memory",
		description: MEM_SEARCH_DESC,
		promptSnippet: MEM_SEARCH_SNIPPET,
		parameters: MemorySearchParamsSchema,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"memory_search",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "knowledge_search",
		label: "Knowledge",
		description: KB_SEARCH_DESCRIPTION,
		promptSnippet: KB_SEARCH_SNIPPET,
		parameters: KB_SEARCH_PARAMS_SCHEMA,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"knowledge_search",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "knowledge_read",
		label: "Knowledge Read",
		description: KB_READ_DESCRIPTION,
		promptSnippet: KB_READ_SNIPPET,
		parameters: KB_READ_PARAMS_SCHEMA,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"knowledge_read",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		description: DELEGATE_DESCRIPTION,
		parameters: DelegateParamsSchema,
		async execute(toolCallId, params, signal) {
			const r = await callBridge(
				"delegate",
				toolCallId,
				params,
				signal,
				DELEGATE_TIMEOUT_MS,
			);
			// 子代理用量：kernel 侧每子代理一条 usageRecords（kind=subagent），
			// 逐条写入 pi 官方 stats（pi 1.8.0 appendUsage）。kernel 不再返回聚合
			// usage——这里若再透出会导致 pi 双计。
			for (const rec of (r.usageRecords ?? []) as UsageRecord[]) pi.appendUsage(rec);
			return { content: r.content, details: r.details };
		},
	});


	// preview_open：把网址/项目内 html 送到用户的内置 HTML 预览面板（与无头
	// 自动化不同，本工具把页面呈现在用户眼前）。
	pi.registerTool({
		name: "preview_open",
		label: "Preview Open",
		description: PREVIEW_OPEN_DESCRIPTION,
		parameters: PreviewOpenParamsSchema,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"preview_open",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	// background_run/status/cancel：后台运行 shell 命令（kernel 管理注册表、
	// 回写与并发闸；执行期间不阻塞当前轮）。
	pi.registerTool({
		name: "background_run",
		label: "Background Run",
		description: BACKGROUND_RUN_DESCRIPTION,
		parameters: BackgroundRunParamsSchema,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"background_run",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "background_status",
		label: "Background Status",
		description: BACKGROUND_STATUS_DESCRIPTION,
		parameters: BackgroundStatusParamsSchema,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"background_status",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	pi.registerTool({
		name: "background_cancel",
		label: "Background Cancel",
		description: BACKGROUND_CANCEL_DESCRIPTION,
		parameters: BackgroundCancelParamsSchema,
		async execute(toolCallId, params, signal) {
			return callBridge(
				"background_cancel",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	// im_push_to：始终注册。目标列表由 kernel 会话注册表按消息中的 @im-push-to
	// 标记动态维护（每会话不同、随消息变化），无法写进工具 description；
	// 无目标会话调用时 kernel 侧 handleTool 返回明确错误，不崩溃。
	// 定时任务会话的 WA_PI_IM_PUSH_TARGETS env 注入保留（agent-manager spawn env），
	// 仅作诊断用途，不再作为注册开关。
	pi.registerTool({
		name: "im_push_to",
		label: "IM Push",
		description:
			"推送消息给 IM 联系人。contact 填任务指令中 @im-push-to(渠道,联系人) 标记里的 ct_xxx 联系人 id；仅当消息含该标记时调用。",
		parameters: Type.Object({
			contact: Type.String({
				description: "目标联系人 ID（任务指令中 @im-push-to 标记里的 ct_xxx）",
			}),
			message: Type.String({
				description: "要推送的消息内容，支持纯文本和 Markdown",
			}),
		}),
		async execute(toolCallId, params, signal) {
			return callBridge(
				"im_push_to",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	// list_contacts：始终注册（与 im_push_to 对称的查询侧工具，只读）。
	// agent 借此枚举当前系统可用联系人（含显示名/渠道名称），确定可推送目标。
	pi.registerTool({
		name: "list_contacts",
		label: "IM Contacts",
		description:
			"获取当前系统可用的 IM 联系人列表。可传 channelId 过滤某一渠道；缺省返回全部。返回每行含联系人 id 与显示名，所属渠道列显示「渠道类型 · 机器人名」（如企业微信 · xx），便于确定 im_push_to 的推送目标。",
		parameters: Type.Object({
			channelId: Type.Optional(
				Type.String({
					description: "所属机器人渠道 ID（ch_xxx）；缺省返回全部联系人",
				}),
			),
		}),
		async execute(toolCallId, params, signal) {
			return callBridge(
				"list_contacts",
				toolCallId,
				params,
				signal,
				DEFAULT_TIMEOUT_MS,
			);
		},
	});

	// 内部热重载触发点：kernel 装卸插件后经 prompt("/__!wa_pi_reload") 触发，
	// 调 ctx.reload() → session.reload()（重读 settings.json packages + 重放 session_start，
	// 让活跃扩展重发 widget/status 恢复 UI）。动态扩展走 pi 官方 packages 机制，
	// reload 重读 packages 让装卸立即生效；内置扩展走 -e（实例属性，reload 保留不失效）。
	// __! 前缀：wa-pi 内部专用命令命名空间，前端命令面板过滤不显示。
	pi.registerCommand("__!wa_pi_reload", {
		description: "wa-pi internal: hot-reload extensions without process restart",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});

	// ── RPC 下 ctx.ui.custom() 的兜底去向（2026-09-30 MCP 迁移后的事实）──
	// 本文件自 2026-09-30 起**不再**为 ui.custom() 提供 notify+throw 兜底
	// （原实现会把 ui.custom 改写成 notify + 抛「custom() 不支持」错误）。
	// 现在 RPC 下 custom() 的唯一接管者是 wa-pi-tui-host 的 patchUiForTuiHost
	// （tui-host/host.ts），而它在 WA_PI_BRIDGE_URL/TOKEN/SESSION_ID 任一为空时
	// 直接 return 不接管（wa-pi-tui-host.extension.ts:25，子代理/无宿主环境）。
	// 那种环境下：pi 的 RPC 实现 custom() 不调 factory 直接 resolve(undefined)
	// 且 agent-session 的 `await command.handler(...)` 没有超时，插件里常见的
	// `await new Promise(r => ctx.ui.custom(factory))` 会**永久挂起**（命令一直停在
	// 「思考中」），而不是像删除前那样 notify + 报错。
	// ⇒ 新增任何可能跑在 tui-host 缺席环境下的 RPC 路径，必须先确认 tui-host 已加载。

	// ===== 文件修改清单：采集本轮 edit/write 的文件前后快照 =====
	const snapshots = new Map<string, FileSnapshotRecord>();
	const toolCallIdToPath = new Map<string, string>();
	/**
	 * 项目 cwd 内一次遍历，为所有失效路径按同名文件唯一命中新位置。
	 * 深度 ≤4、跳过 node_modules/.git/隐藏目录；探测不到不保证未移动（启发式截断）。
	 * 同名命中 ≥2 个视为二义，淘汰不指路。项目外路径（如 /tmp）直接短路跳过。
	 */
	const collectMovedTargets = (paths: string[]): Map<string, string> => {
		const root = process.cwd() + "/";
		const bases = new Map<string, string>();
		for (const p of paths) {
			if (!p.startsWith(root)) continue;
			bases.set(basename(p), p);
		}
		if (bases.size === 0) return bases;
		const hits = new Map<string, string>();
		const walk = (dir: string, depth: number) => {
			if (depth > 4) return;
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of entries) {
				if (e.name.startsWith(".")) continue;
				const full = `${dir}/${e.name}`;
				if (e.isDirectory()) {
					if (e.name === "node_modules" || e.name === ".git") continue;
					walk(full, depth + 1);
				} else if (bases.has(e.name)) {
					hits.set(e.name, hits.has(e.name) ? "" : full);
				}
			}
		};
		walk(process.cwd(), 0);
		const out = new Map<string, string>();
		for (const [base, orig] of bases) {
			const hit = hits.get(base);
			if (hit) out.set(orig, hit);
		}
		return out;
	};

	const readSnapshot = (p: string): SnapshotReadResult => {
		try {
			return { kind: "content", content: readFileSync(p, "utf8") };
		} catch (err: any) {
			return err?.code === "ENOENT" ? { kind: "missing" } : { kind: "error" };
		}
	};

	pi.on("tool_call", (event: ToolCallEvent) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const path = event.input?.path;
		if (typeof path !== "string") return;
		recordBefore(
			snapshots,
			toolCallIdToPath,
			event.toolCallId,
			// 归一为正斜杠：上报/展示/movedTo 匹配跨平台一致（Windows resolve() 会产生反斜杠盘符路径，前端展示与持久化格式分裂）
			resolve(path).replace(/\\/g, "/"),
			readSnapshot,
		);
	});

	pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		recordAfter(snapshots, toolCallIdToPath, event.toolCallId, readSnapshot);
	});

	pi.on("agent_end", async () => {
		// 每轮必报（空清单也报）：前端按轮覆盖，「本轮没改文件」时清掉上一轮的旧卡片，
		// 避免 bash 直改/会话外改名后前端一直挂着失效路径。
		applySizeLimit(snapshots);
		let files = serializeSnapshots(snapshots);
		snapshots.clear();
		toolCallIdToPath.clear();
		if (!BRIDGE_URL || !BRIDGE_TOKEN || !BRIDGE_SESSION_ID) return;
		// 存在性探测：会话外移动/改名/删除会让快照路径失效；项目内同名唯一命中则给出新位置。
		// 放在 bridge 守卫之后：未配置上报时不必白跑目录遍历（agent_end 是阻塞窗口）。
		const missingPaths = files.filter((f) => !existsSync(f.path)).map((f) => f.path);
		const movedMap = missingPaths.length ? collectMovedTargets(missingPaths) : new Map<string, string>();
		files = markMissingFiles(files, {
			exists: (p) => existsSync(p),
			findSameBasename: (p) => movedMap.get(p) ?? null,
		});
		try {
			// 必须带超时：pi 在把 agent_end 写 RPC stdout 前会 await 本钩子，
			// fetch 挂起（如代理链路异常）会让整轮对话一直"思考中"直到系统级超时。
			await fetch(`${BRIDGE_URL}/bridge/file-changes`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					token: BRIDGE_TOKEN,
					sessionId: BRIDGE_SESSION_ID,
					files,
				}),
				signal: AbortSignal.timeout(AGENT_END_REPORT_TIMEOUT_MS),
			});
		} catch {
			/* 上报失败静默：不影响对话主流程 */
		}
	});

	// ———— 日期上下文注入：会话跨天后让模型感知「今天」————
	// wa-pi 上下文无权威日期来源，跨天后模型只能靠历史消息里的旧日期推理。
	// 两个检测点共用一条去重规则（同一天单会话最多注入一条，见 date-context.ts）：
	// - before_agent_start（主）：发消息/resume 跨天会话首次 run，返回 message
	//   并入本轮请求（BeforeAgentStartEventResult.message 官方通道，模型首个 token 即见）。
	//   pi 1.2.0 起该事件对 custom run（扩展 triggerTurn 触发）同样触发，返回的 message
	//   两类 run 都会注入——日期注入与触发方式无关，故意不判 messageType。
	// - tool_call（辅）：长任务跑数小时跨午夜时轮中检测，经 steer 队列
	//   并入下一次模型请求（nextTurn 队列要等下一个用户 prompt 才消费，不合用）。
	let lastInjectedDate: string | undefined;
	const takeDateMessage = (): {
		customType: string;
		content: string;
		display: false;
	} | undefined => {
		const now = new Date();
		if (!shouldInjectDateContext(lastInjectedDate, now)) return undefined;
		lastInjectedDate = localDateStr(now);
		return {
			customType: DATE_CONTEXT_CUSTOM_TYPE,
			content: buildDateContextContent(now),
			display: false,
		};
	};

	// ———— @ 宿主委派结果投递（kernel 预执行 → 本扩展在 agent 启动前注入）————
	// kernel 在发 prompt 前已并发跑完委派批次并把结果消息挂在 bridge ctx
	// （handle.pendingHostDelegation）。本扩展在 before_agent_start 经
	// GET /bridge/host-delegation 拉取（一次性消费：取走即清），经 steer
	// 通道投递，让主 LLM 在本轮就看到子代理结果，不再重复委派。
	// 任何失败（bridge 未配置/网络/非 ok）都返回 null：投递是增强而非前置条件。
	const fetchHostDelegation = async (): Promise<HostDelegationCustomMessage | null> => {
		if (!BRIDGE_URL || !BRIDGE_TOKEN || !BRIDGE_SESSION_ID) return null;
		try {
			const url = `${BRIDGE_URL}/bridge/host-delegation?sessionId=${encodeURIComponent(BRIDGE_SESSION_ID)}`;
			const res = await fetch(url, {
				headers: { "x-bridge-token": BRIDGE_TOKEN },
				signal: AbortSignal.timeout(10_000), // 本地请求，10s 足够；失败即放弃本轮投递
			});
			if (!res.ok) return null;
			const data = (await res.json()) as {
				ok: boolean;
				message: HostDelegationCustomMessage | null;
			};
			return data.ok && data.message ? data.message : null;
		} catch {
			return null;
		}
	};

	pi.on("before_agent_start", async () => {
		// 宿主委派结果优先：循环取尽后逐批 steer 投递（卡片渲染 + 进本轮上下文）。
		// kernel 侧 pending 是 FIFO 队列（最终审查 P-K1）：上轮取值失败留下的批次也在
		// 队列里，这里每轮循环从队首取一条，直到取空，历史批次不会被丢在内核里永不落盘。
		// 上限 10：防端点异常持续返回非空时死循环卡住 agent 启动（正常远小于此）。
		// sendMessage 包 try/catch：fetch 已全路径安全，但 pi 内部 API 若抛错会
		// reject 本 handler（agent 启动是否被中断取决于 pi 对 handler 异常的处理），
		// 且抛错的那条批次已被一次性取走无法归还——必须 break 防止后续批次也被
		// 取走后同样丢失；剩余批次留在 FIFO，下轮 before_agent_start 再取（与
		// fetch 失败路径同一自愈语义）。
		for (let i = 0; i < 10; i++) {
			const host = await fetchHostDelegation();
			if (!host) break;
			try {
				await pi.sendMessage(
					{
						customType: host.customType,
						content: host.content,
						display: host.display,
						details: host.details,
					},
					{ deliverAs: "steer" },
				);
			} catch (err) {
				console.warn(
					`[wa-pi-bridge] 投递宿主委派结果失败（批次已取走，剩余批次留下轮再取）:`,
					err,
				);
				break;
			}
		}

		// 日期提示（主通道）与后台任务回写（兵底）合并在同一个处理器：
		// 两条都要注入时 content 用空行拼成一条，只占一个定制消息槽。
		const dateMessage = takeDateMessage();
		const bgMessage = await takeBackgroundResults();
		const parts = [dateMessage?.content, bgMessage?.content].filter(
			(p): p is string => typeof p === "string" && p.length > 0,
		);
		if (parts.length === 0) return undefined;
		return {
			message: {
				// customType 取首个注入方的类型（合并只是省槽位，检索语义以日期优先）
				customType: dateMessage?.customType ?? bgMessage!.customType,
				content: parts.join("\n\n"),
				display: false as const,
			},
		};
	});

	pi.on("tool_call", () => {
		const message = takeDateMessage();
		if (message) pi.sendMessage(message, { deliverAs: "steer" });
	});

	// ———— 单条 assistant 消息工具调用数上限（异常输出风暴防护）————
	// 事故（2026-12-28）：模型一轮复读 5200 个空参 ask_user_question，撞上输出 token 上限
	// 被截断（stopReason=length）。pi 对截断消息会为每个 toolCall 逐个发
	// tool_execution_start/end + toolResult 消息事件，内核照单广播 → 前端整页崩溃。
	// message_end 是 pi 允许替换最终消息的最后时机（替换结果在持久化与 RPC 输出之前生效，
	// runLoop 也基于替换后的 content 决定执行哪些调用），在此收敛：
	// - stopReason === "length"：参数可能已被截断，本轮所有工具调用一律不执行；
	// - 其它 stopReason：只保留前 MAX_TOOL_CALLS_PER_MESSAGE 个正常调用，其余拒绝。
	// 两种情况都追加一段文本，把丢弃数量告知模型（下一轮上下文可见）与用户（界面可见）。
	pi.on("message_end", (event: MessageEndEvent) => {
		const message = event.message;
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return;
		const toolCalls = message.content.filter((b: any) => b?.type === "toolCall");
		if (toolCalls.length <= MAX_TOOL_CALLS_PER_MESSAGE) return;
		const truncated = message.stopReason === "length";
		const kept = truncated ? [] : toolCalls.slice(0, MAX_TOOL_CALLS_PER_MESSAGE);
		const keptSet = new Set<unknown>(kept);
		const dropped = toolCalls.length - kept.length;
		const content = message.content.filter(
			(b: any) => b?.type !== "toolCall" || keptSet.has(b),
		);
		const notice = truncated
			? `\n\n⚠️ 输出达到 token 上限被截断：本轮共生成 ${toolCalls.length} 个工具调用（超过单轮上限 ${MAX_TOOL_CALLS_PER_MESSAGE}），已全部忽略、均未执行。请重新发起真正需要的工具调用，并精简本轮输出。`
			: `\n\n⚠️ 本轮生成 ${toolCalls.length} 个工具调用，超过单轮上限 ${MAX_TOOL_CALLS_PER_MESSAGE}：仅保留并执行前 ${kept.length} 个，其余 ${dropped} 个已拒绝未执行。请下一轮分批发起。`;
		return {
			message: {
				...message,
				content: [...content, { type: "text" as const, text: notice }],
			},
		};
	});

	// ———— 后台任务回写注入（定制消息通道）————
	// 回写不再经 kernel 引导槽/排队列表（不挤占用户可见队列）：结果暂存在 kernel
	// BackgroundTaskManager，本扩展在轮次间隙向 /bridge/background-results 取走，
	// 以 display:false 定制消息注入模型，走 pi 自己的 steer 队列。三个时机：
	// - turn_end（主）：每条 assistant 回复 + 其工具调用执行完后触发，紧挨着取
	//   steer 队列注入下一次模型请求——运行中任务的结果在下一个轮次间隙即见。
	// - before_agent_start（兵底，上方）：新 run 首个请求即见，与日期提示同通道。
	// - __!wa_pi_bg_notify 命令：kernel 在会话空闲时经 invokeBackgroundNotify 唤起，
	//   triggerTurn 直接起一轮（agent_settled 竞态兵底 / 冷启动投递）。
	// 取结果失败/超时在 fetchPendingResults 内部静默（console.warn），绝不影响轮次。
	const takeBackgroundResults = async () => {
		if (!BRIDGE_URL || !BRIDGE_TOKEN || !BRIDGE_SESSION_ID) return undefined;
		const texts = await fetchPendingResults(
			{ bridgeUrl: BRIDGE_URL, token: BRIDGE_TOKEN, timeoutMs: 2000 },
			BRIDGE_SESSION_ID,
		);
		return buildResultMessage(texts);
	};

	pi.on("turn_end", async () => {
		const message = await takeBackgroundResults();
		if (message) pi.sendMessage(message, { deliverAs: "steer" });
	});

	// 内部回写唤起点：kernel（AgentManager.invokeBackgroundNotify）在会话空闲、
	// 有暂存回写待消费时经 prompt("/__!wa_pi_bg_notify") 触发本命令，
	// triggerTurn 起新一轮——空闲会话被回写内容主动唤醒。
	// __! 前缀：wa-pi 内部专用命令命名空间，前端命令面板过滤不显示。
	pi.registerCommand("__!wa_pi_bg_notify", {
		description:
			"wa-pi 内部命令：取走后台任务的暂存回写结果并注入模型（空闲会话由此起一轮）",
		handler: async () => {
			const message = await takeBackgroundResults();
			// 空结果什么都不做：kernel 只在 hasHeldDeliveries 时才唤起，此处只是兜底
			if (!message) return;
			pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
		},
	});
}
