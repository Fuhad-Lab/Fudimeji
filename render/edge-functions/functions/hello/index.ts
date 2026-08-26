// Fudimeji "hello" edge function — smoke test for the Edge Runtime service.
//
// Invoke through the gateway:
//   curl 'https://<gateway>/functions/v1/hello?name=Fudimeji'
//   curl 'https://<gateway>/functions/v1/hello' -H 'Authorization: Bearer <anon key>'
//
// (VERIFY_JWT is disabled on this deployment, matching upstream's default
// FUNCTIONS_VERIFY_JWT=false, so the key is optional.)

// Setup type definitions for built-in Supabase Runtime APIs
import "@supabase/functions-js/edge-runtime.d.ts";

console.log("Hello from Fudimeji Edge Functions!");

function maskUrl(raw: string | undefined): string {
  if (!raw) return "not configured";
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "invalid";
  }
}

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const name = url.searchParams.get("name") ?? "Fudimeji";
    const payload = {
      message: `Hello from Edge Functions! — greetings from ${name}`,
      stack: "Fudimeji (self-hosted Supabase) on Render + Railway Postgres",
      runtime: {
        supabaseUrl: maskUrl(Deno.env.get("SUPABASE_URL")),
        databaseHost: maskUrl(Deno.env.get("SUPABASE_DB_URL")),
      },
      request: {
        method: req.method,
        path: url.pathname,
        authorized: Boolean(req.headers.get("authorization")),
      },
      timestamp: new Date().toISOString(),
    };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  },
};
