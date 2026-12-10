// kontextlast: Wie viel Kontext liest jeder Agent eines Laufs, und wie oft?
// Wertet stream-json-Mitschnitte von `claude -p --output-format stream-json --verbose` aus
// (im Job-Ordner: mitschnitte/claude-<phase>-<zeit>-<schritt>.jsonl oder claude.jsonl).
//
//   bun scripts/kontextlast.ts <datei|ordner> …      Tabelle je Agent (Ordner: alle *.jsonl darin)
//   node scripts/kontextlast.ts <datei> --json       dasselbe als JSON
//
// Je Agent (Hauptagent je Sitzung, Subagenten über parent_tool_use_id):
//   Aufrufe        Modellaufrufe (Nachrichten nach message.id entdoppelt: stream-json schreibt je Inhaltsblock eine Zeile)
//   Start          Kontext des ersten Aufrufs = feste Grundlast (Systemprompt, Werkzeuge, Listen, CLAUDE.md) plus Auftrag
//   Max            größter Kontext eines Aufrufs
//   Cache gelesen  Summe cache_read_input_tokens: das, was jeder Aufruf erneut liest (wächst mit Aufrufe × Kontext)
//   Cache neu      Summe cache_creation_input_tokens
//   Ausgabe        Summe output_tokens, nur ein Anhaltspunkt: stream-json zeigt je Nachricht den Stand beim Start,
//                  die vollständige Ausgabe steht in der result-Zeile
// Kontext eines Aufrufs = input_tokens + cache_creation_input_tokens + cache_read_input_tokens.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

