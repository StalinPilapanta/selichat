CREATE TABLE "auto_call_tenants" (
	"tenant_id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auto_call_tenants" ADD CONSTRAINT "auto_call_tenants_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Sin RLS, como telegram_tenants: la tarea de llamadas recorre solo las tiendas que las activaron.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatea_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE auto_call_tenants TO chatea_app;
  END IF;
END $$;
