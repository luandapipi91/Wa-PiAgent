// after-pack（按 arch 分发 kernel/native 资源）测试。
//
// 背景（双架构打包）：electron-builder 一次 `--mac --x64 --arm64` 调用会共用同一份
// extraResources。kernel 单二进制与 sharp/onnxruntime/sqlite-vector 都是架构相关的，
// 静态 extraResources 必然让其中一个 arch 带上另一个 arch 的二进制（在 arm 上跑 x64
// 内核 = Rosetta 转译，性能雪崩）。改为 resources/<arch>/ 分目录存放，afterPack 钩子
// 按 context.arch 拷进 app 的 Contents/Resources/。
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { archDirName, copyArchResources } = require("../scripts/after-pack.cjs");

test("archDirName: Electron Arch 枚举 → 目录名（x64=1 / arm64=3）", () => {
	expect(archDirName(1)).toBe("x64");
	expect(archDirName(3)).toBe("arm64");
	// universal / ia32 / armv7l 不应出现在本项目打包目标里：直接抛错，避免静默拷错资源
	expect(() => archDirName(0)).toThrow();
	expect(() => archDirName(2)).toThrow();
	expect(() => archDirName(4)).toThrow();
	expect(() => archDirName(undefined)).toThrow();
});

test("copyArchResources: 只把目标 arch 的 kernel/native 拷进 app Resources", async () => {
	const root = mkdtempSync(join(tmpdir(), "after-pack-"));
	try {
		const resourcesRoot = join(root, "resources");
		const appResources = join(root, "app", "Contents", "Resources");
		mkdirSync(appResources, { recursive: true });

		// 两个 arch 各放一份可区分的 kernel 与 native 资产
		for (const arch of ["x64", "arm64"] as const) {
			mkdirSync(join(resourcesRoot, arch, "kernel"), { recursive: true });
			writeFileSync(join(resourcesRoot, arch, "kernel", "WaPiKernel"), `kernel-${arch}`);
			mkdirSync(join(resourcesRoot, arch, "native", "node_modules", "pkg"), {
				recursive: true,
			});
			writeFileSync(
				join(resourcesRoot, arch, "native", "node_modules", "pkg", "arch.txt"),
				arch,
			);
		}

		copyArchResources({ resourcesRoot, appResourcesDir: appResources, arch: 3 });

		expect(readFileSync(join(appResources, "kernel", "WaPiKernel"), "utf8")).toBe(
			"kernel-arm64",
		);
		expect(
			readFileSync(
				join(appResources, "native", "node_modules", "pkg", "arch.txt"),
				"utf8",
			),
		).toBe("arm64");
		// 不得留下另一个 arch 的影子（重打包/重复钩子时先清后拷）
		expect(existsSync(join(appResources, "kernel", "WaPiKernel"))).toBe(true);

		// 再切 x64：旧内容必须被清掉，不能两者混合
		copyArchResources({ resourcesRoot, appResourcesDir: appResources, arch: 1 });
		expect(readFileSync(join(appResources, "kernel", "WaPiKernel"), "utf8")).toBe(
			"kernel-x64",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("copyArchResources: 源目录缺失直接抛错（防止产出没有内核/原生库的包）", async () => {
	const root = mkdtempSync(join(tmpdir(), "after-pack-missing-"));
	try {
		const appResources = join(root, "app", "Contents", "Resources");
		mkdirSync(appResources, { recursive: true });
		expect(() =>
			copyArchResources({
				resourcesRoot: join(root, "resources"),
				appResourcesDir: appResources,
				arch: 3,
			}),
		).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const { appResourcesDirFor } = require("../scripts/after-pack.cjs");

test("appResourcesDirFor: mac 在 .app/Contents/Resources，win/linux 在分区根 resources", () => {
	const packager = { appInfo: { productFilename: "WA PI Agent" } };
	expect(appResourcesDirFor("/out/mac-arm64", packager, "darwin")).toBe(
		join("/out/mac-arm64", "WA PI Agent.app", "Contents", "Resources"),
	);
	expect(appResourcesDirFor("/out/win-unpacked", packager, "win32")).toBe(
		join("/out/win-unpacked", "resources"),
	);
	expect(appResourcesDirFor("/out/linux-unpacked", packager, "linux")).toBe(
		join("/out/linux-unpacked", "resources"),
	);
});
