"use client";
/**
 * Integraciones → Llamadas y voz IA: conecta la cuenta de ElevenLabs de la tienda.
 * - Llamadas: un agente de voz llama a los clientes con pedidos en agencia («Llamar con IA» en
 *   Pedidos → En agencia); el resultado vuelve por un webhook firmado al historial del pedido.
 * - Notas de voz: la voz elegida lee lo que escribe el asesor («Enviar como audio» en la bandeja).
 * Cada parte es opcional: basta la API key con un agente o con una voz.
 */
import { Bot, CheckCircle2, Copy, Mic, Phone, RefreshCw, XCircle } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AddonPitch } from "@/components/AddonOffer";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type Info = {
  connected: boolean;
  ready: boolean;
  apiKeyHint: string | null;
  agentId: string;
  phoneNumberId: string;
  hasWebhookSecret: boolean;
  webhookUrl: string;
  agentName?: string;
  voiceReady: boolean;
  voiceId: string;
  voiceName: string;
  channel: Channel;
  waPhoneNumberId: string;
  waTemplate: string;
  waTemplateLang: string;
  auto: AutoCalls;
  initWebhookUrl: string;
  initWebhookKey: string;
};

type AutoCalls = {
  enabled: boolean;
  start: string;
  end: string;
  firstDelayH: number;
  nextAt: string;
  max: number;
  preNotice: boolean;
  preNoticeText: string;
};

type Stats = {
  days: number;
  calls: number;
  called: number;
  answered: number;
  pickedUp: number;
  returned: number;
  waiting: number;
  alerts: number;
};

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "—");

type Channel = "telefono" | "whatsapp";

type Voice = { id: string; name: string; category: string; accent: string };

const CATEGORY: Record<string, string> = {
  cloned: "clonada",
  professional: "clonada",
  generated: "diseñada",
  premade: "de ElevenLabs",
};

function Step({
  n,
  done,
  title,
  children,
}: {
  n: number;
  done: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="card space-y-2">
      <div className="flex items-center gap-2 font-medium">
        {done ? (
          <CheckCircle2 className="size-5 text-emerald-600" />
        ) : (
          <span className="grid size-5 place-items-center rounded-full bg-zinc-200 text-xs dark:bg-zinc-800">
            {n}
          </span>
        )}
        {title}
      </div>
      <div className="space-y-2 text-sm text-zinc-600 dark:text-zinc-400">{children}</div>
    </div>
  );
}

