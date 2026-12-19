// wapi 内置扩展的显示配置：插件设置页据此把内置包渲染为本地化名称/描述，
// 并在用户卸载后提供一键装回入口。新增内置扩展只需在这里加一行。

export interface BuiltinExtensionDef {
  /** settings.packages / 扩展列表里的包名 */
  pkgName: string;
  /** 显示名的 i18n key */
  nameKey: "settings.extension.officialSpeedName" | "settings.extension.officialCuaName";
  /** 描述的 i18n key */
  descKey: "settings.extension.officialSpeedDesc" | "settings.extension.officialCuaDesc";
  /** 卸载后卡片 / 安装按钮的 testid 后缀；pi-speed 保持历史无后缀 */
  testidSuffix: string;
}

export const BUILTIN_EXTENSIONS: readonly BuiltinExtensionDef[] = [
  {
    pkgName: "@wa-pi/pi-speed",
    nameKey: "settings.extension.officialSpeedName",
    descKey: "settings.extension.officialSpeedDesc",
    testidSuffix: "",
  },
  {
    pkgName: "@wa-pi/cua",
    nameKey: "settings.extension.officialCuaName",
    descKey: "settings.extension.officialCuaDesc",
    testidSuffix: "-cua",
  },
];

export function findBuiltin(pkgName: string): BuiltinExtensionDef | undefined {
  return BUILTIN_EXTENSIONS.find((b) => b.pkgName === pkgName);
}
