-- Fudimeji — Supabase stack initialization for an EXTERNAL Postgres (Railway)
-- Replicates the essential init performed by the supabase/postgres image
-- (roles, schemas, grants, JWT helpers, realtime publication).
-- Run as the postgres superuser. Idempotent: safe to re-run.
--
-- Template variables (replaced by the runner before execution):
--   {{PASSWORD}}    Postgres password shared by the stack roles
--   {{DB_NAME}}     Database name (e.g. railway)
--   {{JWT_SECRET}}  HS256 secret shared by GoTrue / PostgREST / Realtime / Storage / Edge Functions

-- ---------------------------------------------------------------------------
-- 1. Extensions (vanilla Postgres contrib; Supabase image puts these in "extensions")
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- ---------------------------------------------------------------------------
-- 2. Roles (normally baked into the supabase/postgres image)
-- ---------------------------------------------------------------------------
DO $fudimeji$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    EXECUTE format('CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD %L', '{{PASSWORD}}');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'CREATE ROLE anon NOLOGIN NOINHERIT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'CREATE ROLE authenticated NOLOGIN NOINHERIT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    EXECUTE format('CREATE ROLE supabase_auth_admin LOGIN NOINHERIT PASSWORD %L', '{{PASSWORD}}');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN
    EXECUTE format('CREATE ROLE supabase_storage_admin LOGIN NOINHERIT PASSWORD %L', '{{PASSWORD}}');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_functions_admin') THEN
    EXECUTE format('CREATE ROLE supabase_functions_admin LOGIN NOINHERIT PASSWORD %L', '{{PASSWORD}}');
  END IF;
END
$fudimeji$;

-- Keep passwords in sync on re-runs (mirrors upstream volumes/db/roles.sql)
ALTER ROLE authenticator PASSWORD '{{PASSWORD}}';
ALTER ROLE supabase_auth_admin PASSWORD '{{PASSWORD}}';
ALTER ROLE supabase_storage_admin PASSWORD '{{PASSWORD}}';
ALTER ROLE supabase_functions_admin PASSWORD '{{PASSWORD}}';

-- authenticator switches (SET ROLE) into these at request time, driven by JWT claims
GRANT anon TO authenticator;
GRANT authenticated TO authenticator;
GRANT service_role TO authenticator;

-- ---------------------------------------------------------------------------
-- 3. Schemas
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_auth_admin;
CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION supabase_storage_admin;
CREATE SCHEMA IF NOT EXISTS _realtime;
CREATE SCHEMA IF NOT EXISTS graphql_public;

-- ---------------------------------------------------------------------------
-- 4. Grants on schemas
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role, authenticator;
GRANT USAGE ON SCHEMA graphql_public TO anon, authenticated, service_role, authenticator;
GRANT USAGE ON SCHEMA auth, storage TO anon, authenticated, service_role, authenticator;

-- ---------------------------------------------------------------------------
-- 5. Role defaults (search paths)
-- ---------------------------------------------------------------------------
ALTER ROLE authenticator SET search_path = 'public', 'extensions';
ALTER ROLE supabase_auth_admin SET search_path = 'auth', 'extensions', 'public';
ALTER ROLE supabase_storage_admin SET search_path = 'storage', 'extensions', 'public';

-- ---------------------------------------------------------------------------
-- 6. Database-level settings (mirrors upstream volumes/db/jwt.sql)
-- ---------------------------------------------------------------------------
ALTER DATABASE "{{DB_NAME}}" SET "app.settings.jwt_secret" TO '{{JWT_SECRET}}';
ALTER DATABASE "{{DB_NAME}}" SET "app.settings.jwt_exp" TO '3600';

-- ---------------------------------------------------------------------------
-- 7. JWT helper functions used by RLS policies
--
--    IMPORTANT (gotrue compatibility):
--    * auth.uid() and auth.role() are created by GoTrue's own first migration
--      (00_init_auth_schema.up.sql) which runs as supabase_auth_admin. Creating
--      them here first (as the postgres user) makes that migration abort with
--      "must be owner of function uid" (SQLSTATE 42501). DO NOT create them
--      here — after GoTrue migrates, they are (re)defined with a claims-based
--      implementation that matches PostgREST v12+ non-legacy GUCs.
--    * auth.jwt() and auth.email() are NOT part of GoTrue's migrations, so we
--      create them — but ONLY when missing. Never CREATE OR REPLACE here: that
--      would silently flip ownership back to postgres on every re-run.
--    * They read "request.jwt.claims", the GUC PostgREST v12+ always sets
--      (correct for db-use-legacy-gucs = false).
-- ---------------------------------------------------------------------------
DO $fudimeji$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'auth' AND p.proname = 'jwt'
  ) THEN
    EXECUTE $fn$CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $body$SELECT NULL::jsonb || COALESCE(current_setting('request.jwt.claims', true)::jsonb, '{}'::jsonb)$body$$fn$;
  END IF;
END
$fudimeji$;

DO $fudimeji$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = 'auth' AND p.proname = 'email'
  ) THEN
    EXECUTE $fn$CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS $body$SELECT auth.jwt() ->> 'email'$body$$fn$;
  END IF;
END
$fudimeji$;

-- ---------------------------------------------------------------------------
-- 8. Realtime publication (postgres-changes listens on this)
-- ---------------------------------------------------------------------------
DO $fudimeji$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime FOR ALL TABLES;
  END IF;
END
$fudimeji$;
