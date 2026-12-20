// Tests für die Härtung im Homeserver-Betrieb (eigene Datei, damit main.test.ts beim Upstream-Stand bleibt).
// Ausführen: bun test runner/homeserver.test.ts   (braucht kein GitHub, kein Docker, keine Tokens)
// GitHub, Docker und ntfy sind simuliert: Bun.spawn und fetch werden ersetzt.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentLimits, appBlocked, appJwt, appTokenOf, APP_TOKEN_MISSING, branchOf, cfgFor, isFactoryComment, isTrusted, normLogin, refreshAppTokens, repoTokenEnv, resetApps, statusAction, closeRuns, finish, ghRepoOf, guardReason, hasApproval, humanCommentsSinceFactory, inRunWindow,
  isGlobalFailure, launch, lostJob, nextStep, notify, outcomeMetric, pauseStarts, pickCpuset, prOutcome, protectedFile, readTempC,
  conflictAction, isBoardCall, redact, repoOrder, repoTokenEnv, resetPause, setContainerUid, setFactoryLogin, startHold, trackTemp, type Config,
} from "./main.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-test-"));
const cfg = (extra: Partial<Config> = {}): Config => ({
  repos: [], label: "factory", maxParallel: 1, model: "opus", workflow: "starter-kit", pollSeconds: 60,
  jobTimeoutMinutes: 90, image: "x", dataDir: tmp(), containerMemory: "3g", maxReworks: 2, ...extra,
});
const c = (login: string, body: string, createdAt = "2026-11-11T10:00:00Z") => ({ author: { login }, body, createdAt });
const issue = (comments: any[] = [], labels: string[] = []): any =>
  ({ number: 7, title: "Titel", body: "B", url: "https://github.com/a/b/issues/7", labels: labels.map((name) => ({ name })), comments });
const M = (s: string) => `<!-- software-factory:${s} -->`;

// ---------- Simulation von gh, docker und ntfy ----------

type Call = { cmd: string[]; stdin: string; env: Record<string, string> };
type Answer = string | { out?: string; err?: string; code?: number } | undefined;
const calls: Call[] = [];
let answer: (cmd: string[]) => Answer = () => undefined;
function spawn(cmd: string[], opts: any) {
  const call: Call = { cmd, stdin: "", env: opts.env ?? {} };
  calls.push(call);
  let a = answer(cmd);
  if (a === undefined) {
    if (cmd[0] === "gh" && cmd[1] === "issue" && cmd[2] === "view") a = JSON.stringify(issue());
    else if (cmd[0] === "gh" && cmd[1] === "auth") a = "ghs_allgemein\n";
    else if (cmd[0] === "gh" && cmd[1] === "api" && String(cmd[2]).includes("/git/ref/heads/")) a = "abc1234\n";
    else if (cmd[0] === "gh" && cmd[1] === "api" && String(cmd[2]).includes("/contents/")) a = { code: 1, err: "HTTP 404" };
    else if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list") a = JSON.stringify([{ number: 1, url: "https://github.com/a/b/pull/1", state: "OPEN" }]);
    else if (cmd[0] === "gh" && cmd[1] === "api" && String(cmd[2]).includes("/pulls/")) a = "src/app/page.tsx\n";
    else a = "";
  }
  const r = typeof a === "string" ? { out: a } : a;
  return {
    stdout: new Blob([r.out ?? ""]).stream(), stderr: new Blob([r.err ?? ""]).stream(), kill() {},
    exited: (async () => { if (opts.stdin instanceof Blob) call.stdin = await opts.stdin.text(); return r.code ?? 0; })(),
  };
}
// Unter Bun ist globalThis.Bun schreibgeschützt, Bun.spawn aber ersetzbar. Unter Node gibt es Bun gar nicht.
const g = globalThis as any;
if (g.Bun) g.Bun.spawn = spawn; else g.Bun = { spawn };

type Sent = { url: string; headers: Record<string, string>; body: string };
const sent: Sent[] = [];
let fetchFails = false;
let github: ((url: string, init: any) => any) | undefined;
g.fetch = async (url: string, init: any) => {
  if (String(url).startsWith("https://api.github.com")) {
    const r = github?.(String(url), init);
    return r === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(r));
  }
  if (fetchFails) throw new Error("ntfy nicht erreichbar");
  sent.push({ url, headers: init.headers, body: init.body });
  return new Response("ok");
};

function reset() {
  calls.length = 0; sent.length = 0; fetchFails = false; answer = () => undefined; github = undefined; resetApps();
  setFactoryLogin("max"); setContainerUid(process.getuid!()); resetPause();
  delete process.env.GH_TOKEN;
}
const comments = () => calls.filter((x) => x.cmd[1] === "issue" && x.cmd[2] === "comment").map((x) => x.stdin);
const labelEdits = () => calls.filter((x) => x.cmd[1] === "issue" && x.cmd[2] === "edit").map((x) => x.cmd.join(" "));
const jobDirOf = (config: Config) => join(config.dataDir, "jobs", "a__b__7");
const stateOf = (config: Config) => JSON.parse(readFileSync(join(config.dataDir, "state", "a__b__7.json"), "utf8"));
const metricsOf = (config: Config) => {
  const f = join(config.dataDir, "metrics.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const container = (phase: "check" | "build" | "accept", extra: any = {}) => ({
  name: "sf-a-b-7", repo: "a/b", issue: 7, phase, mode: "new", running: false,
  startedAt: "2026-11-11T10:00:00Z", finishedAt: "2026-11-11T10:05:00Z", exitCode: 0, ...extra,
});
function files(config: Config, content: Record<string, string>) {
  mkdirSync(jobDirOf(config), { recursive: true });
  for (const [f, text] of Object.entries(content)) writeFileSync(join(jobDirOf(config), f), text);
}
const result = (extra = {}) => JSON.stringify({ type: "result", result: "fertig", num_turns: 3, total_cost_usd: 0.4, ...extra }) + "\n";
const greenBuild = (extra: Record<string, string> = {}) => ({
  "status.json": '{"status":"accepting","pr":"https://github.com/a/b/pull/1"}',
  "verify.json": JSON.stringify({ sha: "abc1234", ok: true, results: [{ name: "lint", exit: 0 }] }),
  "claude.jsonl": result(), ...extra,
});

