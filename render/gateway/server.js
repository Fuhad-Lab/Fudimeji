'use strict';

/**
 * Fudimeji API Gateway
 * --------------------
 * A lightweight replacement for Supabase's Envoy/Kong API gateway that runs as
 * a single Render web service. It:
 *
 *   1. Routes the Supabase platform paths to the individual services:
 *        /auth/v1/*      -> GoTrue          (Auth)
 *        /rest/v1/*      -> PostgREST       (auto-REST)
 *        /realtime/v1/*  -> Realtime        (websockets too)
 *        /storage/v1/*   -> Storage API
 *        /functions/v1/* -> Edge Runtime
 *        /pg/*           -> postgres-meta
 *   2. Handles CORS for browser clients (mirrors the upstream Envoy listener).
 *   3. Self-heals the external Postgres (Railway): runs init/init.sql in a
 *      retry loop at boot so the database becomes "Supabase-ready" the moment
 *      it is reachable.
 *   4. Serves a status page at / and machine-readable health at /status.json.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const httpProxy = require('http-proxy');
const { Client } = require('pg');

const PORT = parseInt(process.env.PORT || '10000', 10);
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const DATABASE_URL = process.env.DATABASE_URL || '';
const JWT_SECRET = process.env.JWT_SECRET || '';
const INIT_RETRY_MS = parseInt(process.env.INIT_RETRY_MS || '30000', 10);

const SERVICES = {
  auth: process.env.AUTH_URL || '',
  rest: process.env.REST_URL || '',
  realtime: process.env.REALTIME_URL || '',
  storage: process.env.STORAGE_URL || '',
  functions: process.env.FUNCTIONS_URL || '',
  meta: process.env.META_URL || '',
};

// Path rewrites mirror supabase/docker/volumes/api/envoy/lds.template.yaml
const ROUTES = [
  { prefix: '/auth/v1', target: 'auth', rewrite: (p) => stripPrefix(p, '/auth/v1') },
  { prefix: '/rest/v1', target: 'rest', rewrite: (p) => stripPrefix(p, '/rest/v1') },
  { prefix: '/functions/v1', target: 'functions', rewrite: (p) => stripPrefix(p, '/functions/v1') },
  { prefix: '/storage/v1', target: 'storage', rewrite: (p) => stripPrefix(p, '/storage/v1') },
  { prefix: '/realtime/v1/api', target: 'realtime', rewrite: (p) => stripPrefix(p, '/realtime/v1') },
  { prefix: '/realtime/v1', target: 'realtime', rewrite: (p) => '/socket' + p.slice('/realtime/v1'.length) },
  { prefix: '/pg', target: 'meta', rewrite: (p) => stripPrefix(p, '/pg') },
];

function stripPrefix(p, prefix) {
  const rest = p.slice(prefix.length);
  return rest.startsWith('/') ? rest : '/' + rest;
}

function matchRoute(urlPath) {
  for (const route of ROUTES) {
    if (urlPath === route.prefix || urlPath.startsWith(route.prefix + '/') || urlPath.startsWith(route.prefix + '?')) {
      return route;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// CORS (mirrors the permissive API gateway policy)
// ---------------------------------------------------------------------------
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    [
      'apikey',
      'authorization',
      'content-type',
      'x-client-info',
      'x-supabase-api-version',
      'x-supabase-data-is-fetching',
      'accept-profile',
      'content-profile',
      'prefer',
      'range',
      'x-forwarded-path',
    ].join(','),
  'Access-Control-Expose-Headers': 'Content-Range, X-Total-Count',
  'Access-Control-Max-Age': '86400',
};

function applyCors(res) {
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
}

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------
const proxy = httpProxy.createProxyServer({
  changeOrigin: true,
  secure: true,
  proxyTimeout: 120000,
  timeout: 120000,
});

proxy.on('error', (err, req, res) => {
  const target = req.__fudimejiTarget || 'upstream';
  log(`proxy error [${target}] ${req.method} ${req.url}: ${err.message}`);
  if (res && typeof res.writeHead === 'function' && !res.headersSent) {
    applyCors(res);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        message: `Fudimeji gateway: upstream "${target}" is unreachable — it may be waking up from a free-tier nap. Retry in ~30s.`,
        hint: 'Render free services sleep after 15 minutes of inactivity; the first request re-awakens them.',
      })
    );
  } else if (res && res.destroy) {
    res.destroy();
  }
});

proxy.on('proxyRes', (proxyRes, req, res) => {
  applyCors(res);
  res.setHeader('X-Fudimeji-Gateway', '1');
  const ms = req.__fudimejiStart ? Date.now() - req.__fudimejiStart : null;
  log(`proxied ${req.method} ${req.__fudimejiOriginal || req.url} -> ${req.__fudimejiTarget} [${proxyRes.statusCode}] ${ms ?? '?'}ms`);
});

// ---------------------------------------------------------------------------
// Component health probes (used by the status page)
// ---------------------------------------------------------------------------
const HEALTH_PROBES = {
  auth: { url: SERVICES.auth ? SERVICES.auth.replace(/\/$/, '') + '/health' : '', expect: [200] },
  rest: { url: SERVICES.rest ? SERVICES.rest.replace(/\/$/, '') + '/' : '', expect: [200] },
  realtime: { url: SERVICES.realtime ? SERVICES.realtime.replace(/\/$/, '') + '/healthcheck' : '', expect: [200] },
  storage: { url: SERVICES.storage ? SERVICES.storage.replace(/\/$/, '') + '/status' : '', expect: [200] },
  functions: { url: SERVICES.functions ? SERVICES.functions.replace(/\/$/, '') + '/hello' : '', expect: [200] },
  meta: { url: SERVICES.meta ? SERVICES.meta.replace(/\/$/, '') + '/' : '', expect: [200, 301, 302, 404] },
};

let healthCache = { at: 0, data: {} };

async function probeComponents() {
  if (Date.now() - healthCache.at < 10000) return healthCache.data;
  const entries = await Promise.all(
    Object.entries(HEALTH_PROBES).map(async ([name, probe]) => {
      if (!probe.url) return [name, { status: 'unknown', detail: 'not configured' }];
      const started = Date.now();
      try {
        const res = await fetch(probe.url, {
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
          headers: { 'User-Agent': 'fudimeji-gateway/1.0' },
        });
        return [
          name,
          {
            status: probe.expect.includes(res.status) ? 'healthy' : 'degraded',
            httpStatus: res.status,
            latencyMs: Date.now() - started,
            detail: res.status === 404 && res.headers.get('x-render-routing') === 'no-server'
              ? 'waking up (free tier cold start)'
              : undefined,
          },
        ];
      } catch (err) {
        return [name, { status: 'unreachable', latencyMs: Date.now() - started, detail: err.message }];
      }
    })
  );
  healthCache = { at: Date.now(), data: Object.fromEntries(entries) };
  return healthCache.data;
}

// ---------------------------------------------------------------------------
// Database self-healing init (Railway Postgres -> Supabase-ready)
// ---------------------------------------------------------------------------
const dbState = {
  status: 'idle', // idle | connecting | ready | error
  attempts: 0,
  lastError: null,
  lastAttemptAt: null,
  readyAt: null,
  serverVersion: null,
  checks: null,
};

function parseConnectionString(url) {
  try {
    const u = new URL(url);
    return {
      host: u.hostname,
      port: parseInt(u.port || '5432', 10),
      user: decodeURIComponent(u.username || 'postgres'),
      password: decodeURIComponent(u.password || ''),
      database: (u.pathname || '/postgres').replace(/^\//, ''),
    };
  } catch {
    return null;
  }
}

function escapeSqlLiteral(value) {
  return String(value).replace(/'/g, "''");
}

async function connectAdaptive(connString) {
  // Public Railway proxies require TLS; internal hosts do not. Try SSL first,
  // fall back to plain TCP when the server does not support SSL.
  const attempts = [
    () => new Client({ connectionString: connString, ssl: { rejectUnauthorized: false } }),
    () => new Client({ connectionString: connString, ssl: false }),
  ];
  let lastErr = null;
  for (const make of attempts) {
    const client = make();
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastErr = err;
      try { await client.end(); } catch { /* noop */ }
      const msg = String(err.message || err);
      const sslRelated =
        msg.includes('does not support SSL') ||
        msg.includes('SSL') && (msg.includes('not supported') || msg.includes('off'));
      if (!sslRelated && !msg.includes('connection')) throw err;
    }
  }
  throw lastErr;
}

