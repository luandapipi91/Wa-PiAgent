// build-arch 纯函数测试：--arch 参数解析（双架构打包的入口决策）。
import { test, expect } from "bun:test";
import { parseArchList } from "../scripts/build-arch";

test("win/linux 固定 x64（忽略 --arch，防止打出不存在的架构）", () => {
	expect(parseArchList("win", "arm64", "x64")).toEqual(["x64"]);
	expect(parseArchList("linux", "both", "arm64")).toEqual(["x64"]);
	expect(parseArchList("win", undefined, "arm64")).toEqual(["x64"]);
});

test("mac：x64 / arm64 显式指定 → 单架构", () => {
	expect(parseArchList("mac", "x64", "x64")).toEqual(["x64"]);
	expect(parseArchList("mac", "arm64", "x64")).toEqual(["arm64"]);
});

test("mac：both → 两个包（x64 在前，保持发布顺序稳定）", () => {
	expect(parseArchList("mac", "both", "arm64")).toEqual(["x64", "arm64"]);
});

test("mac：缺省随构建机（Intel → x64，Apple Silicon → arm64）", () => {
	expect(parseArchList("mac", undefined, "x64")).toEqual(["x64"]);
	expect(parseArchList("mac", undefined, "arm64")).toEqual(["arm64"]);
	expect(parseArchList("mac", "host", "arm64")).toEqual(["arm64"]);
});

test("mac：非法 arch 直接抛错（不静默回退到 host）", () => {
	expect(() => parseArchList("mac", "ia32", "x64")).toThrow(/x64 \/ arm64 \/ both/);
	expect(() => parseArchList("mac", "universal", "x64")).toThrow();
});