// ---------- 1. Verlorener Prüf-Lauf ----------

test("1: Ein wiederholt verlorener Prüf-Lauf wird als failed:check vermerkt, nicht als failed:build", async () => {
  reset();
  const config = cfg();
  assert.equal(await lostJob(config, "a/b", issue([], ["factory:checking"]), "check"), true); // einmal automatisch neu
  assert.equal(await lostJob(config, "a/b", issue([], ["factory:checking"]), "check"), false);
  assert.ok(comments()[0].startsWith(M("failed:check")));
  assert.ok(labelEdits()[0].includes("--add-label factory:failed"));
});

test("1: Ohne Freigabe startet nach einem Fehlschlag nie ein Bau", () => {
  reset();
  const antwort = c("max", "nochmal", "2026-11-11T12:00:00Z");
  // Altlast: failed:build auf einem Issue, das nie freigegeben wurde
  assert.equal(nextStep(cfg(), issue([c("max", M("failed:build")), antwort]), "failed")?.phase, "check");
  assert.equal(nextStep(cfg(), issue([c("max", M("failed")), antwort]), "failed")?.phase, "check");
  assert.equal(nextStep(cfg(), issue([c("max", M("question:build")), antwort]), "question")?.phase, "check");
  // Mit Freigabe bleibt es beim Bau bzw. bei der gemeldeten Phase
  const frei = c("max", M("approved:check"));
  assert.ok(hasApproval(issue([frei])));
  assert.equal(nextStep(cfg(), issue([frei, c("max", M("failed:build")), antwort]), "failed")?.phase, "build");
  assert.equal(nextStep(cfg(), issue([frei, c("max", M("failed:accept")), antwort]), "failed")?.phase, "accept");
  assert.equal(nextStep(cfg(), issue([frei, c("max", M("failed:check")), antwort]), "failed")?.phase, "check");
  // Eine gefälschte Freigabe von einem fremden Account zählt nicht
  assert.equal(nextStep(cfg({ allowedUsers: ["fremd"] }), issue([c("fremd", M("approved:check")), c("max", M("failed:build")), antwort]), "failed")?.phase, "check");
  // Ohne Antwort passiert nichts
  assert.equal(nextStep(cfg(), issue([frei, c("max", M("failed:build"))]), "failed"), null);
});

// ---------- 2. Schleifenbremse ----------

test("2: Abnahme und Rückgabe zählen gegen die Schleifenbremse", async () => {
  reset();
  assert.deepEqual(nextStep(cfg(), issue(), "accepting"), { phase: "accept", mode: "new", lostLimit: 2 });
  assert.deepEqual(nextStep(cfg(), issue([c("max", M("rework:accept"))]), "working"), { phase: "build", mode: "rework", lostLimit: 2 });
  assert.deepEqual(nextStep(cfg(), issue([c("max", M("approved:check"))]), "working"), { phase: "build", mode: "retry", lostLimit: 1 });
  assert.deepEqual(nextStep(cfg(), issue(), "checking"), { phase: "check", mode: "retry", lostLimit: 1 });
  assert.equal(nextStep(cfg(), issue(), "new")?.lostLimit, 0);
  // Planmäßiger Start + ein Neustart, dann ist Schluss: kein Start mehr jede Minute
  const config = cfg();
  const i = issue([], ["factory:accepting"]);
  assert.equal(await lostJob(config, "a/b", i, "accept", 2), true);
  assert.equal(await lostJob(config, "a/b", i, "accept", 2), true);
  assert.equal(comments().length, 0);
  assert.equal(await lostJob(config, "a/b", i, "accept", 2), false);
  assert.ok(comments()[0].startsWith(M("failed:accept")));
});

// ---------- 3. Startfehler ----------

