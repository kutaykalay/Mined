// Stands in for GitHub: fixtures by default, or real notes (read-only, through `gh`) with real=true.
import http from "node:http";
import { spawn } from "node:child_process";

export const writes: { path: string; body: any; auth?: string }[] = [];
export const state = { userId: 4242, real: false };
const tree = (name: string, text: string) => ({ entries: [{ name, object: { text } }] });

export const fakeGitHub = (port: number) => new Promise<http.Server>((ready) => {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.url === "/graphql" && state.real) {
        const gh = spawn("gh", ["api", "graphql", "--input", "-"]);
        res.writeHead(200, { "content-type": "application/json" });
        gh.stdout.pipe(res);
        return void gh.stdin.end(raw);
      }
      if (req.url === "/graphql") return send(200, { data: { repository: { f0: null, f2: tree("ECC.md", "ECC kayıtları senkronlu.") } } });
      if (req.url === "/login/oauth/access_token") return send(200, { access_token: "user-token" });
      if (req.url === "/user") return send(200, { id: state.userId });
      if (req.method === "PUT") {
        const path = decodeURIComponent(req.url!);
        if (writes.some((w) => w.path === path)) return send(422, {});
        writes.push({ path, body: JSON.parse(raw), auth: req.headers.authorization });
        return send(201, {});
      }
      send(404, {});
    });
  }).listen(port, "127.0.0.1", () => ready(server));
});
