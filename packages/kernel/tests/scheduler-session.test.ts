import { describe, test, expect, mock } from "bun:test";
import { prepareSchedulerSession } from "../src/scheduler-session";

function deps(over: Partial<any> = {}) {
  return {
    loadSessions: mock(async () => [] as any[]),
    isSystemProject: true,
    makeWorkdir: mock(async () => {}),
    isSessionAlive: mock(() => false),
    disposeSession: mock(async () => {}),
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
  const d = deps({ loadSessions: mock(async () => [{ id: "sched-t1-1" }]), isSessionAlive: mock(() => true) });
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: true, contextEpoch: 1, projectId: "sys" }, 2000);
  expect(r).toEqual({ sessionId: "sched-t1-1", createdAt: undefined, hasHistory: true });
  expect(d.makeWorkdir).not.toHaveBeenCalled();
  expect(d.disposeSession).toHaveBeenCalledWith("sched-t1-1");
});

test("关闭继承：即使同 id 会话存在也不复用、不注入历史", async () => {
  const d = deps({ loadSessions: mock(async () => [{ id: "sched-t1-2000" }]), isSystemProject: false });
  const r = await prepareSchedulerSession(d, { id: "t1", inheritContext: false, projectId: "p1" }, 2000);
  expect(r.sessionId).toBe("sched-t1-2000");
  expect(r.hasHistory).toBe(false);
});
