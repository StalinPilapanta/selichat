ALTER TABLE "subscriptions" ADD COLUMN "addons" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
-- Tiendas que ya usaban estos servicios antes de cobrarlos: se les dejan activos sin costo
-- (precio 0). Las que están en prueba no se tocan: en la prueba vienen todos incluidos.
--   telegram: avisos activos (telegram_tenants)
--   llamadas: ElevenLabs conectado (integración «llamadas_ia») o llamadas automáticas
--   espia:    Dropi conectado (el espía lee el catálogo con esa conexión)
-- integrations tiene RLS: se lee tienda por tienda con su app.tenant_id.
DO $$
DECLARE
  s record;
  has_calls boolean;
  has_dropi boolean;
  extra jsonb;
  gratis jsonb := jsonb_build_object('active', true, 'price', 0, 'since', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
BEGIN
  FOR s IN
    SELECT tenant_id FROM subscriptions
    WHERE NOT (
      NOT suspended AND NOT exempt
      AND (paid_until IS NULL OR paid_until <= now())
      AND trial_ends_at > now()
    )
  LOOP
    PERFORM set_config('app.tenant_id', s.tenant_id, true);
    -- Siempre con tenant_id: un usuario que salta la RLS vería las de todas las tiendas.
    SELECT EXISTS (SELECT 1 FROM integrations WHERE tenant_id = s.tenant_id AND kind = 'llamadas_ia')
      OR EXISTS (SELECT 1 FROM auto_call_tenants WHERE tenant_id = s.tenant_id)
      INTO has_calls;
    SELECT EXISTS (
      SELECT 1 FROM integrations WHERE tenant_id = s.tenant_id AND kind = 'dropi' AND status = 'active'
    ) INTO has_dropi;
    extra := '{}'::jsonb;
    IF EXISTS (SELECT 1 FROM telegram_tenants WHERE tenant_id = s.tenant_id) THEN
      extra := extra || jsonb_build_object('telegram', gratis);
    END IF;
    IF has_calls THEN
      extra := extra || jsonb_build_object('llamadas', gratis);
    END IF;
    IF has_dropi THEN
      extra := extra || jsonb_build_object('espia', gratis);
    END IF;
    IF extra <> '{}'::jsonb THEN
      UPDATE subscriptions SET addons = extra || addons WHERE tenant_id = s.tenant_id;
    END IF;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
