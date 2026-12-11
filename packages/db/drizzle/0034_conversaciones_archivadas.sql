ALTER TABLE "conversations" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "purged_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "conversations_tenant_archived_idx" ON "conversations" USING btree ("tenant_id","archived_at");