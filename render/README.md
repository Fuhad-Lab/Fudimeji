# Fudimeji — Render deployment layer

This directory contains everything required to run the **Fudimeji** stack
(a self-hosted Supabase, renamed and redeployed) on **Render web services**
with **PostgreSQL hosted on Railway**.

## Architecture

```
                                    ┌─────────────────────────────┐
        supabase-js / curl /        │   fudimeji-gateway          │
        Studio dashboard  ────────► │   (render/gateway, Node)    │
                                    │   /auth/v1/*   ─┐           │
                                    │   /rest/v1/*    │           │
                                    │   /realtime/v1/*│ (WS too)  │
                                    │   /storage/v1/* │           │
                                    │   /functions/v1/*           │
                                    │   /pg/*         │           │
                                    └─────────────────┼───────────┘
                        ┌──────────────┬─────────────┼──────────────┐
                        ▼              ▼             ▼              ▼
                 fudimeji-auth   fudimeji-rest  fudimeji-realtime  fudimeji-storage
                 supabase/       postgrest/     supabase/          supabase/
                 gotrue:v2.189.0 postgrest:     realtime:          storage-api:
                                 v14.12         v2.102.3           v1.60.4
                        │              │             │              │
                        └──────────────┴──────┬──────┴──────────────┘
                                                ▼
                                   fudimeji-functions
                                   (render/edge-functions,
                                    supabase/edge-runtime:v1.74.0)
                                                │
        fudimeji-studio + fudimeji-meta         │
        (already deployed, image-backed)        │
                                                ▼
                            ┌────────────────────────────────┐
                            │  Railway PostgreSQL            │
                            │  postgres.railway.internal     │
                            │  (use the PUBLIC proxy URL for │
                            │   cross-cloud connectivity)    │
                            └────────────────────────────────┘
```

## Why a custom gateway?

Upstream Supabase routes all client traffic through Envoy (or Kong). Render free
services cannot share a Docker network, so this stack replaces it with a tiny
Node gateway (`render/gateway`) that:

- rewrites the platform paths exactly like the upstream Envoy listener
  (`/auth/v1/signup` → GoTrue `/signup`, `/realtime/v1/websocket` →
  Realtime `/socket/websocket`, etc.),
- passes websocket upgrades through (Realtime),
- answers CORS preflights like the upstream gateway,
- **self-heals the Railway database**: on boot (and every 30s until it
  succeeds) it runs `gateway/init/init.sql`, which turns a vanilla Postgres
  into a "Supabase-ready" one (roles, schemas, grants, JWT helpers,
  `supabase_realtime` publication) — the equivalent of what the
  `supabase/postgres` image bakes in.

## Railway connectivity — important

`postgres.railway.internal` only resolves **inside Railway's private network**.
Render services and this repo's tooling are outside that network, so services
must be pointed at the **public** Railway proxy URL instead:

1. Railway dashboard → your PostgreSQL service → **Connect**
2. Copy the **Public** connection string
   (`postgresql://postgres:…@…proxy.rlwy.net:PORT/railway`)
3. Update `DATABASE_URL`-style env vars on the Render services (or use the
   Fudimeji console's *Apply to all services* action, which does it for you).

## Services & images

| Render service        | Source                                       | Port | Role                        |
| --------------------- | -------------------------------------------- | ---- | --------------------------- |
| fudimeji-gateway      | `render/gateway` (Docker build)              | 10000 | API gateway + DB self-heal |
| fudimeji-auth         | `supabase/gotrue:v2.189.0`                   | 9999 | Auth (GoTrue)              |
| fudimeji-rest         | `postgrest/postgrest:v14.12`                 | 3000 | auto-REST (PostgREST)      |
| fudimeji-realtime     | `supabase/realtime:v2.102.3`                 | 4000 | Realtime (WS)              |
| fudimeji-storage      | `supabase/storage-api:v1.60.4`               | 5000 | Storage                    |
| fudimeji-functions    | `render/edge-functions` (Docker build)       | 9000 | Edge Functions             |
| fudimeji-studio       | `supabase/studio`                            | 3000 | Dashboard (pre-existing)   |
| fudimeji-meta         | `supabase/postgres-meta`                     | 8080 | DB management API          |

Realtime resolves its tenant from the **first label of the Host header**, so the
service is deployed as `fudimeji-realtime.onrender.com` with
`SELF_HOST_TENANT_NAME=fudimeji-realtime` — the seeded tenant then matches the
host the gateway forwards.

Image transformations in Storage are disabled (`ENABLE_IMAGE_TRANSFORMATION=false`):
upstream runs `imgproxy` next to Storage with a **shared volume**, which is not
possible across separate Render services. Uploads, downloads, signed URLs and
the S3 protocol endpoint all work normally.

## Database bootstrap

`gateway/init/init.sql` (idempotent) creates:

- extensions `pgcrypto`, `citext`, `uuid-ossp` in schema `extensions`
- roles `authenticator`, `anon`, `authenticated`, `service_role`,
  `supabase_auth_admin`, `supabase_storage_admin`, `supabase_functions_admin`
- schemas `auth`, `storage`, `_realtime`, `graphql_public`
- RLS helpers `auth.uid()`, `auth.role()`, `auth.jwt()`, `auth.email()`
- publication `supabase_realtime`

GoTrue and Storage run their own migrations on first successful boot, which
creates `auth.users` and `storage.objects` afterwards.

## Lineage

`Fudimeji` is a renamed deployment of the open-source
[supabase/supabase](https://github.com/supabase/supabase) stack
(Apache-2.0). The name blends **Fu**had + Ola**dimeji**. This render layer
mirrors `supabase/docker/docker-compose.yml` (image versions, env vars, Envoy
routing) as closely as a multi-cloud free-tier deployment allows.