export default function CallsIntegrationPage() {
  const [info, setInfo] = useState<Info | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [agentId, setAgentId] = useState("");
  const [phoneNumberId, setPhoneNumberId] = useState("");
  const [channel, setChannel] = useState<Channel>("telefono");
  const [waPhoneNumberId, setWaPhoneNumberId] = useState("");
  const [waTemplate, setWaTemplate] = useState("");
  const [waTemplateLang, setWaTemplateLang] = useState("es");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [copied, setCopied] = useState(false);
  const [testPhone, setTestPhone] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [testMsg, setTestMsg] = useState("");
  const [testError, setTestError] = useState("");
  const [testContext, setTestContext] = useState("");
  const [auto, setAuto] = useState<AutoCalls | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [copiedInit, setCopiedInit] = useState("");
  const setA = (p: Partial<AutoCalls>) => setAuto((a) => (a ? { ...a, ...p } : a));

  const load = useCallback(async () => {
    try {
      const i = await api<Info>("/api/integrations/llamadas");
      setInfo(i);
      setAgentId(i.agentId);
      setPhoneNumberId(i.phoneNumberId);
      setChannel(i.channel ?? "telefono");
      setWaPhoneNumberId(i.waPhoneNumberId ?? "");
      setWaTemplate(i.waTemplate ?? "");
      setWaTemplateLang(i.waTemplateLang || "es");
      setVoiceId(i.voiceId);
      setAuto(i.auto);
      if (i.ready) api<Stats>("/api/calls/stats?days=30").then(setStats, () => null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function loadVoices() {
    setLoadingVoices(true);
    setError("");
    try {
      const r = await api<{ voices: Voice[] }>("/api/integrations/llamadas/voices", {
        method: "POST",
        body: { apiKey: apiKey || undefined },
      });
      setVoices(r.voices);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingVoices(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setSaved("");
    try {
      const i = await api<Info>("/api/integrations/llamadas", {
        method: "PUT",
        body: {
          apiKey: apiKey || undefined,
          agentId,
          phoneNumberId,
          webhookSecret: webhookSecret || undefined,
          voiceId,
          channel,
          waPhoneNumberId,
          waTemplate,
          waTemplateLang: waTemplateLang || "es",
          auto: auto ?? undefined,
        },
      });
      setInfo(i);
      setAuto(i.auto);
      setApiKey("");
      setWebhookSecret("");
      const parts = [
        i.agentName && `agente «${i.agentName}»`,
        i.voiceName && `voz «${i.voiceName}»`,
      ].filter(Boolean);
      setSaved(`Guardado ✓${parts.length ? ` · ${parts.join(" · ")}` : ""}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (
      !confirm(
        "¿Desconectar ElevenLabs? Se dejan de hacer llamadas y de enviar notas de voz generadas; se borran la API key y la clave del webhook.",
      )
    )
      return;
    try {
      await api("/api/integrations/llamadas", { method: "DELETE" });
      setApiKey("");
      setWebhookSecret("");
      setVoices(null);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function testCall(e: React.FormEvent) {
    e.preventDefault();
    setTestBusy(true);
    setTestError("");
    setTestMsg("");
    try {
      const r = await api<{ to: string; channel: Channel; nombre: string }>(
        "/api/integrations/llamadas/test",
        { method: "POST", body: { phone: testPhone, contexto: testContext } },
      );
      setTestMsg(
        r.channel === "whatsapp"
          ? `Llamando por WhatsApp a ${r.nombre} (${r.to}). Si es la primera vez, te llega antes el mensaje para permitir la llamada: acéptalo y entra la llamada.`
          : `Llamando a ${r.nombre} (${r.to})…`,
      );
    } catch (err) {
      setTestError(errorMessage(err));
    } finally {
      setTestBusy(false);
    }
  }

  const copyInit = async (what: "url" | "key") => {
    if (!info) return;
    await navigator.clipboard
      .writeText(what === "url" ? info.initWebhookUrl : info.initWebhookKey)
      .catch(() => null);
    setCopiedInit(what);
    setTimeout(() => setCopiedInit(""), 1500);
  };

  const copy = async () => {
    if (!info) return;
    await navigator.clipboard.writeText(info.webhookUrl).catch(() => null);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
      <PageHeader
        icon={Phone}
        title="Llamadas y voz con IA"
        description="Con tu cuenta de ElevenLabs: un agente llama a los clientes con pedidos en la agencia, y en la bandeja puedes enviar lo que escribes como nota de voz con la voz de tu tienda. Usa solo lo que necesites."
      />
      <AddonPitch addon="llamadas" />
      <ErrorText>{error}</ErrorText>
      {info && (
        <div className="mb-4 flex items-center gap-2 text-sm">
          {info.ready ? (
            <>
              <CheckCircle2 className="size-4 text-emerald-600" /> Listo para llamar desde{" "}
              <Link href="/panel/pedidos?vista=agencia" className="underline">
                Pedidos → En agencia
              </Link>
              .
            </>
          ) : (
            <>
              <XCircle className="size-4 text-amber-600" />
              {info.connected
                ? info.channel === "whatsapp"
                  ? "Falta el número de WhatsApp o la plantilla de permiso (paso 2)."
                  : "Falta el número para llamar (paso 2)."
                : "Las llamadas aún no están conectadas."}
            </>
          )}
        </div>
      )}
      {info && (
        <div className="mb-4 flex items-center gap-2 text-sm">
          {info.voiceReady ? (
            <>
              <CheckCircle2 className="size-4 text-emerald-600" /> Notas de voz con la voz «
              {info.voiceName}» desde la bandeja.
            </>
          ) : (
            <>
              <XCircle className="size-4 text-amber-600" /> Las notas de voz aún no tienen voz (paso
              4).
            </>
          )}
        </div>
      )}

      <form onSubmit={save} className="max-w-2xl space-y-3">
        <Step
          n={1}
          done={Boolean(info?.connected)}
          title="Tu cuenta y el agente de ElevenLabs (llamadas)"
        >
          <p>
            En ElevenLabs, crea una API key (Developers → API keys) con permiso para Agents, Voices
            y Text to Speech. Para las llamadas, copia el ID del agente (empieza con{" "}
            <code>agent_</code>); si solo quieres notas de voz, déjalo vacío y ve al paso 4.
          </p>
          <input
            className="input"
            type="password"
            autoComplete="off"
            placeholder={info?.apiKeyHint ? `Guardada: ${info.apiKeyHint}` : "API key (sk_…)"}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <input
            className="input"
            placeholder="ID del agente (agent_…) · opcional"
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
          />
        </Step>

        <Step
          n={2}
          done={Boolean(
            info?.channel === "whatsapp"
              ? info.waPhoneNumberId && info.waTemplate
              : info?.phoneNumberId,
          )}
          title="Por dónde llama el agente"
        >
          <div className="flex gap-2">
            {(
              [
                ["whatsapp", "WhatsApp Business"],
                ["telefono", "Línea telefónica (Twilio)"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={channel === v}
                className={channel === v ? "btn btn-sm" : "btn-secondary btn-sm opacity-70"}
                onClick={() => setChannel(v)}
              >
                {channel === v && <CheckCircle2 className="size-3.5" />}
                {label}
              </button>
            ))}
          </div>
          {channel === "whatsapp" ? (
            <>
              <p>
                El cliente ve el nombre de tu tienda y cuesta menos que un minuto de teléfono. Si
                aún no te dio permiso, primero le llega la plantilla para aceptar las llamadas y el
                agente llama en cuanto acepta.
              </p>
              <ol className="list-decimal space-y-1 pl-5">
                <li>
                  En ElevenLabs → Channels → WhatsApp → «Import account», conecta el número,
                  asígnale este agente y <b>apaga «Enable messaging»</b> para que los mensajes sigan
                  llegando a Selichat.
                </li>
                <li>
                  En WhatsApp Manager crea una plantilla con el botón «Permiso de llamada» y espera
                  a que Meta la apruebe.
                </li>
                <li>
                  Pega aquí el ID del número (el que muestra ElevenLabs) y el nombre de la
                  plantilla.
                </li>
              </ol>
              <input
                className="input"
                placeholder="ID del número de WhatsApp (solo números)"
                value={waPhoneNumberId}
                onChange={(e) => setWaPhoneNumberId(e.target.value)}
              />
              <div className="flex gap-2">
                <input
                  className="input flex-1"
                  placeholder="Nombre de la plantilla (ej. permiso_llamada)"
                  value={waTemplate}
                  onChange={(e) => setWaTemplate(e.target.value.trim().toLowerCase())}
                />
                <input
                  className="input w-24"
                  aria-label="Idioma de la plantilla"
                  placeholder="es"
                  value={waTemplateLang}
                  onChange={(e) => setWaTemplateLang(e.target.value.trim())}
                />
              </div>
            </>
          ) : (
            <>
              <p>
                Importa tu número de Twilio en ElevenLabs (Agents → Phone numbers), asígnalo al
                agente y pega aquí su ID (empieza con <code>phnum_</code>). Un número local de
                Ecuador suele tener más respuesta que uno extranjero.
              </p>
              <input
                className="input"
                placeholder="ID del número (phnum_…)"
                value={phoneNumberId}
                onChange={(e) => setPhoneNumberId(e.target.value)}
              />
            </>
          )}
        </Step>

        <Step
          n={3}
          done={Boolean(info?.hasWebhookSecret)}
          title="Resultado de cada llamada (webhook)"
        >
          <p>
            En ElevenLabs → Agents → Settings, agrega un webhook «post-call» con autenticación HMAC
            y esta dirección; luego pega aquí la clave (secret) que te muestra.
          </p>
          {info && (
            <div className="flex items-center gap-2">
              <code className="flex-1 truncate rounded-lg bg-zinc-100 px-2 py-1.5 text-xs dark:bg-zinc-900">
                {info.webhookUrl}
              </code>
              <button type="button" className="btn-ghost" onClick={copy}>
                <Copy className="size-4" /> {copied ? "Copiado" : "Copiar"}
              </button>
            </div>
          )}
          <input
            className="input"
            type="password"
            autoComplete="off"
            placeholder={
              info?.hasWebhookSecret
                ? "Clave guardada (escribe otra para cambiarla)"
                : "Clave del webhook (wsec_…)"
            }
            value={webhookSecret}
            onChange={(e) => setWebhookSecret(e.target.value)}
          />
        </Step>

        <Step n={4} done={Boolean(info?.voiceReady)} title="Voz para las notas de voz">
          <p>
            Elige la voz con la que se leen los mensajes que envías con «Enviar como audio» en la
            bandeja. Puede ser tu voz clonada. Cada audio gasta créditos de tu cuenta de ElevenLabs
            (unos 1–2 por letra).
          </p>
          <div className="flex items-center gap-2">
            <select
              className="input flex-1"
              aria-label="Voz para las notas de voz"
              value={voiceId}
              onChange={(e) => setVoiceId(e.target.value)}
              onFocus={() => {
                if (!voices && !loadingVoices && (apiKey || info?.apiKeyHint)) loadVoices();
              }}
            >
              <option value="">Sin notas de voz</option>
              {/* La guardada se ve aunque aún no se carguen las voces. */}
              {voiceId && !voices?.some((v) => v.id === voiceId) && (
                <option value={voiceId}>{info?.voiceName || voiceId}</option>
              )}
              {voices?.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                  {CATEGORY[v.category] ? ` · ${CATEGORY[v.category]}` : ""}
                  {v.accent ? ` · ${v.accent}` : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn-ghost"
              disabled={loadingVoices || (!apiKey && !info?.apiKeyHint)}
              onClick={loadVoices}
              title="Traer las voces de tu cuenta"
            >
              {voices ? <RefreshCw className="size-4" /> : <Mic className="size-4" />}
              {loadingVoices ? "Cargando…" : voices ? "Actualizar" : "Ver mis voces"}
            </button>
          </div>
        </Step>

        {auto && info?.connected && (
          <Step n={5} done={auto.enabled && info.ready} title="Llamadas automáticas de retiro">
            <p>
              El agente llama solo a los pedidos que llegan a la agencia: la primera vez unas horas
              después de que llegan y, si no retiran, otra vez otro día. No se llama a quien ya
              retiró, ya no lo quiere o dijo que retira (si dio una fecha y pasó sin retirar, sí).
              Las llamadas de «Llamar con IA» también cuentan para el máximo.
            </p>
            <label className="flex items-center gap-2 font-medium text-zinc-800 dark:text-zinc-200">
              <input
                type="checkbox"
                checked={auto.enabled}
                onChange={(e) => setA({ enabled: e.target.checked })}
              />
              Llamar automáticamente
            </label>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <span>Horario de llamadas</span>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    className="input"
                    aria-label="Llamar desde"
                    value={auto.start}
                    onChange={(e) => setA({ start: e.target.value })}
                  />
                  a
                  <input
                    type="time"
                    className="input"
                    aria-label="Llamar hasta"
                    value={auto.end}
                    onChange={(e) => setA({ end: e.target.value })}
                  />
                </div>
              </div>
              <label className="space-y-1">
                <span>Primera llamada (horas después de llegar)</span>
                <input
                  type="number"
                  min={0}
                  max={48}
                  className="input"
                  value={auto.firstDelayH}
                  onChange={(e) => setA({ firstDelayH: Number(e.target.value) || 0 })}
                />
              </label>
              <label className="space-y-1">
                <span>Las siguientes, otro día a las</span>
                <input
                  type="time"
                  className="input"
                  value={auto.nextAt}
                  onChange={(e) => setA({ nextAt: e.target.value })}
                />
              </label>
              <label className="space-y-1">
                <span>Máximo de llamadas por pedido</span>
                <select
                  className="input"
                  value={auto.max}
                  onChange={(e) => setA({ max: Number(e.target.value) })}
                >
                  {[1, 2, 3].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="text-xs">
              Si la primera cae de noche (fuera del horario), se hace al día siguiente a la hora de
              las siguientes. WhatsApp quita el permiso de llamar si el cliente no contesta varias
              veces seguidas: por eso conviene pocas llamadas.
            </p>
            <label className="flex items-center gap-2 font-medium text-zinc-800 dark:text-zinc-200">
              <input
                type="checkbox"
                checked={auto.preNotice}
                onChange={(e) => setA({ preNotice: e.target.checked })}
              />
              Avisar por el chat de la tienda antes de llamar
            </label>
            {auto.preNotice && (
              <>
                <textarea
                  className="input min-h-20"
                  aria-label="Mensaje antes de la llamada"
                  value={auto.preNoticeText}
                  onChange={(e) => setA({ preNoticeText: e.target.value })}
                />
                <p className="text-xs">
                  Variables: {"{nombre}"} y {"{tienda}"}. Sale solo si el cliente escribió en las
                  últimas 24 h (fuera de esa ventana WhatsApp no deja escribir sin plantilla).
                </p>
              </>
            )}
          </Step>
        )}

        <div className="flex items-center gap-3">
          <button type="submit" className="btn" disabled={busy}>
            {busy ? "Comprobando…" : "Guardar"}
          </button>
          {saved && <span className="text-sm text-emerald-700">{saved}</span>}
          {info?.apiKeyHint && (
            <button type="button" className="btn-ghost ml-auto text-red-600" onClick={disconnect}>
              Desconectar
            </button>
          )}
        </div>
      </form>

      {info?.ready && (
        <form onSubmit={testCall} className="card mt-6 max-w-2xl space-y-2">
          <div className="flex items-center gap-2 font-medium">
            <Bot className="size-5" /> Llamada de prueba
          </div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            El agente te llama con un pedido ficticio (agencia Servientrega Quito Norte, cobro de
            $25) para que escuches cómo suena. No toca pedidos ni clientes reales y el resultado no
            va a ningún historial: la conversación queda en ElevenLabs → Conversaciones. Usa un
            número distinto al de tu WhatsApp Business.
          </p>
          <div className="flex items-center gap-2">
            <input
              className="input flex-1"
              type="tel"
              inputMode="tel"
              placeholder="Tu celular, ej. 0987654321"
              aria-label="Número para la llamada de prueba"
              value={testPhone}
              onChange={(e) => setTestPhone(e.target.value)}
            />
            <button
              type="submit"
              className="btn"
              disabled={testBusy || testPhone.trim().length < 7}
            >
              <Phone className="size-4" /> {testBusy ? "Llamando…" : "Llamarme"}
            </button>
          </div>
          <textarea
            className="input min-h-24"
            maxLength={1500}
            aria-label="Contexto de la llamada de prueba"
            placeholder="Contexto de la llamada (opcional). Ej.: Llama para confirmar un pedido de 2 colágenos a $49 con envío a Ambato; si el cliente pregunta por el envío, dile que llega en 2 días."
            value={testContext}
            onChange={(e) => setTestContext(e.target.value)}
          />
          <p className="text-xs text-zinc-500">
            El agente te llama por el nombre con el que ese número está registrado en tus contactos
            (si no está, por el tuyo). El contexto se suma a sus instrucciones solo en esta llamada.
          </p>
          {testMsg && <p className="text-sm text-emerald-700">{testMsg}</p>}
          <ErrorText>{testError}</ErrorText>
        </form>
      )}

      {info?.ready && stats && (
        <div className="card mt-6 max-w-2xl space-y-2">
          <div className="font-medium">Resultados de las llamadas · últimos {stats.days} días</div>
          {stats.called === 0 ? (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">Aún no hay llamadas.</p>
          ) : (
            <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <div>
                <div className="text-2xl font-semibold tabular-nums">{stats.called}</div>
                pedidos llamados ({stats.calls} llamadas)
              </div>
              <div>
                <div className="text-2xl font-semibold tabular-nums">
                  {pct(stats.answered, stats.called)}
                </div>
                contestaron ({stats.answered})
              </div>
              <div>
                <div className="text-2xl font-semibold tabular-nums text-emerald-700">
                  {pct(stats.pickedUp, stats.called)}
                </div>
                retiraron ({stats.pickedUp})
              </div>
              <div>
                <div className="text-2xl font-semibold tabular-nums">{stats.returned}</div>
                devueltos · {stats.waiting} esperando
              </div>
            </div>
          )}
          {stats.alerts > 0 && (
            <p className="text-sm text-amber-700">
              ⚠️ {stats.alerts} llamada{stats.alerts === 1 ? "" : "s"} con un problema para revisar
              (filtro «Con alerta» en Pedidos → En agencia).
            </p>
          )}
        </div>
      )}

      {info?.ready && (
        <div className="card mt-6 max-w-2xl space-y-2 text-sm text-zinc-600 dark:text-zinc-400">
          <div className="font-medium text-zinc-900 dark:text-zinc-100">
            Si el cliente llama o escribe al número de llamadas
          </div>
          <p>
            Para que el agente lo atienda con los datos reales de su pedido (y no con los de
            ejemplo), en ElevenLabs → Agents → Settings, en el webhook de «Conversation initiation
            client data», pega esta URL y agrega la cabecera <code>x-selichat-key</code> con la
            clave de abajo. Luego, en el agente → Security, activa «Fetch initiation client data
            from webhook» y permite cambiar el «First message».
          </p>
          {(
            [
              ["url", "URL", info.initWebhookUrl],
              ["key", "Cabecera x-selichat-key", info.initWebhookKey],
            ] as const
          ).map(([what, label, value]) => (
            <div key={what} className="space-y-1">
              <div className="text-xs">{label}</div>
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded bg-zinc-100 px-2 py-1 dark:bg-zinc-800">
                  {value}
                </code>
                <button type="button" className="btn-ghost" onClick={() => copyInit(what)}>
                  <Copy className="size-4" /> {copiedInit === what ? "Copiado" : "Copiar"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