test("3: Scheitert docker run, steht das Issue sofort auf failed:<phase> mit bereinigtem Grund", async () => {
  reset();
  const config = cfg({ notify: { url: "http://ntfy/x" } });
  answer = (cmd) => (cmd[0] === "docker" && cmd[1] === "run" ? { code: 125, err: "Unable to find image 'x' GH_TOKEN=ghp_0123456789abcdefghijABCDEF" } : undefined);
  const i = issue([], ["factory:new"]);
  assert.equal(await launch(config, "a/b", i, "check", "new"), false);
  const fail = comments().find((x) => x.startsWith(M("failed:check")))!;
  assert.ok(fail.includes("Unable to find image"));
  assert.ok(!fail.includes("ghp_0123"));
  assert.ok(labelEdits().at(-1)!.includes("--add-label factory:failed"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers.Priority, "high");
  // Das Fenster des gescheiterten Starts ist geschlossen
  assert.ok(stateOf(config).runs.every((r: any) => r.end));
});

// ---------- 4. Reste des Vorlaufs ----------

test("4: launch räumt Reste des Vorlaufs weg, triage.json nur vor der Prüfung", async () => {
  reset();
  const config = cfg();
  const rest = ["status.json", "verify.json", "claude.jsonl", "claude.err", "claude-version.txt", "review.md", "triage.json"];
  files(config, Object.fromEntries(rest.map((f) => [f, "alt"])));
  assert.equal(await launch(config, "a/b", issue([c("max", M("approved:check"))], ["factory:approved"]), "build", "new"), true);
  for (const f of rest.filter((f) => f !== "triage.json")) assert.ok(!existsSync(join(jobDirOf(config), f)), f);
  assert.ok(existsSync(join(jobDirOf(config), "triage.json")));
  files(config, { "review.md": "REVIEW: ok" });
  await launch(config, "a/b", issue([], ["factory:accepting"]), "accept", "new");
  assert.ok(existsSync(join(jobDirOf(config), "triage.json")));
  assert.ok(existsSync(join(jobDirOf(config), "review.md"))); // nur der Bau löscht das Review
  await launch(config, "a/b", issue([], ["factory:new"]), "check", "new");
  assert.ok(!existsSync(join(jobDirOf(config), "triage.json")));
});

test("4: Ohne Ergebnis landet die Container-Ausgabe bereinigt in Kommentar und runs-Datei, OOMKilled ist ein eigener Grund", async () => {
  reset();
  const config = cfg();
  answer = (cmd) => (cmd[0] === "docker" && cmd[1] === "logs" ? { out: "[factory] Klone a/b\n", err: "fatal: kein Zugriff sk-ant-oat01-GEHEIM\n" } : undefined);
  await finish(config, container("check", { exitCode: 1 }));
  assert.deepEqual(calls.find((x) => x.cmd[1] === "logs")!.cmd.slice(0, 4), ["docker", "logs", "--tail", "30"]);
  assert.ok(comments()[0].includes("fatal: kein Zugriff"));
  assert.ok(!comments()[0].includes("GEHEIM"));
  const runsDir = join(config.dataDir, "runs");
  const run = JSON.parse(readFileSync(join(runsDir, readdirSync(runsDir)[0]), "utf8"));
  assert.ok(run.dockerTail.includes("[factory] Klone a/b"));
  // Die Ausgabe wird geholt, bevor der Container entfernt wird
  assert.ok(calls.findIndex((x) => x.cmd[1] === "logs") < calls.findIndex((x) => x.cmd[1] === "rm"));

  reset();
  const oom = cfg({ containerMemory: "4g" });
  await finish(oom, container("build", { exitCode: 137, oomKilled: true }));
  assert.ok(comments()[0].includes("OOMKilled"));
  assert.ok(comments()[0].includes("4g"));
  assert.equal(metricsOf(oom)[0].status, "failed"); // kein „verlorener Lauf", obwohl Exit 137
});

// ---------- 5. finish() ist wiederholbar ----------

test("5: Scheitert GitHub, schreibt der zweite Versuch genau eine Metrikzeile und kennt den Zeitlimit-Grund noch", async () => {
  reset();
  const config = cfg();
  files(config, { "status.json": '{"status":"working","step":"implementing"}' });
  answer = (cmd) => (cmd[1] === "issue" && cmd[2] === "comment" ? { code: 1, err: "HTTP 502" } : undefined);
  await assert.rejects(finish(config, container("build", { exitCode: 137 }), "Zeitlimit von 90 Minuten überschritten."));
  assert.equal(metricsOf(config).length, 0);
  assert.ok(!existsSync(join(config.dataDir, "runs")));
  assert.ok(!calls.some((x) => x.cmd[0] === "docker" && x.cmd[1] === "rm")); // Container bleibt für den nächsten Versuch

  // Nächster Durchlauf: Der Container ist beendet, der Runner ruft finish ohne Grund auf
  reset();
  await finish(config, container("build", { exitCode: 137 }));
  assert.ok(comments()[0].includes("Zeitlimit von 90 Minuten"));
  assert.equal(metricsOf(config).length, 1);
  assert.equal(metricsOf(config)[0].status, "failed");

  // Ließ sich nur der Container nicht entfernen, schreibt ein weiterer Versuch nichts doppelt
  reset();
  await finish(config, container("build", { exitCode: 137 }));
  assert.equal(comments().length, 0);
  assert.equal(metricsOf(config).length, 1);
  assert.ok(calls.some((x) => x.cmd[0] === "docker" && x.cmd[1] === "rm"));
});

// ---------- 6. Docker- oder Server-Neustart ----------

test("6: Exit 137/143 ohne Ergebnis und ohne Runner-Grund ist ein verlorener Lauf, kein Fehlschlag", async () => {
  for (const exitCode of [137, 143]) {
    reset();
    const config = cfg();
    files(config, { "status.json": '{"status":"working","step":"implementing"}' }); // Zwischenstand, kein Ergebnis
    await finish(config, container("build", { exitCode, mode: "change-request" }));
    assert.equal(comments().length, 0);
    assert.equal(labelEdits().length, 0);
    assert.equal(metricsOf(config)[0].status, "lost");
    // Neustart im ursprünglichen Modus, über die lostRetries-Logik (einmal automatisch)
    assert.deepEqual(stateOf(config).resume, { phase: "build", mode: "change-request" });
    const i = issue([c("max", M("approved:check"))], ["factory:working"]);
    const step = nextStep(config, i, "working")!;
    assert.equal(step.lostLimit, 1);
    assert.equal(await lostJob(config, "a/b", i, step.phase, step.lostLimit), true);
    assert.equal(await lostJob(config, "a/b", i, step.phase, step.lostLimit), false);
  }
  // Mit anderem Exit-Code bleibt es ein Fehlschlag
  reset();
  const config = cfg();
  await finish(config, container("build", { exitCode: 1 }));
  assert.equal(metricsOf(config)[0].status, "failed");
  assert.ok(comments()[0].startsWith(M("failed:build")));
});

// ---------- 7. Kommentare des Agenten ohne Marker ----------

test("7: Kommentare des Factory-Logins während eines Laufs sind keine Antwort des Menschen", () => {
  reset();
  const runs = [{ start: "2026-11-11T10:00:00Z", end: "2026-11-11T10:30:00Z", phase: "check" as const, mode: "new" }];
  const frage = c("max", M("question:check") + "\nFrage?", "2026-11-11T10:20:00Z");
  const agent = c("max", "Ich habe drei Tickets angelegt", "2026-11-11T10:25:00Z");
  const knapp = c("max", "Nachtrag des Agenten", "2026-11-11T10:29:59Z"); // kurz vor dem Ende des Laufs
  const sofort = c("max", "Nimm Option B", "2026-11-11T10:30:05Z"); // der Mensch antwortet direkt nach dem Ende: zählt
  const mensch = c("max", "Nimm Option A", "2026-11-11T11:00:00Z");
  assert.equal(humanCommentsSinceFactory(cfg(), issue([frage, agent, knapp]), runs).length, 0);
  assert.deepEqual(humanCommentsSinceFactory(cfg(), issue([frage, agent, mensch]), runs), [mensch]);
  assert.deepEqual(humanCommentsSinceFactory(cfg(), issue([frage, agent, sofort]), runs), [sofort]);
  // Andere berechtigte Personen zählen auch während eines Laufs
  assert.equal(humanCommentsSinceFactory(cfg({ allowedUsers: ["anna"] }), issue([frage, c("anna", "B", "2026-11-11T10:25:00Z")]), runs).length, 1);
  // Ohne Fenster bleibt das alte Verhalten
  assert.equal(humanCommentsSinceFactory(cfg(), issue([frage, agent])).length, 1);
  // Die Entscheidung im Durchlauf: Agent-Kommentar löst nichts aus, die Antwort des Menschen schon
  assert.equal(nextStep(cfg(), issue([frage, agent]), "question", runs), null);
  assert.equal(nextStep(cfg(), issue([frage, agent, mensch]), "question", runs)?.mode, "answer");
  // Ein offenes Fenster (Container läuft noch) reicht bis jetzt
  assert.ok(inRunWindow([{ start: "2026-11-11T10:00:00Z", phase: "build", mode: "new" }], new Date().toISOString()));
  assert.ok(!inRunWindow(runs, "2026-11-11T09:59:00Z"));
  assert.equal(closeRuns([{ start: "a", phase: "build", mode: "new" }], "b")[0].end, "b");
});

test("7: Laufzeitfenster werden bei Start und Ende festgehalten und überleben das Zurücksetzen des Zustands", async () => {
  reset();
  const config = cfg();
  const i = issue([], ["factory:new"]);
  await launch(config, "a/b", i, "check", "new");
  assert.equal(stateOf(config).runs.length, 1);
  assert.equal(stateOf(config).runs[0].end, undefined);
  files(config, { "status.json": '{"status":"question"}', "claude.jsonl": result() });
  await finish(config, container("check")); // gültiges Ergebnis → setzt den Zustand zurück
  assert.equal(stateOf(config).runs[0].end, "2026-11-11T10:05:00Z");
  assert.equal(stateOf(config).lostRetries, undefined);
  // lostJob gibt auf und schreibt setState(…, {}): die Fenster bleiben
  await lostJob(config, "a/b", i, "check");
  await lostJob(config, "a/b", i, "check");
  assert.equal(stateOf(config).runs.length, 1);
});

// ---------- 8. Benachrichtigung ----------

test("8: notify schickt Text und Kopfzeilen an ntfy, schweigt ohne Config und stört bei Fehlern nicht", async () => {
  reset();
  await notify(cfg(), "T", "Text");
  assert.equal(sent.length, 0);
  process.env.SF_TEST_NTFY = "tk_geheim";
  const config = cfg({ notify: { url: "http://127.0.0.1:8090/cortex", tokenEnv: "SF_TEST_NTFY" } });
  await notify(config, "Rückfrage", "a/b#7 Titel", { high: true, url: "https://github.com/a/b/issues/7" });
  assert.equal(sent[0].url, "http://127.0.0.1:8090/cortex");
  assert.equal(sent[0].body, "a/b#7 Titel");
  assert.equal(sent[0].headers.Authorization, "Bearer tk_geheim");
  assert.equal(sent[0].headers.Priority, "high");
  assert.ok(/^[\x20-\x7e]+$/.test(sent[0].headers.Title)); // Umlaute verpackt, sonst lehnt fetch die Kopfzeile ab
  assert.equal(Buffer.from(sent[0].headers.Title.slice(10, -2), "base64").toString("utf8"), "Rückfrage");
  fetchFails = true;
  await notify(config, "T", "Text"); // wirft nicht
});

test("8: Gemeldet werden Rückfrage, Abgelehnt, Review, Fehlschlag und verlorener Lauf", async () => {
  const stand = async (phase: "check" | "accept", status: string, exitCode = 0) => {
    reset();
    const config = cfg({ notify: { url: "http://ntfy/x" } });
    files(config, { "status.json": status, "claude.jsonl": result() });
    await finish(config, container(phase, { exitCode }));
    return sent;
  };
  let s = await stand("check", '{"status":"question"}');
  assert.ok(s[0].body.startsWith("a/b#7 Titel\nRückfrage\nhttps://github.com/a/b/issues/7"));
  assert.equal(s[0].headers.Priority, undefined);
  assert.ok((await stand("check", '{"status":"rejected"}'))[0].body.includes("Abgelehnt"));
  assert.ok((await stand("accept", '{"status":"review"}'))[0].body.includes("Bereit zum Review"));
  assert.ok((await stand("accept", '{"status":"review","unresolved":true}'))[0].body.includes("nicht bestanden"));
  assert.equal((await stand("check", '{"status":"approved"}')).length, 0); // kein Lärm bei Zwischenständen
  s = await stand("check", '{"status":"checking"}', 1);
  assert.ok(s[0].body.includes("Fehlgeschlagen"));
  assert.equal(s[0].headers.Priority, "high");
  // Verlorener Lauf: beim automatischen Neustart und beim Aufgeben
  reset();
  const config = cfg({ notify: { url: "http://ntfy/x" } });
  await lostJob(config, "a/b", issue(), "check");
  await lostJob(config, "a/b", issue(), "check");
  assert.ok(sent[0].body.includes("Lauf verloren"));
  assert.equal(sent[1].headers.Priority, "high");
});

// ---------- 9. Sicherungsschalter ----------

test("9: Ein Fehler, der alle Läufe trifft, pausiert neue Starts und lässt das Issue in Ruhe", async () => {
  assert.ok(isGlobalFailure({ num_turns: 1, total_cost_usd: 0 }, 'API Error: 401 {"type":"authentication_error"}'));
  assert.ok(isGlobalFailure({}, "OAuth token has expired"));
  assert.ok(isGlobalFailure(null, "Claude usage limit reached"));
  assert.ok(isGlobalFailure({}, "Credit balance is too low"));
  assert.ok(isGlobalFailure({}, "API rate limit exceeded"));
  assert.ok(!isGlobalFailure({ num_turns: 12, total_cost_usd: 1.2 }, "Test schlug mit 401 fehl")); // der Lauf hat gearbeitet
  assert.ok(!isGlobalFailure({}, "npm ERR! Zugangsdaten (credentials) fehlen"));

  reset();
  const config = cfg({ notify: { url: "http://ntfy/x" }, pauseMinutes: 30 });
  const kaputt = { "claude.jsonl": result({ is_error: true, num_turns: 1, total_cost_usd: 0, result: 'API Error: 401 {"type":"authentication_error","message":"OAuth token has expired"}' }) };
  files(config, kaputt);
  const before = Date.now();
  await finish(config, container("check", { exitCode: 1, mode: "answer" }));
  assert.equal(comments().length, 0);
  assert.equal(labelEdits().length, 0);
  assert.equal(metricsOf(config)[0].status, "paused");
  // Danach geht es von selbst weiter, im selben Modus und ohne lostRetries zu verbrauchen
  assert.deepEqual(stateOf(config).resume, { phase: "check", mode: "answer", free: true });
  assert.equal(stateOf(config).lostRetries, undefined);
  assert.ok(startHold(config, null, null, before)!.includes("Sicherungsschalter"));
  assert.ok(startHold(config, null, null, before + 29 * 60_000));
  assert.equal(startHold(config, null, null, before + 31 * 60_000 + 5000), undefined);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers.Priority, "high");

  // Ein zweiter Lauf mit demselben Fehler während der Pause meldet nicht noch einmal
  files(config, kaputt);
  await finish(config, container("check", { exitCode: 1, startedAt: "2026-11-11T10:06:00Z", finishedAt: "2026-11-11T10:07:00Z" }));
  assert.equal(sent.length, 1);
  resetPause();
});

