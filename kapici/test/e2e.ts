// Runs the real Worker in workerd against a fake GitHub: login, tokens, tools, and what must be refused.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fakeGitHub, state, writes } from "./fake-github.ts";

const base = "http://localhost:8799", gh = "http://127.0.0.1:8798";
const server = await fakeGitHub(8798);
const vars = { OWNER_ID: "4242", OWNER_LOGIN: "sahip", GITHUB_API: gh, GITHUB_WEB: gh, GITHUB_TOKEN: "repo-token", GITHUB_CLIENT_ID: "cid", GITHUB_CLIENT_SECRET: "sec", EXTRA_REDIRECT_HOST: "localhost" };
const dev = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--config", "wrangler.ornek.jsonc", "--port", "8799", "--persist-to", mkdtempSync(join(tmpdir(), "hb-")),
  ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
let log = ""; dev.stdout.on("data", (d) => (log += d)); dev.stderr.on("data", (d) => (log += d));

const register = async (redirect: string) => (await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "<b>Claude</b>", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) })).json() as any;
const cookies = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

async function login(redirect: string, { cookie = true } = {}) {
  const { client_id } = await register(redirect);
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s1", scope: "hafiza", resource: base + "/mcp",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const consent = await fetch(`${base}/authorize?${q}`);
  const html = await consent.text();
  if (consent.status !== 200) return { status: consent.status };
  assert.ok(!html.includes("<b>Claude</b>"), "client name is escaped");
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
  const post = await fetch(base + "/authorize", { method: "POST", redirect: "manual", headers: { cookie: cookie ? cookies(consent) : "" }, body: new URLSearchParams({ handle, decision: "approve" }) });
  if (post.status !== 302) return { status: post.status };
  const upstream = new URL(post.headers.get("location")!);
  assert.equal(upstream.origin, gh);
  assert.equal(upstream.searchParams.get("scope"), null);
  const back = await fetch(`${base}/callback?code=c&state=${upstream.searchParams.get("state")}`, { redirect: "manual", headers: { cookie: cookies(post) } });
  const loc = new URL(back.headers.get("location")!);
  const code = loc.searchParams.get("code");
  if (!code) return { status: back.status, error: loc.searchParams.get("error") };
  const token = await (await fetch(base + "/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri: redirect, code_verifier: verifier, resource: base + "/mcp" }) })).json() as any;
  return { status: 200, token };
}

try {
  for (let i = 0; !(await fetch(base + "/x", { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)); i++) if (i > 100 || /Build failed|\[ERROR\]/.test(log)) throw new Error("the Worker did not start"); else await new Promise((r) => setTimeout(r, 250));
  const cb = "http://localhost:9999/cb";

  assert.equal((await fetch(base + "/mcp", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(base + "/mcp", { method: "POST", body: "{}", headers: { authorization: "Bearer a:b:c" } })).status, 401);
  assert.equal((await login("https://evil.example/cb")).status, 403);
  assert.equal((await login(cb, { cookie: false })).status, 400);
  assert.equal((await login("https://claude.ai/api/mcp/auth_callback")).status, 200);
  state.userId = 1;
  assert.equal((await login(cb)).error, "access_denied");
  state.userId = 4242;
  console.log("ok: anonymous, forged token, other site, other browser and other GitHub user are refused");

  const { token } = await login(cb);
  assert.ok(token.access_token && token.refresh_token, JSON.stringify(token));
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${token.access_token}` } } }));
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["hafizada_ara", "not_oku", "notlari_listele", "not_ekle"]);
  const call = async (name: string, args: object) => { const r: any = await client.callTool({ name, arguments: args as any }); return { err: !!r.isError, text: r.content[0].text as string }; };
  assert.match((await call("hafizada_ara", { alan: "kisisel", sorgu: "ecc senkron" })).text, /20-Bilgi\/ECC\.md/);
  assert.match((await call("not_oku", { alan: "kisisel", yol: "ECC" })).text, /senkronlu/);
  for (const yol of [".claude/settings.json", "../../x", "CLAUDE.md"]) assert.ok((await call("not_oku", { alan: "kisisel", yol })).err);
  assert.ok((await call("not_oku", { alan: "constructor", yol: "ECC" })).err);

  const saved = await call("not_ekle", { alan: "kisisel", baslik: "../.claude/hooks/x.py", icerik: "Tevkifat notu: çğıöşü İ" });
  assert.ok(!saved.err, saved.text);
  assert.match(writes[0].path, /^\/repos\/sahip\/private-notlarin\/contents\/00-Gelen\/[^/]+\.md$/);
  assert.match(Buffer.from(writes[0].body.content, "base64").toString("utf8"), /Tevkifat notu: çğıöşü İ/);
  assert.equal(writes[0].body.sha, undefined);
  assert.equal(writes[0].auth, "Bearer repo-token");
  assert.ok((await call("not_ekle", { alan: "kisisel", baslik: "x", icerik: "parola" + ": abcd1234" })).err);
  assert.equal(writes.length, 1);
  console.log("ok: tools work, writes land only in the inbox");
} catch (e) { console.error(log.slice(-3000)); throw e; }
finally {
  server.close(); server.closeAllConnections();
  if (process.platform === "win32") execSync(`taskkill /pid ${dev.pid} /T /F`, { stdio: "ignore" }); else dev.kill();
}
