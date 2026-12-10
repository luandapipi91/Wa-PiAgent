// 会话正文搜索前端客户端：只验证请求形状与结果透传。
import { test, expect, mock } from "bun:test";

const postCalls: Array<{ url: string; body: any }> = [];
let postResult: any = { ready: true, results: [] };

mock.module("../src/api-client", () => ({
	api: {
		post: (url: string, body?: any) => {
			postCalls.push({ url, body });
			return Promise.resolve(postResult);
		},
	},
}));

import { searchSessionContent } from "../src/session-search-client";

test("searchSessionContent 调用 POST /api/sessions/search 并原样返回", async () => {
	postResult = {
		ready: true,
		results: [{ sessionId: "s1", entryId: "e1", snippet: "…打包…", ts: 1 }],
	};
	const r = await searchSessionContent("打包");
	expect(postCalls[0]).toEqual({
		url: "/api/sessions/search",
		body: { q: "打包" },
	});
	expect(r).toEqual(postResult);
});
