// NewSessionPane-ownership.test.tsx — 新建会话项目选择行（任务组二 B1 后续布局调整）
//
// 背景：项目下拉默认静默跟随全局 currentProjectId（= 上一个查看会话的项目），
// 归属信息需要常驻可见。原方案是下拉行下方单独一行「将归属项目：xx」标识。
// 现行行为：项目行内联固定「当前项目」label（与 project-select 同一 flex 行，
// 用 htmlFor 关联 select），旧的独立「new-session-project-tag」行已删除；
// 切换下拉后 select 选中项实时跟随。
import "./mock-composer-db";
import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";
import {
	render,
	screen,
	fireEvent,
	act,
	cleanup,
} from "@testing-library/react";
import type { AgentConfig } from "@wa-pi/shared";
import { composerDbDefaults, composerDbSessions } from "./mock-composer-db";

const sent: { path: string; body?: any }[] = [];
const composerDbNewSessionIds: Record<string, string> = {};

mock.module("../src/api-client", () => ({
	api: {
		get: () => Promise.resolve({}),
		post: (path: string, body?: any) => {
			sent.push({ path, body });
			return Promise.resolve({});
		},
		put: () => Promise.resolve({}),
		del: () => Promise.resolve({}),
	},
	ApiError: class extends Error {
		status: number;
		constructor(m: string, s: number) {
			super(m);
			this.status = s;
			this.name = "ApiError";
		}
	},
}));

mock.module("../src/store/composer-db", () => ({
	getDefaults: async () => ({ ...composerDbDefaults }),
	setDefaults: async () => {},
	getSessionPrefs: async (sessionId: string) => composerDbSessions[sessionId],
	setSessionPrefs: async () => {},
	deleteSessionPrefs: async () => {},
	getRecordingPrefs: async () => ({}),
	setRecordingPrefs: async () => {},
	getNewSessionIds: async () => ({ ...composerDbNewSessionIds }),
	setNewSessionIds: async (ids: Record<string, string>) => {
		for (const k of Object.keys(composerDbNewSessionIds))
			delete composerDbNewSessionIds[k];
		Object.assign(composerDbNewSessionIds, ids);
	},
}));

import { disconnectEvents } from "../src/events";
import { NewSessionPane } from "../src/components/NewSessionPane";
import { useProjectsStore } from "../src/store/projects";
import { useAgentsStore } from "../src/store/agents";
import { useComposerPrefsStore } from "../src/store/composer-prefs";
import { useRecordingStore } from "../src/store/recording";
import { _setRecordingManager } from "../src/recording/recorder";
import { useSkillsStore } from "../src/store/skills";

const agentCfg = (displayName: string): AgentConfig => ({
	displayName,
	avatar: "",
	avatarColor: "",
	description: "",
	model: "m",
	thinking: "default",
	tools: [],
	skills: [],
	mcpServers: [],
	partners: { askTo: [] },
});

const originalFetch = globalThis.fetch;

function mockFetch(path: string) {
	globalThis.fetch = mock(() =>
		Promise.resolve({ ok: true, json: () => Promise.resolve({ path }) }),
	) as any;
}

describe("新建会话归属显式化（B1）", () => {
	afterEach(() => cleanup());

	beforeEach(() => {
		composerDbDefaults.model = null;
		for (const k of Object.keys(composerDbSessions)) delete composerDbSessions[k];
		for (const k of Object.keys(composerDbNewSessionIds))
			delete composerDbNewSessionIds[k];
		sent.length = 0;
		disconnectEvents();
		mockFetch("/a/.wa-pi/uploads/note.txt");

		useProjectsStore.setState({
			projects: [
				{ id: "p1", name: "项目A", cwd: "/a", createdAt: 0 },
				{ id: "p2", name: "项目B", cwd: "/b", createdAt: 0 },
			],
			sessions: [],
			currentProjectId: "p1",
			currentSessionId: null,
		});
		useComposerPrefsStore.setState({
			defaults: { model: null, thinkingByModel: {} },
			bySession: {},
			newSessionIds: {},
		});
		useAgentsStore.setState({
			list: [agentCfg("技术实现")],
		});
		useRecordingStore.setState({
			status: "idle",
			source: "mic",
			owningProjectId: "",
			owningSessionId: "",
			ownerLabel: "",
			startedAt: 0,
			elapsedMs: 0,
			error: undefined,
		});
		_setRecordingManager({
			start: async () => {},
			pause: () => {},
			resume: () => {},
			stop: async () => ({ path: "", size: 0, durationMs: 0 }),
		});
		useSkillsStore.setState({
			skills: [],
			allSkills: [],
			dirs: [],
			disabledSkills: [],
			builtinDir: "",
			loading: false,
			load: () => {},
			setAll: () => {},
			toggleSkill: () => {},
		});
	});

	afterEach(() => {
		useSkillsStore.setState(useSkillsStore.getInitialState(), true);
		globalThis.fetch = originalFetch;
	});

	it("项目行内联「当前项目」label，无独立归属标识行，且跟随项目选择", async () => {
		render(<NewSessionPane />);
		await act(async () => {});
		// 「当前项目」label 与 project-select 同一父容器（同一 flex 行）
		const select = screen.getByTestId("project-select");
		const label = screen.getByTestId("project-select-label");
		expect(label.textContent).toContain("当前项目");
		expect(select.parentElement?.contains(label)).toBe(true);

		// 旧的独立「将归属项目」行已删除
		expect(screen.queryByTestId("new-session-project-tag")).toBeNull();

		// 切项目 → select 选中项实时跟随
		fireEvent.change(select, { target: { value: "p2" } });
		const selected = (select as HTMLSelectElement).selectedOptions?.[0];
		expect(selected?.textContent).toContain("项目B");
	});
});
