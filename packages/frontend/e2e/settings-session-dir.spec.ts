// 新会话目录（设置 > 通用）E2E（第四层）：
// UI 填绝对路径保存 → REST 轮询内核落盘 → 设置后新建的会话 B 的 piSessionFile 落到
// 自定义目录；设置前创建的会话 A 记录原地不变且历史接口仍返回 200（「不迁移」的直接证据）。
// finally 恢复设置为空串并永久删除 A、B 与项目（隔离目录内自清理，不留截图）。
//
// 环境：global-setup 已起隔离 kernel（独立 WA_PI_DIR，每次清空重建）。
import { expect, test } from "@playwright/test";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";
import { createSessionViaPrompt, saveProvider, setUiPrefs } from "./helpers";

const KERNEL = `http://127.0.0.1:${process.env.WA_PI_E2E_WS_PORT ?? E2E_WS_PORT}`;
// 自定义会话目录落在 E2E 隔离目录内，不污染真实数据（统一正斜杠口径，参照 toAppPath）
const CUSTOM_DIR = `${E2E_WA_PI_DIR.replace(/\\/g, "/")}/custom-sessions`;
// global-setup 预置项目（projects.json 写死 id=e2e-proj-1，cwd=e2e-project）：直接复用，
// 避免自建项目时 cwd 撞上预置目录触发 project.duplicateCwd
const PROJECT_ID = "e2e-proj-1";

async function sessionById(id: string): Promise<any> {
	const res = await fetch(`${KERNEL}/api/projects`);
	const data: any = await res.json();
	return data.sessions?.find((s: any) => s.id === id);
}

function toAppPath(p: string): string {
	return p.replace(/\\/g, "/");
}