// ---------- 10. Temperatur- und Lastschutz ----------

test("10: Über der Schwelle wird der Start verschoben, eine fehlende Temperatur-Datei schaltet den Schutz aus", async () => {
  reset();
  const guard = { tempPath: "/gibt/es/nicht", maxTempC: 70, maxLoad: 6 };
  assert.equal(guardReason(guard, 65, 2), null);
  assert.equal(guardReason(guard, 71, 2)?.kind, "temp");
  assert.equal(guardReason(guard, 65, 6.5)?.kind, "load");
  assert.equal(guardReason(guard, null, 2), null);
  assert.equal(guardReason(undefined, 99, 99), null);
  assert.equal(readTempC("/gibt/es/nicht"), null);
  assert.equal(readTempC(undefined), null);
  const f = join(tmp(), "temp");
  writeFileSync(f, "71500\n");
  assert.equal(readTempC(f), 71.5);
  const config = cfg({ guard });
  assert.ok(startHold(config, 71.5, 1)!.includes("Temperatur"));
  assert.equal(startHold(config, 60, 1), undefined);
  assert.equal(startHold(cfg({ guard }), readTempC(guard.tempPath), 1), undefined);

  // Höchsttemperatur während des Laufs landet in der Metrikzeile
  trackTemp({ repo: "a/b", issue: 7 }, 55);
  trackTemp({ repo: "a/b", issue: 7 }, 68.4);
  trackTemp({ repo: "a/b", issue: 7 }, 61);
  trackTemp({ repo: "a/b", issue: 7 }, null);
  files(config, { "status.json": '{"status":"approved"}', "claude.jsonl": result(), "claude-version.txt": "2.1.0 (Claude Code)\n" });
  await finish(config, container("check"));
  assert.equal(metricsOf(config)[0].maxTempC, 68);
  assert.equal(metricsOf(config)[0].claudeVersion, "2.1.0 (Claude Code)");
});

