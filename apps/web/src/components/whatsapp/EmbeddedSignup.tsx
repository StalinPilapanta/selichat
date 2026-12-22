"use client";
import {
  type EmbeddedSignupSettings,
  embeddedSignupLoginOptions,
  embeddedSignupSettings,
  parseEmbeddedSignupMessage,
} from "@chatea/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type StepResult = { ok: true; note?: string } | { ok: false; error: string };
export type EmbeddedSignupResult = {
  id: string;
  displayPhone: string;
  verifiedName: string;
  setup: {
    subscribed: StepResult;
    appWebhook: StepResult;
    webhook: StepResult;
    ready: boolean;
  };
  register: StepResult;
};

export type FbLoginResponse = {
  authResponse?: { code?: string; accessToken?: string } | null;
  status?: string;
};
export type FbSdk = {
  init: (o: Record<string, unknown>) => void;
  login: (cb: (r: FbLoginResponse) => void, o: Record<string, unknown>) => void;
};
declare global {
  interface Window {
    FB?: FbSdk;
    fbAsyncInit?: () => void;
  }
}

const SDK_ID = "facebook-jssdk";
const SDK_SRC = "https://connect.facebook.net/en_US/sdk.js";

/**
 * Configuración del botón: null si falta algo (en la web o en el API) y el botón no se muestra;
 * undefined mientras se consulta.
 */
export function useEmbeddedSignup(): EmbeddedSignupSettings | null | undefined {
  const [settings, setSettings] = useState<EmbeddedSignupSettings | null | undefined>(undefined);
  useEffect(() => {
    // Se leen literal para que Next las incruste en el build.
    const web = {
      appId: process.env.NEXT_PUBLIC_META_APP_ID,
      configId: process.env.NEXT_PUBLIC_META_ES_CONFIG_ID,
    };
    if (!web.appId || !web.configId) {
      setSettings(null);
      return;
    }
    api<{ available: boolean; appId: string; configId: string; graphVersion: string }>(
      "/api/channels/embedded-signup",
    )
      .then((r) => setSettings(embeddedSignupSettings(web, r)))
      .catch(() => setSettings(null));
  }, []);
  return settings;
}

/** Carga el SDK de Facebook una sola vez y lo inicializa con la app de Selichat. */
export function loadSdk(s: Pick<EmbeddedSignupSettings, "appId" | "graphVersion">): Promise<FbSdk> {
  return new Promise((resolve, reject) => {
    const init = () => {
      if (!window.FB) return reject(new Error("sdk"));
      window.FB.init({
        appId: s.appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: s.graphVersion,
      });
      resolve(window.FB);
    };
    if (window.FB) return init();
    window.fbAsyncInit = init;
    if (document.getElementById(SDK_ID)) return;
    const js = document.createElement("script");
    js.id = SDK_ID;
    js.src = SDK_SRC;
    js.async = true;
    js.defer = true;
    js.crossOrigin = "anonymous";
    js.onerror = () => reject(new Error("sdk"));
    document.body.appendChild(js);
  });
}

/** Botón principal «Conectar con Facebook» (WhatsApp Embedded Signup). */
export function EmbeddedSignupConnect({
  settings,
  onConnected,
}: {
  settings: EmbeddedSignupSettings;
  onConnected: (r: EmbeddedSignupResult) => void;
}) {
  const [fb, setFb] = useState<FbSdk | null>(null);
  const [name, setName] = useState("WhatsApp principal");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** El popup manda los IDs (message) y el código (callback) por separado y sin orden fijo. */
  const ids = useRef<{ phoneNumberId: string; wabaId: string } | null>(null);
  const code = useRef<string | null>(null);
  const sent = useRef(false);
  const nameRef = useRef(name);
  nameRef.current = name;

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

  const stop = useCallback((message: string) => {
    setBusy(false);
    setProgress("");
    setError(message);
  }, []);

  const finish = useCallback(async () => {
    if (sent.current || !ids.current || !code.current) return;
    sent.current = true;
    setProgress("Conectando tu número con Selichat: registro, suscripción y webhook…");
    try {
      const r = await api<EmbeddedSignupResult>("/api/channels/embedded-signup", {
        method: "POST",
        body: { code: code.current, ...ids.current, name: nameRef.current.trim() || undefined },
      });
      setBusy(false);
      setProgress("");
      onConnected(r);
    } catch (e) {
      stop(errorMessage(e));
    } finally {
      code.current = null;
    }
  }, [onConnected, stop]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const ev = parseEmbeddedSignupMessage(event.origin, event.data);
      if (!ev) return;
      if (ev.kind === "finish") {
        ids.current = { phoneNumberId: ev.phoneNumberId, wabaId: ev.wabaId };
        void finish();
      } else stop(ev.message);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [finish, stop]);

  function launch() {
    if (!fb) return;
    ids.current = null;
    code.current = null;
    sent.current = false;
    setError("");
    setBusy(true);
    setProgress("Sigue los pasos en la ventana de Facebook…");
    fb.login((response) => {
      const c = response.authResponse?.code;
      if (!c) {
        // Si el popup ya avisó CANCEL/ERROR, ese mensaje es más claro: no se pisa.
        setError((prev) => prev || "No se completó la conexión con Facebook. Vuelve a intentarlo.");
        setBusy(false);
        setProgress("");
        return;
      }
      code.current = c;
      void finish();
      // El mensaje con los IDs suele llegar antes; si no llega, se avisa en vez de esperar siempre.
      setTimeout(() => {
        if (!sent.current && !ids.current)
          stop(
            "Facebook no devolvió el número de WhatsApp. Vuelve a conectar y asegúrate de elegir o agregar un número.",
          );
      }, 8000);
    }, embeddedSignupLoginOptions(settings.configId));
  }

  return (
    <div className="card space-y-4">
      <div>
        <div className="font-medium">Conecta tu número con Facebook</div>
        <p className="text-sm text-zinc-500">
          Inicia sesión con Facebook, elige o crea tu cuenta de WhatsApp Business y verifica tu
          número. Selichat deja el resto configurado: no necesitas copiar tokens ni claves.
        </p>
      </div>
      <label className="block max-w-sm space-y-1 text-sm">
        <span>Nombre del canal en Selichat</span>
        <input
          className="input"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          disabled={busy}
        />
      </label>
      <button
        type="button"
        onClick={launch}
        disabled={!fb || busy}
        className="inline-flex h-10 items-center rounded-md bg-[#1877f2] px-6 font-semibold text-white hover:bg-[#166fe5] disabled:opacity-60"
      >
        {busy ? "Conectando…" : fb ? "Conectar con Facebook" : "Cargando Facebook…"}
      </button>
      {progress && <p className="text-sm text-zinc-600 dark:text-zinc-400">{progress}</p>}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
