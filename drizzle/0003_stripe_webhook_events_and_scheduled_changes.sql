CREATE TABLE "stripe_webhook_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" varchar(120) NOT NULL,
	"event_type" varchar(120) NOT NULL,
	"status" varchar(20) DEFAULT 'received' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"stripe_created_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "stripe_webhook_events_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
ALTER TABLE "customer_subscriptions" ADD COLUMN "scheduled_plan_name" varchar(50);--> statement-breakpoint
ALTER TABLE "customer_subscriptions" ADD COLUMN "scheduled_billing_cycle" varchar(20);--> statement-breakpoint
ALTER TABLE "customer_subscriptions" ADD COLUMN "scheduled_change_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customer_subscriptions" ADD COLUMN "last_stripe_event_created_at" timestamp with time zone;