// SPDX-License-Identifier: MIT
import { writeFile, mkdir, stat, readFile } from "node:fs/promises";
import { existsSync as nodeExistsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveProviderSlug, GENERATED_DIR } from "@wa-pi/shared";
import type { ModelProvider } from "@wa-pi/shared";
import type { ProviderStore } from "./provider-store";
import { getAllCatalogModels, type CatalogModel } from "./pi-catalog";

// ---- 内置模型目录查询（pi-ai 数据目录，见 pi-catalog.ts） ----

/** 从目录查询到的模型详细信息 */
type SdkModelInfo = Pick<
	CatalogModel,
	| "contextWindow"
	| "maxTokens"
	| "reasoning"
	| "input"
	| "cost"
	| "name"
	| "baseUrl"
	| "api"
	| "compat"
	| "thinkingLevelMap"
>;

/** 默认模型参数（目录查询失败时的 fallback） */
const DEFAULT_SDK_MODEL: SdkModelInfo = {
	contextWindow: 128000,
	maxTokens: 16384,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	name: "",
	baseUrl: "",
	api: "",
};

/**
 * 校验 extension 文件是否注册了指定的 provider slug。
 * 用于子智能体派发前自愈：若 extension 文件缺失/空壳/不含所需 provider，
 * 调用方应触发 ensureProviderExtensionRegistered 重新生成，避免子进程报
 * "No API key found"（provider-extension 与 providers.json 不同步所致）。
 *
 * 通过扫描 `pi.registerProvider("<slug>"` 子串判定，无需解析 TS。
 * existsSync 用同步版（派发是热路径，校验必须廉价）。
 */
export function extensionCoversProvider(
	extFilePath: string,
	slug: string,
): boolean {
	if (!nodeExistsSync(extFilePath)) return false;
	let code: string;
	try {
		code = readFileSync(extFilePath, "utf8");
	} catch {
		return false;
	}
	// 生成的 extension 用 registerProvider("<slug>", 调用注册，slug 经 JSON.stringify 含引号
	return code.includes(`registerProvider(${JSON.stringify(slug)}`);
}

/**
 * 在内置模型目录中按 provider + model ID 查找匹配模型。
 * 支持精确匹配和大小写不敏感匹配。
 * providerKey 过滤未命中时回退忽略 provider 按裸 id 匹配——重名去重出的派生 slug
 * （如 opencode-go-2）在目录中不存在，不回退的话元数据会整体落默认值。
 */
function lookupSdkModel(
	modelId: string,
	allModels: CatalogModel[],
	providerKey?: string,
): SdkModelInfo | null {
	const byId = (list: CatalogModel[]): CatalogModel | null => {
		// 精确匹配
		const exact = list.find((m) => m.id === modelId);
		if (exact) return exact;
		// 大小写不敏感匹配
		const lower = modelId.toLowerCase();
		return list.find((m) => m.id.toLowerCase() === lower) ?? null;
	};
	if (providerKey) {
		const scoped = byId(allModels.filter((m) => m.provider === providerKey));
		if (scoped) return modelToInfo(scoped);
	}
	const hit = byId(allModels);
	return hit ? modelToInfo(hit) : null;
}

/**
 * extension 生成器模板版本。模板语义变更时 bump：stale 判定发现已生成文件
 * 的版本标记低于此值（含旧版无标记的文件）即强制重生成，保证升级后模板
 * 修复能落地（providers.json 未动时 mtime 兜底不会触发）。
/** extension 生成器模板版本。模板语义变更时 bump：stale 判定发现已生成文件
 * 的版本标记低于此值（含旧版无标记的文件）即强制重生成，保证升级后模板
 * 修复能落地（providers.json 未动时 mtime 兑底不会触发）。
 * 历史：1 = 无版本标记的旧生成器；2 = maxTokens 改为用户显式配置优先。
 * 3 = 透传内置目录模型 compat（OpenCode Go 网关要求 assistant 消息回传 reasoning_content）。
 * 4 = 透传内置目录模型 thinkingLevelMap（回归：glm-5.3-flash 始终思考模型丢失 off:null
 *     声明 → pi 侧钳制失效 → “关闭思考”原样发智谱 → 400 1210“不支持关闭思考”）。
 * 5 = 为每个模型注入 inputLimits 图片输入限制（pi 0.87）：兜底 kernel 入口压缩未覆盖
 *     的图片链路（pi read 读图/工具结果截图直接进历史），用户 providers.json 显式
 *     配置（ProviderModel.inputLimits）优先。 */
