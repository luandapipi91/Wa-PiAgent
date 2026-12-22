// 生产 CurationModelRunner 适配器（任务 8）：把整理管线的模型调用接到现有
// provider 配置 / pi 侧调用通路（规格 4.4.6"模型配置与提示词"）。
//
// 实现：进程内惰性加载 pi-ai（动态 import，避开启动关键路径——provider-login.ts
// 记录过这批模块静态 import 挂住打包启动路径的事故），createModels + 内置
// providers 注册 + FileCredentialStore（auth.json 凭证，OAuth / 内置 provider）；
// 用户自定义 provider（providers.json 明文 apiKey + baseUrl）经 createProvider
// 注册（幂等，每次调用按当前配置覆盖注册）。调用用 completeSimple（一次性
// 请求，非 agent 会话），参数固定低温 + maxTokens 上限 + 超时。
//
// 失败一律抛错，由 service 捕获记为本次运行失败（不静默降级、不写脏数据）。
// 单测不使用本文件（service 测试注入 fake runner）。
import { FileCredentialStore } from "../../provider-auth-store";
import { slugifyProviderName } from "@wa-pi/shared";
import type { ModelProvider, ProviderModel } from "@wa-pi/shared";
import type {
	CurationModelRequest,
	CurationModelResult,
	CurationModelRunner,
} from "./model";

export interface PiCurationModelRunnerOptions {
	/** pi auth.json 路径（凭证真源）；缺省 WA_PI_DIR/auth.json */
	authFile?: string;
	/** 用户自定义 provider 配置（providers.json）；按 slug 匹配注册 */
	loadProviders: () => Promise<ModelProvider[]>;
	/** 整理调用固定低温（规格"模型调用参数固定低温"），默认 0.2 */
	temperature?: number;
	/** 单次调用超时 ms，默认 120s */
	timeoutMs?: number;
}

/** pi-ai 模块集合（内部 API 按 any 使用：版本演进快，仅在本文件内隔离） */
interface PiModules {
	models: any;
	createProvider: (input: any) => any;
	openAICompletionsApi: () => any;
	anthropicMessagesApi: (settings?: any) => any;
}

const MODELS_IMPORT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_TEMPERATURE = 0.2;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what}超时（${Math.round(ms / 1000)}s）`)), ms);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e) => {
				clearTimeout(timer);
				reject(e instanceof Error ? e : new Error(String(e)));
			},
		);
	});
}

/** "provider/model" → [slug, modelId]（无 "/" 视为纯模型 id，provider 留空） */
function parseModelId(model: string): { slug: string; modelId: string } {
	const i = model.indexOf("/");
	if (i <= 0) return { slug: "", modelId: model };
	return { slug: model.slice(0, i), modelId: model.slice(i + 1) };
}

/** shared ProviderModel → pi-ai Model（自定义 provider 注册用） */
function toPiModels(provider: ModelProvider, slug: string): Array<Record<string, unknown>> {
	return provider.models.map((m: ProviderModel) => ({
		id: m.id,
		name: m.id,
		api: provider.api,
		provider: slug,
		baseUrl: provider.baseUrl,
		input: m.supportsVision ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: m.reasoning ?? false,
		contextWindow: m.contextWindow || 128000,
		maxTokens: m.maxTokens || 4096,
	}));
}

export function createPiCurationModelRunner(opts: PiCurationModelRunnerOptions): CurationModelRunner {
	// pi-ai 模块集合（惰性加载一次；失败丢弃缓存允许重试）
	let piPromise: Promise<PiModules> | undefined;

	async function loadPi(): Promise<PiModules> {
		if (!piPromise) {
			piPromise = withTimeout(
				(async (): Promise<PiModules> => {
					const modelsMod: any = await import("@earendil-works/pi-ai/models");
					const allMod: any = await import("@earendil-works/pi-ai/providers/all");
					const openAiMod: any = await import("@earendil-works/pi-ai/api/openai-completions.lazy");
					const anthropicMod: any = await import("@earendil-works/pi-ai/api/anthropic-messages.lazy");
					const credentialStore = new FileCredentialStore(opts.authFile);
					const models = modelsMod.createModels({ credentials: credentialStore });
					for (const provider of allMod.builtinProviders()) models.setProvider(provider);
					return {
						models,
						createProvider: modelsMod.createProvider,
						openAICompletionsApi: openAiMod.openAICompletionsApi,
						anthropicMessagesApi: anthropicMod.anthropicMessagesApi,
					};
				})(),
				MODELS_IMPORT_TIMEOUT_MS,
				"整理模型通路加载",
			).catch((e) => {
				piPromise = undefined;
				throw e;
			});
		}
		return piPromise;
	}

	return {
		async run(req: CurationModelRequest): Promise<CurationModelResult> {
			const { slug, modelId } = parseModelId(req.model);
			const pi: PiModules = await loadPi();

			// 用户自定义 provider（providers.json）：slug 匹配则按当前配置幂等注册
			// （apiKey 明文注入 resolve，优先级低于 auth.json 存储凭证——pi 协议同款）
			const custom = (await opts.loadProviders()).find(
				(p) => (p.slug ?? slugifyProviderName(p.name, [])) === slug,
			);
			if (custom) {
				pi.models.setProvider(
					pi.createProvider({
						id: slug,
						name: custom.name,
						baseUrl: custom.baseUrl,
						auth: {
							apiKey: {
								name: `${custom.name} API key`,
								resolve: async () => ({
									auth: { apiKey: custom.apiKey },
									source: "wa-pi providers.json",
								}),
							},
						},
						models: toPiModels(custom, slug),
						api:
							custom.api === "anthropic-messages"
								? pi.anthropicMessagesApi()
								: pi.openAICompletionsApi(),
					}),
				);
			}

			const model = pi.models.getModel(slug, modelId);
			if (!model) {
				throw new Error(`找不到模型 ${req.model}（provider 未配置或模型不存在）`);
			}
			const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
			const message: any = await withTimeout(
				pi.models.completeSimple(
					model,
					{
						systemPrompt: req.system,
						messages: [{ role: "user", content: req.user, timestamp: Date.now() }],
					},
					{ maxTokens: req.maxOutputTokens, temperature: opts.temperature ?? DEFAULT_TEMPERATURE },
				),
				timeoutMs,
				"整理模型调用",
			);
			const content = Array.isArray(message?.content) ? message.content : [];
			const text = content
				.filter((c: any) => c?.type === "text")
				.map((c: any) => c.text ?? "")
				.join("");
			if (!text.trim()) throw new Error("整理模型返回空输出");
			const usage = (message?.usage ?? {}) as {
				input?: number;
				output?: number;
				cacheRead?: number;
				cacheWrite?: number;
			};
			return {
				text,
				tokensIn:
					Number(usage.input ?? 0) + Number(usage.cacheRead ?? 0) + Number(usage.cacheWrite ?? 0),
				tokensOut: Number(usage.output ?? 0),
			};
		},
	};
}
