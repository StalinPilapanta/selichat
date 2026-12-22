"use client";
/**
 * «Conectar con Facebook» para Messenger e Instagram: la tienda inicia sesión con la app de
 * Selichat (Facebook Login for Business), elige sus páginas en el popup y Selichat conecta cada
 * una con su Instagram. No se copian tokens ni el App Secret.
 */
import { useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { type FbSdk, loadSdk } from "@/components/whatsapp/EmbeddedSignup";
import { api, errorMessage } from "@/lib/api";

export type FacebookSettings = { appId: string; configId: string; graphVersion: string };

type Step = { ok: true } | { ok: false; error: string } | null;
export type FacebookConnectResult = {
  ready: boolean;
  channels: { id: string; kind: string; name: string; handle: string }[];
  skipped: { name: string; reason: string }[];
  setup: {
    pages: { id: string; name: string; step: Step }[];
    messengerWebhook: Step;
    instagramWebhook: Step;
  };
};

/** Configuración del botón: null si el API no la tiene (no se muestra); undefined mientras carga. */
export function useFacebookConnect(): FacebookSettings | null | undefined {
  const [settings, setSettings] = useState<FacebookSettings | null | undefined>(undefined);
  useEffect(() => {
    api<{ available: boolean } & FacebookSettings>("/api/meta-channels/facebook")
      .then((r) => setSettings(r.available && r.configId ? r : null))
      .catch(() => setSettings(null));
  }, []);
  return settings;
}

export function FacebookConnect({
  settings,
  onConnected,
}: {
  settings: FacebookSettings;
  onConnected: (r: FacebookConnectResult) => void;
}) {
  const [fb, setFb] = useState<FbSdk | null>(null);
  const [withIg, setWithIg] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    loadSdk(settings)
      .then((sdk) => {
        if (alive) setFb(sdk);
      })
      .catch(() => {
        if (alive)
          setError(
            "No se pudo cargar Facebook. Revisa que ningún bloqueador lo impida y recarga la página.",
          );
      });
    return () => {
      alive = false;
    };
  }, [settings]);

  function launch() {
    if (!fb) return;
    setError("");
    setBusy(true);
    setProgress("Elige tu página (y tu Instagram) en la ventana de Facebook…");
    fb.login(
      (response) => {
        // La configuración usa token de usuario: el popup lo entrega directo y el API comprueba
        // con Meta que es de la app de Selichat antes de usarlo.
        const accessToken = response.authResponse?.accessToken;
        if (!accessToken) {
          setBusy(false);
          setProgress("");
          setError("No se completó la conexión con Facebook. Vuelve a intentarlo.");
          return;
        }
        setProgress("Conectando tus páginas con Selichat…");
        api<FacebookConnectResult>("/api/meta-channels/facebook", {
          method: "POST",
          body: { accessToken, instagram: withIg },
        })
          .then((r) => {
            setProgress("");
            onConnected(r);
          })
          .catch((e) => {
            setProgress("");
            setError(errorMessage(e));
          })
          .finally(() => setBusy(false));
      },
      { config_id: settings.configId },
    );
  }

  return (
    <section className="card space-y-4">
      <div>
        <h2 className="font-medium">Conecta tu página con Facebook</h2>
        <p className="text-sm text-zinc-500">
          Inicia sesión con Facebook y marca la página de tu tienda y su Instagram. Selichat deja
          todo configurado: no necesitas crear una app de Meta ni copiar tokens.
        </p>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={withIg}
          disabled={busy}
          onChange={(e) => setWithIg(e.target.checked)}
        />
        Conectar también el Instagram vinculado a la página
      </label>
      <button
        type="button"
        onClick={launch}
        disabled={!fb || busy}
        className="inline-flex h-10 items-center rounded-md bg-[#1877f2] px-6 font-semibold text-white hover:bg-[#166fe5] disabled:opacity-60"
      >
        {busy ? "Conectando…" : "Conectar con Facebook"}
      </button>
      {progress && <p className="text-sm text-zinc-500">{progress}</p>}
      <p className="text-xs text-zinc-500">
        Tu Instagram debe ser cuenta profesional, estar vinculado a la página y tener activado
        «Permitir acceso a los mensajes» (Instagram → Configuración → Mensajes → Herramientas
        conectadas).
      </p>
      <ErrorText>{error}</ErrorText>
    </section>
  );
}
