CREATE TABLE "venue_order_consents" (
	"credential_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"key_connected_at" timestamp with time zone NOT NULL,
	"agreed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "venue_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"account_id" text,
	"key_connected_at" timestamp with time zone NOT NULL,
	"idempotency_key" text NOT NULL,
	"venue" text NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"qty" text NOT NULL,
	"limit_price" text NOT NULL,
	"reduce_only" boolean NOT NULL,
	"state" text NOT NULL,
	"venue_order_id" text,
	"venue_status" text,
	"filled_qty" text,
	"avg_fill_price" text,
	"fee" text,
	"note" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"last_row" jsonb,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "venue_order_consents" ADD CONSTRAINT "venue_order_consents_credential_id_broker_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."broker_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venue_order_consents" ADD CONSTRAINT "venue_order_consents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venue_orders" ADD CONSTRAINT "venue_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venue_orders" ADD CONSTRAINT "venue_orders_account_id_broker_credentials_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."broker_credentials"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "venue_orders_user_created_idx" ON "venue_orders" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "venue_orders_account_idx" ON "venue_orders" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "venue_orders_user_request_uq" ON "venue_orders" USING btree ("user_id","idempotency_key");