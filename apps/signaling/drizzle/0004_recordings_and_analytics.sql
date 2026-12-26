CREATE TABLE "recordings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"started_by_name" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"status" text DEFAULT 'recording' NOT NULL,
	"server_id" text NOT NULL,
	"duration_seconds" integer,
	"size" bigint,
	"transcript_status" text DEFAULT 'off' NOT NULL,
	"transcript" jsonb,
	CONSTRAINT "recordings_status_known" CHECK ("recordings"."status" in ('recording', 'processing', 'ready', 'failed')),
	CONSTRAINT "recordings_transcript_status_known" CHECK ("recordings"."transcript_status" in ('off', 'pending', 'ready', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD COLUMN "talk_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD COLUMN "quality_good" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD COLUMN "quality_weak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD COLUMN "quality_poor" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_session_id_meeting_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."meeting_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recordings_session_idx" ON "recordings" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "recordings_ended_idx" ON "recordings" USING btree ("ended_at");