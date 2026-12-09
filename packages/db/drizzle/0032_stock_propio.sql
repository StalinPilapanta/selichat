CREATE TABLE "stock_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text DEFAULT current_setting('app.tenant_id', true) NOT NULL,
	"product_id" uuid NOT NULL,
	"delta" integer NOT NULL,
	"reason" text NOT NULL,
	"balance" integer NOT NULL,
	"order_id" uuid,
	"user_id" text,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "stock" integer;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "inventory_mode" text DEFAULT 'dropshipping' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "store_location" jsonb;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "local_delivery" jsonb;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_movements_product_idx" ON "stock_movements" USING btree ("product_id","created_at");--> statement-breakpoint
-- RLS para los movimientos de stock (mismo patrón que el resto de tablas de la tienda).
DO $$
BEGIN
  ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
  ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON stock_movements;
  CREATE POLICY tenant_isolation ON stock_movements
    USING (tenant_id = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatea_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE stock_movements TO chatea_app;
  END IF;
END $$;