async function runDbInit() {
  if (!DATABASE_URL) {
    dbState.status = 'error';
    dbState.lastError = 'DATABASE_URL is not configured';
    return;
  }
  const parts = parseConnectionString(DATABASE_URL);
  if (!parts) {
    dbState.status = 'error';
    dbState.lastError = 'DATABASE_URL could not be parsed';
    return;
  }

  dbState.attempts += 1;
  dbState.lastAttemptAt = new Date().toISOString();
  dbState.status = 'connecting';
  let client = null;
  try {
    client = await connectAdaptive(DATABASE_URL);
    const sql = fs
      .readFileSync(path.join(__dirname, 'init', 'init.sql'), 'utf8')
      .replaceAll('{{PASSWORD}}', escapeSqlLiteral(parts.password))
      .replaceAll('{{DB_NAME}}', escapeSqlLiteral(parts.database))
      .replaceAll('{{JWT_SECRET}}', escapeSqlLiteral(JWT_SECRET));
    await client.query(sql);
    dbState.status = 'ready';
    dbState.readyAt = new Date().toISOString();
    dbState.lastError = null;
    log(`database initialized successfully (attempt #${dbState.attempts})`);
    dbState.checks = await verifyDatabase(client).catch(() => null);
  } catch (err) {
    dbState.status = 'error';
    dbState.lastError = String(err.message || err);
    log(`database init failed (attempt #${dbState.attempts}): ${dbState.lastError}`);
  } finally {
    if (client) try { await client.end(); } catch { /* noop */ }
  }
}

