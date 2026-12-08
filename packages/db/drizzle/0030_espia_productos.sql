CREATE TABLE "dropi_catalog" (
	"country" text NOT NULL,
	"product_id" text NOT NULL,
	"name" text NOT NULL,
	"sku" text DEFAULT '' NOT NULL,
	"cost" numeric(12, 2),
	"suggested_price" numeric(12, 2),
	"stock" integer,
	"image_url" text DEFAULT '' NOT NULL,
	"categories" text[] DEFAULT '{}' NOT NULL,
	"supplier_id" text DEFAULT '' NOT NULL,
	"seen_on" date NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dropi_catalog_country_product_id_pk" PRIMARY KEY("country","product_id")
);
--> statement-breakpoint
CREATE TABLE "dropi_stock_snapshots" (
	"country" text NOT NULL,
	"product_id" text NOT NULL,
	"day" date NOT NULL,
	"stock" integer NOT NULL,
	CONSTRAINT "dropi_stock_snapshots_country_product_id_day_pk" PRIMARY KEY("country","product_id","day")
);
--> statement-breakpoint
CREATE INDEX "dropi_stock_snapshots_day_idx" ON "dropi_stock_snapshots" USING btree ("country","day");
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatea_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE dropi_catalog, dropi_stock_snapshots TO chatea_app;
  END IF;
END $$;