// ---------- 11. Kennzahlen zum Ergebnis ----------

test("11: Ergebnis einer Aufgabe: gemergt oder verworfen, mit Nacharbeit und Dauer", () => {
  reset();
  const pr = (state: string, extra = {}) => ({ number: 3, url: "u", state, ...extra });
  assert.equal(prOutcome([pr("CLOSED"), pr("MERGED")])?.status, "merged");
  assert.equal(prOutcome([pr("CLOSED")])?.status, "closed");
  assert.equal(prOutcome([pr("CLOSED"), pr("OPEN")]), null); // neuer PR offen: noch kein Ergebnis
  assert.equal(prOutcome([]), null);

  const i = issue([
    c("max", M("claimed"), "2026-11-11T10:00:00Z"),
    c("max", M("approved:check")), c("max", M("rework:accept")), c("max", M("review:accept")), c("max", M("rework:accept")),
    c("fremd", M("rework:accept")),
  ]);
  const runs = [
    { start: "a", end: "b", phase: "build" as const, mode: "new" },
    { start: "a", end: "b", phase: "build" as const, mode: "change-request", void: true }, // abgebrochen, zählt nicht
    { start: "a", end: "b", phase: "build" as const, mode: "change-request" },
  ];
  const m = outcomeMetric(cfg(), "a/b", i, runs, { status: "merged", pr: pr("MERGED", { mergedAt: "2026-11-11T13:00:00Z" }) });
  assert.equal(m.phase, "outcome");
  assert.equal(m.status, "merged");
  assert.equal(m.changeRequests, 1);
  assert.equal(m.reworks, 2);
  assert.equal(m.seconds, 3 * 3600);
  const closed = outcomeMetric(cfg(), "a/b", issue(), undefined, { status: "closed", pr: pr("CLOSED") });
  assert.deepEqual([closed.status, closed.changeRequests, closed.reworks, closed.seconds], ["closed", 0, 0, null]);
});

// ---------- 12. Mehrere Repos ----------

test("12: Werte je Repo und faire Reihenfolge", async () => {
  reset();
  const config = cfg({ repoOverrides: { "a/b": { model: "sonnet", jobTimeoutMinutes: 30, containerMemory: "6g", containerCpus: "1" } } });
  assert.equal(cfgFor(config, "x/y"), config);
  assert.equal(cfgFor(config, "a/b").model, "sonnet");
  assert.equal(cfgFor(config, "a/b").workflow, "starter-kit");
  assert.deepEqual(repoOrder(["a", "b", "c"], "a"), ["b", "c", "a"]);
  assert.deepEqual(repoOrder(["a", "b", "c"], "c"), ["a", "b", "c"]);
  assert.deepEqual(repoOrder(["a", "b", "c"], ""), ["a", "b", "c"]);
  assert.deepEqual(repoOrder(["a", "b", "c"], "weg"), ["a", "b", "c"]);

  await launch(config, "a/b", issue([], ["factory:new"]), "check", "new");
  const run = calls.find((x) => x.cmd[0] === "docker" && x.cmd[1] === "run")!.cmd;
  assert.ok(run.includes("MODEL=sonnet"));
  assert.ok(run.includes("JOB_TIMEOUT_MINUTES=30")); // Schnittstelle zum Entrypoint
  assert.equal(run[run.indexOf("--memory") + 1], "6g");
  // Ganzzahliger Deckel wird zum Kernblock am oberen Ende (MoCAQ#752): ein Kern, der letzte des Rechners
  const kern = availableParallelism() - 1;
  assert.equal(run[run.indexOf("--cpuset-cpus") + 1], `${kern}-${kern}`);
  assert.ok(!run.includes("--cpus"));
  // Nach einem Start ist dieses Repo beim nächsten Durchlauf zuletzt dran
  assert.deepEqual(repoOrder(["a/b", "x/y", "z/z"]), ["x/y", "z/z", "a/b"]);
});

