ALTER TABLE "channels" ADD COLUMN "meta_dataset_id" text;--> statement-breakpoint
ALTER TABLE "tenant_settings" ADD COLUMN "meta_conversions" jsonb;