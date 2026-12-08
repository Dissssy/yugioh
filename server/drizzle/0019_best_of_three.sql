ALTER TABLE "matches" ADD COLUMN "series" text;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "game" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "matches_series" ON "matches" USING btree ("series");