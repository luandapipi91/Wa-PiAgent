/**
 * 定时任务资产分发：把 CLI 脚本与 README 落到全局目录 ~/.pi/agent/scheduled-tasks/。
 * 版本戳比对（首行），旧版自动覆盖升级；用户自加的其他文件不动。
 *
 * 打包方式：kernel 走 bun build --compile 单文件编译，外置 assets 目录不会随
 * 二进制分发，故用 Bun text import 把两个资产内嵌进 bundle（dev 的 bun run /
 * bun test 同样原生支持 text import）；tsc 不认识 text import，屏蔽之。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	WA_PI_DIR,
	CRON_CLI_FILE,
	SCHEDULED_TASKS_README_FILE,
	SCHEDULED_TASKS_TASKS_DIR,
	SCHEDULED_TASKS_LOGS_DIR,
	SCHEDULED_TASKS_DIR_NAME,
} from "@wa-pi/shared";
// @ts-expect-error Bun text import：编译期把 cron-task.ts 全文内嵌为字符串
import cliSource from "../assets/scheduled-tasks/cron-task.ts" with {
	type: "text",
};
// @ts-expect-error Bun text import：README.md 非 TS 模块，tsc 无法解析
import readmeSource from "../assets/scheduled-tasks/README.md" with {
	type: "text",
};

// v4：CLI 的 run 子命令识别 409/404（任务已在执行 / 任务不存在），
// 不再把「未触发」报成已触发（见 assets/scheduled-tasks/cron-task.ts run 分支）
// v5：CLI 同步任务文件新字段 inheritContext/contextEpoch（serialize/parse/set 与 shared 同口径），
// 新增 reset-context 子命令（内核在线走 REST 清理历史会话并 +1，离线仅递增代际）；README 补格式说明
// v6：「继承上下文」默认值由开改为关（未显式开启的任务每次执行都是全新会话）；CLI/README 同步缺省 false 的读写规则
export const SCHEDULER_ASSET_VERSION = 6;

const STAMP_CLI = `// wa-pi-cron-task-asset v${SCHEDULER_ASSET_VERSION}`;
const STAMP_README = `<!-- wa-pi-scheduled-tasks-assets v${SCHEDULER_ASSET_VERSION} -->`;

/** 读文件首行作为版本戳；文件不存在返回 null */
async function stampOf(file: string): Promise<string | null> {
	try {
		const content = await readFile(file, "utf8");
		// 容错 CRLF：Windows 编辑器可能把首行改成 \r\n，首行比对不能把 \r 算进版本戳
		return content.split(/\r?\n/)[0] ?? null;
	} catch {
		return null;
	}
}

/** 原子写：先写临时文件再 rename，避免分发中断留下半个文件 */
export async function atomicWrite(
	file: string,
	content: string,
): Promise<void> {
	const tmp = `${file}.tmp-${process.pid}`;
	await writeFile(tmp, content, "utf8");
	await rename(tmp, file);
}

export async function ensureScheduledTasksAssets(
	base: string = join(WA_PI_DIR, SCHEDULED_TASKS_DIR_NAME),
): Promise<void> {
	await mkdir(join(base, SCHEDULED_TASKS_TASKS_DIR), { recursive: true });
	await mkdir(join(base, SCHEDULED_TASKS_LOGS_DIR), { recursive: true });
	const cliTarget = join(base, CRON_CLI_FILE);
	if ((await stampOf(cliTarget)) !== STAMP_CLI)
		await atomicWrite(cliTarget, cliSource);
	const readmeTarget = join(base, SCHEDULED_TASKS_README_FILE);
	if ((await stampOf(readmeTarget)) !== STAMP_README)
		await atomicWrite(readmeTarget, readmeSource);
}
