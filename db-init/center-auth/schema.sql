CREATE TYPE "public"."blacklist_target_type" AS ENUM('user', 'device', 'device_cert', 'app_device');
CREATE TYPE "public"."device_status" AS ENUM('active', 'suspended', 'deleted');
CREATE TYPE "public"."v2_app_device_status" AS ENUM('trusted', 'revoked');
CREATE TYPE "public"."v2_app_platform" AS ENUM('web', 'ios', 'android', 'macos', 'windows', 'linux');
CREATE TYPE "public"."v2_auth_challenge_type" AS ENUM('cloud_login', 'cloud_passkey_add', 'cloud_passkey_recovery');
CREATE TYPE "public"."v2_authorization_status" AS ENUM('pending', 'approved', 'rejected', 'expired', 'cancelled');
CREATE TYPE "public"."v2_handshake_status" AS ENUM('pending_device', 'challenge_ready', 'assertion_received', 'complete', 'failed', 'expired');
CREATE TYPE "public"."v2_invitation_status" AS ENUM('pending', 'accepted', 'revoked', 'expired');
CREATE TYPE "public"."v2_recovery_status" AS ENUM('pending', 'approved', 'consumed', 'expired', 'cancelled');
CREATE TYPE "public"."v2_ticket_purpose" AS ENUM('owner_connect', 'grant_connect', 'invitation_accept');
CREATE TYPE "public"."v2_ticket_status" AS ENUM('issued', 'consumed', 'expired', 'revoked');

CREATE TABLE "users" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "username" varchar(255),
  "user_phone" varchar,
  "user_email" varchar,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "users_user_id_unique" UNIQUE("user_id")
);

CREATE TABLE "devices" (
  "id" serial PRIMARY KEY NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "device_local_user_id" varchar(255),
  "subdomain" varchar(255) NOT NULL,
  "device_pubkey" text NOT NULL,
  "cert_fingerprint" varchar(128),
  "allowed_pubkeys" text DEFAULT '[]',
  "iroh_endpoint_id" varchar(255),
  "iroh_direct_addrs" jsonb,
  "hardware_info" jsonb,
  "status" "device_status" DEFAULT 'active',
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "devices_client_id_unique" UNIQUE("client_id"),
  CONSTRAINT "devices_subdomain_unique" UNIQUE("subdomain")
);

CREATE TABLE "user_device_bindings" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "device_local_user_id" varchar(255),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "rate_limits" (
  "id" serial PRIMARY KEY NOT NULL,
  "key" varchar(255) NOT NULL,
  "count" integer DEFAULT 0 NOT NULL,
  "reset_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "rate_limits_key_unique" UNIQUE("key")
);

CREATE TABLE "email_verifications" (
  "id" serial PRIMARY KEY NOT NULL,
  "email" varchar(255) NOT NULL,
  "token" varchar(255) NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "verified_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "email_verifications_token_unique" UNIQUE("token")
);

CREATE TABLE "blacklists" (
  "id" serial PRIMARY KEY NOT NULL,
  "target_type" "blacklist_target_type" NOT NULL,
  "target_id" varchar(255) NOT NULL,
  "reason" text,
  "created_by" varchar(255),
  "active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_cloud_users" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "email" varchar(255) NOT NULL,
  "display_name" varchar(255),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "v2_cloud_users_user_id_unique" UNIQUE("user_id"),
  CONSTRAINT "v2_cloud_users_email_unique" UNIQUE("email")
);

CREATE TABLE "v2_cloud_webauthn_credentials" (
  "id" serial PRIMARY KEY NOT NULL,
  "credential_id" text NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "public_key_cose" jsonb,
  "sign_count" integer DEFAULT 0 NOT NULL,
  "transports" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "friendly_name" varchar(255),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "v2_cloud_webauthn_credentials_credential_id_unique" UNIQUE("credential_id")
);

