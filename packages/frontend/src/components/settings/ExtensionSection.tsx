// packages/frontend/src/components/settings/ExtensionSection.tsx
import { useState } from "react";
import { useTranslation } from "../../i18n/useTranslation";
import { useExtensionsStore } from "../../store/extensions";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { CommandListModal } from "./CommandListModal";
import { ExtensionInstallCard } from "./ExtensionInstallCard";
import { BUILTIN_EXTENSIONS, findBuiltin } from "./builtin-extensions";

export function ExtensionSection() {
  const {
    packages,
    installs,
    upgrading,
    uninstalling,
    error,
    repairing,
    installPackage,
    uninstallPackage,
    upgradePackage,
    togglePackage,
    retryInstall,
    removeInstall,
    repairExtensions,
    changelogs,
    reinstallPiSpeed,
    installingPiSpeed,
    reinstallCua,
    installingCua,
  } = useExtensionsStore();
  const { t } = useTranslation();

  const [inputValue, setInputValue] = useState("");
  const [confirmUninstall, setConfirmUninstall] = useState<string | null>(null);
  const [commandModalPkg, setCommandModalPkg] = useState<string | null>(null);
  const [confirmRepair, setConfirmRepair] = useState(false);

  const handleInstall = () => {
    const name = inputValue.trim();
    if (!name) return;
    installPackage(name);
    setInputValue("");
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") handleInstall();
  };

  const installEntries = Object.values(installs);
  // 内置扩展（生成速度 / 自动化控制）：已安装时与普通插件同列（本地化名称、无来源标签、可卸载）；
  // 未安装时在安装区下方提供「安装」入口（目录保留，无需联网）。
  const officialMissing = BUILTIN_EXTENSIONS.filter(
    (b) => !packages.some((p) => p.name === b.pkgName),
  );
  const reinstallByPkg: Record<string, () => void> = {
    "@wa-pi/pi-speed": reinstallPiSpeed,
    "@wa-pi/cua": reinstallCua,
  };
  const installingByPkg: Record<string, boolean> = {
    "@wa-pi/pi-speed": installingPiSpeed,
    "@wa-pi/cua": installingCua,
  };

  return (
    <div className="flex flex-col gap-4 p-4 overflow-auto">
      {/* 安装区域 */}
      <div>
        <span className="text-xs font-bold text-tertiary uppercase tracking-wide">
          {t("settings.extension.installTitle")}
        </span>
        <div className="flex gap-2 mt-2">
          <input
            className="flex-1 px-3 py-2 text-sm border border-hairline rounded-sm bg-surface text-primary placeholder:text-tertiary focus:outline-none focus:border-accent"
            style={{ boxShadow: "none" }}
            placeholder={t("settings.extension.installPlaceholder")}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={handleKeyDown}
            data-testid="ext-install-input"
          />
          <button
            className="px-4 py-2 text-sm font-semibold rounded-sm text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
            onClick={handleInstall}
            disabled={!inputValue.trim()}
            data-testid="ext-install-btn"
          >
            {t("settings.extension.install")}
          </button>
        </div>
      </div>

      {/* 内置扩展：仅未安装时出现（已安装后并入下方普通列表），卸载后此处一键装回 */}
      {officialMissing.length > 0 && (
        <div>
          <span className="text-xs font-bold text-tertiary uppercase tracking-wide">
            {t("settings.extension.officialTitle")}
          </span>
          {officialMissing.map((def) => (
            <div
              key={def.pkgName}
              className="mt-2 flex items-center justify-between gap-3 px-3 py-2.5 rounded-sm border border-hairline bg-surface"
              data-testid={`ext-official-card${def.testidSuffix}`}
            >
              <div className="min-w-0">
                <div className="text-sm text-primary font-semibold">
                  {t(def.nameKey)}
                </div>
                <div className="text-xs text-tertiary mt-0.5">
                  {t(def.descKey)}
                </div>
              </div>
              <button
                className="px-3 py-1.5 text-xs font-semibold rounded-sm text-white shrink-0 disabled:opacity-60"
                style={{ background: "var(--accent)" }}
                onClick={() => reinstallByPkg[def.pkgName]?.()}
                disabled={installingByPkg[def.pkgName]}
                data-testid={`ext-install-official${def.testidSuffix}`}
              >
                {installingByPkg[def.pkgName]
                  ? t("settings.extension.installStatusInstalling")
                  : t("settings.extension.install")}
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ height: "1px", background: "var(--hairline)" }} />

      {/* 修复确认弹窗（按钮在底部提示条右侧） */}
      {confirmRepair && (
        <ConfirmDialog
          title={t("settings.extension.confirmRepairTitle")}
          message={t("settings.extension.confirmRepairMessage")}
          confirmText={t("settings.extension.repairBtn")}
          onConfirm={() => {
            repairExtensions();
            setConfirmRepair(false);
          }}
          onCancel={() => setConfirmRepair(false)}
        />
      )}

      {/* 错误提示（卸载/升级等非安装失败的兜底提示） */}
      {error && (
        <div
          className="px-3 py-2 rounded-sm text-sm"
          style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
        >
          {error}
        </div>
      )}

      {/* 插件列表 */}
      <div>
        <span className="text-xs font-bold text-tertiary uppercase tracking-wide">
          {t("settings.extension.installedTitle", {
            count: packages.length,
          })}
        </span>

        {packages.length === 0 && installEntries.length === 0 && (
          <p className="text-sm text-tertiary py-4">
            {t("settings.extension.empty")}
          </p>
        )}

        <div className="flex flex-col gap-2 mt-2">
          {/* 占位卡：安装中 / 安装失败 —— 渲染在最顶部 */}
          {installEntries.map((entry) => (
            <ExtensionInstallCard
              key={`install-${entry.name}`}
              entry={entry}
              onRetry={retryInstall}
              onRemove={removeInstall}
            />
          ))}

          {/* 真实已安装卡片 */}
          {packages.map((pkg) => {
            const builtin = findBuiltin(pkg.name);
            return (
            <div
              key={pkg.name}
              className="flex items-start gap-3 p-3 rounded-sm border border-hairline"
              style={{ opacity: pkg.enabled ? 1 : 0.55 }}
              data-testid={`ext-card-${pkg.name}`}
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-primary">
                    {builtin ? t(builtin.nameKey) : pkg.name}
                  </span>
                  {!builtin && pkg.version && (
                    <span
                      className="text-xs px-1.5 py-0.5 rounded text-secondary"
                      style={{ background: "var(--surface-elevated)" }}
                    >
                      v{pkg.version}
                    </span>
                  )}
                  {pkg.latestVersion && pkg.enabled && (
                    <span
                      className="text-xs px-1.5 py-0.5 rounded font-medium"
                      style={{
                        background: "var(--warning-soft)",
                        color: "var(--warning)",
                      }}
                    >
                      {t("settings.extension.versionAvailable", {
                        version: pkg.latestVersion,
                      })}
                    </span>
                  )}
                  {pkg.source !== "npm" && !builtin && (
                    <span
                      className="text-xs px-1.5 py-0.5 rounded text-secondary"
                      style={{ background: "var(--surface-elevated)" }}
                    >
                      {pkg.source}
                    </span>
                  )}
                </div>
                {builtin ? (
                  <p className="text-xs text-secondary mt-1 line-clamp-1">
                    {t(builtin.descKey)}
                  </p>
                ) : (
                  pkg.description && (
                    <p className="text-xs text-secondary mt-1 line-clamp-1">
                      {pkg.description}
                    </p>
                  )
                )}

                {/* 升级中：流式显示包管理器进度行 */}
                {upgrading[pkg.name] !== undefined && (
                  <p
                    className="text-xs mt-1 line-clamp-1 font-mono"
                    style={{ color: "var(--warning)" }}
                    data-testid={`ext-upgrade-progress-${pkg.name}`}
                  >
                    {upgrading[pkg.name] || t("settings.extension.upgrading")}
                  </p>
                )}

                {/* 启用/禁用开关：onClick 绑在 <label> 上，文字点击也能切换 */}
                <label
                  className="flex items-center gap-2 mt-2 cursor-pointer"
                  style={{ width: "fit-content" }}
                  onClick={() => togglePackage(pkg.name, !pkg.enabled)}
                  data-testid={`ext-toggle-${pkg.name}`}
                >
                  <span
                    className="relative inline-block rounded-full transition-colors"
                    style={{
                      width: 38,
                      height: 22,
                      background: pkg.enabled
                        ? "var(--brand)"
                        : "var(--fill-muted)",
                    }}
                  >
                    <span
                      className="absolute top-0.5 rounded-full bg-white transition-all"
                      style={{
                        width: 18,
                        height: 18,
                        left: pkg.enabled ? undefined : 2,
                        right: pkg.enabled ? 2 : undefined,
                        boxShadow: "0 1px 2px rgba(0,0,0,.1)",
                      }}
                    />
                  </span>
                  <span
                    className="text-xs"
                    style={{
                      color: pkg.enabled
                        ? "var(--success)"
                        : "var(--text-tertiary)",
                    }}
                  >
                    {pkg.enabled
                      ? t("settings.extension.enabled")
                      : t("settings.extension.disabled")}
                  </span>
                </label>

                {/* 本次升级的更新内容（extension:upgrade:done 带回；页面刷新后消失） */}
                {changelogs[pkg.name] && (
                  <div
                    className="mt-2 rounded-sm p-2"
                    style={{
                      background: "var(--surface-elevated)",
                      border: "1px solid var(--hairline)",
                    }}
                    data-testid={`ext-changelog-${pkg.name}`}
                  >
                    <p
                      className="text-xs font-medium mb-1"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      {t("settings.extension.changelog")}
                    </p>
                    <pre
                      className="text-xs whitespace-pre-wrap max-h-40 overflow-y-auto m-0"
                      style={{ color: "var(--text-primary)", fontFamily: "inherit" }}
                    >
                      {changelogs[pkg.name]}
                    </pre>
                  </div>
                )}
              </div>

              {/* 操作按钮 */}
              <div className="flex gap-1.5 flex-shrink-0">
                {pkg.enabled && pkg.latestVersion && pkg.source === "npm" && (
                  <button
                    className="px-2 py-1 text-xs rounded-sm font-medium disabled:opacity-60"
                    style={{
                      background: "var(--warning-soft)",
                      color: "var(--warning)",
                      border: "1px solid #fcd34d",
                    }}
                    onClick={() => upgradePackage(pkg.name)}
                    disabled={upgrading[pkg.name] !== undefined}
                    data-testid={`ext-upgrade-${pkg.name}`}
                  >
                    {upgrading[pkg.name] === undefined
                      ? t("settings.extension.upgrade")
                      : t("settings.extension.upgradingBtn")}
                  </button>
                )}
                <button
                  className="px-2 py-1 text-xs rounded-sm font-medium"
                  style={{
                    background: "var(--surface-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--hairline)",
                  }}
                  onClick={() => setCommandModalPkg(pkg.name)}
                  data-testid={`ext-commands-${pkg.name}`}
                >
                  {t("settings.extension.commands")}
                </button>
                <button
                  className="px-2 py-1 text-xs rounded-sm font-medium disabled:opacity-60"
                  style={{
                    background: "#fff",
                    color: "var(--danger)",
                    border: "1px solid var(--danger)",
                  }}
                  onClick={() => setConfirmUninstall(pkg.name)}
                  disabled={uninstalling[pkg.name] === true}
                  data-testid={`ext-uninstall-${pkg.name}`}
                >
                  {uninstalling[pkg.name] ? (
                    <span className="inline-flex items-center gap-1">
                      <span
                        className="inline-block w-3 h-3 rounded-full"
                        style={{
                          border: "2px solid var(--danger-soft)",
                          borderTopColor: "var(--danger)",
                          animation: "spin 0.8s linear infinite",
                        }}
                      />
                      {t("settings.extension.uninstalling")}
                    </span>
                  ) : (
                    t("settings.extension.uninstall")
                  )}
                </button>
              </div>
            </div>
            );
          })}
        </div>
      </div>

      {/* 底部提示 + 修复依赖按钮（右对齐） */}
      <div
        className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-sm text-xs text-secondary"
        style={{
          background: "var(--surface-elevated)",
          border: "1px solid var(--hairline)",
        }}
      >
        <span className="min-w-0">
          {t("settings.extension.hintPrefix")}
          <strong>{t("settings.extension.hintHighlight")}</strong>
          {t("settings.extension.hintSuffix")}
        </span>
        <button
          className="px-3 py-1 text-xs rounded-sm border border-hairline text-tertiary hover:text-primary hover:border-accent disabled:opacity-50"
          onClick={() => setConfirmRepair(true)}
          disabled={repairing !== null}
          data-testid="ext-repair-btn"
        >
          {repairing === null
            ? t("settings.extension.repairBtn")
            : t("settings.extension.repairingBtn")}
        </button>
      </div>

      {/* 修复进度：按钮正下方，右对齐 */}
      {repairing !== null && (
        <p
          className="text-right text-xs mt-1 truncate font-mono text-tertiary"
          data-testid="ext-repair-progress"
        >
          {repairing || t("settings.extension.repairing")}
        </p>
      )}

      {/* 附加命令弹窗 */}
      {commandModalPkg && (
        <CommandListModal
          packageName={commandModalPkg}
          onClose={() => setCommandModalPkg(null)}
        />
      )}

      {/* 卸载确认弹窗 */}
      {confirmUninstall && (
        <ConfirmDialog
          title={t("settings.extension.confirmUninstallTitle")}
          message={t("settings.extension.confirmUninstallMessage", {
            name: confirmUninstall,
          })}
          confirmText={t("settings.extension.confirmUninstall")}
          danger
          onConfirm={() => {
            uninstallPackage(confirmUninstall);
            setConfirmUninstall(null);
          }}
          onCancel={() => setConfirmUninstall(null)}
        />
      )}
    </div>
  );
}
