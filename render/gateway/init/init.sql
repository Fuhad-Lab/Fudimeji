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

-- Storage/GoTrue/Functions connect as their admin roles and SET ROLE per
-- request based on the JWT (anon / authenticated / service_role) — they must
-- be members of those roles or authorization fails with
-- "permission denied to set role" (SQLSTATE 42501).
GRANT anon, authenticated, service_role TO supabase_storage_admin;
GRANT anon, authenticated, service_role TO supabase_auth_admin;
GRANT anon, authenticated, service_role TO supabase_functions_admin;

-- ---------------------------------------------------------------------------
-- 3. Schemas
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_auth_admin;
CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION supabase_storage_admin;
-- realtime's INTERNAL repo tables (tenants/extensions/feature_flags/migrations)
CREATE SCHEMA IF NOT EXISTS _realtime;
-- realtime's TENANT migrations run with Ecto prefix "realtime" and expect the
-- schema to pre-exist (Ecto does not create it) — created by the
-- supabase/postgres image upstream.
CREATE SCHEMA IF NOT EXISTS realtime;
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
-- 7. JWT helper functions used by RLS policies (auth.uid/role/email/jwt)
--
--    IMPORTANT (gotrue compatibility): GoTrue creates AND OWNS all four
--    auth.* helper functions through its own migrations:
--      * 00_init_auth_schema.up.sql              → auth.uid(), auth.role()
--      * 20211124214934_update_auth_functions    → uid/role/email/jwt (hybrid
--        impl reading request.jwt.claim.* with request.jwt.claims fallback —
--        correct for PostgREST v12+ with db-use-legacy-gucs = false)
--    Creating ANY of them here first (as the postgres user) makes those
--    migrations abort with "must be owner of function ..." (SQLSTATE 42501).
--    Therefore this init must NOT define auth.* functions at all.
-- ---------------------------------------------------------------------------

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
