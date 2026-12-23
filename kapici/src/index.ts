// Login: Claude -> consent page -> GitHub sign-in -> only OWNER_ID gets a token for /mcp.
import {
  AuthorizationError, CimdFetchError, OAuthProvider, authorizationErrorRedirect, type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { handleMcp, type McpEnv } from "./mcp.ts";

interface Env extends McpEnv {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_ID: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GITHUB_WEB?: string; // tests only
  EXTRA_REDIRECT_HOST?: string; // tests only
}

const SCOPE = "hafiza";
const GRANTED = [SCOPE, "offline_access"]; // offline_access: stay signed in without asking again every hour
const CLIENT_HOSTS = ["claude.ai", "claude.com"];
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function page(title: string, body: string, status = 200, headers = new Headers()) {
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("referrer-policy", "no-referrer");
  return new Response(`<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>body{font:17px/1.5 system-ui;max-width:28rem;margin:12vh auto;padding:0 1.2rem;color-scheme:light dark}
button{font:inherit;padding:.6rem 1.1rem;margin-right:.5rem}</style><h1>${title}</h1>${body}</html>`, { status, headers });
}

async function authorize(request: Request, env: Env, origin: string): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "GET") {
    const auth = await oauth.parseAuthRequest(request);
    const host = new URL(auth.redirectUri).hostname;
    if (!CLIENT_HOSTS.includes(host) && host !== env.EXTRA_REDIRECT_HOST) {
      return page("Bağlantı reddedildi", "<p>Bu bağlayıcı yalnızca Claude ile çalışır.</p>", 403);
    }
    const details = await oauth.describeConsent(auth);
    const consent = await oauth.beginConsent(auth);
    return page("Hafızana bağlansın mı?", `<p><strong>${escape(details.clientName)}</strong> notlarını okuyabilecek ve gelen kutusuna yeni not ekleyebilecek. Var olan notları değiştiremez.</p>
<p>Erişim şu adrese verilecek: <strong>${escape(details.redirectHost)}</strong>. Bağlantıyı şu anda sen başlatmadıysan reddet.</p>
<form method="post"><input type="hidden" name="handle" value="${escape(consent.handle)}">
<button name="decision" value="approve">GitHub ile devam et</button><button name="decision" value="deny">Reddet</button></form>`, 200, consent.headers);
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    return new Response(null, { status: 302, headers: (await oauth.denyConsent(request, handle)).headers });
  }
  const approved = await oauth.approveConsent(request, handle, { scope: GRANTED });
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  const url = new URL((env.GITHUB_WEB ?? "https://github.com") + "/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID, redirect_uri: `${origin}/callback`, state, allow_signup: "false",
    code_challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))), code_challenge_method: "S256",
  }).toString(); // no scope: only the public profile, enough to know who signed in
  headers.set("location", url.href);
  return new Response(null, { status: 302, headers });
}

async function callback(request: Request, env: Env, origin: string): Promise<Response> {
  const { request: original, data, headers } = await env.OAUTH_PROVIDER.finishUpstream<{ verifier: string }>(request);
  const deny = () => {
    headers.set("location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  };
  const code = new URL(request.url).searchParams.get("code");
  if (!code) return deny();
  const tokenRes = await fetch((env.GITHUB_WEB ?? "https://github.com") + "/login/oauth/access_token", {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code,
      redirect_uri: `${origin}/callback`, code_verifier: data.verifier,
    }),
  });
  const token = ((await tokenRes.json().catch(() => ({}))) as { access_token?: string }).access_token;
  if (!token) return deny();
  const userRes = await fetch((env.GITHUB_API ?? "https://api.github.com") + "/user", {
    headers: { authorization: `Bearer ${token}`, "user-agent": "hafiza-baglayici" },
  });
  const id = ((await userRes.json().catch(() => ({}))) as { id?: number }).id;
  if (!userRes.ok || !id || String(id) !== env.OWNER_ID) return deny();
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: original, userId: String(id), metadata: {}, scope: GRANTED, props: { userId: String(id) },
  });
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
}

const makeProvider = (origin: string) => new OAuthProvider<Env>({
  apiRoute: "/mcp",
  apiHandler: {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
      const { userId } = (ctx as unknown as { props: { userId?: string } }).props;
      if (userId !== env.OWNER_ID) return new Response(null, { status: 403 });
      return handleMcp(request, env);
    },
  } as any,
  defaultHandler: {
    async fetch(request: Request, env: Env) {
      const { pathname } = new URL(request.url);
      try {
        if (pathname === "/authorize") return await authorize(request, env, origin);
        if (pathname === "/callback" && request.method === "GET") return await callback(request, env, origin);
      } catch (error) {
        if (error instanceof AuthorizationError && error.redirectTo) {
          const host = new URL(error.redirectTo).hostname;
          if (CLIENT_HOSTS.includes(host)) return Response.redirect(error.redirectTo, 302);
        }
        if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
          return page("Bağlantı tamamlanamadı", "<p>İstek geçersiz veya süresi dolmuş. Claude'dan yeniden başlat.</p>", 400);
        }
        throw error;
      }
      return new Response("Not found", { status: 404 });
    },
  } as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: GRANTED,
  requiredScopes: [SCOPE],
  resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
});

const providers = new Map<string, OAuthProvider<Env>>();
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { origin } = new URL(request.url);
    let provider = providers.get(origin);
    if (!provider) providers.set(origin, (provider = makeProvider(origin)));
    return provider.fetch(request, env, ctx);
  },
};
