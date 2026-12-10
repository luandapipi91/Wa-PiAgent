// 会话正文搜索客户端：POST /api/sessions/search → { ready, results }。
// ready=false 表示 kernel 侧索引仍在回填（面板显示「整理中…」）。
import type { SessionSearchHit } from "@wa-pi/shared";
import { api } from "./api-client";

export interface SessionSearchResponse {
	ready: boolean;
	results: SessionSearchHit[];
}

export function searchSessionContent(q: string): Promise<SessionSearchResponse> {
	return api.post("/api/sessions/search", { q }) as Promise<SessionSearchResponse>;
}
