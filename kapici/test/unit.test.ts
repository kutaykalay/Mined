import { test } from "node:test";
import assert from "node:assert/strict";
import { areaOf, buildNote, collect, fold, listPages, loadPages, readPage, searchPages } from "../src/memory.ts";

const b = (text: string) => ({ text });
const pages = collect("20-Bilgi", [
  { name: "Hafıza ve not tutma.md", object: b("# Hafıza\nNotlar telefondan gelir.") },
  { name: "ECC.md", object: b("oturum kaydı hafızası") },
  { name: ".gizli.md", object: b("x") }, { name: "kod.py", object: b("print") },
  { name: ".claude", object: { entries: [{ name: "a.md", object: b("x") }] } },
  { name: "Alt", object: { entries: [{ name: "İç sayfa.md", object: b("derin") }] } },
]);
const area = (gelen: string, dil?: "en") => ({ repo: "r", aciklama: "", gelen, klasorler: [gelen], dil });
const AREAS = { kisisel: area("00-Gelen"), is: area("00-Inbox", "en") };
const at = new Date("2026-12-23T18:05:09Z");

test("only visible .md files are readable", () => {
  assert.deepEqual(listPages(pages), ["20-Bilgi/Alt/İç sayfa.md", "20-Bilgi/ECC.md", "20-Bilgi/Hafıza ve not tutma.md"]);
  for (const p of [".claude/settings.json", "../CLAUDE.md", "20-Bilgi/kod.py", "20-Bilgi/.gizli"]) assert.throws(() => readPage(pages, p));
});
test("search handles Turkish letters and suffixes, title first", () => {
  assert.equal(fold("İĞÜŞÖÇ I ı"), "iguşoc i i".replace("ş", "s"));
  const hits = searchPages(pages, "hafizam");
  assert.equal(hits[0].path, "20-Bilgi/Hafıza ve not tutma.md");
  assert.equal(hits.length, 2);
});
test("read by name, link and in parts", () => {
  assert.match(readPage(pages, "[[ecc]]"), /oturum kaydı/);
  assert.match(readPage(pages, "20-Bilgi/Alt/İç sayfa.md"), /derin/);
  assert.match(readPage(pages, "ECC", 0, 6), /baslangic=6/);
});
test("a note can only land in the inbox", () => {
  for (const t of ["../../.claude/hooks/beyin.py", "/etc/passwd", "a\\..\\b", "..", "x\n---\nozel: y", ".claude/x"]) {
    for (const area of Object.values(AREAS)) {
      const { path, text } = buildNote(area, t, "metin", at);
      assert.match(path, area === AREAS.is ? /^00-Inbox\/[^/\\.]+\.md$/ : /^00-Gelen\/[^/\\.]+\.md$/);
      assert.equal(text.split("\n---\n").length, 2, "title cannot break out of the frontmatter");
    }
  }
  assert.equal(buildNote(AREAS.kisisel, "Yeni: fikir!", "metin", at).path, "00-Gelen/2026-12-23 210509 Yeni fikir.md");
});
test("secrets, empty and oversized notes are refused", () => {
  for (const s of ["ghp_" + "a".repeat(36), "şifrem" + ": kedi1234", Array(4).fill("4111").join(" ").replace(/ 4/g, " 1"), "TR33" + "0006100519786457841326", ""]) {
    assert.throws(() => buildNote(AREAS.kisisel, "t", s, at), undefined, s);
  }
  assert.throws(() => buildNote(AREAS.kisisel, "t", "a".repeat(20001), at));
  buildNote(AREAS.kisisel, "t", "Şifre yöneticisi olarak Bitwarden kullanılacak. Tel 0532 111 22 33", at);
});
test("hidden characters are removed", () => {
  assert.doesNotMatch(buildNote(AREAS.kisisel, "t", "a\u200Bb\u{E0041}c", at).text, /[\u200B\u{E0041}]/u);
});
test("configuration cannot open hidden or parent folders", () => {
  assert.throws(() => areaOf({ AREAS }, "constructor"));
  assert.throws(() => areaOf({ AREAS }, undefined));
  assert.equal(areaOf({ AREAS }, "is").gelen, "00-Inbox");
  for (const f of [".claude", "..", "a/b", ".", "", 'x") { y']) assert.throws(() => areaOf({ AREAS: { a: area(f) } }, "a"), undefined, f);
});

// GitHub answers each request from a list; the last answer repeats
async function load(answers: object[], area: string) {
  const real = globalThis.fetch, log = console.error;
  let calls = 0;
  console.error = () => {};
  globalThis.fetch = async (_url, init) => {
    const answer = answers[Math.min(calls++, answers.length - 1)];
    const folders = [...JSON.parse(String(init!.body)).query.matchAll(/HEAD:([^"]+)"/g)].map((m) => m[1]);
    const repository = Object.fromEntries(folders.map((f, i) => [`f${i}`, { entries: [{ name: `${f}.md`, object: b("x") }] }]));
    return Response.json("ok" in answer ? { data: { repository } } : "partial" in answer ? { data: { repository: { f0: null } }, errors: [{}] } : answer);
  };
  const AREAS = { [area]: { repo: "r", aciklama: "", gelen: "A", klasorler: ["A", "B"] } };
  try {
    const pages = await loadPages({ AREAS, OWNER_LOGIN: "o", GITHUB_TOKEN: "-" }, area, [0, 1, 1]);
    return { calls, paths: pages.map((p) => p.path) };
  } catch (error) {
    return { calls, error: (error as Error).message };
  } finally { globalThis.fetch = real; console.error = log; }
}
const broken = { errors: [{ message: "Something went wrong" }] };
test("a passing GitHub error is retried folder by folder", async () => {
  const all = ["A/A.md", "B/B.md"];
  assert.deepEqual(await load([{ ok: 1 }], "t1"), { calls: 1, paths: all });
  assert.deepEqual(await load([broken, { ok: 1 }], "t2"), { calls: 3, paths: all });
  assert.deepEqual(await load([broken, broken, broken, { ok: 1 }], "t3"), { calls: 5, paths: all });
  assert.deepEqual((await load([{ partial: 1 }, { ok: 1 }], "t4")).paths, all);
});
test("lasting errors stop: busy after the retries, no access at once", async () => {
  const busy = await load([broken], "t5");
  assert.ok(busy.calls >= 6 && busy.calls <= 7); // the parallel folder may still be on its last try
  assert.match(busy.error!, /cevap veremedi/);
  const denied = await load([{ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }], "t6");
  assert.equal(denied.calls, 1);
  assert.match(denied.error!, /izni olmayabilir/);
});
