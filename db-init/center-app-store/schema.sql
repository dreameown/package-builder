CREATE TYPE "public"."app_store_channel" AS ENUM('stable', 'beta', 'canary');
CREATE TYPE "public"."model_provider" AS ENUM('ollama', 'cloud');
CREATE TYPE "public"."ota_apply_policy" AS ENUM('silent', 'require_user_confirm');
CREATE TYPE "public"."ota_update_mode" AS ENUM('component', 'full_system');
CREATE TYPE "public"."store_app_type" AS ENUM('docker', 'ai_model');

CREATE TABLE "images" (
  "id" serial PRIMARY KEY NOT NULL,
  "uuid" uuid DEFAULT gen_random_uuid() NOT NULL,
  "name" varchar(255) NOT NULL,
  "repo" varchar(255) NOT NULL,
  "tag" varchar(128) NOT NULL,
  "description" text,
  "category" varchar(128),
  "is_public" boolean DEFAULT true NOT NULL,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "ota_configs" (
  "id" serial PRIMARY KEY NOT NULL,
  "uuid" uuid DEFAULT gen_random_uuid() NOT NULL,
  "channel" "app_store_channel" NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "version" varchar(128) NOT NULL,
  "package_url" text NOT NULL,
  "size_bytes" integer,
  "sha256" varchar(128),
  "md5" varchar(64),
  "update_mode" "ota_update_mode" DEFAULT 'component' NOT NULL,
  "component" varchar(128),
  "patch_script_url" text,
  "apply_policy" "ota_apply_policy" DEFAULT 'silent' NOT NULL,
  "install_steps" jsonb,
  "restart_required" boolean DEFAULT true NOT NULL,
  "rollout_percent" integer DEFAULT 100 NOT NULL,
  "notes" text,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "store_apps" (
  "id" varchar(128) NOT NULL,
  "name" varchar(255) NOT NULL,
  "display_name" varchar(255),
  "desktop_name" varchar(255),
  "subtitle" varchar(255),
  "short_description" varchar(512),
  "banner" text,
  "screenshots" jsonb,
  "tags" jsonb,
  "sort_order" integer DEFAULT 0 NOT NULL,
  "featured" boolean DEFAULT false NOT NULL,
  "publisher" varchar(255),
  "homepage_url" text,
  "support_url" text,
  "description" text NOT NULL,
  "type" "store_app_type" NOT NULL,
  "category" varchar(128) NOT NULL,
  "icon" text NOT NULL,
  "version" varchar(128) NOT NULL,
  "size" varchar(64) NOT NULL,
  "is_official" boolean DEFAULT false NOT NULL,
  "docker_image" varchar(512),
  "ports" jsonb,
  "volumes" jsonb,
  "env_vars" jsonb,
  "web_port" integer,
  "install_mode" integer DEFAULT 1 NOT NULL,
  "component" jsonb,
  "agent_capabilities" jsonb,
  "bundle_components" jsonb,
  "model_provider" "model_provider",
  "model_id" varchar(255),
  "api_endpoint" text,
  "parameter_size" varchar(64),
  "enabled" boolean DEFAULT true NOT NULL,
  "channel" "app_store_channel" DEFAULT 'stable' NOT NULL,
  "supported_platforms" jsonb,
  "min_client_version" varchar(64),
  "max_client_version" varchar(64),
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "store_apps_id_channel_pk" PRIMARY KEY("id","channel")
);

CREATE TABLE "agent_tool_manifests" (
  "id" serial PRIMARY KEY NOT NULL,
  "uuid" uuid DEFAULT gen_random_uuid() NOT NULL,
  "channel" "app_store_channel" NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "version" varchar(128) NOT NULL,
  "etag" varchar(128),
  "tools" jsonb NOT NULL,
  "tool_rules" jsonb,
  "notes" text,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "ota_configs_channel_unique" ON "ota_configs" USING btree ("channel");
CREATE UNIQUE INDEX "agent_tool_manifests_channel_unique" ON "agent_tool_manifests" USING btree ("channel");
