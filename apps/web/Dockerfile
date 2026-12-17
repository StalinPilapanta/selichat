# Construir desde la raíz del repo: docker build -f apps/web/Dockerfile .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
# URL interna del API: queda fija en el build (proxy /api/* de Next).
ARG API_URL=http://api:4000
ARG NEXT_PUBLIC_GOOGLE_ENABLED=false
# WhatsApp Embedded Signup: vacías = el botón «Conectar con Facebook» no aparece.
ARG NEXT_PUBLIC_META_APP_ID=
ARG NEXT_PUBLIC_META_ES_CONFIG_ID=
ENV API_URL=$API_URL NEXT_PUBLIC_GOOGLE_ENABLED=$NEXT_PUBLIC_GOOGLE_ENABLED NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_META_APP_ID=$NEXT_PUBLIC_META_APP_ID NEXT_PUBLIC_META_ES_CONFIG_ID=$NEXT_PUBLIC_META_ES_CONFIG_ID
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm turbo run build --filter=@chatea/web...

FROM node:22-alpine
ENV NODE_ENV=production PORT=3100 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
# Archivos estáticos (presentación de ayuda en /ayuda).
COPY --from=build /repo/apps/web/public ./apps/web/public
# Next guarda aquí la caché de imágenes optimizadas: el usuario node debe poder escribir.
RUN mkdir -p apps/web/.next/cache && chown -R node:node apps/web/.next/cache
USER node
EXPOSE 3100
CMD ["node", "apps/web/server.js"]
