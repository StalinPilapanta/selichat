/**
 * WhatsApp Embedded Signup («Conectar con Facebook»): lógica del navegador sin React,
 * para poder probarla. Docs: developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup
 */

export interface EmbeddedSignupSettings {
  appId: string;
  configId: string;
  /** Misma versión de Graph que usa el API. */
  graphVersion: string;
}

/**
 * El botón solo aparece si la web tiene NEXT_PUBLIC_META_APP_ID y NEXT_PUBLIC_META_ES_CONFIG_ID
 * y el API respondió que tiene la app de Meta configurada (con los mismos IDs).
 */
export function embeddedSignupSettings(
  web: { appId?: string; configId?: string },
  api: { available?: boolean; appId?: string; configId?: string; graphVersion?: string } | null,
): EmbeddedSignupSettings | null {
  const appId = web.appId?.trim();
  const configId = web.configId?.trim();
  if (!appId || !configId || !api?.available || !api.graphVersion) return null;
  if (api.appId !== appId || api.configId !== configId) return null;
  return { appId, configId, graphVersion: api.graphVersion };
}

/** Opciones de FB.login para el popup de Embedded Signup. */
export function embeddedSignupLoginOptions(configId: string) {
  return {
    config_id: configId,
    response_type: "code",
    override_default_response_type: true,
    extras: { setup: {}, featureType: "", sessionInfoVersion: "3" },
  };
}

export type EmbeddedSignupEvent =
  | { kind: "finish"; phoneNumberId: string; wabaId: string }
  | { kind: "cancel"; message: string }
  | { kind: "error"; message: string };

const FB_ORIGIN = /^https:\/\/([a-z0-9-]+\.)?facebook\.com$/;

/**
 * Lee el mensaje que el popup manda a la ventana (window «message»).
 * Devuelve null si no viene de Facebook o no es de Embedded Signup.
 */
export function parseEmbeddedSignupMessage(
  origin: string,
  raw: unknown,
): EmbeddedSignupEvent | null {
  if (!FB_ORIGIN.test(origin)) return null;
  let data: {
    type?: string;
    event?: string;
    data?: Record<string, unknown>;
  };
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : (raw as typeof data);
  } catch {
    return null;
  }
  if (data?.type !== "WA_EMBEDDED_SIGNUP") return null;
  const d = data.data ?? {};
  if (data.event === "FINISH" || data.event === "FINISH_ONLY_WABA") {
    const phoneNumberId = String(d.phone_number_id ?? "");
    const wabaId = String(d.waba_id ?? "");
    if (!phoneNumberId || !wabaId)
      return {
        kind: "error",
        message:
          "Facebook terminó sin un número de WhatsApp. Vuelve a conectar y agrega o elige un número.",
      };
    return { kind: "finish", phoneNumberId, wabaId };
  }
  if (data.event === "CANCEL") {
    const step = typeof d.current_step === "string" ? ` (paso ${d.current_step})` : "";
    return {
      kind: "cancel",
      message: `Cerraste la ventana de Facebook antes de terminar${step}. Pulsa «Conectar con Facebook» para intentarlo otra vez.`,
    };
  }
  if (data.event === "ERROR") {
    const msg = typeof d.error_message === "string" ? d.error_message : "error desconocido";
    return {
      kind: "error",
      message: `Facebook mostró un error al conectar: ${msg}`,
    };
  }
  return null;
}
