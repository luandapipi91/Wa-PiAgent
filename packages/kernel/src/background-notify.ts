// background-notify.ts —— 后台任务结果通知纯逻辑（kernel 与 wa-pi-bridge 扩展共用）。
//
// 回写通道改为「pi 定制消息」后：kernel 把结果暂存在 BackgroundTaskManager，
// 桥接扩展在轮次间隙（turn_end 钩子 / __!wa_pi_bg_notify 命令）经本模块向 kernel
// 的 /bridge/background-results 端点拉取暂存文本，再组装成 display:false 的
// 定制消息注入模型（走 pi 自己的 steer 队列，不经 kernel 引导槽）。
// 本文件会被复制到 GENERATED_DIR（bridge-extension.ts），扩展以相对 import 使用，
// 故只依赖标准 API，不得 import kernel 内部模块。

/** 定制消息的 customType 标识（会话 jsonl 中可据此检索回写注入记录） */
export const BACKGROUND_RESULT_CUSTOM_TYPE = "wa-pi-background-result";

/**
 * 组装回写注入消息：多条结果用空行拼成一条（一次注入，少占 steer 槽）；
 * 空数组返回 undefined（无结果时调用方什么都不做）。
 */
export function buildResultMessage(
	texts: string[],
): { customType: string; content: string; display: false } | undefined {
	if (texts.length === 0) return undefined;
	return {
		customType: BACKGROUND_RESULT_CUSTOM_TYPE,
		content: texts.join("\n\n"),
		display: false,
	};
}

/**
 * 拉取某会话的暂存回写文本：POST {bridgeUrl}/bridge/background-results，
 * body { token, sessionId }（鉴权照 callBridge 的写法——token 放 body）。
 * 超时默认 2000ms；任何错误（网络/非 2xx/响应形状不符）都 console.warn 并返回
 * 空数组——本函数跑在 pi 的钩子/命令里，绝不能抛错影响轮次。
 */
export async function fetchPendingResults(
	deps: { bridgeUrl: string; token: string; fetchFn?: typeof fetch; timeoutMs?: number },
	sessionId: string,
): Promise<string[]> {
	const fetchFn = deps.fetchFn ?? fetch;
	const timeoutMs = deps.timeoutMs ?? 2000;
	try {
		const res = await fetchFn(`${deps.bridgeUrl}/bridge/background-results`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: deps.token, sessionId }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = (await res.json()) as { results?: unknown };
		if (!Array.isArray(data?.results)) throw new Error("响应缺 results 数组");
		return data.results.filter((r): r is string => typeof r === "string");
	} catch (err) {
		console.warn("[background-notify] 拉取后台任务结果失败（静默跳过）:", err);
		return [];
	}
}
