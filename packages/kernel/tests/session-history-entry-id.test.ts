// readSessionHistory 给输出消息附上 JSONL 条目 id（entryId），供前端跳转到具体消息。
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionHistory } from "../src/session-history";

let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "session-history-id-"));
	file = join(dir, "s1.jsonl");
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/x" }),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-10T00:00:00.000Z",
			message: { role: "user", content: "你好", timestamp: 1 },
		}),
		JSON.stringify({
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-12-10T00:00:05.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "你好呀" }],
				model: "m",
				stopReason: "stop",
				timestamp: 2,
			},
		}),
		JSON.stringify({
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: "2026-12-10T00:00:06.000Z",
			message: {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			},
		}),
	];
	writeFileSync(file, `${lines.join("\n")}\n`);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("readSessionHistory 的输出消息带 entryId（= JSONL 行 id）", async () => {
	const history = await readSessionHistory(file);
	expect(history.map((m: any) => m.entryId)).toEqual(["e1", "e2", "e3"]);
});