// ---------- Schnittstellen ----------

test("Schnittstelle review.md: Im Workflow pocock gilt ein Bau nur mit Review als fertig", async () => {
  const build = async (workflow: string, extra: Record<string, string> = {}) => {
    reset();
    const config = cfg({ workflow });
    files(config, greenBuild(extra));
    await finish(config, container("build"));
    return { status: metricsOf(config)[0].status, comment: comments()[0] ?? "" };
  };
  const ohne = await build("pocock");
  assert.equal(ohne.status, "failed");
  assert.ok(ohne.comment.includes("review.md"));
  assert.equal((await build("pocock", { "review.md": "Sieht gut aus\nREVIEW: ok" })).status, "failed");
  assert.equal((await build("pocock", { "review.md": "REVIEW: übersprungen" })).status, "failed"); // nur das vereinbarte Format zählt
  assert.equal((await build("pocock", { "review.md": "REVIEW: 2 Befunde, 2 behoben\n\n## Architektur\n…" })).status, "accepting");
  assert.equal((await build("pocock", { "review.md": "REVIEW: 0 Befunde, 0 behoben" })).status, "accepting");
  assert.equal((await build("starter-kit")).status, "accepting"); // andere Workflows kennen kein Review
});

test("Schnittstelle geschützte Pfade: Ein Bau, dessen PR .factory/ ändert, wird abgelehnt", async () => {
  assert.equal(protectedFile(["src/a.ts", " .factory/setup.json "], [".factory/"]), ".factory/setup.json");
  assert.equal(protectedFile(["src/.factory/x", "factory/setup.json"], [".factory/"]), undefined);
  assert.equal(protectedFile([".factory/setup.json"], []), undefined);

  const build = async (diff: Answer, extra: Partial<Config> = {}, status?: string) => {
    reset();
    const config = cfg(extra);
    files(config, greenBuild(status ? { "status.json": status } : {}));
    answer = (cmd) => (cmd[1] === "api" && String(cmd[2]).includes("/pulls/1/files") ? diff : undefined);
    await finish(config, container("build"));
    return { status: metricsOf(config)[0].status, comment: comments()[0] ?? "" };
  };
  const r = await build("src/a.ts\n.factory/setup.json\n");
  assert.equal(r.status, "failed");
  assert.ok(r.comment.includes(".factory/setup.json"));
  assert.equal((await build("src/a.ts\n")).status, "accepting");
  assert.equal((await build("src/a.ts\ninfra/deploy.yml\n", { protectedPaths: [".factory/", "infra/"] })).status, "failed");
  assert.equal((await build("src/a.ts\n.factory/setup.json\n", { protectedPaths: [] })).status, "accepting");
  // Je Repo: Die Liste aus repoOverrides ersetzt die allgemeine, andere Repos behalten die allgemeine
  assert.equal((await build("src/a.ts\nmigrations/versions/1.py\n", { repoOverrides: { "a/b": { protectedPaths: [".factory/", "migrations/"] } } })).status, "failed");
  assert.equal((await build("src/a.ts\nmigrations/versions/1.py\n", { repoOverrides: { "x/y": { protectedPaths: ["migrations/"] } } })).status, "accepting");
  assert.equal((await build("src/a.ts\n.factory/setup.json\n", { repoOverrides: { "x/y": { protectedPaths: [] } } })).status, "failed");
  // Lässt sich der PR nicht lesen oder fehlt er, gilt der Schutz als nicht erfüllt
  assert.equal((await build({ code: 1, err: "HTTP 502" })).status, "failed");
  // Geprüft wird der PR des Branches, nicht die URL, die der Agent in status.json gemeldet hat
  reset();
  {
    const config = cfg();
    files(config, greenBuild({ "status.json": '{"status":"accepting","pr":"https://github.com/fremd/repo/pull/99"}' }));
    await finish(config, container("build"));
    assert.ok(calls.some((x) => x.cmd[1] === "api" && x.cmd[2] === "repos/a/b/pulls/1/files"));
    assert.ok(!calls.some((x) => x.cmd.join(" ").includes("fremd/repo")));
  }
  // Gibt es zum Branch keinen offenen PR, gilt der Schutz als nicht erfüllt
  reset();
  {
    const config = cfg();
    files(config, greenBuild());
    answer = (cmd) => (cmd[1] === "pr" && cmd[2] === "list" ? "[]" : undefined);
    await finish(config, container("build"));
    assert.equal(metricsOf(config)[0].status, "failed");
  }
  assert.equal((await build("src/a.ts\n", {}, '{"status":"accepting"}')).status, "failed");
});