export const EXTENSION_GENERATOR_VERSION = 6;

/** 全局默认图片输入限制（透传 pi Model.inputLimits）：缩放发生在图片进入会话历史
 *  之前（pi 0.87 cache-safe 语义——历史里存的就是缩过的，后续轮次缓存前缀稳定），
 *  兜底 kernel 入口压缩（agent-manager compressImageToSize，仅覆盖用户发图）未覆盖
 *  的链路：pi 内置 read 读图、工具结果图片（browser 截图等）。数值对齐入口压缩：
 *  4K 宽（视觉模型 ~1024px 处理，发 4K 无增益）+ 4.5MB base64（≈3.375MB 原始，
 *  Anthropic 5MB base64 上限留余量；入口压缩产出的 webp ≤3MB 原始 ≈ 4MB base64，
 *  不会被此兜底误伤）。 */
const DEFAULT_INPUT_LIMITS = {
	images: {
		resize: { maxWidth: 4096, maxHeight: 4096, maxBytes: 4_500_000, jpegQuality: 85 },
	},
};

function modelToInfo(m: CatalogModel): SdkModelInfo {
	return {
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		reasoning: m.reasoning,
		input: m.input as SdkModelInfo["input"],
		cost: {
			input: m.cost.input,
			output: m.cost.output,
			cacheRead: m.cost.cacheRead,
			cacheWrite: m.cost.cacheWrite,
		},
		name: m.name,
		baseUrl: m.baseUrl,
		api: m.api,
		compat: m.compat,
		thinkingLevelMap: m.thinkingLevelMap,
	};
}

/**
 * 决定最终生效的 baseUrl：用户显式配置优先。
 * 仅当用户未配置、或与内置目录值同源（相等 / 互为前缀，仅差 /v1 等后缀）时
 * 才采用目录值——用于纠正 providers.json 里缺后缀的旧数据；
 * 用户把 baseUrl 改成无关地址（如自建网关 tokenhub）时尊重用户配置，
 * 否则 key 会被发到目录里的官方端点导致 401。
 */
export function resolveEffectiveBaseUrl(
	userBaseUrl: string,
	catalogBaseUrl?: string,
): string {
	const user = userBaseUrl.replace(/\/+$/, "");
	const catalog = catalogBaseUrl?.replace(/\/+$/, "") ?? "";
	if (!catalog) return user;
	if (!user) return catalog;
	const sameOrigin =
		catalog === user ||
		catalog.startsWith(`${user}/`) ||
		user.startsWith(`${catalog}/`);
	return sameOrigin ? catalog : user;
}

/**
 * 解析测试连接用的 baseUrl。
 * 在内置目录里按 slug（+ api 分节）定位匹配模型，找到后用 resolveEffectiveBaseUrl
 * 裁决：同源时采用目录值（含正确 /v1 后缀），用户改成无关地址时保留用户配置；
 * 找不到则回退用户配置的 baseUrl。
 * 内置目录按 api 分节（同 slug 下 anthropic-messages 与 openai-completions 的 baseUrl
 * 可能不同，如 opencode-go 相差 /v1），传 api 时只认同 api 的目录条目，避免拿错前缀。
 * allModels 由调用方注入（便于测试），生产传 getAllCatalogModels() 的结果。
 */
export function resolveProviderBaseUrl(
	slug: string | undefined,
	modelIds: string[],
	fallbackBaseUrl: string,
	allModels: CatalogModel[],
	api?: string,
): string {
	let matches = slug ? allModels.filter((m) => m.provider === slug) : allModels;
	if (api) matches = matches.filter((m) => m.api === api);
	for (const id of modelIds) {
		const exact = matches.find((m) => m.id === id);
		if (exact?.baseUrl)
			return resolveEffectiveBaseUrl(fallbackBaseUrl, exact.baseUrl);
		const ci = matches.find((m) => m.id.toLowerCase() === id.toLowerCase());
		if (ci?.baseUrl) return resolveEffectiveBaseUrl(fallbackBaseUrl, ci.baseUrl);
	}
	return fallbackBaseUrl.replace(/\/+$/, "");
}

