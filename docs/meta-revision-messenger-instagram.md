# Revisión de Meta: Messenger e Instagram para todas las tiendas

Pedido de **acceso avanzado** para la app Selichat (App ID `3759576294191402`), para que
cualquier tienda pueda usar «Conectar con Facebook». Sin él, solo funcionan las cuentas con un
rol en la app; las demás ven «Parece que esta aplicación no está disponible».

Estado al 21 dic 2026, según Meta:

- Hay un borrador de solicitud abierto con los 6 permisos. Se completa ese, no hace falta otro.
- Política de privacidad y verificación del negocio: correctas.
- El correo de contacto de la app (selichat593@gmail.com) figura **sin verificar**. Verifícalo
  en Configuración de la app → Básica antes de enviar.
- Pasos por permiso: caso de uso (texto), video, «data use checkup» y, en la mayoría, una
  llamada de prueba a la API. `pages_messaging` pide además una página de prueba.

## Antes de grabar: llamadas de prueba

Meta exige al menos una llamada a la API con cada permiso (el contador tarda hasta 24 h en
actualizarse). Con tu página ya conectada:

| Permiso | Cómo queda cubierto |
| --- | --- |
| `pages_show_list` | Ya: al conectar, Selichat lee tus páginas. |
| `pages_manage_metadata` | Ya: al conectar, Selichat suscribe la app a tu página. |
| `pages_messaging` | Responde un mensaje de Messenger desde Conversaciones. |
| `instagram_basic` | Ya: al conectar, Selichat lee el Instagram vinculado (usuario y nombre). |
| `instagram_manage_messages` | Responde un mensaje de Instagram desde Conversaciones. |
| `business_management` | Selichat no lo llama en el flujo. Haz una llamada en el [Explorador de la API Graph](https://developers.facebook.com/tools/explorer/): app Selichat, token de usuario con `business_management`, `GET me/businesses`. |

Si alguno sigue en 0 llamadas al día siguiente, avisa y lo revisamos.

## Textos por permiso (pegar en inglés)

Meta revisa en inglés. Cada texto dice qué hace la app, por qué necesita el permiso y cómo se
ve en el video.

### pages_show_list

> Selichat is a customer-service and sales inbox for small online stores. When a store owner
> clicks "Connect with Facebook" in Selichat (Integrations → Messenger and Instagram), we use
> pages_show_list to list the Facebook Pages the owner manages and selected in the Facebook
> Login dialog, so they can connect their store's Page to Selichat. We only show Page names and
> IDs to the owner and do not store Pages they did not choose. The screencast shows the owner
> logging in, choosing their Page and seeing it listed as connected in Selichat.

### pages_manage_metadata

> After the store owner connects their Page, Selichat uses pages_manage_metadata to subscribe our
> app to the Page's webhooks (subscribed_apps: messages, messaging_postbacks, message_echoes,
> message_deliveries, message_reads). This is required so new Messenger messages sent to the
> store's Page reach the store's Selichat inbox in real time. When the owner disconnects the Page
> in Selichat, we remove the subscription. The screencast shows the Page being connected and a
> message sent to the Page arriving in the Selichat inbox seconds later.

### pages_messaging

> Selichat lets small online stores answer the Messenger conversations of their Facebook Page
> from one inbox, together with their WhatsApp chats. The store's team (and, if the store enables
> it, an AI assistant that answers product questions and takes orders) replies from Selichat. We
> use pages_messaging to receive those messages and send the replies through the Send API, only
> within the 24-hour standard messaging window. We never send promotional messages outside that
> window. The screencast shows a customer writing to the Page from Messenger, the conversation
> appearing in Selichat, and a reply sent from Selichat arriving in Messenger.

### instagram_basic

> When the store owner connects their Facebook Page, Selichat uses instagram_basic to read the
> Instagram professional account linked to that Page (its ID, username and name). We show it to
> the owner so they can confirm which Instagram account will be connected, and we use the account
> ID to route Instagram Direct messages to the right store. We do not read or store posts, media
> or followers. The screencast shows the Instagram username displayed in Selichat after
> connecting.

### instagram_manage_messages

