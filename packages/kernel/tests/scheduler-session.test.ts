import { describe, test, expect, mock } from "bun:test";
import { CONTEXT_INHERIT_PROMPT_PREFIX, SYSTEM_PROJECT_ID } from "@wa-pi/shared";
import {
  assembleSchedulerPrompt,
  prepareSchedulerSession,
} from "../src/scheduler-session";

function deps(over: Partial<any> = {}) {
  return {
    loadSessions: mock(async () => [] as any[]),
    isSystemProject: true,
    makeWorkdir: mock(async () => {}),
    isSessionAlive: mock(() => false),
    disposeSession: mock(async () => {}),
    setSessionProjectId: mock(async () => {}),
    ...over,
  };
}

test("首次执行：创建新会话、默认工作区建目录、无历史", async () => {
  const d = deps();
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: true, contextEpoch: 1, projectId: "sys" }, 1000);
  expect(r).toEqual({ sessionId: "sched-t1-1", createdAt: 1000, hasHistory: false });
  expect(d.makeWorkdir).toHaveBeenCalledWith(1000);
  expect(d.disposeSession).not.toHaveBeenCalled();
});

test("继承且会话已存在：不建目录、有历史、先拆进程", async () => {
  const d = deps({ loadSessions: mock(async () => [{ id: "sched-t1-1", projectId: "sys" }]), isSessionAlive: mock(() => true) });
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: true, contextEpoch: 1, projectId: "sys" }, 2000);
  expect(r).toEqual({ sessionId: "sched-t1-1", createdAt: undefined, hasHistory: true });
  expect(d.makeWorkdir).not.toHaveBeenCalled();
  expect(d.disposeSession).toHaveBeenCalledWith("sched-t1-1");
});

test("关闭继承：即使同 id 会话存在也不复用、不注入历史", async () => {
  const d = deps({ loadSessions: mock(async () => [{ id: "sched-t1-2000", projectId: "p1" }]), isSystemProject: false, isSessionAlive: mock(() => true) });
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: false, projectId: "p1" }, 2000);
  expect(r.sessionId).toBe("sched-t1-2000");
  expect(r.hasHistory).toBe(false);
  expect(d.disposeSession).not.toHaveBeenCalled();
});

test("首次执行（非默认工作区）：不建目录、无历史", async () => {
  const d = deps({ isSystemProject: false });
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: true, contextEpoch: 1, projectId: "p1" }, 3000);
  expect(r).toEqual({ sessionId: "sched-t1-1", createdAt: 3000, hasHistory: false });
  expect(d.makeWorkdir).not.toHaveBeenCalled();
});

test("会话归属旧项目：先纠正归属再复用（历史保留、createdAt 沿用）", async () => {
  const d = deps({ loadSessions: mock(async () => [{ id: "sched-t1-1", projectId: "old" }]) });
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: true, contextEpoch: 1, projectId: "new" }, 4000);
  expect(r).toEqual({ sessionId: "sched-t1-1", createdAt: undefined, hasHistory: true });
  expect(d.setSessionProjectId).toHaveBeenCalledTimes(1);
  expect(d.setSessionProjectId).toHaveBeenCalledWith("sched-t1-1", "new");
  expect(d.makeWorkdir).not.toHaveBeenCalled();
});

test("会话归属同项目：不纠正归属（projectId 缺省按默认工作区归一）", async () => {
  const d = deps({ loadSessions: mock(async () => [{ id: "sched-t1-1", projectId: SYSTEM_PROJECT_ID }]) });
  await prepareSchedulerSession(d, { id: "t1", inheritContext: true, contextEpoch: 1 }, 5000);
  expect(d.setSessionProjectId).not.toHaveBeenCalled();
});

test("拼接指令：继承开且有历史 → 以继承说明前缀开头、保留完整指令", () => {
  const expanded = "检查站会进度并推送结果";
  const out = assembleSchedulerPrompt({ inheritContext: true }, true, expanded);
  expect(out.startsWith(CONTEXT_INHERIT_PROMPT_PREFIX)).toBe(true);
  expect(out.endsWith(expanded)).toBe(true);
});

test("拼接指令：继承开但无历史 → 原样返回指令", () => {
  const expanded = "检查站会进度并推送结果";
  expect(assembleSchedulerPrompt({ inheritContext: true }, false, expanded)).toBe(expanded);
});

test("拼接指令：继承关 → 原样返回指令（hasHistory 不参与判断）", () => {
  const expanded = "检查站会进度并推送结果";
  expect(assembleSchedulerPrompt({ inheritContext: false }, true, expanded)).toBe(expanded);
});

test("未设置 inheritContext（默认关）：会话 id 带时间戳、无历史、不拆进程", async () => {
  const d = deps({
    loadSessions: mock(async () => [{ id: "sched-t1-1", projectId: "sys" }]),
    isSessionAlive: mock(() => true),
  });
  const r = await prepareSchedulerSession(d, { id: "t1", contextEpoch: 1, projectId: "sys" }, 7000);
  expect(r).toEqual({ sessionId: "sched-t1-7000", createdAt: 7000, hasHistory: false });
  expect(d.disposeSession).not.toHaveBeenCalled();
});

test("拼接指令：未设置 inheritContext（默认关）→ 原样返回指令", () => {
  expect(assembleSchedulerPrompt({}, true, "展开后的指令")).toBe("展开后的指令");
});