test("新会话目录：保存后新会话落自定义目录，已有会话原地可用（不迁移）", async ({ page }) => {
	test.setTimeout(120_000);
	let project: any;
	let sessionA: any;
	let sessionB: any;
	try {
		// 预置假 provider：全新隔离目录无 provider 时首启 onboarding 向导会拦截点击
		// （对齐 settings-websearch.spec / settings-sound.spec 的自 seed 约定）
		await saveProvider({
			id: "session-dir-e2e-provider",
			name: "SessionDir E2E",
			baseUrl: "https://example.invalid",
			apiKey: "sk-test",
			api: "openai-completions",
			models: [{ id: "test-model", contextWindow: 100000, maxTokens: 8192 }],
		});
		// 隔离目录每次重建，设置初始必须是空串（默认目录）
		const initial = await (await fetch(`${KERNEL}/api/settings/session-dir`)).json();
		expect((initial as any).sessionDir).toBe("");

		project = await (async () => {
			const res = await fetch(`${KERNEL}/api/projects`);
			const data: any = await res.json();
			const found = data.projects?.find((p: any) => p.id === PROJECT_ID);
			if (!found) throw new Error(`预置项目 ${PROJECT_ID} 不存在（global-setup 未写入 projects.json）`);
			return found;
		})();
		// 会话 A：设置保存前创建 → 默认目录
		sessionA = await createSessionViaPrompt(project.id, {
			agentName: "dev",
			text: "会话A（设置前创建，不迁移）",
			model: "session-dir-e2e-provider/test-model",
		});
		expect(toAppPath(sessionA.piSessionFile).startsWith(
			`${E2E_WA_PI_DIR.replace(/\\/g, "/")}/sessions/`,
		)).toBe(true);

		// UI：设置 → 通用 → 会话目录控件（只读组合控件：点输入框开目录树，不可手改）
		await setUiPrefs(page, "zh");
		await page.goto("/");
		await page.getByTestId("settings-btn").click();
		await expect(page.getByTestId("settings-modal")).toBeVisible();
		await page.getByTestId("settings-nav-general").click();
		const input = page.getByTestId("session-dir-input");
		await expect(input).toBeVisible();
		// 只读：不能用 fill 手改（Playwright 对 readonly 输入框 fill 会报不可编辑）
		await expect(input).toHaveAttribute("readonly", "");
		// 浏览器环境无 Electron 原生对话框 → 点只读输入框即开目录树；取消后值不变
		const picker = page.getByTestId("dir-picker");
		await input.click();
		await expect(picker).toBeVisible();
		await page.getByTestId("dir-cancel").click();
		await expect(picker).toBeHidden();
		await expect(input).toHaveValue("");

		// 设置值：目录树内选目录要逐层展开/搜索真实 home（隔离目录在隐藏目录下、
		// BFS 全 home 在 CI 太慢），这里直接走同一接口设值，UI 侧只验证只读控件 + 清空通道
		const putRes = await page.request.put(`${KERNEL}/api/settings/session-dir`, {
			data: { sessionDir: CUSTOM_DIR },
		});
		expect(putRes.ok()).toBe(true);
		await expect
			.poll(async () => {
				const r = await page.request.get(`${KERNEL}/api/settings/session-dir`);
				return ((await r.json()) as any).sessionDir;
			})
			.toBe(CUSTOM_DIR);
		// 重新 mount 通用面板（切走再切回）：控件回显已保存值（才会重拉 GET）
		await page.getByTestId("settings-nav-appearance").click();
		await page.getByTestId("settings-nav-general").click();
		await expect(page.getByTestId("session-dir-input")).toHaveValue(CUSTOM_DIR);

		// 会话 B：设置保存后创建 → 落自定义目录
		sessionB = await createSessionViaPrompt(project.id, {
			agentName: "dev",
			text: "会话B（设置后创建）",
			model: "session-dir-e2e-provider/test-model",
		});
		await expect
			.poll(async () => {
				const s = await sessionById(sessionB.id);
				return s ? toAppPath(s.piSessionFile).startsWith(`${CUSTOM_DIR}/`) : false;
			})
			.toBe(true);
		expect(toAppPath(sessionB.piSessionFile)).toContain("/custom-sessions/");

		// 已有会话 A：记录原地不变（不迁移的直接证据）
		await expect
			.poll(async () => {
				const s = await sessionById(sessionA.id);
				return s ? toAppPath(s.piSessionFile) : "";
			})
			.toBe(toAppPath(sessionA.piSessionFile));
		// 历史接口仍可用（已有会话照常可打开）
		const msgRes = await page.request.get(
			`${KERNEL}/api/sessions/${sessionA.id}/messages`,
		);
		expect(msgRes.status()).toBe(200);

		// UI 侧还原：点内嵌「×」恢复默认目录再保存（空串 = 默认目录）
		await page.getByTestId("session-dir-clear").click();
		await expect(page.getByTestId("session-dir-input")).toHaveValue("");
		await page.getByTestId("retry-save-btn").click();
		await expect
			.poll(async () => {
				const r = await page.request.get(`${KERNEL}/api/settings/session-dir`);
				return ((await r.json()) as any).sessionDir;
			})
			.toBe("");
	} finally {
		// 恢复设置为空串（兜底，防止污染其它 spec 的会话落盘路径）
		await fetch(`${KERNEL}/api/settings/session-dir`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sessionDir: "" }),
		}).catch(() => {});
		// 永久删除 A、B（软删 → 回收站清空）与项目
		for (const id of [sessionA?.id, sessionB?.id]) {
			if (!id) continue;
			await fetch(`${KERNEL}/api/sessions/${id}`, { method: "DELETE" }).catch(() => {});
			await fetch(`${KERNEL}/api/trash/sessions`, {
				method: "DELETE",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionIds: [id] }),
			}).catch(() => {});
		}
		if (project?.id && project.id !== PROJECT_ID) {
			// 只删本测试自建的项目；预置项目（e2e-proj-1）保留
			await fetch(`${KERNEL}/api/projects/${project.id}`, {
				method: "DELETE",
			}).catch(() => {});
		}
	}
});
