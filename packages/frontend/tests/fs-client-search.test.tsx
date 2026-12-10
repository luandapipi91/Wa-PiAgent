// fs-client.searchFilesStream 的 skipDirs 透传回归测试：
// 断言发往 /api/fs/search 的请求体字段，不 mock 返回值。
import { test, expect, beforeEach, afterAll } from "bun:test";
import { _setFsTransport, searchFilesStream } from "../src/fs-client";
import { emitEventForTesting } from "../src/events";
import { makeFakeFsTransport } from "./fs-transport";

const fake = makeFakeFsTransport();

beforeEach(() => {
	_setFsTransport(fake.transport);
	fake.calls.length = 0;
	fake.sent.length = 0;
	fake.responses.clear();
});

afterAll(() => _setFsTransport(null));

// searchFilesStream 内部用动态 import("./events") 订阅 SSE，等微任务落定后再发帧
async function flushDynamicImport(): Promise<void> {
	for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
}

test("searchFilesStream 把 skipDirs 放进请求体", async () => {
	const dones: { durationMs: number; truncated: boolean }[] = [];
	const cancel = searchFilesStream(
		"q",
		{ roots: ["/r"], skipDirs: ["node_modules"] },
		{
			onProgress() {},
			onDone(result) {
				dones.push(result);
			},
		},
	);

	const body = fake.calls[0].body as any;
	expect(fake.calls[0].path).toBe("/api/fs/search");
	expect(body.skipDirs).toEqual(["node_modules"]);
	expect(body.requestId).toBeTruthy();

	await flushDynamicImport();
	emitEventForTesting({
		type: "fs:search",
		requestId: body.requestId,
		query: "q",
		matches: [],
		durationMs: 7,
		truncated: false,
	});

	expect(dones).toEqual([{ durationMs: 7, truncated: false }]);
	cancel();
});

test("searchFilesStream 不传 skipDirs 时请求体没有该键（回归）", async () => {
	let doneCalled = false;
	const cancel = searchFilesStream(
		"q",
		{ roots: ["/r"] },
		{
			onProgress() {},
			onDone() {
				doneCalled = true;
			},
		},
	);

	const body = fake.calls[0].body as any;
	expect(fake.calls[0].path).toBe("/api/fs/search");
	expect("skipDirs" in body).toBe(false);

	await flushDynamicImport();
	emitEventForTesting({
		type: "fs:search",
		requestId: body.requestId,
		query: "q",
		matches: [],
		durationMs: 1,
		truncated: false,
	});

	expect(doneCalled).toBe(true);
	cancel();
});
