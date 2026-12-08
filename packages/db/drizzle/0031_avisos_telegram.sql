CREATE TABLE "telegram_tenants" (
	"tenant_id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_tenants" ADD CONSTRAINT "telegram_tenants_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Sin RLS, como dropi_routes: la tarea de avisos recorre solo las tiendas con Telegram activo.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatea_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE telegram_tenants TO chatea_app;
  END IF;
END $$;
