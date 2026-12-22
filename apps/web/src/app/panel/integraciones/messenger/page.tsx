"use client";
/**
 * Integraciones → Messenger e Instagram: conecta la página de Facebook de la tienda (y el
 * Instagram vinculado) para que sus mensajes lleguen a Conversaciones y la IA responda ahí.
 * Lo normal es «Conectar con Facebook» (app de Selichat); la conexión con una app propia queda
 * como opción avanzada.
 */
import { CheckCircle2, MessagesSquare, Search, Trash2, XCircle } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  FacebookConnect,
  type FacebookConnectResult,
  useFacebookConnect,
} from "@/components/messenger/FacebookConnect";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type MetaChannel = {
  id: string;
  kind: "messenger" | "instagram";
  name: string;
  accountId: string;
  pageId: string;
  handle: string;
  status: string;
  lastError: string | null;
  webhookVerifiedAt: string | null;
  lastEventAt: string | null;
  viaSelichat: boolean;
  webhookUrl: string;
  verifyToken: string;
};
type Page = {
  id: string;
  name: string;
  connected: boolean;
  canMessage: boolean;
  instagram: { id: string; username: string; name: string; connected: boolean } | null;
};
type Step = { ok: true } | { ok: false; error: string } | null;
type Setup = { page: Step; messengerWebhook: Step; instagramWebhook: Step };

const when = (d: string) =>
  new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "short" }).format(new Date(d));