// ---- Extension 代码生成 ----

/**
 * 给每个 provider 分配唯一 slug（基于已分配列表做冲突检测）。
 * 优先用 provider.slug（对齐内置 provider id，预设场景），否则 fallback 到 name 派生。
 * slug 决定 extension 里 pi.registerProvider 的第一参数（providerId），
 * 必须与前端 ModelSelector / 发送闸门 isModelAvailable 的派生规则保持一致。
 */
export function slugifyProviders(
	providers: ModelProvider[],
): { provider: ModelProvider; slug: string }[] {
	const usedSlugs: string[] = [];
	return providers.map((p) => {
		const slug = resolveProviderSlug(p, usedSlugs);
		usedSlugs.push(slug);
		return { provider: p, slug };
	});
}

/**
 * 生成 Pi extension TS 文件内容。
 * 每个 provider 一个 pi.registerProvider() 调用。
 * 模型参数优先使用 SDK 内置数据（sdkModelMap），找不到则 fallback 到用户配置。
 */
export function generateProviderExtension(
	providers: ModelProvider[],
	sdkModelMap: Map<string, SdkModelInfo>,
): string {
	const entries = slugifyProviders(providers);
	const registrations = entries
		.map(({ provider, slug }) => {
			// baseUrl 由 resolveEffectiveBaseUrl 裁决：与内置目录同源（仅差 /v1 等后缀）时
			// 采用目录值纠正 providers.json 缺后缀的旧值；用户显式改成无关地址（自建网关等）
			// 时尊重用户配置，否则 key 会被发到目录里的官方端点导致 401。
			// 内置目录按 api 分节：只认同 api 的条目，否则 anthropic-messages provider 可能拿到
			// openai-completions 的 /v1 baseUrl，Anthropic SDK 再拼 /v1/messages → /v1/v1/messages 404。
			const firstSdk = provider.models
				.map((m) => sdkModelMap.get(`${slug}/${m.id}`) ?? sdkModelMap.get(m.id))
				.find((s) => s?.baseUrl && s.api === provider.api);
			const baseUrl = resolveEffectiveBaseUrl(provider.baseUrl, firstSdk?.baseUrl);
			// 自建网关（生效 baseUrl 与目录值不同）无法被 pi 的 detectCompat 识别，会被当作
			// 标准 OpenAI 端点：reasoning 模型的 system prompt 以 developer role 发送，
			// tokenhub 等网关直接 400（developer is not one of [system, ...]）。
			// 对这类端点的 reasoning 模型显式关闭 developer role（回退 system，普适）。
			const catalogBaseUrl = firstSdk?.baseUrl?.replace(/\/+$/, "");
			const customEndpoint = !!catalogBaseUrl && baseUrl !== catalogBaseUrl;
			const modelsCode = provider.models
				.map((m) => {
					const sdk = sdkModelMap.get(`${slug}/${m.id}`) ?? sdkModelMap.get(m.id);
					const name = sdk?.name || m.id;
					// reasoning：用户显式配置优先（boolean 即视为显式意图），目录值仅做缺省回退。
					// 目录未收录的思考模型会静默落 false，pi-ai 由此不给 DeepSeek 端点发
					// thinking:disabled——服务端默认开启的思考与正文共享 max_tokens，压缩摘要
					// 请求会被思考吃满预算、正文为空（实测 100% 复现「摘要为空」）。
					const reasoning =
						typeof m.reasoning === "boolean"
							? m.reasoning
							: (sdk?.reasoning ?? DEFAULT_SDK_MODEL.reasoning);
					// input 默认跟随 SDK 内置目录；但用户显式设置了 supportsVision 时以用户意图为准
					// （增/删 image）。否则「模型 ID 不在目录里 + 用户勾了图片」会落 ["text"]，
					// pi 引擎据此把图片降级为 (image omitted)——页面的「图片」开关需要真正生效。
					const baseInput = sdk?.input ?? DEFAULT_SDK_MODEL.input;
					const input =
						m.supportsVision === true
							? baseInput.includes("image")
								? baseInput
								: [...baseInput, "image"]
							: m.supportsVision === false
								? baseInput.filter((x) => x !== "image")
								: baseInput;
					const cost = sdk?.cost ?? DEFAULT_SDK_MODEL.cost;
					// contextWindow：内置目录优先，其次用户配置，最后默认值。
					// 目录缺失（含派生 slug 错位）时若静默落 128000，pi 会按错误窗口
					// 提前触发自动压缩（回归：用户配置 1M 却在 ~122K 被压缩）。
					const contextWindow =
						sdk?.contextWindow ??
						(m.contextWindow > 0 ? m.contextWindow : DEFAULT_SDK_MODEL.contextWindow);
					// maxTokens：用户显式配置优先（>0 即视为显式意图），目录值仅做缺省回退。
					// 目录标称的是 OpenRouter 官方端点的输出上限，第三方兼容端点往往更小；
					// 目录优先会盖掉用户设置页填的值并原样透传 max_completion_tokens，
					// 被服务端 400 拒绝（回归：deepseek-v4-flash 目录 393216，端点上限
					// 131072，所有请求必挂）。与 resolveEffectiveBaseUrl 的「用户显式
					// 配置优先」哲学对齐；contextWindow 无此问题故维持目录优先。
					const maxTokens =
						m.maxTokens > 0
							? m.maxTokens
							: (sdk?.maxTokens ?? DEFAULT_SDK_MODEL.maxTokens);
					// 内置目录的 compat 透传：pi 官方为特定网关声明的兼容开关（如 OpenCode
					// Go 网关要求 assistant 消息回传 reasoning_content——目录 compat
					// .requiresReasoningContentOnAssistantMessages 显式声明；引擎的
					// detectCompat 仅对 deepseek 官方端点自动开启，自定义供应商漏配会
					// 在多轮对话 400）。自建网关（生效 baseUrl 与目录不同）时 developer
					// role 修正叠加其上——目录 compat 未必适用用户自己的端点。
					// inputLimits：用户显式配置优先（per-model 差异化，如某网关限 2MB），
					// 缺省落全局默认——生成物恒带该字段，pi 引擎在图片进历史前统一缩放。
					const inputLimits = m.inputLimits ?? DEFAULT_INPUT_LIMITS;
					const inputLimitsCode = `\n        inputLimits: ${JSON.stringify(inputLimits)},`;
					const compat = {
						...sdk?.compat,
						...(customEndpoint && reasoning ? { supportsDeveloperRole: false } : {}),
					};
					const compatCode = Object.keys(compat).length
						? `\n        compat: ${JSON.stringify(compat)},`
						: "";
					// 内置目录的 thinkingLevelMap 透传：值为 null 表示该模型不支持对应档位
					// （如 glm-5.3-flash 始终思考，off:null/medium:null）。丢失会导致 pi 侧
					// clampThinkingLevel 失效，off/medium 原样透传 → 智谱 400 1210。
					const mapCode = sdk?.thinkingLevelMap
						? `\n        thinkingLevelMap: ${JSON.stringify(sdk.thinkingLevelMap)},`
						: "";
					return `      {
        id: ${JSON.stringify(m.id)},
        name: ${JSON.stringify(name)},
        // reasoning 从 SDK 内置模型数据获取，SDK 查找失败时默认 false
        reasoning: ${reasoning},
        input: ${JSON.stringify(input)},
        cost: ${JSON.stringify(cost)},
        contextWindow: ${contextWindow},
        maxTokens: ${maxTokens},${inputLimitsCode}${mapCode}${compatCode}
      }`;
				})
				.join(",\n");
			// oauth provider 的凭证在 auth.json（由登录流程写入），不注入 apiKey：
			// 注入空串虽然不会覆盖 stored 凭证（pi 的 resolveProviderAuth 优先读存储），
			// 但会让生成物里残留一个无意义的空 key，排查时误导人。
			const apiKeyField =
				(provider.auth ?? "api-key") === "oauth"
					? ""
					: `    apiKey: ${JSON.stringify(provider.apiKey)},\n`;
			return `  pi.registerProvider(${JSON.stringify(slug)}, {
    name: ${JSON.stringify(provider.name)},
    baseUrl: ${JSON.stringify(baseUrl)},
${apiKeyField}    api: ${JSON.stringify(provider.api)},
    models: [
${modelsCode}
    ],
  });`;
		})
		.join("\n\n");

	return `// 自动生成，勿手改 — 由 WaPi provider-extension.ts 从 providers.json + SDK 内置模型数据生成
// generator-version: ${EXTENSION_GENERATOR_VERSION}
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
${registrations}
}
`;
}

