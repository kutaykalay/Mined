// Everything the connector can touch is decided here, in code, not in a prompt:
// it reads .md files in the listed folders only, and it can only create new files in one inbox folder.

export interface GitHubEnv {
  GITHUB_TOKEN: string;
  OWNER_LOGIN: string;
  AREAS: Record<string, AreaConfig>;
  TIME_ZONE?: string;
  GITHUB_API?: string; // tests only
}

export interface AreaConfig {
  repo: string; // private GitHub repo that holds the notes
  aciklama: string; // told to Claude, so it picks the right area
  gelen: string; // the only folder new notes can be created in
  klasorler: string[]; // the only folders that can be read
  dil?: "tr" | "en"; // language of the frontmatter keys
}
export type Area = string;

/** The areas come from wrangler.jsonc; a mistake there must not open up hidden or parent folders. */
export function areaOf(env: Pick<GitHubEnv, "AREAS">, area: unknown): AreaConfig {
  if (typeof area !== "string" || !Object.hasOwn(env.AREAS, area)) {
    throw new UserError(`alan şunlardan biri olmalı: ${Object.keys(env.AREAS).join(", ")}`);
  }
  const config = env.AREAS[area];
  if (![config.gelen, ...config.klasorler].every((f) => /^[\p{L}\p{N}_][\p{L}\p{N} _-]*$/u.test(f)) || !/^[\w.-]+$/.test(config.repo)) {
    throw new Error(`invalid folder or repo name in area ${area}`);
  }
  return config;
}

const frontmatter = (dil: AreaConfig["dil"], day: string) => dil === "en"
  ? `type: phone-note\nstatus: unprocessed\nsource: claude-chat\ncreated: ${day}`
  : `tur: telefon-notu\ndurum: islenmedi\nkaynak: claude-chat\nolusturma: ${day}`;

export class UserError extends Error {}

export interface Page { path: string; text: string; folded: string; name: string }

const FOLD: Record<string, string> = { ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u", â: "a", î: "i", û: "u" };
export const fold = (s: string) =>
  s.replace(/İ/g, "i").toLowerCase().replace(/[çğıöşüâîû]/g, (c) => FOLD[c]);

async function github(env: GitHubEnv, path: string, method: string, body: unknown): Promise<Response> {
  return fetch((env.GITHUB_API ?? "https://api.github.com") + path, {
    method,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "hafiza-baglayici",
    },
    body: JSON.stringify(body),
  });
}

interface Entry { name: string; object: { text?: string | null; entries?: Entry[] } | null }

export function collect(folder: string, entries: Entry[], out: Page[] = []): Page[] {
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const path = `${folder}/${e.name}`;
    if (e.object?.entries) collect(path, e.object.entries, out);
    else if (e.name.endsWith(".md") && typeof e.object?.text === "string") {
      out.push({ path, text: e.object.text, folded: fold(e.object.text), name: fold(path) });
    }
  }
  return out;
}

const cache = new Map<Area, { at: number; pages: Page[] }>();
const CACHE_MS = 60_000;

const NO_ACCESS = "GitHub'dan notlar okunamadı. Anahtarın süresi dolmuş veya bu repoya izni olmayabilir.";
const BUSY = "GitHub şu an cevap veremedi, birkaç kez denendi. Bir dakika sonra tekrar dene.";
type Folders = Record<string, { entries?: Entry[] } | null>;

/** Reads folders in one GraphQL request. null: a passing GitHub error, worth another try. */
async function fetchFolders(env: GitHubEnv, name: string, folders: string[]): Promise<Page[] | null> {
  const blob = "... on Blob { text }";
  const tree = (inner: string) => `... on Tree { entries { name object { ${blob} ${inner} } } }`;
  const fields = folders.map((f, i) => `f${i}: object(expression: "HEAD:${f}") { ${tree(tree(""))} }`).join("\n");
  const res = await github(env, "/graphql", "POST", {
    query: `query($o: String!, $r: String!) { repository(owner: $o, name: $r) { ${fields} } }`,
    variables: { o: env.OWNER_LOGIN, r: name },
  }).catch(() => null);
  const json = (await res?.json().catch(() => null)) as
    { data?: { repository?: Folders | null } | null; errors?: { type?: string; message?: string }[] } | null | undefined;
  const repo = json?.data?.repository;
  // with errors present some folders may be silently missing, so a partial answer counts as a failure
  if (res?.ok && repo && !json?.errors?.length) return folders.flatMap((f, i) => collect(f, repo[`f${i}`]?.entries ?? []));
  const types = json?.errors?.map((e) => e.type ?? "") ?? [];
  console.error("github read failed", res?.status, types, json?.errors?.[0]?.message?.slice(0, 200));
  if (res?.status === 401 || types.some((t) => t === "NOT_FOUND" || t === "FORBIDDEN")) throw new UserError(NO_ACCESS);
  return null;
}

/** Usually one request returns every note. GitHub sometimes fails on it, so then ask folder by folder, with retries. */
export async function loadPages(env: GitHubEnv, area: Area, waits = [0, 400, 1200]): Promise<Page[]> {
  const { repo, klasorler } = areaOf(env, area);
  const hit = cache.get(area);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.pages;
  const pages = await fetchFolders(env, repo, klasorler) ?? (await Promise.all(klasorler.map(async (folder) => {
    for (const wait of waits) {
      if (wait) await new Promise((done) => setTimeout(done, wait));
      const found = await fetchFolders(env, repo, [folder]);
      if (found) return found;
    }
    throw new UserError(BUSY);
  }))).flat();
  cache.set(area, { at: Date.now(), pages });
  return pages;
}