export default function MessengerPage() {
  const [list, setList] = useState<MetaChannel[] | null>(null);
  const [token, setToken] = useState("");
  const [secret, setSecret] = useState("");
  const [pages, setPages] = useState<Page[] | null>(null);
  const [pick, setPick] = useState("");
  const [withIg, setWithIg] = useState(true);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const facebook = useFacebookConnect();
  const [fbResult, setFbResult] = useState<FacebookConnectResult | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api<MetaChannel[]>("/api/meta-channels"));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError("");
    setNote("");
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  const discover = (e: React.FormEvent) => {
    e.preventDefault();
    run("buscar", async () => {
      const r = await api<{ pages: Page[] }>("/api/meta-channels/discover", {
        method: "POST",
        body: { accessToken: token.trim(), appSecret: secret.trim() },
      });
      setPages(r.pages);
      const free = r.pages.filter((p) => !p.connected);
      setPick(free.length === 1 ? (free[0]?.id ?? "") : "");
      if (!r.pages.length)
        setNote(
          "Ese token no administra ninguna página. Al generarlo, marca la página de tu tienda.",
        );
    });
  };

  const connect = () =>
    run("conectar", async () => {
      const r = await api<{ ready: boolean; setup: Setup }>("/api/meta-channels", {
        method: "POST",
        body: {
          accessToken: token.trim(),
          appSecret: secret.trim(),
          pageId: pick,
          instagram: withIg,
        },
      });
      setSetup(r.setup);
      setPages(null);
      setToken("");
      setSecret("");
      await load();
      setNote(
        r.ready
          ? "¡Listo! Los mensajes de tu página llegarán a Conversaciones. Escríbele a tu página para probar."
          : "Se conectó, pero Meta no aceptó algún paso: revisa el detalle abajo.",
      );
    });

  const remove = (c: MetaChannel) => {
    const what =
      c.kind === "instagram" ? `el Instagram ${c.handle || c.name}` : `la página ${c.name}`;
    if (!confirm(`¿Desconectar ${what}? Sus conversaciones se borran de Selichat.`)) return;
    run(`quitar-${c.id}`, async () => {
      await api(`/api/meta-channels/${c.id}`, { method: "DELETE" });
      await load();
    });
  };

  if (!list) return <ErrorText>{error}</ErrorText>;
  const selected = pages?.find((p) => p.id === pick);

  return (
    <>
      <div className="mb-2 text-sm">
        <Link href="/panel/integraciones" className="text-zinc-500 hover:underline">
          ← Integraciones
        </Link>
      </div>
      <PageHeader
        icon={MessagesSquare}
        title="Messenger e Instagram"
        description="Los mensajes de tu página de Facebook y de tu Instagram llegan a Conversaciones, junto a WhatsApp. La IA y tus asesores responden desde ahí."
      />

      <div className="space-y-6">
        {list.length > 0 && (
          <section className="card space-y-3">
            <h2 className="font-medium">Conectados</h2>
            <ul className="space-y-2">
              {list.map((c) => (
                <li
                  key={c.id}
                  className="space-y-1 rounded-lg border border-zinc-200 p-3 text-sm dark:border-zinc-800"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">
                      {c.kind === "instagram" ? "Instagram" : "Messenger"} · {c.name}
                      {c.kind === "instagram" && c.handle ? (
                        <span className="text-zinc-500"> ({c.handle})</span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-2">
                      {c.status === "activo" ? (
                        <span className="flex items-center gap-1 text-xs text-brand-700 dark:text-brand-300">
                          <CheckCircle2 className="size-4" /> Activo
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 text-xs text-red-600 dark:text-red-400">
                          <XCircle className="size-4" />{" "}
                          {c.status === "error" ? "Error" : "Pendiente"}
                        </span>
                      )}
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        aria-label={`Desconectar ${c.name}`}
                        disabled={!!busy}
                        onClick={() => remove(c)}
                      >
                        <Trash2 className="size-4" />
                      </button>
                    </span>
                  </div>
                  <p className="text-xs text-zinc-500">
                    {c.lastEventAt
                      ? `Último mensaje recibido: ${when(c.lastEventAt)}`
                      : "Aún no llega ningún mensaje: escríbele a tu página para probar."}
                  </p>
                  {c.lastError && (
                    <p className="text-xs text-red-600 dark:text-red-400">{c.lastError}</p>
                  )}
                  {c.viaSelichat ? (
                    <p className="text-xs text-zinc-500">Conectado con la app de Selichat.</p>
                  ) : (
                    <details className="text-xs text-zinc-500">
                      <summary className="cursor-pointer">
                        Webhook (si lo configuras a mano)
                      </summary>
                      <p className="mt-1 break-all">
                        URL: <code>{c.webhookUrl}</code>
                      </p>
                      <p className="break-all">
                        Token de verificación: <code>{c.verifyToken}</code>
                      </p>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {facebook && (
          <FacebookConnect
            settings={facebook}
            onConnected={(r) => {
              setFbResult(r);
              setError("");
              setNote(
                r.ready
                  ? "¡Listo! Los mensajes de tu página llegarán a Conversaciones. Escríbele a tu página para probar."
                  : "Se conectó, pero Meta no aceptó algún paso: revisa el detalle abajo.",
              );
              load();
            }}
          />
        )}

        {fbResult && (
          <section className="card space-y-1 text-sm">
            <h2 className="font-medium">Resultado de la conexión</h2>
            {fbResult.setup.pages.map((p) => (
              <SetupLine key={p.id} label={`App instalada en «${p.name}»`} s={p.step} />
            ))}
            <SetupLine label="Webhook de Messenger" s={fbResult.setup.messengerWebhook} />
            <SetupLine label="Webhook de Instagram" s={fbResult.setup.instagramWebhook} />
            {fbResult.skipped.map((x) => (
              <p key={x.name} className="text-amber-700 dark:text-amber-400">
                – {x.name}: {x.reason}
              </p>
            ))}
          </section>
        )}

        <Advanced collapsed={Boolean(facebook)}>
          <section className="card space-y-2 text-sm text-zinc-600 dark:text-zinc-300">
            <h2 className="font-medium text-zinc-900 dark:text-zinc-100">Cómo conectarlo</h2>
            <ol className="list-decimal space-y-1 pl-5">
              <li>
                Usa la misma app de Meta de tu WhatsApp. En{" "}
                <b>developers.facebook.com → tu app → Casos de uso</b>, agrega «Interactuar con los
                clientes en Messenger» y, para Instagram, «Gestionar mensajes de Instagram».
              </li>
              <li>
                Tu Instagram debe ser cuenta profesional y estar vinculado a la página. En la app de
                Instagram: Configuración → Mensajes → Herramientas conectadas → activa «Permitir
                acceso a los mensajes».
              </li>
              <li>
                Genera un token (mejor de un usuario del sistema del Business Manager) con los
                permisos <code className="text-xs">pages_messaging</code>,{" "}
                <code className="text-xs">pages_manage_metadata</code>,{" "}
                <code className="text-xs">pages_show_list</code>,{" "}
                <code className="text-xs">instagram_basic</code> e{" "}
                <code className="text-xs">instagram_manage_messages</code>, eligiendo tu página.
              </li>
              <li>Pega el token y el App Secret, busca tus páginas y conecta la de tu tienda.</li>
            </ol>
            <p className="text-xs text-zinc-500">
              Mientras tu app de Meta no pase la revisión, solo llegan mensajes de personas con un
              rol en la app (tú y tus testers). Igual que en WhatsApp, Meta solo deja responder
              hasta 24 horas después del último mensaje del cliente. Meta no da el teléfono del
              cliente: la IA se lo pide para el pedido.
            </p>
          </section>

          <form onSubmit={discover} className="card space-y-4">
            <label className="block">
              <span className="label">Token de acceso</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                placeholder="EAAG…"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
            <label className="block">
              <span className="label">App Secret</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                placeholder="32 caracteres (Configuración de la app → Básica)"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            </label>
            <button
              type="submit"
              className="btn-secondary"
              disabled={!!busy || token.trim().length < 20 || secret.trim().length < 32}
            >
              <Search className="size-4" />
              {busy === "buscar" ? "Buscando…" : "Buscar mis páginas"}
            </button>

            {pages && pages.length > 0 && (
              <div className="space-y-3">
                <ul className="space-y-1">
                  {pages.map((p) => (
                    <li key={p.id}>
                      <label
                        className={`flex items-start gap-2 rounded-lg border border-zinc-200 p-2 text-sm dark:border-zinc-800 ${
                          p.connected ? "opacity-60" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="page"
                          className="mt-1"
                          disabled={p.connected}
                          checked={pick === p.id}
                          onChange={() => setPick(p.id)}
                        />
                        <span>
                          <span className="font-medium">{p.name}</span>
                          <span className="block text-xs text-zinc-500">
                            {p.connected
                              ? "Ya está conectada"
                              : p.instagram
                                ? `Instagram vinculado: @${p.instagram.username}${p.instagram.connected ? " (ya conectado)" : ""}`
                                : "Sin Instagram vinculado"}
                            {!p.canMessage &&
                              " · tu usuario no puede moderar mensajes en esta página"}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                {selected?.instagram && !selected.instagram.connected && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={withIg}
                      onChange={(e) => setWithIg(e.target.checked)}
                    />
                    Conectar también el Instagram @{selected.instagram.username}
                  </label>
                )}
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!!busy || !pick}
                  onClick={connect}
                >
                  {busy === "conectar" ? "Conectando…" : "Conectar"}
                </button>
              </div>
            )}
          </form>
        </Advanced>

        {setup && (
          <section className="card space-y-1 text-sm">
            <h2 className="font-medium">Resultado de la conexión</h2>
            <SetupLine label="App instalada en la página" s={setup.page} />
            <SetupLine label="Webhook de Messenger" s={setup.messengerWebhook} />
            <SetupLine label="Webhook de Instagram" s={setup.instagramWebhook} />
          </section>
        )}

        {note && <p className="text-sm text-brand-700 dark:text-brand-300">{note}</p>}
        <ErrorText>{error}</ErrorText>
      </div>
    </>
  );
}

/** Conexión con una app propia: plegada cuando está «Conectar con Facebook». */
function Advanced({ collapsed, children }: { collapsed: boolean; children: React.ReactNode }) {
  if (!collapsed) return <>{children}</>;
  return (
    <details className="space-y-4">
      <summary className="cursor-pointer text-sm text-zinc-500">
        Conexión avanzada (con tu propia app de Meta)
      </summary>
      <div className="mt-4 space-y-6">{children}</div>
    </details>
  );
}

function SetupLine({ label, s }: { label: string; s: Step }) {
  if (!s) return null;
  return (
    <p className={s.ok ? "text-brand-700 dark:text-brand-300" : "text-red-600 dark:text-red-400"}>
      {s.ok ? "✓" : "✗"} {label}
      {!s.ok && <span className="block text-xs">{s.error}</span>}
    </p>
  );
}