/**
 * 生成 provider extension 文件到 GENERATED_DIR/provider-extension.ts。
 *
 * 该文件由 pi 进程经 -e 参数加载（RPC 迁移前由 DefaultResourceLoader
 * additionalExtensionPaths 纯内存注入加载）。
 *
 * providers 变更时由 index.ts（启动）/ ws-server.ts（provider:save/delete）重新调用，
 * 新创建的 session 会读到最新内容（热更新机制不变）。
 *
 * 生成前从 pi 内置模型目录（pi-catalog.ts）查询每个模型的参数
 * （contextWindow / maxTokens / cost 等），目录中找不到的回退用户在
 * providers.json 里配置的 contextWindow / maxTokens，最后才用默认值。
 *
 * generatedDir 可注入输出目录（默认 GENERATED_DIR）：测试必须传临时目录，
 * 否则会覆盖真实 ~/.pi/agent/.generated/provider-extension.ts。
 */
export async function ensureProviderExtensionRegistered(
	store: ProviderStore,
	generatedDir: string = GENERATED_DIR,
): Promise<void> {
	const providers = await store.load();

	// 查询内置模型目录（key = `${slug}/${modelId}` 复合键，避免同名模型跨 provider 冲突）
	const sdkModelMap = new Map<string, SdkModelInfo>();
	try {
		const allModels = await getAllCatalogModels();
		// slug 必须与 generateProviderExtension 内部的 slugifyProviders 一致（重名去重），
		// 否则第二个重名 provider（如 opencode-go-2）的模型查询全部落空、元数据落默认值
		for (const { provider: p, slug } of slugifyProviders(providers)) {
			for (const m of p.models) {
				const key = `${slug}/${m.id}`;
				if (!sdkModelMap.has(key)) {
					const info = lookupSdkModel(m.id, allModels, slug);
					if (info) sdkModelMap.set(key, info);
				}
			}
		}
	} catch (err) {
		// 目录查询失败不阻塞 extension 生成，使用默认参数降级
		console.error(
			"[provider-extension] 内置模型目录查询失败，将使用默认模型参数:",
			err,
		);
	}

	const code = generateProviderExtension(providers, sdkModelMap);

	// 写 extension 文件（每次覆盖，保证与 providers.json 同步）
	await mkdir(generatedDir, { recursive: true });
	await writeFile(join(generatedDir, "provider-extension.ts"), code, "utf8");
}

