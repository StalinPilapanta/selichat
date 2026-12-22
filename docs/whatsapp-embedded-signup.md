# WhatsApp Embedded Signup («Conectar con Facebook»)

Con Embedded Signup la tienda conecta su número desde **Integraciones → WhatsApp** con un solo
botón: inicia sesión con Facebook, elige o crea su cuenta de WhatsApp Business, verifica el
número y Selichat hace el resto. No pega tokens ni el App Secret.

La conexión manual (token de usuario del sistema + App Secret de una app propia) sigue
disponible en el mismo panel como **Conexión avanzada (token propio)**.

## Cómo funciona

1. La web carga el SDK de Facebook (solo en esa página) y abre `FB.login` con el `config_id`.
2. El popup avisa a la ventana con un mensaje `WA_EMBEDDED_SIGNUP`:
   - `FINISH`: trae `phone_number_id` y `waba_id`.
   - `CANCEL` / `ERROR`: la web muestra un mensaje en español.
3. `FB.login` devuelve un `code` (dura 5 minutos, un solo uso). La web envía
   `code + phoneNumberId + wabaId` a `POST /api/channels/embedded-signup`.
4. El API:
   1. Rechaza con `409 numero_ya_conectado` si el número ya está en Selichat (antes de gastar el code).
   2. Cambia el `code` por el token de integración del negocio
      (`GET oauth/access_token?client_id&client_secret&code`, sin `redirect_uri`).
   3. Comprueba con `debug_token` que el token es de la app de Selichat y da acceso a esa WABA,
      y que el número pertenece a esa WABA.
   4. Si el número no está `CONNECTED`, lo registra (`POST {phone}/register`) con un PIN de
      6 dígitos que genera Selichat y guarda cifrado en `twoStepPinEnc`.
   5. Crea el canal con la misma función que la conexión manual: token y App Secret cifrados,
      ruta del webhook, suscripción de la app a la WABA (`subscribed_apps`) y webhook propio del
      número (`override_callback_uri`). Deja `channel.created_embedded` en el registro de auditoría.

El code, el token y el App Secret nunca se escriben en logs ni se devuelven al navegador.

Si el registro falla (por ejemplo, el número ya tenía otro PIN de verificación en dos pasos), el
canal se crea igual y la pantalla lo indica: la tienda lo registra con su PIN desde la tarjeta
del número («¿El número aparece pendiente en Meta? Regístralo con PIN»).

## Configuración en Meta (una sola vez)

App «Selichat» (App ID `3759576294191402`), ya aprobada como Tech Provider con
`whatsapp_business_messaging` y `whatsapp_business_management` y en modo Live.

1. **Dominios permitidos.** App Dashboard → **Facebook Login for Business** → **Settings** →
   *Client OAuth settings*: activa *Client OAuth login*, *Web OAuth login*, *Enforce HTTPS*,
   *Embedded Browser OAuth Login*, *Use Strict Mode for redirect URIs* y
   *Login with the JavaScript SDK*. En **Allowed domains for the JavaScript SDK** y
   **Valid OAuth redirect URIs** agrega `https://selichat.neolabsgroup.io/`.
2. **Crear el `config_id`.** **Facebook Login for Business** → **Configurations** →
   **Create configuration**:
   - Login variation: **WhatsApp Embedded Signup**.
   - Producto: **Cloud API** (los demás son opcionales y agregan pantallas al flujo).
   - Token: elige que **no caduque** (*Never*). La plantilla «…With 60 Expiration Token» da
     tokens de 60 días y el canal dejaría de funcionar al vencer.
   - Activos y permisos: solo cuentas de WhatsApp con `whatsapp_business_management` y
     `whatsapp_business_messaging`.
   - Copia el **Configuration ID**: es `META_ES_CONFIG_ID`.
3. **Webhook de la app.** App Dashboard → **WhatsApp** → **Configuration**: verifica que el
   campo `messages` esté suscrito. Selichat pone su URL por número con `override_callback_uri`,
   pero Meta solo envía si la app tiene el campo `messages` activo.

Desde el 15 de octubre de 2026 Meta ejecuta cualquier sesión como **Embedded Signup v4**
(el número se verifica primero). El código ya funciona con v4; solo hace falta crear la
configuración desde **Configurations** como se indica arriba.

## Variables en Coolify (las pone el dueño, nunca en el repo)

App `brbmqaka5iyujnhugnvrhegr` (selichat.neolabsgroup.io):

| Variable | Servicio | Valor |
| --- | --- | --- |
| `META_APP_ID` | api | `3759576294191402` |
| `META_APP_SECRET` | api | App Dashboard → App settings → Basic → **App secret** (secreta) |
| `META_ES_CONFIG_ID` | api | el Configuration ID del paso 2 |
| `NEXT_PUBLIC_META_APP_ID` | web (build) | igual que `META_APP_ID` |
| `NEXT_PUBLIC_META_ES_CONFIG_ID` | web (build) | igual que `META_ES_CONFIG_ID` |

- Las `NEXT_PUBLIC_*` se fijan **al construir** la web: márcalas como variables de build y
  vuelve a desplegar después de cambiarlas.
- El botón solo aparece si las cinco están puestas y los IDs de la web coinciden con los del
  API. Si falta alguna, `GET /api/channels/embedded-signup` responde 404 y la página muestra
  solo la conexión manual.
- `WHATSAPP_GRAPH_VERSION` (por defecto `v27.0`) se usa también en `FB.init`.

## Coexistencia (WhatsApp Business app + API): no incluida

Meta permite conectar un número que sigue usándose en la app WhatsApp Business del celular
(`extras.featureType = "whatsapp_business_app_onboarding"`, evento
`FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`, sin `register`). No está activado porque Meta exige
además, dentro de las 24 horas siguientes, sincronizar contactos e historial
(`POST {phone}/smb_app_data`) y procesar los webhooks `smb_message_echoes`, `history` y
`smb_app_state_sync`. Selichat todavía no procesa esos webhooks: si no se sincroniza a tiempo,
Meta desconecta el número. Queda como siguiente paso.

> Messenger e Instagram usan la misma app con «Conectar con Facebook»: ver
> [messenger-instagram-conectar-con-facebook.md](messenger-instagram-conectar-con-facebook.md).
