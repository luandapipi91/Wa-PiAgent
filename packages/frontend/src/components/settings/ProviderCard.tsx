import { useTranslation } from "../../i18n/useTranslation";
import type { ModelProvider, ProviderAuthStatus } from "@wa-pi/shared";

interface Props {
  provider: ModelProvider;
  onEdit: () => void;
  onTest: () => void;
  onDelete: () => void;
  /** 内核下发的鉴权状态（缺省视为未配置）；oauth 供应商据此显示登录/登出 */
  authStatus?: ProviderAuthStatus;
  onLogin?: () => void;
  onLogout?: () => void;
  testStatus?: { state: "idle" | "testing" | "ok" | "fail"; error?: string };
}

/** 剩余天数（向上取整，最小 0） */
function daysLeft(expiresAt: number | undefined): number | undefined {
  if (typeof expiresAt !== "number") return undefined;
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 86_400_000));
}

export function ProviderCard({
  provider,
  onEdit,
  onTest,
  onDelete,
  authStatus,
  onLogin,
  onLogout,
  testStatus,
}: Props) {
  const { t } = useTranslation();
  const isOauth = (provider.auth ?? "api-key") === "oauth";
  const configured = authStatus?.configured ?? false;
  // 卡片按「实际凭证类型」说话，而不是只看 providers.json 里的声明：
  // 外部 `pi auth set` 留下的 api_key 与 auth:"oauth" 同时存在时，
  // 界面上说「已登录」会让人以为走的是 OAuth。
  const credKind = authStatus?.kind ?? "none";
  const remaining = daysLeft(authStatus?.expiresAt);

  return (
    <div
      className="rounded-sm border border-hairline p-3 flex flex-col gap-2"
      data-testid={`provider-card-${provider.id}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-col">
          <span className="text-sm font-bold text-primary">{provider.name}</span>
          <span className="text-xs text-tertiary">{provider.api}</span>
        </div>
        <span
          className="text-xs px-1.5 py-0.5 rounded-sm border border-hairline text-secondary"
          data-testid={`provider-auth-badge-${provider.id}`}
        >
          {isOauth ? t("settings.provider.authOauth") : t("settings.provider.authApiKey")}
          {isOauth
            ? ` · ${configured ? t("settings.provider.authLoggedIn") : t("settings.provider.authNotLoggedIn")}`
            : ""}
          {isOauth && credKind === "api-key" && configured
            ? ` · ${t("settings.provider.authKeyShadowHint")}`
            : ""}
          {isOauth && credKind === "oauth" && configured && remaining !== undefined
            ? ` · ${t("settings.provider.authExpiresInDays", { days: remaining })}`
            : ""}
        </span>
      </div>
      <div className="flex flex-wrap gap-1">
        {provider.models.map(m => (
          <span
            key={m.id}
            className="px-1.5 py-0.5 rounded text-xs"
            style={{ background: "var(--surface-hover)", color: "var(--secondary)" }}
          >{m.id}</span>
        ))}
      </div>
      {testStatus?.state === "testing" && <span className="text-xs text-secondary">{t("settings.provider.testing")}</span>}
      {testStatus?.state === "ok" && <span className="text-xs" style={{ color: "var(--success)" }}>{t("settings.provider.ok")}</span>}
      {testStatus?.state === "fail" && <span className="text-xs" style={{ color: "var(--danger)" }}>✗ {testStatus.error}</span>}
      <div className="flex gap-2">
        {isOauth && !configured && onLogin && (
          <button
            onClick={onLogin}
            data-testid={`provider-login-${provider.id}`}
            className="px-2 py-1 rounded-sm text-xs border border-hairline"
            style={{ background: "var(--brand)", color: "var(--on-brand)", borderColor: "var(--brand)" }}
          >{t("settings.provider.login")}</button>
        )}
        {isOauth && configured && onLogout && (
          <button
            onClick={onLogout}
            data-testid={`provider-logout-${provider.id}`}
            className="px-2 py-1 rounded-sm text-xs text-secondary border border-hairline hover:text-primary"
          >{t("settings.provider.logout")}</button>
        )}
        <button onClick={onEdit} className="px-2 py-1 rounded-sm text-xs text-secondary border border-hairline hover:text-primary">{t("settings.provider.edit")}</button>
        <button onClick={onTest} className="px-2 py-1 rounded-sm text-xs text-secondary border border-hairline hover:text-primary">{t("settings.provider.testConnection")}</button>
        <button
          onClick={onDelete}
          className="px-2 py-1 rounded-sm text-xs text-secondary border border-hairline hover:text-danger"
          data-testid={`provider-delete-${provider.id}`}
        >{t("settings.provider.delete")}</button>
      </div>
    </div>
  );
}
