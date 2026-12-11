// provider-status.ts — 供应商鉴权状态（实时从 auth.json 计算）
//
// 为什么不把状态存进 providers.json：oauth 的 expires 会被 pi 的懒刷新改写，
// 双写必然产生不一致。auth.json 是唯一真源，这里只做只读推导。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CreateModelsOptions } from "@earendil-works/pi-ai/models";
import { WA_PI_DIR, type ProviderAuthStatus } from "@wa-pi/shared";

type CredentialStoreLike = NonNullable<CreateModelsOptions["credentials"]>;
type CredentialLike = NonNullable<Awaited<ReturnType<CredentialStoreLike["read"]>>>;

/**
 * 单个 provider 的鉴权状态。
 *
 * oauth 只要有 refresh 就算 configured：access 过期由 pi 的 getAuth() 在下次
 * 请求时懒刷新（窗口 5 分钟），这里不做网络操作。
 */
export function computeAuthStatus(
	provider: string,
	cred: CredentialLike | undefined,
): ProviderAuthStatus {
	if (!cred) return { provider, kind: "none", configured: false };

	if (cred.type === "oauth") {
		const oauth = cred as { access?: string; refresh?: string; expires?: number };
		// 有些 provider（如 openrouter）登录换回的是永久 key：refresh 为空但 access 有值，
		// 仍算已登录；refresh 仅用于判断能否自动续期。
		return {
			provider,
			kind: "oauth",
			configured: Boolean(oauth.refresh || oauth.access),
			expiresAt: typeof oauth.expires === "number" ? oauth.expires : undefined,
		};
	}

	const key = (cred as { key?: string }).key;
	return { provider, kind: "api-key", configured: Boolean(key && key.trim()) };
}

/**
 * 读出全部 provider 的鉴权状态。文件缺失/损坏都返回空对象——
 * 列表接口不能因为凭证文件坏了就打不开。
 */
export async function loadAuthStatuses(
	authPath: string = join(WA_PI_DIR, "auth.json"),
): Promise<Record<string, ProviderAuthStatus>> {
	let raw: string;
	try {
		raw = readFileSync(authPath, "utf8");
	} catch {
		return {};
	}
	let data: Record<string, CredentialLike>;
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		data = parsed as Record<string, CredentialLike>;
	} catch {
		return {};
	}
	const out: Record<string, ProviderAuthStatus> = {};
	for (const [provider, cred] of Object.entries(data)) {
		out[provider] = computeAuthStatus(provider, cred);
	}
	return out;
}