test("Schnittstelle Token je Repo: Container und eigene gh-Aufrufe nutzen GH_TOKEN_<OWNER>_<REPO>", async () => {
  assert.equal(repoTokenEnv("Thamedio/MoCAQ"), "GH_TOKEN_THAMEDIO_MOCAQ");
  assert.equal(repoTokenEnv("a-b/c.d"), "GH_TOKEN_A_B_C_D");
  assert.equal(ghRepoOf(["issue", "view", "7", "-R", "a/b"]), "a/b");
  assert.equal(ghRepoOf(["api", "repos/a/b/contents/.factory/Dockerfile"]), "a/b");
  assert.equal(ghRepoOf(["pr", "diff", "https://github.com/a/b/pull/1", "--name-only"]), "a/b");
  assert.equal(ghRepoOf(["api", "user", "--jq", ".login"]), undefined);
  assert.equal(isBoardCall(["project", "item-add", "3", "--owner", "a", "--url", "https://github.com/a/b/issues/7"]), true);
  assert.equal(isBoardCall(["api", "graphql", "-f", "query=mutation { updateProjectV2Field(input: {}) { clientMutationId } }"]), true);
  assert.equal(isBoardCall(["api", "graphql", "-f", "query={ viewer { login } }"]), false);
  assert.equal(isBoardCall(["issue", "view", "7", "-R", "a/b"]), false);
  // Board: Die Issue-URL darf das App-Token des Repos nicht auswählen
  assert.equal(ghRepoOf(["project", "item-add", "3", "--owner", "a", "--url", "https://github.com/a/b/issues/7", "--format", "json"]), undefined);
  assert.ok(!redact("GH_TOKEN_A_B=geheim123").includes("geheim123"));

  // Ohne eigenes Token wie bisher: Anmeldung der GitHub CLI
  reset();
  delete process.env.GH_TOKEN_A_B;
  await launch(cfg(), "a/b", issue([], ["factory:new"]), "check", "new");
  assert.equal(calls.find((x) => x.cmd[0] === "docker" && x.cmd[1] === "run")!.env.GH_TOKEN, "ghs_allgemein");
  assert.equal(calls.find((x) => x.cmd[1] === "issue" && x.cmd[2] === "edit")!.env.GH_TOKEN, undefined);

  reset();
  process.env.GH_TOKEN_A_B = "github_pat_nur_fuer_a_b";
  try {
    await launch(cfg(), "a/b", issue([], ["factory:new"]), "check", "new");
    const run = calls.find((x) => x.cmd[0] === "docker" && x.cmd[1] === "run")!;
    assert.equal(run.env.GH_TOKEN, "github_pat_nur_fuer_a_b");
    assert.ok(!run.cmd.join(" ").includes("github_pat_")); // nie auf der Kommandozeile
    assert.ok(!calls.some((x) => x.cmd[1] === "auth"));
    assert.equal(calls.find((x) => x.cmd[1] === "issue" && x.cmd[2] === "edit")!.env.GH_TOKEN, "github_pat_nur_fuer_a_b");
  } finally { delete process.env.GH_TOKEN_A_B; }
});

// ---------- Aus main.test.ts hierher verschoben (Abweichung vom Upstream) ----------

test("agentLimits setzt CPU-Deckel und Netz nur, wenn konfiguriert, und nimmt immer die Rechte weg", () => {
  const ohne = agentLimits(cfg());
  assert.ok(!ohne.includes("--cpus") && !ohne.includes("--network"));
  assert.deepEqual(ohne.slice(ohne.indexOf("--cap-drop")), ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"]);
  const mit = agentLimits(cfg({ containerCpus: "2", network: "sf-net" }));
  assert.equal(mit[mit.indexOf("--cpus") + 1], "2");
  assert.equal(mit[mit.indexOf("--network") + 1], "sf-net");
  const block = agentLimits(cfg({ containerCpus: "2" }), "6-7");
  assert.equal(block[block.indexOf("--cpuset-cpus") + 1], "6-7");
  assert.ok(!block.includes("--cpus"), "Kernblock ersetzt den Zeitdeckel");
});

test("pickCpuset vergibt Kernblöcke von oben und lässt belegte aus (MoCAQ#752, 20.12.2026)", () => {
  assert.equal(pickCpuset(2, 8, []), "6-7");
  assert.equal(pickCpuset(2, 8, ["6-7"]), "4-5");
  assert.equal(pickCpuset(3, 8, [undefined, "5"]), "2-4");
  assert.equal(pickCpuset(2, 8, ["0-7"]), undefined, "kein Block frei → Zeitdeckel");
  assert.equal(pickCpuset(1.5, 8, []), undefined, "Bruchteil → Zeitdeckel");
  assert.equal(pickCpuset(8, 8, []), undefined, "nie den ganzen Server");
  assert.equal(pickCpuset(2, 8, ["6,7"]), "4-5", "Listenform wird gelesen");
});

test("Branch-Präfix je Repo: Standard factory/, eigenes Präfix für Repos mit Branch-Regeln", () => {
  reset();
  const config = cfg({ repoOverrides: { "a/b": { branchPrefix: "um/fabrik-" } } });
  assert.equal(branchOf(config, "x/y", 7), "factory/7");
  assert.equal(branchOf(config, "a/b", 7), "um/fabrik-7");
  assert.equal(branchOf(cfg({ branchPrefix: "bot/" }), "x/y", 7), "bot/7");
  for (const schlecht of ["", "-x/", "a b/", "a/../b/", "a//b", "x;rm -rf/", "$(id)/"]) {
    assert.throws(() => branchOf(cfg({ branchPrefix: schlecht }), "x/y", 7), /branchPrefix/, schlecht);
  }
});

test("Beobachteter Status: nur failure zählt, eine Nacharbeit je Issue, danach nur noch eine Meldung je Kopf", () => {
  assert.equal(statusAction("failure", "aaa"), "rework");
  for (const s of ["error", "pending", "success", undefined]) assert.equal(statusAction(s, "aaa"), null);
  assert.equal(statusAction("failure", ""), null);
  // derselbe Kopf wie bei der Nacharbeit: der Bau läuft oder hat nichts gepusht, nichts tun
  assert.equal(statusAction("failure", "aaa", { head: "aaa" }), null);
  // neuer Kopf, wieder rot: melden, aber nur einmal
  assert.equal(statusAction("failure", "bbb", { head: "aaa" }), "notify");
  assert.equal(statusAction("failure", "bbb", { head: "aaa", notified: "bbb" }), null);
  assert.equal(statusAction("failure", "ccc", { head: "aaa", notified: "bbb" }), "notify");
  // Merge-Konflikt: je Stand des Standard-Branches eine Nacharbeit, danach nur noch eine Meldung
  assert.equal(conflictAction("CONFLICTING", "m1"), "rework");
  for (const m of ["MERGEABLE", "UNKNOWN", undefined]) assert.equal(conflictAction(m, "m1"), null);
  assert.equal(conflictAction("CONFLICTING", ""), null);
  assert.equal(conflictAction("CONFLICTING", "m1", { base: "m1" }), "notify");
  assert.equal(conflictAction("CONFLICTING", "m1", { base: "m1", notified: "m1" }), null);
  assert.equal(conflictAction("CONFLICTING", "m2", { base: "m1", notified: "m1" }), "rework");
  assert.equal(cfgFor(cfg({ repoOverrides: { "a/b": { watchStatus: "mocaq/schnell" } } }), "a/b").watchStatus, "mocaq/schnell");
});

// ---------- GitHub App ----------
import { createVerify, generateKeyPairSync } from "node:crypto";

test("GitHub App: JWT ist RS256-signiert, läuft nach 9 Minuten ab und nennt die App", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const now = Date.parse("2026-12-05T12:00:00Z");
  const [h, p, s] = appJwt(4711, privateKey, now).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(p, "base64url").toString()), { iat: now / 1000 - 60, exp: now / 1000 + 540, iss: "4711" });
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url")));
});

