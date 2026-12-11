import { useState } from "react";
import { useProvidersStore } from "../../store/providers";
import { useTranslation } from "../../i18n/useTranslation";
import { ProviderCard } from "./ProviderCard";
import { ProviderFormModal } from "./ProviderFormModal";
import { ProviderLoginModal } from "./ProviderLoginModal";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import type { ModelProvider } from "@wa-pi/shared";

/** provider 在 auth.json / 内核事件里使用的 slug（与 extension 注册一致） */
function slugOf(p: ModelProvider): string {
  return p.slug?.trim() || p.name.toLowerCase().trim().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || p.name;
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
        const slug = slugOf(p);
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
            void logout(slugOf(confirmLogout));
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
          onDone={() => setLoginSlug(null)}
        />
      )}
    </div>
  );
}