async function verifyDatabase(client) {
  const q = async (text) => (await client.query(text)).rows;
  const [
    version, extensions, roles, schemas, publications,
    authTables, storageTables, walLevel, wal2json,
  ] = await Promise.all([
    q(`SELECT version()`),
    q(`SELECT extname FROM pg_extension`),
    q(`SELECT rolname FROM pg_roles`),
    q(`SELECT nspname FROM pg_namespace`),
    q(`SELECT pubname FROM pg_publication`),
    q(`SELECT tablename FROM pg_tables WHERE schemaname = 'auth'`),
    q(`SELECT tablename FROM pg_tables WHERE schemaname = 'storage'`),
    q(`SHOW wal_level`),
    q(`SELECT name, default_version, installed_version FROM pg_available_extensions WHERE name IN ('wal2json','pgoutput')`),
  ]);
  const ext = extensions.map((r) => r.extname);
  const rl = roles.map((r) => r.rolname);
  const sc = schemas.map((r) => r.nspname);
  const requiredRoles = ['authenticator', 'anon', 'authenticated', 'service_role', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_functions_admin'];
  const requiredSchemas = ['auth', 'storage', '_realtime', 'extensions', 'graphql_public'];
  return {
    serverVersion: version[0]?.version?.split(' ').slice(0, 2).join(' ') || null,
    checks: [
      { name: 'extensions (pgcrypto, citext, uuid-ossp)', ok: ['pgcrypto', 'citext', 'uuid-ossp'].every((e) => ext.includes(e)) },
      { name: 'roles (authenticator, anon, authenticated, service_role, admins)', ok: requiredRoles.every((r) => rl.includes(r)) },
      { name: 'schemas (auth, storage, _realtime, extensions, graphql_public)', ok: requiredSchemas.every((s) => sc.includes(s)) },
      { name: 'publication supabase_realtime', ok: publications.some((p) => p.pubname === 'supabase_realtime') },
      { name: 'auth.users table (created by GoTrue on first successful boot)', ok: authTables.some((t) => t.tablename === 'users') },
      { name: 'storage.objects table (created by Storage on first successful boot)', ok: storageTables.some((t) => t.tablename === 'objects') },
    ],
    info: {
      walLevel: walLevel[0]?.wal_level || null,
      wal2jsonAvailable: wal2json.some((w) => w.name === 'wal2json' && w.installed_version),
    },
  };
}

async function dbInitLoop() {
  // Retry forever: when the Railway PUBLIC url replaces the internal hostname,
  // the gateway heals the database on its next attempt without a redeploy.
  for (;;) {
    await runDbInit();
    await new Promise((r) => setTimeout(r, dbState.status === 'ready' ? 300000 : INIT_RETRY_MS));
  }
}

// ---------------------------------------------------------------------------
// Status pages
// ---------------------------------------------------------------------------
async function statusJson() {
  return {
    gateway: { publicUrl: PUBLIC_URL, uptimeSec: Math.round(process.uptime()) },
    components: await probeComponents(),
    database: {
      configuredHost: parseConnectionString(DATABASE_URL)?.host || null,
      ...dbState,
    },
    routes: ROUTES.map((r) => ({ prefix: r.prefix, service: r.target, target: SERVICES[r.target] })),
    checkedAt: new Date().toISOString(),
  };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function statusHtml() {
  const data = await statusJson();
  const badge = (status) => {
    const cls = status === 'healthy' || status === 'ready' ? 'ok' : status === 'degraded' || status === 'connecting' ? 'warn' : 'bad';
    return `<span class="badge ${cls}">${esc(status)}</span>`;
  };
  const comps = Object.entries(data.components)
    .map(
      ([name, c]) => `<tr><td><code>/…${name === 'meta' ? 'pg' : name === 'auth' ? 'auth/v1' : name === 'rest' ? 'rest/v1' : name + '/v1'}</code></td>
      <td>${esc(name)}</td><td>${badge(c.status)}</td><td>${esc(c.httpStatus ?? '—')}</td><td>${esc(c.latencyMs ?? '—')} ms</td>
      <td class="dim">${esc(c.detail ?? '')}</td></tr>`
    )
    .join('');
  const dbChecks = (data.database.checks?.checks || [])
    .map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'} ${esc(c.name)}</li>`)
    .join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fudimeji Gateway — status</title>
<meta http-equiv="refresh" content="15">
<style>
  :root { color-scheme: dark; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background: #0b0f14; color: #e6edf3; margin: 0; padding: 40px 20px; }
  .wrap { max-width: 880px; margin: 0 auto; }
  h1 { font-size: 1.6rem; margin: 0 0 4px; } h2 { font-size: 1.05rem; margin: 28px 0 10px; color: #9fb0c0; text-transform: uppercase; letter-spacing: .08em; }
  .sub { color: #8b98a5; margin: 0 0 24px; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #1c2630; }
  th { color: #9fb0c0; font-weight: 600; }
  code { color: #7ee2b8; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: .75rem; font-weight: 600; }
  .badge.ok { background: #0f3d2a; color: #4ade80; } .badge.warn { background: #3d320f; color: #fbbf24; } .badge.bad { background: #3d1414; color: #f87171; }
  .dim { color: #7d8b98; font-size: .8rem; }
  ul { list-style: none; padding: 0; } li { padding: 4px 0; }
  li.ok { color: #4ade80; } li.bad { color: #f87171; }
  .card { background: #101721; border: 1px solid #1c2630; border-radius: 12px; padding: 16px 18px; margin: 12px 0; }
  .kv { display: grid; grid-template-columns: 220px 1fr; gap: 4px 12px; font-size: .9rem; }
  .kv span:nth-child(odd) { color: #9fb0c0; }
  footer { margin-top: 36px; color: #66727e; font-size: .8rem; }
</style></head><body><div class="wrap">
<h1>Fudimeji Gateway</h1>
<p class="sub">Self-hosted Supabase stack · Render services · Railway Postgres</p>
<h2>Components</h2>
<table><tr><th>Route</th><th>Service</th><th>Status</th><th>HTTP</th><th>Latency</th><th>Detail</th></tr>${comps}</table>
<h2>Database</h2>
<div class="card"><div class="kv">
<span>Configured host</span><span><code>${esc(data.database.configuredHost)}</code></span>
<span>Init status</span><span>${badge(data.database.status)}</span>
<span>Attempts</span><span>${esc(data.database.attempts)}</span>
<span>Last attempt</span><span>${esc(data.database.lastAttemptAt ?? '—')}</span>
<span>Ready since</span><span>${esc(data.database.readyAt ?? '—')}</span>
<span>Last error</span><span class="dim">${esc(data.database.lastError ?? 'none')}</span>
<span>Server</span><span>${esc(data.database.checks?.serverVersion ?? '—')}</span>
<span>wal_level / wal2json</span><span>${esc(data.database.checks?.info?.walLevel ?? '—')} / ${data.database.checks?.info?.wal2jsonAvailable ? 'installed' : 'not installed'}</span>
</div>${dbChecks ? `<ul style="margin-top:12px">${dbChecks}</ul>` : ''}</div>
<h2>Routes</h2>
<table><tr><th>Prefix</th><th>Service</th><th>Upstream</th></tr>
${data.routes.map((r) => `<tr><td><code>${esc(r.prefix)}</code></td><td>${esc(r.service)}</td><td class="dim">${esc(r.target)}</td></tr>`).join('')}</table>
<footer>Checked at ${esc(data.checkedAt)} · auto-refresh 15s · <a style="color:#7ee2b8" href="/status.json">status.json</a></footer>
</div></body></html>`;
}

function log(msg) {
  console.log(`[fudimeji-gateway] ${msg}`);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'OPTIONS') {
    applyCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (urlPath === '/' || urlPath === '/status' || urlPath === '/status.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(await statusHtml());
    return;
  }
  if (urlPath === '/status.json' || urlPath === '/healthz') {
    const payload = await statusJson();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload, null, 2));
    return;
  }

  const route = matchRoute(urlPath);
  if (!route) {
    applyCors(res);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found. See /status.json for the gateway map.' }));
    return;
  }

  const target = SERVICES[route.target];
  if (!target) {
    applyCors(res);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `Upstream "${route.target}" is not configured on this gateway.` }));
    return;
  }

  const rewritten = route.rewrite(req.url);
  req.url = rewritten;
  req.__fudimejiTarget = route.target;
  req.__fudimejiOriginal = urlPath;
  req.__fudimejiStart = started;
  proxy.web(req, res, { target });
});

// Websocket pass-through (Realtime)
server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '/').split('?')[0];
  const route = matchRoute(urlPath);
  const target = route ? SERVICES[route.target] : null;
  if (route && target) {
    req.url = route.rewrite(req.url);
    req.__fudimejiTarget = route.target;
    log(`websocket upgrade ${urlPath} -> ${route.target}`);
    proxy.ws(req, socket, head, { target });
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  log(`listening on :${PORT} (public ${PUBLIC_URL})`);
  log(`routes: ${ROUTES.map((r) => `${r.prefix}->${r.target}`).join(', ')}`);
  if (DATABASE_URL) {
    const parts = parseConnectionString(DATABASE_URL);
    log(`database target: ${parts?.host}:${parts?.port}/${parts?.database}`);
    dbInitLoop();
  } else {
    log('DATABASE_URL not set — database init disabled');
  }
});
