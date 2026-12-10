// 打包架构解析（纯函数，便于单测）：build.ts 的 --arch 参数 → electron-builder / 资源 staging 的架构列表。
//
// 口径：
//   - win / linux 固定 x64（electron-builder 只出 x64）；
//   - mac 支持 x64 / arm64 / both（both = 一次出两个包，默认随构建机）；
//   - 非法值直接抛错，不静默回退（打错架构包会以「在 arm 上 Rosetta 卡顿」的形式上线）。
export type TargetArch = "x64" | "arm64";

export function hostArch(arch: string = process.arch): TargetArch {
	return arch === "arm64" ? "arm64" : "x64";
}

export function parseArchList(
	target: string,
	archArg: string | undefined,
	host: TargetArch = hostArch(),
): TargetArch[] {
	if (target !== "mac") return ["x64"];
	if (archArg === "both") return ["x64", "arm64"];
	if (archArg === "x64" || archArg === "arm64") return [archArg];
	if (archArg === undefined || archArg === "" || archArg === "host") return [host];
	throw new Error(
		`--arch 只支持 x64 / arm64 / both（收到 ${archArg}；win/linux 固定 x64）`,
	);
}
