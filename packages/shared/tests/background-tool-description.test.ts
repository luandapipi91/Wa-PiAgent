// background_run 的工具描述要让模型/用户知道：会话结束时任务仍在跑，
// 完成后会自动唤醒该会话并回传结果（否则模型会误以为结果一定会出现在当前轮）。
import { test, expect } from "bun:test";
import { BACKGROUND_RUN_DESCRIPTION } from "../src/tool-schemas";

test("background_run 描述说明「会话结束后任务完成会自动唤醒会话」", () => {
	expect(BACKGROUND_RUN_DESCRIPTION).toContain("自动唤醒");
});
