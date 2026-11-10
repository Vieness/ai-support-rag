#!/bin/sh
# Runs once, on first start with an empty data volume.
# Creates databases and roles. Table-level grants live in db/migrations (stage 2).
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
-- n8n internal state
CREATE ROLE n8n LOGIN PASSWORD '${N8N_DB_PASSWORD}';
CREATE DATABASE n8n OWNER n8n;

-- Application database
CREATE ROLE support_owner LOGIN PASSWORD '${SUPPORT_OWNER_PASSWORD}';   -- migrations only
CREATE ROLE support_app   LOGIN PASSWORD '${SUPPORT_APP_PASSWORD}';     -- n8n workflows (read/write)
CREATE ROLE support_agent LOGIN PASSWORD '${SUPPORT_AGENT_PASSWORD}';   -- AI agent tools (read-only, limited tables)
CREATE ROLE support_ui    LOGIN PASSWORD '${SUPPORT_UI_PASSWORD}';      -- Appsmith (read-only; writes go via n8n webhooks)
CREATE DATABASE support OWNER support_owner;
REVOKE ALL ON DATABASE support FROM PUBLIC;
GRANT CONNECT ON DATABASE support TO support_app, support_agent, support_ui;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname support <<SQL
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO support_owner;
SQL