CREATE TABLE "v2_passkey_recovery_requests" (
  "recovery_id" varchar(255) PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "email" varchar(255) NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "secret_hash" varchar(128) NOT NULL,
  "status" "v2_recovery_status" DEFAULT 'pending' NOT NULL,
  "challenge_id" varchar(255),
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_auth_challenges" (
  "challenge_id" varchar(255) PRIMARY KEY NOT NULL,
  "type" "v2_auth_challenge_type" NOT NULL,
  "email" varchar(255),
  "user_id" varchar(255),
  "challenge" text NOT NULL,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_cloud_sessions" (
  "session_id" varchar(255) PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "app_device_id" varchar(255),
  "access_token_hash" varchar(128) NOT NULL,
  "refresh_token_hash" varchar(128) NOT NULL,
  "access_expires_at" timestamp with time zone NOT NULL,
  "refresh_expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_app_devices" (
  "app_device_id" varchar(255) PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "device_name" varchar(255) NOT NULL,
  "platform" "v2_app_platform" DEFAULT 'web' NOT NULL,
  "public_key_jwk" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" "v2_app_device_status" DEFAULT 'trusted' NOT NULL,
  "first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "authorized_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);

CREATE TABLE "v2_app_device_authorizations" (
  "auth_id" varchar(255) PRIMARY KEY NOT NULL,
  "app_device_id" varchar(255) NOT NULL,
  "device_name" varchar(255) NOT NULL,
  "platform" "v2_app_platform" DEFAULT 'web' NOT NULL,
  "public_key_jwk" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "secret_hash" varchar(128) NOT NULL,
  "status" "v2_authorization_status" DEFAULT 'pending' NOT NULL,
  "approved_by_user_id" varchar(255),
  "approved_at" timestamp with time zone,
  "session_ttl_seconds" integer,
  "consumed_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_device_auth_tickets" (
  "ticket_id" varchar(255) PRIMARY KEY NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "app_device_id" varchar(255),
  "purpose" "v2_ticket_purpose" DEFAULT 'owner_connect' NOT NULL,
  "scope" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "resource_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "ticket_hash" varchar(128) NOT NULL,
  "status" "v2_ticket_status" DEFAULT 'issued' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_device_grants" (
  "grant_id" varchar(255) PRIMARY KEY NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "owner_user_id" varchar(255) NOT NULL,
  "grantee_user_id" varchar(255) NOT NULL,
  "scope" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "resource_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "source_invitation_id" varchar(255),
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_device_handshakes" (
  "handshake_id" varchar(255) PRIMARY KEY NOT NULL,
  "ticket_id" varchar(255) NOT NULL,
  "user_id" varchar(255) NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "app_device_id" varchar(255),
  "scope" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "resource_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" "v2_handshake_status" DEFAULT 'pending_device' NOT NULL,
  "challenge_payload" jsonb,
  "result_payload" jsonb,
  "error_code" varchar(128),
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "v2_device_invitations" (
  "invitation_id" varchar(255) PRIMARY KEY NOT NULL,
  "client_id" varchar(255) NOT NULL,
  "owner_user_id" varchar(255) NOT NULL,
  "invitee_email" varchar(255),
  "scope" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "resource_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" "v2_invitation_status" DEFAULT 'pending' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_by_user_id" varchar(255),
  "accepted_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX "idx_user_device_bindings_user_id" ON "user_device_bindings" USING btree ("user_id");
CREATE INDEX "idx_user_device_bindings_client_id" ON "user_device_bindings" USING btree ("client_id");
CREATE UNIQUE INDEX "user_device_bindings_user_client_unique" ON "user_device_bindings" USING btree ("user_id","client_id");
CREATE UNIQUE INDEX "users_email_lower_unique_idx" ON "users" USING btree (lower(btrim("user_email"))) WHERE "users"."user_email" IS NOT NULL AND btrim("users"."user_email") <> '';
CREATE INDEX "idx_v2_app_authorizations_app_device" ON "v2_app_device_authorizations" USING btree ("app_device_id");
CREATE INDEX "idx_v2_app_devices_user_id" ON "v2_app_devices" USING btree ("user_id");
CREATE INDEX "idx_v2_auth_challenges_expires_at" ON "v2_auth_challenges" USING btree ("expires_at");
CREATE INDEX "idx_v2_sessions_user_id" ON "v2_cloud_sessions" USING btree ("user_id");
CREATE INDEX "idx_v2_sessions_app_device_id" ON "v2_cloud_sessions" USING btree ("app_device_id");
CREATE INDEX "idx_v2_credentials_user_id" ON "v2_cloud_webauthn_credentials" USING btree ("user_id");
CREATE INDEX "idx_v2_tickets_user_client" ON "v2_device_auth_tickets" USING btree ("user_id","client_id");
CREATE UNIQUE INDEX "idx_v2_grants_unique_active" ON "v2_device_grants" USING btree ("client_id","grantee_user_id") WHERE "v2_device_grants"."revoked_at" IS NULL;
CREATE INDEX "idx_v2_grants_grantee" ON "v2_device_grants" USING btree ("grantee_user_id");
CREATE INDEX "idx_v2_handshakes_user_client" ON "v2_device_handshakes" USING btree ("user_id","client_id");
CREATE INDEX "idx_v2_passkey_recovery_user_id" ON "v2_passkey_recovery_requests" USING btree ("user_id");
