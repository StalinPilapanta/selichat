CREATE TABLE "web_order_routes" (
	"secret" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	CONSTRAINT "web_order_routes_tenant_id_unique" UNIQUE("tenant_id")
);
--> statement-breakpoint
ALTER TABLE "web_order_routes" ADD CONSTRAINT "web_order_routes_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Sin RLS, como dropi_routes: se busca por el secreto antes de saber la tienda.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatea_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE web_order_routes TO chatea_app;
  END IF;
END $$;
