import type {
	ProviderApi,
	ProviderModel,
	ProviderTestFailure,
} from "@wa-pi/shared";

interface TestInput {
	baseUrl: string;
	apiKey: string;
	api: ProviderApi;
	models: ProviderModel[];
	/** 供应商 slug（用于判定是否 opencode 网关，与 pi 本体判定口径一致） */
	slug?: string;
}

export interface TestResult {
	ok: boolean;
	/** 英文技术兑底串（用户可读文案由前端按 failure.code 查字典渲染） */
	error?: string;
	/** 结构化失败载荷：前端按 code 查 kernelMsg 字典渲染，优先于 error */
	failure?: ProviderTestFailure;
}

/** OpenCode Go/Zen 网关主机名（会话路由头判定用） */
const OPENCODE_HOST = "opencode.ai";

/**
 * OpenCode Go/Zen 要求请求带稳定会话 ID（`x-opencode-session`），缺失时上游固定回
 * 400 MissingSessionID（"Request is missing x-opencode-session and cannot be routed
 * efficiently"）。pi 本体对 opencode 域名会自动补该头（pi-coding-agent 的
 * provider-attribution），所以真实对话可用、连通测试却假报 400 —— 这里对齐同一口径：
 * provider slug 命中 opencode/opencode-go，或 baseUrl 主机名为 opencode.ai。
 */
function opencodeSessionHeaders(
	baseUrl: string,
	slug?: string,
): Record<string, string> {
	const bySlug = slug === "opencode" || slug === "opencode-go";
	let byHost = false;
	try {
		byHost = new URL(baseUrl).hostname === OPENCODE_HOST;
	} catch {
		// baseUrl 非法：交给 fetch 报网络错，这里不做主机判定
	}
	if (!bySlug && !byHost) return {};
	// 探测请求无对话上下文，每次生成新会话 ID（网关仅用于路由/提示缓存）。
	// pi 1.4.0 起归属头固定带客户端标识（x-opencode-client: pi），与会话头同时下发。
	return {
		"x-opencode-session": crypto.randomUUID(),
		"x-opencode-client": "pi",
	};
}

/** 超时 10 秒 */
const DEFAULT_TIMEOUT_MS = 10000;
let timeoutMs = DEFAULT_TIMEOUT_MS;

/** 测试用：调整连通测试超时（毫秒） */
export function setTestTimeoutMs(ms: number): void {
	timeoutMs = ms;
}

/**
 * 连通测试：kernel 直接 fetch 探测供应商（不走 Pi 注册链路）。
 * - openai-completions → GET {baseUrl}/models，Authorization: Bearer
 * - anthropic-messages → POST {baseUrl}/v1/messages 最小请求，x-api-key + anthropic-version
 * 2xx 视为成功，其他返回失败 + 错误信息。
 */
export async function testProviderConnection(
	input: TestInput,
): Promise<TestResult> {
	const base = input.baseUrl.replace(/\/+$/, ""); // 去尾部斜杠
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	try {
		if (input.api === "openai-completions") {
			const res = await fetch(`${base}/models`, {
				headers: { Authorization: `Bearer ${input.apiKey}` },
				signal: controller.signal,
			});
			if (res.ok) return { ok: true };
			const body = await res.text().catch(() => "");
			// 上游已应答的 HTTP 错误（401/404 等）：错误已在眼前，不再附带代理诊断
			// （代理后缀只服务「连接层失败走没走代理」的定位，混入会误导用户）
			return {
				ok: false,
				error: `HTTP ${res.status} ${body.slice(0, 200)}`.trim(),
				failure: {
					code: "provider.httpStatus",
					params: { status: res.status },
					detail: body.slice(0, 200),
				},
			};
		} else if (input.api === "pi-messages") {
			// pi-messages（Radius 等 Pi 网关）：POST {baseUrl}/messages，Bearer 鉴权。
			// body 形状与 pi 的 api/pi-messages 一致；timestamp 是网关的必填字段（缺失返回 400）。
			const modelId = input.models[0]?.id ?? "test";
			const res = await fetch(`${base}/messages`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "text/event-stream",
					authorization: `Bearer ${input.apiKey}`,
				},
				body: JSON.stringify({
					model: modelId,
					context: {
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "ping" }],
								timestamp: Date.now(),
							},
						],
					},
					options: { maxTokens: 1 },
				}),
				signal: controller.signal,
			});
			if (res.ok) return { ok: true };
			const body = await res.text().catch(() => "");
			return {
				ok: false,
				error: `HTTP ${res.status} ${body.slice(0, 200)}`.trim(),
				failure: {
					code: "provider.httpStatus",
					params: { status: res.status },
					detail: body.slice(0, 200),
				},
			};
		} else {
			// anthropic-messages：发最小请求（路径与 Anthropic SDK 一致，用 /v1/messages）
			const modelId = input.models[0]?.id ?? "test";
			const res = await fetch(`${base}/v1/messages`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": input.apiKey,
					"anthropic-version": "2023-06-01",
					...opencodeSessionHeaders(base, input.slug),
				},
				body: JSON.stringify({
					model: modelId,
					max_tokens: 1,
					messages: [{ role: "user", content: "ping" }],
				}),
				signal: controller.signal,
			});
			if (res.ok) return { ok: true };
			const body = await res.text().catch(() => "");
			// 同上：HTTP 状态错误不附带代理诊断
			return {
				ok: false,
				error: `HTTP ${res.status} ${body.slice(0, 200)}`.trim(),
				failure: {
					code: "provider.httpStatus",
					params: { status: res.status },
					detail: body.slice(0, 200),
				},
			};
		}
	} catch {
		// error 兑底串改英文：人话文案由前端按 failure.code 查字典渲染（i18n），
		// 代理/错误码等基础设施细节同样不透传
		return {
			ok: false,
			error: controller.signal.aborted
				? `timeout after ${Math.round(timeoutMs / 1000)}s`
				: "network error",
			failure: controller.signal.aborted
				? { code: "provider.testTimeout" }
				: { code: "provider.testNetwork" },
		};
	} finally {
		clearTimeout(timer);
	}
}
