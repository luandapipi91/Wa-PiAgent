// build-sqlite-dylib 纯函数测试。
//
// 背景（双架构打包）：macOS 语义检索需要标准 libsqlite3.dylib（bun 内嵌 Apple SQLite
// 不支持 loadExtension）。交叉打 arm64 包时，x64 dylib 在 arm64 内核进程里无法 dlopen，
// 必须按目标 arch 分别编译：x64 沿用 libsqlite3.dylib（兼容现有本地缓存），
// arm64 用 libsqlite3-arm64.dylib，由 stage-native-assets 按目标 arch 选取。
import { test, expect } from "bun:test";
import {
	parseDylibArch,
	sqliteDylibFileName,
	clangDylibArgs,
	clangArchName,
} from "../scripts/build-sqlite-dylib";

test("parseDylibArch: --arch 显式覆盖 host；缺省随 host；非法值抛错", () => {
	expect(parseDylibArch(["--arch=arm64"], "x64")).toBe("arm64");
	expect(parseDylibArch(["--arch=x64"], "arm64")).toBe("x64");
	expect(parseDylibArch([], "arm64")).toBe("arm64");
	expect(parseDylibArch([], "x64")).toBe("x64");
	expect(parseDylibArch(["--force"], "x64")).toBe("x64");
	expect(() => parseDylibArch(["--arch=ia32"], "x64")).toThrow();
});

test("sqliteDylibFileName: x64 沿用原名，arm64 带后缀（同目录并存不互相覆盖）", () => {
	expect(sqliteDylibFileName("x64")).toBe("libsqlite3.dylib");
	expect(sqliteDylibFileName("arm64")).toBe("libsqlite3-arm64.dylib");
});

test("clangArchName: x64 → x86_64（clang 不认 x64），arm64 不变", () => {
	// CI 实测：clang -arch x64 报 invalid arch name '-arch x64'
	expect(clangArchName("x64")).toBe("x86_64");
	expect(clangArchName("arm64")).toBe("arm64");
});

test("clangDylibArgs: 显式 -arch 交叉编译，产物路径与特性 flag 不被改动", () => {
	const args = clangDylibArgs({
		src: "/tmp/sqlite3.c",
		out: "/out/libsqlite3-arm64.dylib",
		arch: "arm64",
	});
	expect(args[0]).toBe("clang");
	expect(args[args.indexOf("-arch") + 1]).toBe("arm64");
	const x64Args = clangDylibArgs({
		src: "/tmp/sqlite3.c",
		out: "/out/libsqlite3.dylib",
		arch: "x64",
	});
	expect(x64Args[x64Args.indexOf("-arch") + 1]).toBe("x86_64");
	expect(args).toContain("-dynamiclib");
	expect(args[args.indexOf("-o") + 1]).toBe("/out/libsqlite3-arm64.dylib");
	// 特性面不得回退（FTS5 是词法检索的硬依赖）
	expect(args).toContain("-DSQLITE_ENABLE_FTS5");
	expect(args).toContain("-DSQLITE_THREADSAFE=1");
});