/**
 * 判断 provider-extension.ts 是否过期（需要重新生成）。
 * - providers.json 比 extension 文件更新（mtime 不早于）→ 过期。
 * - providers.json 不存在 → 无配置，不视为过期（避免为空的 providers.json 反复生成）。
 * - extension 文件不存在而 providers.json 存在 → 必须重新生成。
 * - mtime 用 >=：provider:save 先写 providers.json 后生成 extension，同刻写入时边界
 *   mtime 相同；此时触发重生成是幂等（generate 一次结果相同，无副作用），不漏也不浪费。
 * 用于兜底「手改 providers.json（绕过 provider:save）导致 extension 不自动刷新」的场景。
 */
export async function isProviderExtensionStale(
	providersFilePath: string,
	extensionPath: string,
): Promise<boolean> {
	const [providersStat, extStat] = await Promise.all([
		stat(providersFilePath).catch(() => null),
		stat(extensionPath).catch(() => null),
	]);
	// providers.json 不存在：无配置，不视为过期
	if (!providersStat) return false;
	// extension 文件不存在而 providers 存在：需要生成
	if (!extStat) return true;
	// 生成器模板变更（版本标记缺失或低于当前版本）→ 过期：wa-pi 升级后即使
	// providers.json 未动也强制重生成，让新模板生效（mtime 兜底覆盖不到的场景）
	const ext = await readFile(extensionPath, "utf8").catch(() => "");
	const ver = Number(/generator-version: (\d+)/.exec(ext)?.[1] ?? 1);
	if (ver < EXTENSION_GENERATOR_VERSION) return true;
	return providersStat.mtimeMs >= extStat.mtimeMs;
}