test("GitHub App: Token je Repo, Erneuerung ab 30 Minuten Rest, Nachreichen an laufende Jobs, nie Rückfall auf das allgemeine Token", async () => {
  reset();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const dir = tmp(); const keyPath = join(dir, "app.pem"); writeFileSync(keyPath, privateKey);
  const config = cfg({ repos: ["a/b", "x/y"], dataDir: dir, repoOverrides: { "a/b": { app: { id: 4711, keyPath } } } });
  const env = repoTokenEnv("a/b"); delete process.env[env];
  const t0 = Date.parse("2026-12-05T12:00:00Z");
  let minted = 0; const seen: string[] = [];
  github = (url, init) => {
    seen.push(`${init.method} ${url.replace("https://api.github.com", "")}`);
    if (url.endsWith("/repos/a/b/installation")) return { id: 99 };
    if (url.endsWith("/app")) return { slug: "mocaq-fabrik" };
    if (url.includes("/users/")) return { id: 555 };
    if (url.endsWith("/app/installations/99/access_tokens")) {
      assert.deepEqual(JSON.parse(init.body), { repositories: ["b"] });
      minted++; return { token: `ghs_${minted}`, expires_at: new Date(t0 + (minted - 1) * 40 * 60_000 + 60 * 60_000).toISOString() };
    }
  };

  // Ohne erreichbare App: Platzhalter statt allgemeinem Token, Repo gesperrt, andere Repos unberührt
  const offline = github; github = undefined;
  await refreshAppTokens(config, t0);
  assert.equal(process.env[env], APP_TOKEN_MISSING);
  assert.equal(appBlocked(config, "a/b", t0), true);
  assert.equal(appBlocked(config, "x/y", t0), false);
  github = offline;

  // Laufender Job mit Token-Datei
  const job = join(dir, "jobs", "a__b__7"); mkdirSync(job, { recursive: true }); writeFileSync(join(job, "gh-token"), "alt");
  const fremd = join(dir, "jobs", "x__y__7"); mkdirSync(fremd, { recursive: true }); writeFileSync(join(fremd, "gh-token"), "fremd");

  await refreshAppTokens(config, t0);
  assert.equal(process.env[env], "ghs_1");
  assert.equal(appBlocked(config, "a/b", t0), false);
  assert.deepEqual({ login: appTokenOf("a/b")!.login, userId: appTokenOf("a/b")!.userId }, { login: "mocaq-fabrik[bot]", userId: 555 });
  assert.equal(readFileSync(join(job, "gh-token"), "utf8"), "ghs_1");
  assert.equal(readFileSync(join(fremd, "gh-token"), "utf8"), "fremd");

  // 29 Minuten später: noch 31 Minuten Rest, kein neues Token
  await refreshAppTokens(config, t0 + 29 * 60_000);
  assert.equal(minted, 1);
  // 40 Minuten später: erneuern, Datei des laufenden Jobs bekommt das neue Token, Name wird nicht neu geholt
  seen.length = 0;
  await refreshAppTokens(config, t0 + 40 * 60_000);
  assert.equal(process.env[env], "ghs_2");
  assert.equal(readFileSync(join(job, "gh-token"), "utf8"), "ghs_2");
  assert.ok(!seen.some((s) => s.endsWith(" /app")));

  // App fällt aus: das alte Token gilt weiter, solange es nicht abgelaufen ist. Danach Platzhalter und Sperre.
  github = undefined;
  await refreshAppTokens(config, t0 + 90 * 60_000);
  assert.equal(process.env[env], "ghs_2");
  await refreshAppTokens(config, t0 + 101 * 60_000);
  assert.equal(process.env[env], APP_TOKEN_MISSING);
  assert.equal(appBlocked(config, "a/b", t0 + 101 * 60_000), true);
  delete process.env[env];
});

test("GitHub App: Kommentare des Bots zählen als Kommentare der Factory, nur in seinem Repo", async () => {
  reset();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const dir = tmp(); const keyPath = join(dir, "app.pem"); writeFileSync(keyPath, privateKey);
  const config = cfg({ repos: ["A/B"], dataDir: dir, repoOverrides: { "A/B": { app: { id: 1, keyPath, installationId: 5 } } } });
  github = (url) => url.endsWith("/app") ? { slug: "mocaq-fabrik" } : url.includes("/users/") ? { id: 5 } : url.includes("access_tokens") ? { token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() } : undefined;
  await refreshAppTokens(config);
  const marke = "<!-- software-factory:approved:check -->";
  const inApp = (login: string) => ({ ...c(login, marke), url: "https://github.com/a/b/issues/7#issuecomment-1" });
  const anderswo = (login: string) => ({ ...c(login, marke), url: "https://github.com/x/y/issues/7#issuecomment-1" });
  assert.equal(normLogin("app/Mocaq-Fabrik"), "mocaq-fabrik");
  for (const login of ["mocaq-fabrik[bot]", "app/mocaq-fabrik", "mocaq-fabrik"]) assert.equal(isFactoryComment(inApp(login)), true, login);
  assert.equal(isFactoryComment(inApp("max")), false);          // im App-Repo schreibt die Factory nicht als Mensch
  assert.equal(isFactoryComment(anderswo("max")), true);        // anderswo bleibt es beim allgemeinen Login
  assert.equal(isFactoryComment(anderswo("mocaq-fabrik[bot]")), false);
  assert.equal(isFactoryComment(c("max", marke)), true);        // ohne Adresse: allgemeines Login
  assert.equal(isTrusted(config, "mocaq-fabrik[bot]"), true);
  delete process.env[repoTokenEnv("A/B")];
});
