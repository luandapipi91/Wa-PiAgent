/**
 * 通用设置域路由（系统设置 > 通用）：pi 自动重试 + HTTP 空闲超时配置读写
 */
import type { RouteRegistrar } from "./types";
import { readJsonBody } from "./types";
import { KernelError } from "@wa-pi/shared";
import {
	loadTrashSettings,
	saveTrashSettings,
	loadProxySettings,
	saveProxySettings,
	applySystemProxy,
	loadShareSettings,
	saveShareSettings,
	loadWebSearchSettings,
	saveWebSearchSettings,
	loadLanguage,
	saveLanguage,
	loadCodemodeLevel,
	saveCodemodeLevel,
	loadSessionDir,
	saveSessionDir,
} from "../settings-store";
import { getProxyStatus } from "../proxy-relay";

export const registerSettingsRoutes: RouteRegistrar = (r, callApi, ctx) => {
	r.add("GET", "/api/settings/retry", async () =>
		callApi({ type: "settings:get" }),
	);
	r.add("PUT", "/api/settings/retry", async (req) => {
		const b = await readJsonBody(req);
		return callApi({
			type: "settings:save",
			retry: b.retry,
			httpIdleTimeoutMs: b.httpIdleTimeoutMs,
		});
	});
	// 回收站自动归档/清除设置（直接读写 settings.json，不走 WS callApi）
	r.add("GET", "/api/settings/trash", async () => {
		const trash = await loadTrashSettings();
		return Response.json({ trash });
	});
	r.add("PUT", "/api/settings/trash", async (req) => {
		const b = await readJsonBody(req);
		const saved = await saveTrashSettings(b.trash);
		return Response.json({ trash: saved });
	});
	// 系统代理设置（直接读写 settings.json + 立即应用环境变量 + 标脏重建 pi 进程）
	r.add("GET", "/api/settings/proxy", async () => {
		const proxy = await loadProxySettings();
		return Response.json({ proxy });
	});
	// 上游代理当前可用性快照：前端挂载/重连时补拉，避免「启动时已不可达」
	// 的告警事件发生在 SSE 连接建立之前而丢失
	r.add("GET", "/api/proxy/status", async () =>
		Response.json({ status: getProxyStatus() }),
	);
	r.add("PUT", "/api/settings/proxy", async (req) => {
		const b = await readJsonBody(req);
		const saved = await saveProxySettings(b.proxy);
		await applySystemProxy();
		ctx.markAllDirty?.();
		return Response.json({ proxy: saved });
	});
	// 新会话目录（直接读写 settings.json；只影响新建会话的落盘位置并向 pi 追加
	// --session-dir，不迁移已有会话、不改变运行中进程行为 → 不标脏重建；
	// ctx.settingsFile 供测试注入隔离文件）
	r.add("GET", "/api/settings/session-dir", async () => {
		const sessionDir = await loadSessionDir(ctx.settingsFile);
		return Response.json({ sessionDir });
	});
	r.add("PUT", "/api/settings/session-dir", async (req) => {
		const b = await readJsonBody(req);
		let saved: string;
		try {
			saved = await saveSessionDir(b.sessionDir, ctx.settingsFile);
		} catch (e) {
			// 相对路径/非绝对路径 → 前端表单校验错误（400 + field），其它错误照常冒泡（500）
			if (e instanceof KernelError && e.code === "settings.sessionDir.relative") {
				return Response.json(
					{
						error: e.message,
						errors: [{ field: "sessionDir", message: e.message }],
					},
					{ status: 400 },
				);
			}
			throw e;
		}
		return Response.json({ sessionDir: saved });
	});
	// 产物分享配置（直接读写 settings.json，不走 WS callApi；ctx.settingsFile 供测试注入隔离文件）
	// 安全：GET 不下发 token 明文，脱敏为 hasToken 布尔（渲染进程拿不到凭据）；
	// PUT 仍接收明文 token（用户输入），但回包同样脱敏。
	r.add("GET", "/api/settings/share", async () => {
		const share = await loadShareSettings(ctx.settingsFile);
		return Response.json({
			share: {
				hasToken: share.token !== "",
				channel: share.channel,
				customDomain: share.customDomain,
				accountId: share.accountId,
			},
		});
	});
	r.add("PUT", "/api/settings/share", async (req) => {
		const b = await readJsonBody(req);
		const saved = await saveShareSettings(b.share, ctx.settingsFile);
		return Response.json({
			share: {
				hasToken: saved.token !== "",
				channel: saved.channel,
				customDomain: saved.customDomain,
				accountId: saved.accountId,
			},
		});
	});
	// 互联网搜索配置（供应商 + 搜索/抓取开关 + 各自 API key，web-access 扩展运行时自读同
	// 一 settings.json，开关变更保存后标脏重建 pi 进程；ctx.settingsFile 供测试注入隔离文件）。
	// 安全：GET/PUT 回包均不下发 key 明文，脱敏为 hasApiKey/hasApiKeyBigmodel 布尔；
	// PUT 仍接收明文 key（用户输入），传空串/缺省时保留已存值。
	r.add("GET", "/api/settings/websearch", async () => {
		const webSearch = await loadWebSearchSettings(ctx.settingsFile);
		return Response.json({
			webSearch: {
				provider: webSearch.provider,
				searchEnabled: webSearch.searchEnabled,
				fetchEnabled: webSearch.fetchEnabled,
				hasApiKey: webSearch.apiKey !== "",
				hasApiKeyBigmodel: webSearch.apiKeyBigmodel !== "",
			},
		});
	});
	r.add("PUT", "/api/settings/websearch", async (req) => {
		const b = await readJsonBody(req);
		const saved = await saveWebSearchSettings(b.webSearch, ctx.settingsFile);
		// 开关决定扩展是否注册工具（关 = 模型看不到）——注册面在 pi 进程启动时确定，
		// 保存后标脏重建正在运行的会话，新开关状态才可见（对齐 proxy/codemode 模式）。
		ctx.markAllDirty?.();
		return Response.json({
			webSearch: {
				provider: saved.provider,
				searchEnabled: saved.searchEnabled,
				fetchEnabled: saved.fetchEnabled,
				hasApiKey: saved.apiKey !== "",
				hasApiKeyBigmodel: saved.apiKeyBigmodel !== "",
			},
		});
	});
	// 界面语言偏好（后端 i18n 基建：前端切换语言时双写 kernel settings.json；
	// ctx.settingsFile 供测试注入隔离文件）。白名单校验在 saveLanguage（非法值 → 500 {error}）。
	r.add("GET", "/api/settings/language", async () => {
		const language = await loadLanguage(ctx.settingsFile);
		return Response.json({ language: language ?? null });
	});
	r.add("PUT", "/api/settings/language", async (req) => {
		const b = await readJsonBody(req);
		const language = await saveLanguage(b.language, ctx.settingsFile);
		return Response.json({ language });
	});
	// Codemode 三档（直接读写 settings.json；保存后标脏重建 pi 进程——codemode 工具集
	// 与 pi 引擎键 codemode.mode 都在进程启动时确定，运行中改档必须重建才生效）
	r.add("GET", "/api/settings/codemode", async () => {
		const level = await loadCodemodeLevel(ctx.settingsFile);
		return Response.json({ level });
	});
	r.add("PUT", "/api/settings/codemode", async (req) => {
		const b = await readJsonBody(req);
		const level = await saveCodemodeLevel(b.level, ctx.settingsFile, ctx.mcpFile);
		ctx.markAllDirty?.();
		return Response.json({ level });
	});
};
