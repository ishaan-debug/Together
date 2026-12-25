CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"sender_user_id" uuid,
	"name" text NOT NULL,
	"text" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meeting_attendees" (
	"session_id" uuid NOT NULL,
	"participant_id" uuid NOT NULL,
	"user_id" uuid,
	"name" text NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"left_at" timestamp with time zone,
	CONSTRAINT "meeting_attendees_pkey" PRIMARY KEY("session_id","participant_id")
);
--> statement-breakpoint
CREATE TABLE "meeting_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"server_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "starts_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "duration_minutes" integer;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "time_zone" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "recurrence" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "repeat_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_session_id_meeting_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."meeting_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_sender_user_id_users_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD CONSTRAINT "meeting_attendees_session_id_meeting_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."meeting_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_attendees" ADD CONSTRAINT "meeting_attendees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_sessions" ADD CONSTRAINT "meeting_sessions_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_messages_session_idx" ON "chat_messages" USING btree ("session_id","sent_at");--> statement-breakpoint
CREATE INDEX "meeting_attendees_user_idx" ON "meeting_attendees" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "meeting_sessions_meeting_idx" ON "meeting_sessions" USING btree ("meeting_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "meeting_sessions_ended_idx" ON "meeting_sessions" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "meeting_sessions_open_idx" ON "meeting_sessions" USING btree ("server_id") WHERE "meeting_sessions"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "meetings_scheduled_idx" ON "meetings" USING btree ("created_by","starts_at") WHERE "meetings"."starts_at" is not null;--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_schedule_complete" CHECK (("meetings"."starts_at" is null) = ("meetings"."duration_minutes" is null) and ("meetings"."starts_at" is null) = ("meetings"."time_zone" is null));--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_duration_range" CHECK ("meetings"."duration_minutes" between 5 and 1440);--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_recurrence_known" CHECK ("meetings"."recurrence" in ('daily', 'weekdays', 'weekly', 'monthly'));--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_repeat_needs_recurrence" CHECK ("meetings"."repeat_until" is null or "meetings"."recurrence" is not null);--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_recurrence_needs_start" CHECK ("meetings"."recurrence" is null or "meetings"."starts_at" is not null);