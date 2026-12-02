// 后台任务契约测试（任务 1：shared 层）
// 验证三个后台工具（background_run / background_status / background_cancel）
// 进入默认工具 allowlist 与桥接名单、TypeBox schema 参数约束正确。

import { test, expect } from "bun:test";
import { DEFAULT_AGENT_TOOLS, BUILTIN_TOOL_DESCRIPTIONS } from "../src/constants";
import {
  BRIDGE_TOOL_NAMES,
  BackgroundRunParamsSchema,
  BackgroundStatusParamsSchema,
  BackgroundCancelParamsSchema,
} from "../src/tool-schemas";

test("三个后台工具进入默认工具、桥接名单且有中文描述", () => {
  for (const n of ["background_run", "background_status", "background_cancel"]) {
    expect(DEFAULT_AGENT_TOOLS).toContain(n);
    expect(BRIDGE_TOOL_NAMES).toContain(n);
    expect(BUILTIN_TOOL_DESCRIPTIONS[n]?.length).toBeGreaterThan(0);
  }
});

test("background_run 参数：command 必填、timeout 可选且 ≥1", async () => {
  const { Value } = await import("typebox/value");
  expect(Value.Check(BackgroundRunParamsSchema, { command: "npm test" })).toBe(true);
  expect(Value.Check(BackgroundRunParamsSchema, { command: "npm test", timeout: 30 })).toBe(true);
  expect(Value.Check(BackgroundRunParamsSchema, { command: "npm test", timeout: 0 })).toBe(false);
  expect(Value.Check(BackgroundRunParamsSchema, {})).toBe(false);
});

test("status 的 taskId 可选；cancel 的 taskId 必填且无 reason 字段（描述承诺未兑现，已删）", async () => {
  const { Value } = await import("typebox/value");
  expect(Value.Check(BackgroundStatusParamsSchema, {})).toBe(true);
  expect(Value.Check(BackgroundCancelParamsSchema, { taskId: "bg-1" })).toBe(true);
  expect(Value.Check(BackgroundCancelParamsSchema, {})).toBe(false);
  // cancel 只声明 taskId：reason 从未实现记录，已从契约中移除
  expect(Object.keys((BackgroundCancelParamsSchema as any).properties).sort()).toEqual([
    "taskId",
  ]);
});
