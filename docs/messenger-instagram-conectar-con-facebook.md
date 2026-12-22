# Messenger e Instagram con «Conectar con Facebook»

Cualquier tienda conecta su página de Facebook (y el Instagram vinculado) desde
**Integraciones → Messenger e Instagram** con un botón. Inicia sesión con Facebook, marca sus
páginas y Selichat hace el resto con su propia app de Meta (Tech Provider). La tienda no crea
una app ni pega tokens.

La conexión con una app propia (token + App Secret de la tienda) sigue disponible en la misma
pantalla como **Conexión avanzada**.

## Cómo funciona

1. La web pide `GET /api/meta-channels/facebook` (`appId`, `configId`). Si el API no tiene
   `META_MSG_CONFIG_ID`, responde 404 y el botón no aparece.
2. Se carga el SDK de Facebook y se abre `FB.login` con `config_id`. La configuración usa
   **token de usuario**, así que el popup entrega el token directamente (`authResponse.accessToken`).
   Un `code` de esta configuración no se puede canjear sin el `redirect_uri` interno del SDK.
3. La web envía el token a `POST /api/meta-channels/facebook` (solo dueño o admin). El endpoint
   también acepta `code` para una configuración con token de usuario del sistema.
4. El API:
   1. Si recibe `code`, lo cambia por el token (`oauth/access_token`). Si Meta lo rechaza,
      registra su mensaje en el log y responde `400 codigo_invalido`.
   2. Comprueba siempre con `debug_token` que el token es válido y de la app de Selichat (si no,
      `400 codigo_invalido`). Lee en `granular_scopes.target_ids` qué páginas marcó la tienda.
   3. Pide las páginas con su token de página (`me/accounts`). Si una página elegida no
      aparece ahí (por ejemplo, con un usuario del sistema), la pide por id.
   4. Conecta cada página que no esté ya en Selichat: un canal `messenger` y otro `instagram`
      si tiene Instagram vinculado. Guarda `metaAppId` = app de Selichat y deja
      `channel.created_facebook` en el registro de auditoría.
   5. Suscribe la app a la página (`{page}/subscribed_apps`) con el token de la página.
   6. Suscribe la app al **webhook de plataforma** (`{app}/subscriptions`, objetos `page` e
      `instagram`). Es idempotente.
5. Al desconectar el último canal de una página, se quita la app de la página
   (`DELETE {page}/subscribed_apps`).

El code y los tokens nunca se escriben en logs ni se devuelven al navegador.

### Webhook de plataforma

En Meta, el webhook de `page` y de `instagram` es uno por app, no por página. Todas las
tiendas comparten este endpoint:

- `GET /api/webhooks/meta`: el token de verificación es
  `HMAC-SHA256(META_APP_SECRET, "selichat:webhook:meta")` en base64url, primeros 32 caracteres
  (`platformVerifyToken`). Selichat lo envía al suscribir la app, así que no hay que copiarlo.
- `POST /api/webhooks/meta`: se verifica la firma con `META_APP_SECRET`. Cada entrada se reparte
  según el id de su página o cuenta de Instagram (`channel_routes`) a la tienda dueña, y solo a
  los canales conectados con la app de Selichat.

Los canales de la conexión avanzada siguen usando `/api/webhooks/meta/:channelId` con su
propia app.

## Configuración en Meta (una sola vez)

App «Selichat» (App ID `3759576294191402`):

1. **Caso de uso**: «Interactuar con los clientes en Messenger» ya está agregado
   (`FACEBOOK_MESSAGING`). En su configuración, agrega los permisos opcionales de Instagram
   (`instagram_basic`, `instagram_manage_messages`).
2. **Facebook Login for Business → Configuraciones → Crear configuración**:
   - Nombre: «Selichat Messenger e Instagram».
   - Tipo de token: **token de acceso de usuario** (sirve también para tiendas sin portafolio
     comercial). El API lo cambia por uno de 60 días y los tokens de página que salen de él no
     vencen.
   - Creada el 21 dic 2026: «Selichat Messenger Instagram», ID `1181323381013830`.
   - Permisos: `pages_messaging`, `pages_manage_metadata`, `pages_show_list`,
     `instagram_basic`, `instagram_manage_messages`, `business_management`.
   - Copia el **ID de configuración**.
3. **Coolify (API)**: `META_MSG_CONFIG_ID=<id de configuración>`. `META_APP_ID` y
   `META_APP_SECRET` ya son los de Embedded Signup. No hace falta un build arg nuevo: la web lee
   el id desde el API.
4. **Dominios**: los mismos que exige Embedded Signup (ver paso 1 de
   [whatsapp-embedded-signup.md](whatsapp-embedded-signup.md)).
5. El webhook se configura solo con la primera conexión. Para revisarlo: App → Webhooks →
   Página / Instagram → URL `https://selichat.neolabsgroup.io/api/webhooks/meta`.

## Revisión de la app (App Review)

Textos por permiso, guion del video y pasos de envío: [meta-revision-messenger-instagram.md](meta-revision-messenger-instagram.md).

Mientras los permisos estén en acceso estándar, solo funcionan las páginas de personas con un
rol en la app (administradores, desarrolladores, testers). Para todas las tiendas hace falta
**acceso avanzado** de:

- `pages_messaging`, `pages_manage_metadata`, `pages_show_list`
- `instagram_basic`, `instagram_manage_messages`
- `business_management`

Para cada permiso, Meta pide un video que muestre el flujo completo (conectar la página, recibir
un mensaje en Conversaciones, responder) y una explicación de su uso.

## Pruebas

`apps/api/src/meta-channels.test.ts` cubre:

- conectar solo las páginas elegidas;
- la página que se pide por id;
- `409` si la página ya es de otra tienda;
- el código vencido;
- la verificación y la firma del webhook de plataforma;
- un mismo POST con eventos de dos tiendas, que llegan cada uno a su bandeja;
- Instagram;
- quitar la app de la página al desconectarla.