/** Turkish piles suffixes on the end of words, so match on the front part of longer words. */
const stem = (word: string) => (word.length <= 4 ? word : word.slice(0, Math.max(4, Math.ceil(word.length * 0.7))));

export function searchPages(pages: Page[], query: string, limit = 8) {
  const words = [...new Set(fold(query).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1).map(stem))];
  if (!words.length) throw new UserError("Arama için en az bir kelime gerekli.");
  const hits: { page: Page; score: number }[] = [];
  for (const page of pages) {
    let score = 0, found = 0;
    for (const w of words) {
      let n = 0;
      for (let i = page.folded.indexOf(w); i >= 0 && n < 5; i = page.folded.indexOf(w, i + w.length)) n++;
      const named = page.name.includes(w);
      if (n || named) found++;
      score += n + (named ? 8 : 0);
    }
    if (!found) continue;
    score *= (found / words.length) ** 2;
    if (/^(50|90)-/.test(page.path)) score *= 0.5; // logs and archive after the real pages
    hits.push({ page, score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit).map(({ page }) => {
    const lines = page.text.split("\n").map((line) => ({ line, n: words.filter((w) => fold(line).includes(w)).length }));
    const best = lines.filter((l) => l.n).sort((a, b) => b.n - a.n).slice(0, 3).map((l) => l.line.trim().slice(0, 300));
    return { path: page.path, lines: best };
  });
}

export function readPage(pages: Page[], path: string, start = 0, size = 30_000) {
  const wanted = fold(path.trim().replace(/^\[\[|\]\]$/g, "").replace(/\.md$/i, ""));
  const bare = (p: Page) => p.name.slice(0, -3);
  const page = pages.find((p) => bare(p) === wanted) ?? pages.find((p) => bare(p).endsWith("/" + wanted));
  if (!page) throw new UserError(`"${path}" diye bir not yok. Önce hafizada_ara veya notlari_listele ile yolunu bul.`);
  const end = start + size;
  return `# ${page.path}\n\n${page.text.slice(start, end)}` +
    (page.text.length > end ? `\n\n[devamı var: baslangic=${end} ile tekrar oku]` : "");
}

const SECRETS = [
  /\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}/, /\bgithub_pat_\w{30,}/, /\bsk-[\w-]{20,}/, /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\beyJ[\w-]{15,}\.[\w-]{15,}\.[\w-]{10,}/, /\bTR\d{2}(?: ?\d){22}\b/i,
  /(?<![\p{L}])(şifre|sifre|parola|password|passwd|api[_ ]?key)(m|si|sı|miz|mız)?\s*[:=]\s*\S{4,}/iu,
];
function hasCard(text: string) {
  return (text.match(/\b\d(?:[ -]?\d){12,18}\b/g) ?? []).some((m) => {
    const digits = m.replace(/\D/g, "");
    const sum = [...digits].reverse().reduce((s, c, i) => {
      const d = Number(c) * (i % 2 ? 2 : 1);
      return s + (d > 9 ? d - 9 : d);
    }, 0);
    return sum % 10 === 0;
  });
}

export function buildNote(area: AreaConfig, title: string, body: string, now: Date, timeZone = "Europe/Istanbul") {
  title = title.normalize("NFC").replace(/\s+/g, " ").trim();
  body = body.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu, "").trim();
  if (!title || !body) throw new UserError("Başlık ve içerik boş olamaz.");
  if (body.length > 20_000) throw new UserError("Not çok uzun (en fazla 20.000 karakter). Özetleyip tekrar dene.");
  if (SECRETS.some((r) => r.test(title + "\n" + body)) || hasCard(title + "\n" + body)) {
    throw new UserError("Notta şifre, anahtar, IBAN veya kart numarası gibi bir bilgi var; kaydedilmedi. Onu çıkarıp tekrar dene.");
  }
  const safe = title.replace(/[^\p{L}\p{N} _-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim() || "not";
  const stamp = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" }).format(now);
  const [day, time] = stamp.split(" ");
  const path = `${area.gelen}/${day} ${time.replaceAll(":", "")} ${safe}.md`;
  return { path, text: `---\n${frontmatter(area.dil, day)}\n---\n\n# ${title.slice(0, 120)}\n\n${body}\n` };
}

export async function addNote(env: GitHubEnv, area: Area, title: string, body: string) {
  const config = areaOf(env, area);
  const note = buildNote(config, title, body, new Date(), env.TIME_ZONE);
  const content = btoa(Array.from(new TextEncoder().encode(note.text), (b) => String.fromCharCode(b)).join(""));
  const url = `/repos/${env.OWNER_LOGIN}/${config.repo}/contents/${note.path.split("/").map(encodeURIComponent).join("/")}`;
  // No sha is ever sent, so GitHub refuses (422) to overwrite a file that already exists.
  const res = await github(env, url, "PUT", { message: "telefon: yeni not", content });
  if (res.status !== 201) throw new UserError(`Not kaydedilemedi (GitHub ${res.status}).`);
  cache.delete(area);
  return note.path;
}

export function listPages(pages: Page[], folder?: string) {
  const f = folder ? fold(folder.replace(/\/+$/, "")) + "/" : "";
  return pages.map((p) => p.path).filter((p) => fold(p).startsWith(f)).sort();
}