> Selichat lets small online stores answer Instagram Direct messages from the same inbox as
> Messenger and WhatsApp. We use instagram_manage_messages to receive the messages customers send
> to the store's Instagram professional account (via webhooks) and to send the replies written by
> the store's team or its AI assistant, within the 24-hour messaging window. The screencast shows
> a customer sending a Direct message to the store's Instagram, the message appearing in
> Selichat, and the reply arriving in the customer's Instagram app.

### business_management

> Many stores manage their Facebook Page and Instagram account through a Meta Business
> portfolio. Selichat uses business_management only during "Connect with Facebook", so the
> Facebook Login dialog can grant access to Pages and Instagram accounts owned by the store's
> business portfolio and we can read the Pages the owner selected there. We do not create, edit
> or delete anything in the owner's business portfolio. The screencast shows the owner choosing
> the business and Page in the Login dialog.

## Página de prueba y acceso para el revisor

Meta pide una página donde el revisor pueda escribir. Usa la página de tu tienda que ya
conectaste y pon esto en las notas para el revisor, con tus datos:

> Test Page: «nombre de tu página» (https://facebook.com/«tu-página»). Send any message to the
> Page from Messenger; it will appear in Selichat and the AI assistant or a team member will
> reply. Instagram: «@tu_instagram».
>
> Test account for Selichat (to see the inbox): https://selichat.neolabsgroup.io/entrar —
> email: «correo de prueba» / password: «contraseña de prueba». Open "Conversaciones".

Crea para el revisor un usuario de Selichat de prueba (asesor de tu tienda), no tu cuenta de
dueño. La contraseña la escribes tú en el formulario de Meta.

## Guion del video (un solo video sirve para los 6 permisos)

Graba la pantalla completa, de 2 a 4 minutos, con el navegador en inglés o con subtítulos en
inglés. Meta rechaza videos donde no se ve el inicio de sesión de Facebook o el mensaje
llegando.

1. **Inicio (10 s).** Navegador en `https://selichat.neolabsgroup.io` con sesión de dueño de la
   tienda. Texto en pantalla: «Selichat — inbox for online stores».
2. **Ir a la integración (10 s).** Integraciones → **Messenger e Instagram**. Si la página ya está
   conectada, desconéctala antes de grabar para mostrar el flujo completo.
3. **Conectar con Facebook (40 s).** Pulsa «Conectar con Facebook». En la ventana de Facebook se
   deben ver:
   - la app «Selichat»;
   - la elección del negocio (business_management);
   - la elección de la página (pages_show_list);
   - la cuenta de Instagram;
   - la lista de permisos.

   Acepta. De vuelta en Selichat, muestra la página y el Instagram en «Conectados», con estado
   **Activo** (pages_manage_metadata, instagram_basic).
4. **Mensaje de Messenger (40 s).** Desde otro dispositivo o ventana, con una cuenta de prueba,
   escribe a la página por Messenger, por ejemplo «Hi, do you have this in stock?». En Selichat →
   **Conversaciones** aparece el mensaje. Escribe y envía una respuesta. Muestra el Messenger del
   cliente recibiéndola (pages_messaging).
5. **Mensaje de Instagram (40 s).** Lo mismo por Instagram Direct a la cuenta de la tienda: llega a
   Conversaciones, respondes desde Selichat y se ve la respuesta en el Instagram del cliente
   (instagram_manage_messages).
6. **Desconectar (10 s, opcional).** Muestra el botón para desconectar la página.

Consejos:

- Que se lea la barra de direcciones en la ventana de Facebook.
- No muestres tokens, contraseñas ni datos de clientes reales.

## Data use checkup

Respuestas, que coinciden con lo que hace Selichat:

- Los datos se usan solo para dar el servicio de mensajería a la tienda que conectó su página.
- No se venden ni se comparten con terceros, ni se usan para publicidad.
- Los tokens de acceso se guardan cifrados. Al desconectar la página se borran sus
  conversaciones en Selichat, y cualquier persona puede pedir el borrado en
  `https://selichat.neolabsgroup.io/eliminacion-de-datos`.

## Envío

1. App Dashboard → **Revisar** → **Revisión de la app** → abre el borrador.
2. En cada permiso: pega el texto, sube el mismo video y completa el data use checkup.
3. Notas para el revisor: página de prueba y usuario de Selichat.
4. Envía. Meta suele responder en unos días. Si pide cambios, trae su respuesta y lo
   corregimos.