type Usage = { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
type Call = { input: number; cacheWrite: number; cacheRead: number; output: number };
type Agent = { key: string; label: string; calls: Map<string, Call>; order: string[] };
export type Row = { agent: string; aufrufe: number; startKontext: number; maxKontext: number; cacheGelesen: number; cacheNeu: number; eingabe: number; ausgabe: number };

const kontext = (c: Call) => c.input + c.cacheWrite + c.cacheRead;

/** Wertet den Text eines Mitschnitts aus. Kaputte Zeilen (abgebrochener Lauf) werden übersprungen. */
export function auswerten(text: string): Row[] {
  const agents = new Map<string, Agent>();
  const labels = new Map<string, string>(); // tool_use_id des Agent-/Task-Aufrufs → Beschreibung
  const sessions: string[] = [];
  for (const zeile of text.split("\n")) {
    if (!zeile.trim()) continue;
    let o: any;
    try { o = JSON.parse(zeile); } catch { continue; }
    if (o?.type !== "assistant" || !o.message) continue;
    const msg = o.message;
    // Beschreibungen der Subagenten aus den Agent-/Task-Aufrufen merken
    for (const b of Array.isArray(msg.content) ? msg.content : []) {
      if (b?.type === "tool_use" && (b.name === "Agent" || b.name === "Task")) {
        const typ = b.input?.subagent_type ? `${b.input.subagent_type}: ` : "";
        labels.set(b.id, `${typ}${b.input?.description ?? b.id}`);
      }
    }
    const sid = o.session_id ?? "?";
    if (!sessions.includes(sid)) sessions.push(sid);
    const key = o.parent_tool_use_id ? `sub:${o.parent_tool_use_id}` : `haupt:${sid}`;
    let a = agents.get(key);
    if (!a) { a = { key, label: "", calls: new Map(), order: [] }; agents.set(key, a); }
    const id = msg.id ?? o.uuid;
    const u: Usage = msg.usage ?? {};
    const neu: Call = { input: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 };
    const alt = a.calls.get(id);
    if (!alt) { a.calls.set(id, neu); a.order.push(id); }
    else a.calls.set(id, { input: Math.max(alt.input, neu.input), cacheWrite: Math.max(alt.cacheWrite, neu.cacheWrite), cacheRead: Math.max(alt.cacheRead, neu.cacheRead), output: Math.max(alt.output, neu.output) });
  }
  const rows: Row[] = [];
  for (const a of agents.values()) {
    const calls = a.order.map((id) => a.calls.get(id)!).filter((c) => kontext(c) > 0); // Hilfsnachrichten ohne Verbrauch zählen nicht
    if (calls.length === 0) continue;
    const label = a.key.startsWith("haupt:")
      ? (sessions.length > 1 ? `Haupt (Aufruf ${sessions.indexOf(a.key.slice(6)) + 1})` : "Haupt")
      : `  ${labels.get(a.key.slice(4)) ?? a.key.slice(4)}`;
    rows.push({
      agent: label, aufrufe: calls.length, startKontext: kontext(calls[0]), maxKontext: Math.max(...calls.map(kontext)),
      cacheGelesen: calls.reduce((s, c) => s + c.cacheRead, 0), cacheNeu: calls.reduce((s, c) => s + c.cacheWrite, 0),
      eingabe: calls.reduce((s, c) => s + c.input, 0), ausgabe: calls.reduce((s, c) => s + c.output, 0),
    });
  }
  return rows;
}

function summe(rows: Row[]): Row {
  return {
    agent: "Summe", aufrufe: rows.reduce((s, r) => s + r.aufrufe, 0), startKontext: 0, maxKontext: Math.max(0, ...rows.map((r) => r.maxKontext)),
    cacheGelesen: rows.reduce((s, r) => s + r.cacheGelesen, 0), cacheNeu: rows.reduce((s, r) => s + r.cacheNeu, 0),
    eingabe: rows.reduce((s, r) => s + r.eingabe, 0), ausgabe: rows.reduce((s, r) => s + r.ausgabe, 0),
  };
}

const zahl = (n: number) => n.toLocaleString("de-DE");

function tabelle(titel: string, rows: Row[]): string {
  const alle = [...rows, summe(rows)];
  const kopf = ["Agent", "Aufrufe", "Start", "Max", "Cache gelesen", "Cache neu", "Ausgabe"];
  const zeilen = alle.map((r) => [r.agent.slice(0, 60), zahl(r.aufrufe), r.agent === "Summe" ? "" : zahl(r.startKontext), zahl(r.maxKontext), zahl(r.cacheGelesen), zahl(r.cacheNeu), zahl(r.ausgabe)]);
  const breite = kopf.map((k, i) => Math.max(k.length, ...zeilen.map((z) => z[i].length)));
  const fmt = (z: string[]) => z.map((f, i) => (i === 0 ? f.padEnd(breite[i]) : f.padStart(breite[i]))).join("  ");
  const subs = rows.filter((r) => r.agent.startsWith("  "));
  const grund = subs.length ? `\nMittlerer Start-Kontext der ${subs.length} Subagenten: ${zahl(Math.round(subs.reduce((s, r) => s + r.startKontext, 0) / subs.length))} Token` : "";
  return [`== ${titel} ==`, fmt(kopf), ...zeilen.map(fmt)].join("\n") + grund;
}

function dateien(pfade: string[]): string[] {
  return pfade.flatMap((p) => statSync(p).isDirectory()
    ? readdirSync(p).filter((f) => f.endsWith(".jsonl")).sort().map((f) => join(p, f))
    : [p]);
}

if (import.meta.main ?? process.argv[1]?.endsWith("kontextlast.ts")) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const pfade = args.filter((a) => a !== "--json");
  if (pfade.length === 0) { console.error("Aufruf: kontextlast <mitschnitt.jsonl|ordner> … [--json]"); process.exit(2); }
  const ergebnis = dateien(pfade).map((d) => ({ datei: d, agenten: auswerten(readFileSync(d, "utf8")) }));
  if (json) console.log(JSON.stringify(ergebnis.map((e) => ({ ...e, summe: summe(e.agenten) })), null, 2));
  else console.log(ergebnis.map((e) => tabelle(e.datei, e.agenten)).join("\n\n"));
}
