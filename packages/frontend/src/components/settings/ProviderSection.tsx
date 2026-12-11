import { useState } from "react";
import { useProvidersStore } from "../../store/providers";
import { useTranslation } from "../../i18n/useTranslation";
import { ProviderCard } from "./ProviderCard";
import { ProviderFormModal } from "./ProviderFormModal";
import { ProviderLoginModal } from "./ProviderLoginModal";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { resolveProviderSlug, type ModelProvider } from "@wa-pi/shared";

/**
 * provider.id → slug。必须用与 kernel 相同的整表推导（含冲突后缀与哈希兜底）：
 * 自造一套会把「同一预设加两次」的第二条算成同一个 slug，导致状态读错、
 * 登出删掉另一个供应商的凭证。
 */
function buildSlugMap(providers: ModelProvider[]): Map<string, string> {
  const used: string[] = [];
  const map = new Map<string, string>();
  for (const p of providers) {
    const slug = resolveProviderSlug(p, used);
    used.push(slug);
    map.set(p.id, slug);
  }
  return map;
}

export function ProviderSection() {
  const { providers, remove, test, authStatuses, loginStates, login, answer, cancel, logout } =
    useProvidersStore();
  const { t } = useTranslation();
  const [editing, setEditing] = useState<ModelProvider | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ModelProvider | null>(
    null,
  );
  const [confirmLogout, setConfirmLogout] = useState<ModelProvider | null>(null);
  const [loginSlug, setLoginSlug] = useState<string | null>(null);
  const [testStatuses, setTestStatuses] = useState<
    Record<
      string,
      { state: "idle" | "testing" | "ok" | "fail"; error?: string }
    >
  >({});
  const slugById = buildSlugMap(providers);

  const handleTest = async (p: ModelProvider) => {
    setTestStatuses((prev) => ({ ...prev, [p.id]: { state: "testing" } }));
    const result = await test({
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      api: p.api,
      models: p.models,
      slug: p.slug,
    });
    setTestStatuses((prev) => ({
      ...prev,
      [p.id]: result.ok
        ? { state: "ok" }
        : { state: "fail", error: result.error },
    }));
  };

  return (
    <div className="flex flex-col gap-2 p-4 overflow-auto">
      <button
        onClick={() => setAdding(true)}
        className="self-start px-3 py-1.5 rounded-sm text-sm border-0 cursor-pointer"
        style={{ background: "var(--brand)", color: "var(--on-brand)" }}
        data-testid="add-provider-btn"
      >
        {t("settings.provider.add")}
      </button>
      {providers.map((p) => {
        const slug = slugById.get(p.id) ?? p.name;
        return (
          <ProviderCard
            key={p.id}
            provider={p}
            authStatus={authStatuses[slug]}
            onEdit={() => setEditing(p)}
            onTest={() => {
              void handleTest(p);
            }}
            onDelete={() => setConfirmDelete(p)}
            onLogin={() => {
              setLoginSlug(slug);
              void login(slug);
            }}
            onLogout={() => setConfirmLogout(p)}
            testStatus={testStatuses[p.id]}
          />
        );
      })}
      {adding && <ProviderFormModal onClose={() => setAdding(false)} />}
      {editing && (
        <ProviderFormModal initial={editing} onClose={() => setEditing(null)} />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={t("settings.provider.deleteTitle")}
          message={t("settings.provider.deleteMessage", {
            name: confirmDelete.name,
          })}
          danger
          confirmText={t("settings.provider.delete")}
          onConfirm={() => {
            remove(confirmDelete.id);
            setConfirmDelete(null);
          }}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
      {confirmLogout && (
        <ConfirmDialog
          title={t("settings.provider.logout")}
          message={t("settings.provider.logoutConfirm", { name: confirmLogout.name })}
          danger
          confirmText={t("settings.provider.logout")}
          onConfirm={() => {
            const slug = confirmLogout ? slugById.get(confirmLogout.id) : undefined;
            if (slug) void logout(slug);
            setConfirmLogout(null);
          }}
          onCancel={() => setConfirmLogout(null)}
        />
      )}
      {loginSlug && (
        <ProviderLoginModal
          slug={loginSlug}
          state={loginStates[loginSlug] ?? { pending: true }}
          onAnswer={(promptId, value) => {
            const loginId = loginStates[loginSlug]?.loginId;
            if (loginId) void answer(loginSlug, loginId, promptId, value);
          }}
          onCancel={() => {
            const loginId = loginStates[loginSlug]?.loginId;
            if (loginId) void cancel(loginSlug, loginId);
            setLoginSlug(null);
          }}
          onDone={() => {
            // ✕ / ESC / 成功自动关 都走这里：先取消内核会话再关窗，
            // 否则固定端口的 provider 会一直占着 1455/1456。
            const loginId = loginStates[loginSlug]?.loginId;
            const stillRunning = loginStates[loginSlug]?.pending;
            if (loginId && stillRunning) void cancel(loginSlug, loginId);
            setLoginSlug(null);
          }}
          onSwitchToBrowser={() => {
            // 设备码走不通：结束当前会话，带 prefer=browser 重新发起
            const slug = loginSlug;
            const loginId = loginStates[slug]?.loginId;
            if (loginId) void cancel(slug, loginId);
            setLoginSlug(null);
            void login(slug, "browser").then(() => setLoginSlug(slug));
          }}
        />
      )}
    </div>
  );
}
