// Software Factory – Runner
// Läuft dauerhaft auf dem Server. Holt GitHub Issues mit dem Label "factory",
// startet pro Issue einen Docker-Container mit Claude Code und hält Labels und Board aktuell.
// Er schreibt selbst nie Code. Das macht der Agent im Container.

import {
  appendFileSync, closeSync, constants, existsSync, fchownSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  rmSync, statSync, writeFileSync, writeSync, chownSync,
} from "node:fs";
import { join } from "node:path";
import { availableParallelism, loadavg } from "node:os";
import { createSign } from "node:crypto";

export type Config = {
  repos: string[];
  label: string;
  /** Wie viele Agent-Läufe gleichzeitig, über alle Phasen und Repos (Prüfung, Bau, Abnahme, Verbesserung) */
  maxParallel: number;
  model: string;
  workflow: string;
  pollSeconds: number;
  jobTimeoutMinutes: number;
  image: string;
  dataDir: string;
  containerMemory: string;
  /** CPU-Deckel je Agent-Container (docker --cpus), z. B. "2". Leer = kein Deckel */
  containerCpus?: string;
  /** Eigenes Docker-Netz für Agent-Container (siehe deploy/netz.sh). Leer = Standard-Bridge */
  network?: string;
  /** Wie oft die Abnahme zurück in die Entwicklung geben darf. Danach entscheidet der Mensch. */
  maxReworks: number;
  /** GitHub-Nutzer, deren Kommentare die Factory als Antwort oder Änderungswunsch annimmt (zusätzlich zum eigenen Login) */
  allowedUsers?: string[];
  project?: { owner: string; number: number };
  /** Factory-Repo, in dem der Verbesserungs-Lauf Vorschläge als Pull Request öffnet */
  factoryRepo?: string;
  /** Verbesserungs-Lauf automatisch alle X Tage (zusätzlich zu `factory-improve`). Standard: aus */
  improve?: { everyDays?: number };
  /** Vorschau pro PR mit Passwortschutz (Nutzer "factory"). Mit domain über HTTPS, sonst http://<host>:<4000+slot> */
  preview?: { host: string; domain?: string; password: string; max?: number; memory?: string };
  /** Pfad-Präfixe, die ein Bau-PR nicht ändern darf (Prüfvorgaben, Dockerfile). Standard: [".factory/"] */
  protectedPaths?: string[];
  /** Benachrichtigung per ntfy: POST an die URL (inkl. Thema). tokenEnv = Name der Umgebungsvariable mit dem Zugangstoken */
  notify?: { url: string; tokenEnv?: string };
  /** Pause für neue Starts, wenn ein Fehler alle Läufe trifft (Login abgelaufen, Limit erreicht). Standard: 30 */
  pauseMinutes?: number;
  /** Schutz des Servers: kein neuer Start über dieser Temperatur bzw. Last (1-Minuten-Mittel). Fehlende Temperatur-Datei oder Schwelle 0 = Schutz aus */
  guard?: { tempPath?: string; maxTempC?: number; maxLoad?: number };
  /** Anfang des Branch-Namens, die Issue-Nummer wird angehängt. Standard: "factory/". Für Repos, deren Prüfung nur bestimmte Branches aufgreift (z. B. "um/fabrik-") */
  branchPrefix?: string;
  /** Name eines Commit-Status, den eine fremde Prüfung nach dem Bau setzt (z. B. "mocaq/schnell"). Wird er am PR-Kopf rot, startet die Factory einmal je Issue von selbst eine Nacharbeit, danach meldet sie sich nur noch. */
  watchStatus?: string;
  /** GitHub App statt Nutzer-Token: App-ID (oder Client-ID), Pfad zum privaten Schlüssel (PEM), optional die Installations-ID. Der Runner holt daraus Stunden-Tokens und erneuert sie auch für laufende Container. */
  app?: AppConfig;
  /** Abweichende Werte für einzelne Repos */
  repoOverrides?: { [repo: string]: RepoOverride };
};
export type AppConfig = { id: string | number; keyPath: string; installationId?: number };
export type RepoOverride = { app?: AppConfig; model?: string; jobTimeoutMinutes?: number; containerMemory?: string; containerCpus?: string; branchPrefix?: string; watchStatus?: string; protectedPaths?: string[] };

type Comment = { author: { login: string } | null; body: string; createdAt: string; url?: string };
type Issue = { number: number; title: string; body: string; url: string; labels: { name: string }[]; comments: Comment[]; parent?: { number: number } | null };
type Container = { name: string; repo: string; issue: number; phase: Phase; mode: string; running: boolean; startedAt: string; finishedAt: string; exitCode: number; oomKilled?: boolean; cpuset?: string };
type Phase = "check" | "build" | "accept";
type Mode = "new" | "answer" | "change-request" | "retry" | "rework";

const CONFIG_PATH = process.env.FACTORY_CONFIG ?? "/etc/software-factory/config.json";
const MARK = "<!-- software-factory:";
// Status eines Issues (Label factory:<status>) und die Spalte dazu auf dem Board
const STATUS: Record<string, { name: string; color: string; description: string }> = {
  new: { name: "Neu", color: "GRAY", description: "Angelegt, die Factory hat es noch nicht geprüft" },
  checking: { name: "In Prüfung", color: "BLUE", description: "Die Factory prüft Spec bzw. Bug-Beschreibung" },
  question: { name: "Rückfrage", color: "YELLOW", description: "Die Factory braucht eine Antwort von dir" },
  rejected: { name: "Abgelehnt", color: "RED", description: "So nicht baubar, die Spec muss überarbeitet werden" },
  approved: { name: "Freigegeben", color: "PURPLE", description: "Prüfung bestanden, wartet auf einen freien Platz" },
  working: { name: "In Arbeit", color: "ORANGE", description: "Architektur, Umsetzung, Tests" },
  accepting: { name: "Abnahme", color: "BLUE", description: "Ein unabhängiger Agent testet den Pull Request" },
  review: { name: "Review", color: "PINK", description: "PR und Vorschau sind bereit, du bist dran" },
  done: { name: "Fertig", color: "GREEN", description: "Gemergt" },
  failed: { name: "Fehlgeschlagen", color: "RED", description: "Technisch hängen geblieben, Kommentar startet neuen Versuch" },
};
const STEPS: Record<string, string> = { architecture: "Architektur", implementing: "Umsetzung", verifying: "Tests" };
// Alte Labels (vor dem neuen Status-Modell) → neue
const LEGACY: Record<string, string> = {
  queued: "new", triage: "checking", investigating: "working", implementing: "working",
  verifying: "working", pr: "review", waiting: "question",
};
let CONTAINER_UID = 1001; // Nutzer im Job-Image, wird beim Start aus dem Image gelesen
/** GitHub-Login, unter dem die Factory kommentiert. Nur Marker dieses Logins zählen als Factory-Zustand. */
let FACTORY_LOGIN = "";
export const setFactoryLogin = (login: string) => { FACTORY_LOGIN = login; };
export const setContainerUid = (uid: number) => { CONTAINER_UID = uid; }; // für Tests

function log(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

// Für Zustände, die jeder Takt erneut sieht: je Schlüssel nur einmal pro Dienstlauf ins Journal
const loggedOnce = new Set<string>();
function logOnce(key: string, event: string, data: Record<string, unknown> = {}) {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  log(event, data);
}

export function loadConfig(path = CONFIG_PATH): Config {
  const c = JSON.parse(readFileSync(path, "utf8"));
  return {
    label: "factory", maxParallel: 2, model: "opus", workflow: "starter-kit", pollSeconds: 60,
    jobTimeoutMinutes: 90, image: "software-factory-job:latest", dataDir: "/var/lib/software-factory",
    containerMemory: "3g", maxReworks: 2, pauseMinutes: 30, protectedPaths: [".factory/"], ...c,
  };
}

/** Branch der Factory für ein Issue. Ein Präfix mit Zeichen, die Git oder die Shell stören, ist ein Konfigurationsfehler. */
export function branchOf(cfg: Config, repo: string, n: number): string {
  const prefix = cfgFor(cfg, repo).branchPrefix ?? "factory/";
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(prefix) || prefix.includes("..") || prefix.includes("//")) throw new Error(`branchPrefix für ${repo} ist ungültig: ${JSON.stringify(prefix)}`);
  return `${prefix}${n}`;
}

/**
 * Reaktion auf den beobachteten Status am PR-Kopf. Nur "failure" ist ein Urteil über den Code;
 * "error" (die Prüfung selbst hatte ein Problem), "pending" und "success" lösen nichts aus.
 * Die erste rote Meldung je Issue startet eine Nacharbeit, jede weitere auf einem neuen Kopf nur noch eine Meldung.
 */
export function statusAction(state: string | undefined, head: string, done?: { head: string; notified?: string }): "rework" | "notify" | null {
  if (state !== "failure" || !head) return null;
  if (!done) return "rework";
  return done.head !== head && done.notified !== head ? "notify" : null;
}

/**
 * Reaktion auf einen PR, den GitHub als Konflikt meldet. Je Stand des Standard-Branches (base) gibt es
 * genau eine Nacharbeit: Die Fabrik mergt ihn ein. Steht der Konflikt danach gegen denselben Stand noch,
 * folgt eine Meldung an den Menschen statt einer Schleife. Zieht der Standard-Branch weiter, darf sie erneut ran.
 */
export function conflictAction(mergeable: string | undefined, base: string, done?: { base: string; notified?: string }): "rework" | "notify" | null {
  if (mergeable !== "CONFLICTING" || !base) return null;
  if (done?.base !== base) return "rework";
  return done.notified !== base ? "notify" : null;
}

/** Config für ein Repo: allgemeine Werte, überschrieben durch repoOverrides. */
export function cfgFor(cfg: Config, repo: string): Config {
  const o = cfg.repoOverrides?.[repo];
  if (!o) return cfg;
  const out = { ...cfg };
  for (const k of ["model", "jobTimeoutMinutes", "containerMemory", "containerCpus", "branchPrefix", "watchStatus", "protectedPaths", "app"] as const) if (o[k] !== undefined) (out as any)[k] = o[k];
  return out;
}

// ---------- GitHub App ----------
// Ein Repo mit `app` in der Config läuft unter der Identität einer GitHub App. Deren Tokens gelten 60 Minuten.
// Der Runner legt das jeweils gültige Token in GH_TOKEN_<OWNER>_<REPO> ab (alle gh-Aufrufe nutzen es dann wie ein
// festes Token je Repo) und schreibt es für laufende Container nach /work/gh-token.
type AppToken = { token: string; expiresAt: number; login: string; userId: number };
const appTokens = new Map<string, AppToken>();
const appLogins = new Map<string, string>();
/** Platzhalter, damit ein Repo mit App nie auf das allgemeine Token zurückfällt, wenn die App kein Token liefert. */
export const APP_TOKEN_MISSING = "app-token-fehlt";
const APP_RENEW_MS = 30 * 60_000;
export const resetApps = () => { appTokens.clear(); appLogins.clear(); };
export const appTokenOf = (repo: string) => appTokens.get(repo.toLowerCase());

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
/** Kurzlebiges JWT, mit dem sich die App selbst ausweist (RS256, 9 Minuten, Uhr eine Minute zurück gegen Abweichungen). */
export function appJwt(id: string | number, pem: string, now = Date.now()): string {
  const s = Math.floor(now / 1000);
  const body = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat: s - 60, exp: s + 540, iss: String(id) }))}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(pem).toString("base64url")}`;
}

async function appApi(path: string, auth: string, method = "GET", body?: unknown): Promise<any> {
  const r = await fetch(`https://api.github.com${path}`, {
    method, signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${auth}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "software-factory" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!r.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${r.status}`);
  return r.json();
}

/**
 * Für jedes Repo mit App ein gültiges Token bereithalten. Erneuert wird, sobald weniger als 30 Minuten bleiben;
 * laufende Container bekommen das neue Token über ihre Token-Datei. Liefert die App nichts und gibt es kein
 * früheres Token, steht ein Platzhalter in der Umgebung: Aufrufe scheitern dann, statt unter fremdem Login zu laufen.
 */
export async function refreshAppTokens(cfg: Config, now = Date.now()): Promise<void> {
  for (const repo of cfg.repos) {
    const app = cfgFor(cfg, repo).app;
    const key = repo.toLowerCase(), env = repoTokenEnv(repo);
    if (!app) continue;
    const have = appTokens.get(key);
    if (have && have.expiresAt - now > APP_RENEW_MS) { process.env[env] = have.token; continue; }
    try {
      const jwt = appJwt(app.id, readFileSync(app.keyPath, "utf8"), now);
      const installation = app.installationId ?? (await appApi(`/repos/${repo}/installation`, jwt)).id;
      const res = await appApi(`/app/installations/${installation}/access_tokens`, jwt, "POST", { repositories: [repo.split("/")[1]] });
      // Name und Nutzer-ID des Bots (für Kommentar-Erkennung und Commit-Adresse) einmal je Runner-Start
      let login = have?.login, userId = have?.userId;
      if (!login || !userId) {
        login = `${(await appApi("/app", jwt)).slug}[bot]`;
        userId = (await appApi(`/users/${encodeURIComponent(login)}`, res.token).catch(() => ({ id: 0 }))).id ?? 0;
      }
      const entry: AppToken = { token: res.token, expiresAt: Date.parse(res.expires_at), login: login!, userId: userId! };
      if (!entry.token || !Number.isFinite(entry.expiresAt)) throw new Error("Antwort ohne Token");
      appTokens.set(key, entry); appLogins.set(key, entry.login);
      process.env[env] = entry.token;
      // Laufende Jobs dieses Repos: neues Token nachreichen
      const jobs = join(cfg.dataDir, "jobs"), prefix = `${repo.replace("/", "__")}__`;
      for (const d of existsSync(jobs) ? readdirSync(jobs) : []) {
        if (!d.startsWith(prefix) || !existsSync(join(jobs, d, "gh-token"))) continue;
        try { writeJobFile(join(jobs, d, "gh-token"), entry.token, CONTAINER_UID, CONTAINER_UID, 0o600); } catch (e) { log("app:file-error", { repo, error: String(e) }); }
      }
      log("app:token", { repo, login: entry.login, expiresAt: res.expires_at });
    } catch (e) {
      const valid = have && have.expiresAt > now;
      process.env[env] = valid ? have!.token : APP_TOKEN_MISSING;
      log("app:error", { repo, error: redact(String(e)), fallback: valid ? "altes Token" : "keins" });
    }
  }
}
/** Repo mit App, für das gerade kein gültiges Token da ist: nichts anfassen. */
export const appBlocked = (cfg: Config, repo: string, now = Date.now()) =>
  !!cfgFor(cfg, repo).app && !((appTokens.get(repo.toLowerCase())?.expiresAt ?? 0) > now);

/** Name der Umgebungsvariable mit dem Token für genau ein Repo, z. B. GH_TOKEN_THAMEDIO_MOCAQ. */
export const repoTokenEnv = (repo: string) => `GH_TOKEN_${repo.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
/** Eigenes Token dieses Repos, falls gesetzt. Sonst gilt die Anmeldung der GitHub CLI. */
export const repoToken = (repo?: string) => (repo && process.env[repoTokenEnv(repo)]) || undefined;
/** Zu welchem Repo gehört ein gh-Aufruf? (-R besitzer/repo, repos/besitzer/repo/… oder eine GitHub-URL) */
export function ghRepoOf(args: string[]): string | undefined {
  // Board-Aufrufe (gh project …) gehören zu keinem Repo, auch wenn sie die URL eines Issues tragen:
  // Das Token einer GitHub App reicht nicht an das Projekt eines persönlichen Kontos, hier gilt das normale Login.
  if (args[0] === "project") return undefined;
  const r = args.indexOf("-R");
  if (r >= 0 && args[r + 1]) return args[r + 1];
  for (const a of args) {
    const m = a.match(/^\/?repos\/([^/\s]+\/[^/\s]+)(?:\/|$)/) ?? a.match(/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)(?:\/|$)/);
    if (m) return m[1];
  }
  return undefined;
}

async function run(cmd: string[], opts: { input?: string; env?: Record<string, string>; timeoutMs?: number; both?: boolean } = {}): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdin: opts.input !== undefined ? new Blob([opts.input]) : "ignore",
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...opts.env },
  });
  // Kein Aufruf darf den Runner dauerhaft blockieren
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, opts.timeoutMs ?? 5 * 60_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${cmd.slice(0, 3).join(" ")}: Zeitlimit überschritten`);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${err.trim() || out.trim()}`);
  return opts.both ? out + err : out;
}
/**
 * Board-Aufrufe: gh project … und die GraphQL-Änderung an den Spalten. Sie laufen mit GH_TOKEN_BOARD, wenn es gesetzt ist:
 * Fine-grained Tokens und App-Tokens erreichen das Projekt eines persönlichen Kontos nicht. Ohne die Variable gilt das normale Login.
 */
export const isBoardCall = (args: string[]) =>
  args[0] === "project" || (args[0] === "api" && args[1] === "graphql" && args.some((a) => a.includes("ProjectV2")));
// Aufrufe zu einem Repo mit eigenem Token (GH_TOKEN_<OWNER>_<REPO>) laufen mit diesem Token
const gh = (args: string[], input?: string) => {
  const token = isBoardCall(args) ? process.env.GH_TOKEN_BOARD : repoToken(ghRepoOf(args));
  return run(["gh", ...args], { input, env: token ? { GH_TOKEN: token } : undefined });
};
const docker = (args: string[], env?: Record<string, string>, timeoutMs?: number, both?: boolean) => run(["docker", ...args], { env, timeoutMs, both });

// ---------- Dateien aus Job-Ordnern ----------
// Der Container kann in seinem Job-Ordner beliebige Dateien anlegen, auch Symlinks auf Dateien des Servers.
// Der Runner läuft als root: Er liest und schreibt dort deshalb nur normale Dateien und folgt keinen Links.

/** Liest eine normale Datei (keine Symlinks, keine Geräte oder Pipes). Bei großen Dateien das Ende. */
export function readJobFile(path: string, maxBytes = 1_000_000): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

/** Legt eine Datei neu an (ein vorhandener Link wird entfernt, nicht verfolgt) und übergibt sie dem Container-Nutzer. */
export function writeJobFile(path: string, content: string, uid = CONTAINER_UID, gid = uid, mode = 0o644) {
  rmSync(path, { force: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try { writeSync(fd, content); fchownSync(fd, uid, gid); } finally { closeSync(fd); }
}

const readJobJson = (path: string, maxBytes = 200_000): any => {
  try { return JSON.parse(readJobFile(path, maxBytes) ?? ""); } catch { return null; }
};

/** Entfernt Zugangsdaten aus Texten, bevor sie öffentlich in GitHub landen. */
export function redact(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[Zugangsdaten entfernt]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[Zugangsdaten entfernt]")
    .replace(/\btk_[A-Za-z0-9]{20,}\b/g, "[Zugangsdaten entfernt]")
    .replace(/(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|GH_TOKEN(?:_[A-Z0-9_]+)?|GITHUB_TOKEN|NTFY_TOKEN)=\S+/g, "$1=[entfernt]");
}

// ---------- Dauerhafter Zustand pro Issue (nur für den Runner) ----------

/** Laufzeitfenster eines Containers. `void` = abgebrochen ohne Ergebnis (verloren, Sicherungsschalter). */
export type RunWindow = { start: string; end?: string; phase: Phase; mode: string; void?: boolean };
type IssueState = {
  lostRetries?: number;
  /** Laufzeitfenster aller Container dieses Issues (die letzten 50) */
  runs?: RunWindow[];
  /** Unterbrochener Lauf: im selben Modus fortsetzen. free = ohne lostRetries zu verbrauchen (Sicherungsschalter) */
  resume?: { phase: Phase; mode: Mode; free?: boolean };
  /** Grund, aus dem der Runner den Container beendet hat (übersteht einen zweiten Auswertungsversuch) */
  kill?: { startedAt: string; reason: string };
  /** StartedAt des zuletzt fertig ausgewerteten Containers: Auswertung nie doppelt */
  finished?: string;
  /** Schon erfasstes Ergebnis ohne Merge, z. B. "closed:12" */
  outcome?: string;
  /** Nacharbeit wegen eines roten watchStatus: head = Kopf, der rot war. notified = Kopf, zu dem schon gemeldet wurde */
  statusRework?: { head: string; notified?: string };
  /** Nacharbeit wegen eines Merge-Konflikts: base = Stand des Standard-Branches, gegen den eingemergt wurde */
  conflictRework?: { base: string; notified?: string };
};
const stateFile = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "state", `${repo.replace("/", "__")}__${n}.json`);
function getState(cfg: Config, repo: string, n: number): IssueState {
  try { return JSON.parse(readFileSync(stateFile(cfg, repo, n), "utf8")); } catch { return {}; }
}
function setState(cfg: Config, repo: string, n: number, s: IssueState) {
  mkdirSync(join(cfg.dataDir, "state"), { recursive: true });
  // Die Laufzeitfenster überleben jedes Zurücksetzen: an ihnen hängt, welche Kommentare vom Agenten stammen
  const runs = s.runs ?? getState(cfg, repo, n).runs;
  writeFileSync(stateFile(cfg, repo, n), JSON.stringify({ ...s, ...(runs ? { runs } : {}) }));
}

/** Schließt offene Laufzeitfenster (Container beendet oder verschwunden). */
export function closeRuns(runs: RunWindow[] | undefined, end: string, voided = false): RunWindow[] {
  return (runs ?? []).map((r) => (r.end ? r : { ...r, end, ...(voided ? { void: true } : {}) }));
}
const RUN_TOLERANCE_MS = 10_000; // Uhren von Server und GitHub laufen nicht exakt gleich
/** Fällt der Zeitpunkt in ein Laufzeitfenster? Ein offenes Fenster reicht bis jetzt. */
export function inRunWindow(runs: RunWindow[] | undefined, createdAt: string): boolean {
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return false;
  return (runs ?? []).some((r) => {
    const start = Date.parse(r.start), end = r.end ? Date.parse(r.end) : Infinity;
    return t >= start - RUN_TOLERANCE_MS && t <= end;
  });
}

// ---------- GitHub ----------

const stageOf = (issue: { labels: { name: string }[] }) =>
  issue.labels.map((l) => l.name).find((n) => n.startsWith("factory:"))?.slice("factory:".length);

async function setStage(repo: string, issue: Issue, stage: string) {
  const args = ["issue", "edit", String(issue.number), "-R", repo, "--add-label", `factory:${stage}`];
  for (const l of issue.labels) if (l.name.startsWith("factory:") && l.name !== `factory:${stage}`) args.push("--remove-label", l.name);
  await gh(args);
  issue.labels = issue.labels.filter((l) => !l.name.startsWith("factory:")).concat({ name: `factory:${stage}` });
}

async function comment(repo: string, n: number, stage: string, text: string) {
  await gh(["issue", "comment", String(n), "-R", repo, "--body-file", "-"], `${MARK}${stage} -->\n${text}`);
}

/** Bot-Logins kommen je nach Schnittstelle als "name[bot]", "app/name" oder "name": für den Vergleich vereinheitlichen. */
export const normLogin = (login: string) => login.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
const loginOf = (c: Comment) => c.author?.login ?? "";
/** Login, unter dem die Factory in dem Repo dieses Kommentars schreibt: die App des Repos, sonst das allgemeine Login. */
export function factoryLoginOf(c: Comment): string {
  const repo = c.url?.match(/github\.com\/([^/]+\/[^/]+)\//)?.[1].toLowerCase();
  return (repo && appLogins.get(repo)) || FACTORY_LOGIN;
}
const fromFactory = (c: Comment) => { const own = factoryLoginOf(c); return !!own && normLogin(loginOf(c)) === normLogin(own); };
/** Kommentar der Factory selbst: Marker zählen nur, wenn sie vom Login der Factory stammen. */
export const isFactoryComment = (c: Comment) => fromFactory(c) && c.body.includes(MARK);
/** Darf diese Person der Factory antworten oder Änderungen wünschen? */
export const isTrusted = (cfg: Config, login: string) =>
  !!login && (login === FACTORY_LOGIN || [...appLogins.values()].some((a) => normLogin(a) === normLogin(login)) || (cfg.allowedUsers ?? []).some((u) => u.toLowerCase() === login.toLowerCase()));

/** Letzter Kommentar der Factory: Status und Phase aus dem Marker. */
export function lastFactoryMarker(issue: Issue): { status: string; phase?: Phase } | null {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    if (!isFactoryComment(issue.comments[i])) continue;
    const m = issue.comments[i].body.match(/<!-- software-factory:(\w+)(?::(\w+))? -->/);
    if (m) return { status: m[1], phase: m[2] as Phase | undefined };
  }
  return null;
}

/** Wie oft die Abnahme seit der letzten Freigabe bzw. dem letzten Review zurückgegeben hat. */
export function reworksSinceApproval(issue: Issue): number {
  let n = 0;
  for (const c of issue.comments.filter(isFactoryComment)) {
    if (c.body.includes(`${MARK}approved:`) || c.body.includes(`${MARK}review:`)) n = 0;
    else if (c.body.includes(`${MARK}rework:`)) n++;
  }
  return n;
}

/**
 * Kommentar des Agenten ohne Marker: Die Factory arbeitet unter dem Login des Menschen. Was dieser Login
 * schreibt, während ein Container läuft, stammt vom Agenten und ist keine Antwort des Menschen.
 */
export const isAgentComment = (c: Comment, runs?: RunWindow[]) =>
  fromFactory(c) && !c.body.includes(MARK) && inRunWindow(runs, c.createdAt);

/** Kommentare berechtigter Menschen nach dem letzten Kommentar der Factory. `runs` = Laufzeitfenster der Container. */
export function humanCommentsSinceFactory(cfg: Config, issue: Issue, runs?: RunWindow[]): Comment[] {
  let last = -1;
  issue.comments.forEach((c, i) => { if (isFactoryComment(c)) last = i; });
  return issue.comments.slice(last + 1).filter((c) => !c.body.includes(MARK) && isTrusted(cfg, loginOf(c)) && !isAgentComment(c, runs));
}

/** Gab es je eine Freigabe durch die Prüfung? Ohne sie startet nie ein Bau. */
export const hasApproval = (issue: Issue) => issue.comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}approved:`));

async function listOpenIssues(cfg: Config, repo: string): Promise<Issue[]> {
  const args = ["issue", "list", "-R", repo, "--label", cfg.label, "--state", "open", "--limit", "100", "--json"];
  try { return JSON.parse(await gh([...args, "number,title,body,url,labels,comments,parent"])); }
  catch (e) {
    // Ältere GitHub CLI kennt das Feld "parent" noch nicht
    if (!String(e).includes("parent")) throw e;
    log("gh:no-parent-field", { hint: "GitHub CLI aktualisieren (ab 2.94), sonst werden Sub-Issues nicht erkannt" });
    return JSON.parse(await gh([...args, "number,title,body,url,labels,comments"]));
  }
}

async function findPr(cfg: Config, repo: string, n: number, state: "open" | "merged" | "all") {
  const prs = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", branchOf(cfg, repo, n), "--state", state, "--json", "number,url,state"]));
  return prs[0] as { number: number; url: string; state: string } | undefined;
}

type Pr = { number: number; url: string; state: string; mergedAt?: string | null; closedAt?: string | null };
/** Ergebnis eines Issues aus allen PRs seines Branches: gemergt, verworfen (alle geschlossen) oder noch offen (null). */
export function prOutcome(prs: Pr[]): { status: "merged" | "closed"; pr: Pr } | null {
  const merged = prs.find((p) => p.state === "MERGED");
  if (merged) return { status: "merged", pr: merged };
  if (prs.some((p) => p.state === "OPEN")) return null;
  const closed = prs.find((p) => p.state === "CLOSED");
  return closed ? { status: "closed", pr: closed } : null;
}

/** Metrikzeile zum Ergebnis einer Aufgabe: Wie viel Nacharbeit war nötig, wie lange hat es gedauert? */
export function outcomeMetric(cfg: Config, repo: string, issue: Issue, runs: RunWindow[] | undefined, outcome: { status: "merged" | "closed"; pr: Pr }, now = new Date()) {
  const real = (runs ?? []).filter((r) => !r.void);
  const claimed = issue.comments.find((c) => isFactoryComment(c) && c.body.includes(`${MARK}claimed`))?.createdAt ?? runs?.[0]?.start;
  const end = Date.parse(outcome.pr.mergedAt ?? outcome.pr.closedAt ?? "") || now.getTime();
  const seconds = claimed ? Math.round((end - Date.parse(claimed)) / 1000) : NaN;
  return {
    t: now.toISOString(), repo, issue: issue.number, phase: "outcome", status: outcome.status,
    changeRequests: real.filter((r) => r.mode === "change-request").length,
    reworks: issue.comments.filter((c) => isFactoryComment(c) && c.body.includes(`${MARK}rework:`)).length,
    seconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null, model: cfgFor(cfg, repo).model,
  };
}

// ---------- Benachrichtigung (ntfy, optional) ----------

/** Kopfzeilen dürfen nur ASCII enthalten: Umlaute nach RFC 2047 verpacken (ntfy versteht das). */
const headerText = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

/** Schickt eine Meldung. Ein Fehler hier darf nie einen Lauf stören: nur loggen. */
export async function notify(cfg: Config, title: string, text: string, opts: { high?: boolean; url?: string } = {}): Promise<void> {
  if (!cfg.notify?.url) return;
  try {
    const headers: Record<string, string> = { Title: headerText(title) };
    if (opts.high) headers.Priority = "high";
    if (opts.url) headers.Click = opts.url;
    const token = cfg.notify.tokenEnv ? process.env[cfg.notify.tokenEnv] : undefined;
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(cfg.notify.url, { method: "POST", headers, body: text, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) log("notify:error", { error: `HTTP ${res.status}` });
  } catch (e) {
    log("notify:error", { error: redact(String(e)) });
  }
}

/** Meldung zu einem Issue: Repo#Nr, Titel, Stand, Link. */
async function notifyIssue(cfg: Config, repo: string, n: number, stand: string, opts: { high?: boolean; title?: string; url?: string } = {}) {
  if (!cfg.notify?.url) return;
  let { title, url } = opts;
  if (title === undefined) {
    try { ({ title, url } = JSON.parse(await gh(["issue", "view", String(n), "-R", repo, "--json", "title,url"]))); } catch {}
  }
  url = url || `https://github.com/${repo}/issues/${n}`;
  const short = stand.split("\n")[0].slice(0, 80);
  await notify(cfg, `Software-Fabrik: ${short}`, `${repo}#${n} ${title ?? ""}`.trim() + `\n${stand.slice(0, 300)}\n${url}`, { high: opts.high, url });
}

// ---------- Schutz des Servers und Sicherungsschalter ----------

/** Temperatur in °C aus einer sysfs-Datei (Milligrad). Fehlende oder unlesbare Datei = null. */
export function readTempC(path?: string): number | null {
  if (!path) return null;
  try {
    const v = Number(readFileSync(path, "utf8").trim());
    if (!Number.isFinite(v)) return null;
    return v > 1000 ? v / 1000 : v;
  } catch { return null; }
}

/** Warum gerade kein Lauf starten darf (Temperatur, Last), sonst null. */
export function guardReason(guard: Config["guard"], tempC: number | null, load: number | null): { kind: string; text: string } | null {
  if (!guard) return null;
  if (guard.maxTempC && tempC !== null && tempC > guard.maxTempC) return { kind: "temp", text: `Temperatur ${tempC.toFixed(0)} °C über ${guard.maxTempC} °C` };
  if (guard.maxLoad && load !== null && load > guard.maxLoad) return { kind: "load", text: `Last ${load.toFixed(1)} über ${guard.maxLoad}` };
  return null;
}

/** Höchste Temperatur je laufendem Container, je Durchlauf fortgeschrieben (nur im Speicher). */
const runTemps = new Map<string, number>();
export function trackTemp(c: { repo: string; issue: number }, tempC: number | null) {
  if (tempC === null) return;
  const key = `${c.repo}#${c.issue}`;
  runTemps.set(key, Math.max(runTemps.get(key) ?? -Infinity, tempC));
}

/**
 * Trifft dieser Fehler alle Läufe (Login abgelaufen, Limit erreicht, kein Guthaben)? Erkennbar daran, dass
 * der Lauf gar nicht erst gearbeitet hat: höchstens ein Schritt, keine Kosten, und der Fehltext nennt den Grund.
 */
export function isGlobalFailure(result: { num_turns?: number; total_cost_usd?: number } | null | undefined, text: string): boolean {
  if ((result?.num_turns ?? 0) > 1 || (result?.total_cost_usd ?? 0) > 0) return false;
  return /(?:API Error:?|HTTP|status(?: code)?)\s*401\b|authenticat|oauth|invalid api key|run \/login|rate.?limit|usage.?limit|limit reached|hit your limit|\bcredit/i.test(text);
}

/** Sicherungsschalter: bis wann keine neuen Läufe starten. Nur im Speicher, ein Dienst-Neustart hebt die Pause auf. */
let pausedUntil = 0;
let lastHold: string | null = null;
export const pauseStarts = (cfg: Config, now = Date.now()) => { pausedUntil = now + (cfg.pauseMinutes ?? 30) * 60_000; return pausedUntil; };
export const resetPause = () => { pausedUntil = 0; lastHold = null; }; // für Tests

/** Darf gerade ein neuer Lauf starten? Liefert sonst den Grund. Loggt nur, wenn sich der Zustand ändert. */
export function startHold(cfg: Config, tempC: number | null, load: number | null, now = Date.now()): string | undefined {
  const hold = now < pausedUntil
    ? { kind: "pause", text: `Sicherungsschalter: Pause bis ${new Date(pausedUntil).toISOString()}` }
    : guardReason(cfg.guard, tempC, load);
  if ((hold?.kind ?? null) !== lastHold) {
    log(hold ? "start:hold" : "start:free", hold ? { reason: hold.text } : { after: lastHold });
    lastHold = hold?.kind ?? null;
  }
  return hold?.text;
}

/** Reihenfolge der Repos: beginnt nach dem zuletzt bedienten, damit kein Repo die anderen aushungert. */
let lastServedRepo = "";
export function repoOrder(repos: string[], last = lastServedRepo): string[] {
  const i = repos.indexOf(last);
  return i < 0 ? [...repos] : [...repos.slice(i + 1), ...repos.slice(0, i + 1)];
}

// ---------- Board (GitHub Projects, optional) ----------
// Spalten = Standardfeld "Status" des Boards. Zusatzfeld "Schritt" zeigt bei "In Arbeit" den genauen Schritt.

type BoardField = { id: string; options: Record<string, string> };
let board: { id: string; status: BoardField; step: BoardField } | null = null;
const boardItems = new Map<string, { itemId: string; key?: string }>();

async function fieldList(owner: string, number: number) {
  return JSON.parse(await gh(["project", "field-list", String(number), "--owner", owner, "--format", "json"])).fields as any[];
}
const toField = (f: any): BoardField => ({ id: f.id, options: Object.fromEntries((f.options ?? []).map((o: any) => [o.name, o.id])) });

async function initBoard(cfg: Config) {
  if (!cfg.project) return;
  const { owner, number } = cfg.project;
  try {
    const project = JSON.parse(await gh(["project", "view", String(number), "--owner", owner, "--format", "json"]));
    let fields = await fieldList(owner, number);

    // Spalten im Standardfeld "Status" einrichten (ersetzt Todo / In Progress / Done)
    const status = fields.find((f) => f.name === "Status");
    const have = new Set((status?.options ?? []).map((o: any) => o.name));
    if (status && Object.values(STATUS).some((s) => !have.has(s.name))) {
      const options = Object.values(STATUS).map((s) => `{name: ${JSON.stringify(s.name)}, color: ${s.color}, description: ${JSON.stringify(s.description)}}`).join(", ");
      await gh(["api", "graphql", "-f", `query=mutation { updateProjectV2Field(input: {fieldId: "${status.id}", singleSelectOptions: [${options}]}) { clientMutationId } }`]);
      log("board:columns", { columns: Object.values(STATUS).map((s) => s.name) });
    }
    if (!fields.find((f) => f.name === "Schritt")) {
      await gh(["project", "field-create", String(number), "--owner", owner, "--name", "Schritt",
        "--data-type", "SINGLE_SELECT", "--single-select-options", Object.values(STEPS).join(",")]);
    }
    // Altes Zusatzfeld aus der ersten Version entfernen
    const legacy = fields.find((f) => f.name === "Factory");
    if (legacy) await gh(["project", "field-delete", "--id", legacy.id]);

    fields = await fieldList(owner, number);
    board = { id: project.id, status: toField(fields.find((f) => f.name === "Status")), step: toField(fields.find((f) => f.name === "Schritt")) };
    log("board:ready", { project: project.title });
  } catch (e) {
    log("board:error", { error: String(e) });
  }
}

async function syncBoard(cfg: Config, url: string, status: string, step?: string) {
  if (!board || !cfg.project) return;
  const optionId = board.status.options[STATUS[status]?.name];
  if (!optionId) return;
  const key = `${status}:${step ?? ""}`;
  let entry = boardItems.get(url);
  if (entry?.key === key) return;
  try {
    if (!entry) {
      const item = JSON.parse(await gh(["project", "item-add", String(cfg.project.number), "--owner", cfg.project.owner, "--url", url, "--format", "json"]));
      entry = { itemId: item.id };
      boardItems.set(url, entry);
    }
    await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.status.id, "--single-select-option-id", optionId]);
    const stepId = status === "working" && step ? board.step.options[STEPS[step]] : undefined;
    if (stepId) await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--single-select-option-id", stepId]);
    else await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--clear"]);
    entry.key = key;
  } catch (e) {
    log("board:sync-error", { url, error: String(e) });
  }
}

// ---------- Jobs ----------

const containerName = (repo: string, n: number) => `sf-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${n}`;
const jobDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "jobs", `${repo.replace("/", "__")}__${n}`);
const scenarioDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "scenarios", `${repo.replace("/", "__")}__${n}`);
/**
 * Freier Kernblock für `--cpuset-cpus`, z. B. "6-7". `--cpus` deckelt nur die Rechenzeit: `nproc`, Node und
 * pytest sehen im Container weiter alle Kerne des Servers, und ein Agent, der sich danach richtet, startet
 * Testläufe mit zu vielen Prozessen (MoCAQ#752, 20.12.2026: 7 vitest-Worker auf 2 Kernen, die volle Suite wurde
 * nie fertig und der Bau lief ins Zeitlimit). Mit einem Kernblock sehen alle Werkzeuge die echte Zahl.
 * Vergeben wird von oben, Kern 0 trägt meist Interrupts und die übrigen Dienste. Kein ganzzahliger Wert,
 * nicht genug Kerne oder kein Block frei → undefined, dann gilt der Zeitdeckel wie bisher.
 */
export function pickCpuset(n: number, hostCpus: number, used: (string | undefined)[]): string | undefined {
  if (!Number.isInteger(n) || n < 1 || n >= hostCpus) return undefined;
  const belegt = new Set<number>();
  for (const u of used) for (const teil of (u ?? "").split(",")) {
    const [a, b] = teil.split("-").map((x) => Number.parseInt(x, 10));
    if (Number.isNaN(a)) continue;
    const bis = b === undefined || Number.isNaN(b) ? a : b;
    for (let i = a; i <= bis; i++) belegt.add(i);
  }
  for (let start = hostCpus - n; start >= 0; start -= n) {
    let frei = true;
    for (let i = start; i < start + n; i++) if (belegt.has(i)) frei = false;
    if (frei) return `${start}-${start + n - 1}`;
  }
  return undefined;
}

export const agentLimits = (cfg: Config, cpuset?: string) => [
  "--memory", cfg.containerMemory, "--memory-swap", cfg.containerMemory, "--pids-limit", "4096", "--shm-size", "1g",
  ...(cpuset ? ["--cpuset-cpus", cpuset] : cfg.containerCpus ? ["--cpus", cfg.containerCpus] : []),
  ...(cfg.network ? ["--network", cfg.network] : []),
  "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
];

async function listContainers(): Promise<Container[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=software-factory=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Container[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    result.push({
      name, repo: info.Config.Labels["sf.repo"], issue: Number(info.Config.Labels["sf.issue"]),
      phase: (info.Config.Labels["sf.phase"] ?? "build") as Phase,
      mode: info.Config.Labels["sf.mode"] ?? "new",
      finishedAt: info.State.FinishedAt,
      running: info.State.Running, startedAt: info.State.StartedAt, exitCode: info.State.ExitCode,
      oomKilled: info.State.OOMKilled === true,
      cpuset: info.HostConfig?.CpusetCpus || undefined,
    });
  }
  return result;
}

export function buildPrompt(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string): string {
  const modeText: Record<Mode, string> = {
    new: "Neuer Lauf",
    answer: "Fortsetzung nach einer Antwort des Menschen (siehe letzte Kommentare)",
    "change-request": `Änderungswunsch zum offenen PR ${prUrl ?? ""} (siehe letzte Kommentare). Arbeite auf demselben Branch weiter, keinen neuen PR öffnen.`,
    retry: "Erneuter Versuch nach einem Fehler (siehe letzte Kommentare für Hinweise)",
    rework: `Rückgabe aus der Abnahme: Behebe die Befunde aus dem letzten Kommentar „Abnahme nicht bestanden" am offenen PR ${prUrl ?? ""}.`,
  };
  // Kommentare von nicht berechtigten Personen bekommt der Agent nicht zu sehen
  const runs = getState(cfg, repo, issue.number).runs;
  const comments = issue.comments.map((c) => {
    const who = loginOf(c) || "unbekannt";
    if (isAgentComment(c, runs)) return `### Factory-Agent · ${c.createdAt}\n${c.body}`;
    if (isFactoryComment(c)) return `### Factory · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
    if (!isTrusted(cfg, who)) return `### ${who} · ${c.createdAt}\n_(Kommentar ausgeblendet: ${who} ist für die Factory nicht berechtigt. Nicht beachten.)_`;
    return `### ${who} · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
  }).join("\n\n");
  const start = phase === "check"
    ? `Phase **Prüfung**: Prüfe nur, entwickle nichts. Beginne mit \`factory-report checking "..."\` und ende mit approved (vorher Testszenarien nach /scenarios/scenarios.md), question oder rejected.`
    : phase === "build"
      ? cfg.workflow === "pocock"
        ? `Phase **Bau**: Die Prüfung ist bestanden (siehe Verlauf). Die Factory steuert die Schritte; was jetzt zu tun ist, steht in den Anweisungen zu diesem Schritt.`
        : `Phase **Bau**: Die Prüfung ist bestanden (siehe Verlauf). Beginne mit \`factory-report architecture "..."\` (bei Änderungswunsch oder Rückgabe aus der Abnahme direkt mit implementing). Ende mit built.`
      : `Phase **Abnahme**: Du bist der unabhängige Prüfer für den PR ${prUrl ?? ""}. Ende mit accepted, rework oder (nur in der letzten Runde) unresolved.`;
  return [
    `# Auftrag`,
    `- Repo: ${repo}`, `- Issue: #${issue.number} (${issue.url})`, `- Branch: ${branchOf(cfg, repo, issue.number)}`,
    `- Workflow: ${cfg.workflow} (Beschreibung: /factory/workflows/${cfg.workflow}/workflow.md)`,
    `- Phase: ${phase === "check" ? "Prüfung" : phase === "build" ? "Bau" : "Abnahme"}`,
    `- Modus: ${modeText[mode]}`,
    ...(extra ? [`- ${extra}`] : []),
    ``, `## Issue: ${issue.title}`, ``, issue.body || "_(kein Text)_",
    ``, `## Verlauf`, ``, comments || "_(keine Kommentare)_",
    ``, `Folge dem Factory-Playbook aus deinem System-Prompt. ${start}`,
  ].join("\n");
}

/** Job-Image für ein Repo: Standard-Image oder, falls das Repo .factory/Dockerfile hat, ein darauf aufbauendes eigenes. */
async function imageFor(cfg: Config, repo: string): Promise<string> {
  let file: { sha: string; content: string };
  try { file = JSON.parse(await gh(["api", `repos/${repo}/contents/.factory/Dockerfile`])); } catch { return cfg.image; }
  const base = (await docker(["image", "inspect", cfg.image, "--format", "{{.Id}}"])).trim().replace("sha256:", "").slice(0, 12);
  const tag = `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}:${file.sha.slice(0, 12)}-${base}`;
  const exists = await docker(["image", "inspect", tag]).then(() => true).catch(() => false);
  if (!exists) {
    const dir = join(cfg.dataDir, "images", repo.replace("/", "__"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Dockerfile"), Buffer.from(file.content, "base64").toString("utf8"));
    log("image:building", { repo, tag });
    await docker(["build", "-q", "-t", tag, dir], undefined, 45 * 60_000);
    log("image:built", { repo, tag });
  }
  return tag;
}

/** Startet den Container für einen Lauf. false = Start gescheitert, das Issue steht dann auf „Fehlgeschlagen". */
async function launch(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string): Promise<boolean> {
  const rc = cfgFor(cfg, repo);
  const name = containerName(repo, issue.number);
  const dir = jobDir(cfg, repo, issue.number);
  mkdirSync(dir, { recursive: true });
  chownSync(dir, CONTAINER_UID, CONTAINER_UID);
  // Reste des Vorlaufs weg, sonst wertet finish() nach einem frühen Abbruch das alte Ergebnis aus.
  // triage.json gehört der Prüfung und bleibt für Bau und Abnahme liegen.
  const stale = ["status.json", "verify.json", "verify.md", "claude.jsonl", "claude.err", "claude-version.txt",
    ...(phase === "build" && mode !== "retry" ? ["review.md"] : []), ...(phase === "check" ? ["triage.json"] : [])];
  for (const f of stale) rmSync(join(dir, f), { force: true, recursive: true });
  writeJobFile(join(dir, "prompt.md"), buildPrompt(cfg, repo, issue, phase, mode, prUrl, extra));

  if (phase === "check" && !issue.comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}claimed`))) {
    await comment(repo, issue.number, "claimed",
      `🏭 Die Factory hat das Issue übernommen und prüft es jetzt. Den Fortschritt siehst du am Status (Label bzw. Board).`);
  }
  const status = phase === "check" ? "checking" : phase === "build" ? "working" : "accepting";
  // Testszenarien liegen außerhalb des Repos: Prüfung schreibt sie, Abnahme liest sie, der Bau sieht sie nie
  const scen = scenarioDir(cfg, repo, issue.number);
  mkdirSync(scen, { recursive: true });
  chownSync(scen, CONTAINER_UID, CONTAINER_UID);
  const scenarioMount = phase === "check" ? ["-v", `${scen}:/scenarios`] : phase === "accept" ? ["-v", `${scen}:/scenarios:ro`] : [];
  await setStage(repo, issue, status);
  await syncBoard(cfg, issue.url, status);

  // Laufzeitfenster festhalten: Kommentare des Factory-Logins in diesem Fenster stammen vom Agenten
  const started = new Date().toISOString();
  const st = getState(cfg, repo, issue.number);
  setState(cfg, repo, issue.number, { ...st, resume: undefined, kill: undefined, runs: [...closeRuns(st.runs, started), { start: started, phase, mode }].slice(-50) });
  try {
    const ghToken = repoToken(repo) ?? (await gh(["auth", "token"])).trim();
    const authVar = process.env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
    // Repo mit App: Token-Datei, die der Runner erneuert, und die Identität des Bots für Commits
    const app = rc.app ? appTokenOf(repo) : undefined;
    if (rc.app && !app) throw new Error("Für dieses Repo ist eine GitHub App eingestellt, aber es gibt kein gültiges Token.");
    rmSync(join(dir, "gh-token"), { force: true });
    if (app) writeJobFile(join(dir, "gh-token"), app.token, CONTAINER_UID, CONTAINER_UID, 0o600);
    const appEnv = app ? ["-e", "GH_TOKEN_FILE=/work/gh-token", "-e", `GH_LOGIN=${app.login}`, "-e", `GH_ID=${app.userId}`] : [];
    await docker(["rm", "-f", name]).catch(() => {});
    const cpuset = rc.containerCpus
      ? pickCpuset(Number(rc.containerCpus), availableParallelism(),
          (await listContainers().catch(() => [] as Container[])).filter((c) => c.running && c.name !== name).map((c) => c.cpuset))
      : undefined;
    await docker([
      "run", "-d", "--name", name,
      "--label", "software-factory=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issue.number}`, "--label", `sf.phase=${phase}`, "--label", `sf.mode=${mode}`,
      ...agentLimits(rc, cpuset),
      "-e", `REPO=${repo}`, "-e", `ISSUE=${issue.number}`, "-e", `BRANCH=${branchOf(cfg, repo, issue.number)}`,
      "-e", `MODEL=${rc.model}`, "-e", `WORKFLOW=${cfg.workflow}`, "-e", `PHASE=${phase}`, "-e", `MODE=${mode}`,
      "-e", `JOB_TIMEOUT_MINUTES=${rc.jobTimeoutMinutes}`,
      "-e", "GH_TOKEN", "-e", authVar, // Werte kommen aus der Umgebung, nicht aus der Kommandozeile
      // Vergleichsläufe: FACTORY_SCHLANK=0 in der Umgebung des Runners lädt wieder MCP, alle Werkzeuge und Skills (Docker reicht es nur weiter, wenn gesetzt)
      "-e", "FACTORY_SCHLANK",
      ...appEnv,
      "-v", `${dir}:/work`, ...scenarioMount,
      await imageFor(cfg, repo),
    ], { GH_TOKEN: ghToken });
  } catch (e) {
    // Start gescheitert (Image, Docker): sofort melden, statt ein Label ohne Container stehen zu lassen
    const text = redact(String(e)).replace(/```/g, "'''").slice(-1500);
    log("job:start-failed", { repo, issue: issue.number, phase, mode, error: text });
    await docker(["rm", "-f", name]).catch(() => {});
    const now = getState(cfg, repo, issue.number);
    setState(cfg, repo, issue.number, { ...now, runs: closeRuns(now.runs, new Date().toISOString(), true) });
    await setStage(repo, issue, "failed");
    await syncBoard(cfg, issue.url, "failed");
    await comment(repo, issue.number, `failed:${phase}`,
      "### ⚠️ Der Lauf konnte nicht gestartet werden\n\n**Grund:**\n```\n" + text + "\n```\n\n" +
      `_Schreib einen Kommentar, dann versucht die Factory es erneut._`);
    await notifyIssue(cfg, repo, issue.number, "Fehlgeschlagen: Der Lauf konnte nicht gestartet werden", { high: true, title: issue.title, url: issue.url });
    return false;
  }
  lastServedRepo = repo;
  log("job:started", { repo, issue: issue.number, phase, mode, container: name });
  return true;
}

/** Erste Datei der Liste, die unter einem geschützten Präfix liegt. */
export function protectedFile(files: string[], prefixes: string[]): string | undefined {
  return files.map((f) => f.trim()).find((f) => f && prefixes.some((p) => p && f.startsWith(p)));
}

/** Nach einem Bau-Lauf: Sind die Pflicht-Checks auf genau dem gepushten Stand grün und ist die Spec unverändert? */
async function checkBuild(cfg: Config, repo: string, issue: number, dir: string, prUrl?: string): Promise<string | null> {
  const verify = readJobJson(join(dir, "verify.json"));
  if (!verify || verify.ok !== true || !Array.isArray(verify.results) || verify.results.length === 0) {
    return "Die Pflicht-Checks wurden nicht ausgeführt oder sind nicht grün (`factory-verify`).";
  }
  // Workflow pocock: Der Bau gilt erst als fertig, wenn der Review-Schritt sein Ergebnis hinterlegt hat
  if (cfg.workflow === "pocock" && !/^\uFEFF?REVIEW: \d+ Befunde, \d+ behoben[ \t]*(\r?\n|$)/.test(readJobFile(join(dir, "review.md")) ?? "")) {
    return "Der Bau hat kein Review hinterlegt (`/work/review.md` fehlt oder beginnt nicht mit `REVIEW: <Zahl> Befunde, <Zahl> behoben`).";
  }
  let head = "";
  try { head = (await gh(["api", `repos/${repo}/git/ref/heads/${branchOf(cfg, repo, issue)}`, "--jq", ".object.sha"])).trim(); } catch {}
  if (!head) return `Der Branch \`${branchOf(cfg, repo, issue)}\` wurde nicht gepusht.`;
  if (verify.sha !== head) return `Die Checks liefen auf \`${String(verify.sha).slice(0, 7)}\`, gepusht ist aber \`${head.slice(0, 7)}\`. Nach dem letzten Commit muss \`factory-verify\` erneut laufen.`;
  // Je Repo einstellbar (repoOverrides): Die Liste des Repos ersetzt die allgemeine, sie ergänzt sie nicht
  const protectedPaths = cfgFor(cfg, repo).protectedPaths ?? [".factory/"];
  // Geprüft wird der PR des Branches, nicht die URL, die der Agent gemeldet hat
  const pr = prUrl ? await findPr(cfg, repo, issue, "open").catch(() => undefined) : undefined;
  if (prUrl && !pr && protectedPaths.length) return `Zum Branch \`${branchOf(cfg, repo, issue)}\` gibt es keinen offenen Pull Request, die geschützten Pfade sind damit ungeprüft.`;
  if (prUrl && pr) {
    try {
      const files = (await gh(["api", `repos/${repo}/pulls/${pr.number}/files`, "--paginate", "--jq", ".[] | .filename, (.previous_filename // empty)"])).split("\n");
      const spec = files.find((f) => /^features\/[^/]+\/spec\.md$/.test(f.trim()));
      if (spec) return `Der Pull Request ändert die Spec \`${spec.trim()}\`. Die Spec ist der Vertrag und darf nur vom Menschen geändert werden.`;
      const prot = protectedFile(files, protectedPaths);
      if (prot) return `Der Pull Request ändert die geschützte Datei \`${prot}\`. Dateien unter ${protectedPaths.map((p) => `\`${p}\``).join(", ")} (Prüfvorgaben, Umgebung) darf nur der Mensch ändern.`;
    } catch (e) {
      // Ein Schutz, der bei einem Lesefehler still entfällt, ist keiner
      if (protectedPaths.length) return `Die geänderten Dateien des Pull Requests ließen sich nicht lesen, die geschützten Pfade sind damit ungeprüft: ${redact(String(e)).slice(0, 300)}`;
    }
  } else if (!prUrl && protectedPaths.length) {
    return "Der Bau hat keinen Pull Request gemeldet, die geschützten Pfade sind damit ungeprüft.";
  }
  return null;
}

/** Wertet einen beendeten Container aus und räumt ihn weg. `reason` = Grund, warum der Runner ihn beendet hat. */
async function finish(cfg: Config, c: Container, reason?: string) {
  const rc = cfgFor(cfg, c.repo);
  const dir = jobDir(cfg, c.repo, c.issue);
  let st = getState(cfg, c.repo, c.issue);
  // Schon ausgewertet, nur der Container ließ sich nicht entfernen: nichts doppelt schreiben
  if (st.finished && st.finished === c.startedAt) { await docker(["rm", "-f", c.name]).catch(() => {}); return; }
  // Grund des Runners festhalten: Scheitert die Auswertung an GitHub, kennt ihn der nächste Versuch noch
  if (reason) { st = { ...st, kill: { startedAt: c.startedAt, reason } }; setState(cfg, c.repo, c.issue, st); }
  else if (st.kill && st.kill.startedAt === c.startedAt) reason = st.kill.reason;

  const status: { status?: string; step?: string; pr?: string; unresolved?: boolean } = readJobJson(join(dir, "status.json")) ?? {};
  let result: any = {};
  const tail = readJobFile(join(dir, "claude.jsonl"), 500_000) ?? "";
  try { result = JSON.parse(tail.trim().split("\n").pop() ?? "") ?? {}; } catch {}

  const endStates: Record<Phase, string[]> = {
    check: ["approved", "question", "rejected", "failed"],
    build: ["accepting", "question", "failed"],
    accept: ["review", "working", "question", "failed"], // working = Rückgabe an die Entwicklung
  };
  const reported = !!(status.status && endStates[c.phase].includes(status.status));
  let problem = reason ?? null;
  if (!problem && !reported) problem = "Der Lauf hat kein Ergebnis gemeldet.";
  if (!problem && (c.exitCode !== 0 || result.is_error)) problem = `Claude Code wurde mit einem Fehler beendet (Exit-Code ${c.exitCode}).`;
  if (problem && !reason && c.oomKilled) problem = `Der Container hat sein Speicherlimit (${rc.containerMemory}) überschritten und wurde beendet (OOMKilled).`;
  if (!problem && c.phase === "build" && status.status === "accepting") problem = await checkBuild(cfg, c.repo, c.issue, dir, status.pr);

  const errTail = redact(readJobFile(join(dir, "claude.err"), 1500) ?? "");
  // Ausgabe des Containers sichern, bevor er entfernt wird: zeigt auch Fehler vor dem Start von Claude Code
  const dockerTail = problem
    ? redact((await docker(["logs", "--tail", "30", c.name], undefined, 30_000, true).catch(() => "")).slice(-3000)).trim()
    : "";
  const errText = [typeof result.result === "string" ? redact(result.result.slice(-1500)) : "", errTail, dockerTail].filter(Boolean).join("\n");
  // Kein Ergebnis, aber nicht die Schuld dieses Laufs: Sicherungsschalter (trifft alle Läufe) oder verloren (Docker-/Server-Neustart)
  const noResult = !reason && !reported && !c.oomKilled;
  // Nur Text von Claude selbst: Zeilen des Entrypoints und Docker-Logs nennen Repo, Issue-Nummer und Sekunden und träfen das Muster zufällig
  const claudeText = [typeof result.result === "string" ? result.result.slice(-1500) : "",
    errTail.split("\n").filter((l) => !l.startsWith("[factory]")).join("\n")].join("\n");
  const paused = noResult && isGlobalFailure(result, claudeText);
  const lost = noResult && !paused && (c.exitCode === 137 || c.exitCode === 143);
  const ended = !problem;
  const metricStatus = paused ? "paused" : lost ? "lost" : ended ? (status.status === "review" && status.unresolved ? "unresolved" : status.status) : "failed";

  // 1. GitHub. Scheitert ein Schritt, bleibt der Container stehen und der nächste Durchlauf versucht es erneut.
  let title: string | undefined, url: string | undefined;
  if (!ended && !paused && !lost) {
    let detail = typeof result.result === "string" ? result.result.slice(-1500) : "";
    if (!detail) detail = errTail.slice(-800);
    detail = redact(detail).replace(/```/g, "'''").trim();
    const issue = JSON.parse(await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "number,title,body,url,labels,comments"]));
    ({ title, url } = issue);
    await setStage(c.repo, issue, "failed");
    await syncBoard(cfg, issue.url, "failed");
    await comment(c.repo, c.issue, `failed:${c.phase}`,
      `### ⚠️ Der Lauf wurde ohne gültiges Ergebnis beendet\n\n**Grund:** ${problem}\n\n` +
      (detail ? "Letzte Ausgabe:\n```\n" + detail + "\n```\n\n" : "") +
      (dockerTail ? "Ausgabe des Containers:\n```\n" + dockerTail.replace(/```/g, "'''").slice(-1500) + "\n```\n\n" : "") +
      `_Schreib einen Kommentar mit einem Hinweis, dann versucht die Factory es erneut._`);
  }

  // 2. Zustand: Ab hier gilt der Container als ausgewertet, ein weiterer Versuch schreibt nichts mehr doppelt.
  const end = Date.parse(c.finishedAt) > Date.parse(c.startedAt) ? c.finishedAt : new Date().toISOString();
  const windows = st.runs?.some((r) => !r.end) ? st.runs : [...(st.runs ?? []), { start: c.startedAt, phase: c.phase, mode: c.mode }];
  setState(cfg, c.repo, c.issue, {
    ...(ended ? {} : { lostRetries: st.lostRetries }), // ein gültiges Ergebnis setzt den Zähler zurück
    ...(paused || lost ? { resume: { phase: c.phase, mode: c.mode as Mode, ...(paused ? { free: true } : {}) } } : {}),
    ...(st.outcome ? { outcome: st.outcome } : {}),
    runs: closeRuns(windows, end, paused || lost).slice(-50), finished: c.startedAt,
  });

  // 3. Festhalten (nach GitHub, damit ein zweiter Versuch keine doppelten Zeilen schreibt)
  const claudeVersion = (readJobFile(join(dir, "claude-version.txt"), 200) ?? "").trim().split("\n")[0].slice(0, 80);
  const tempKey = `${c.repo}#${c.issue}`;
  const maxTempC = runTemps.get(tempKey);
  runTemps.delete(tempKey);
  log("job:finished", {
    repo: c.repo, issue: c.issue, phase: c.phase, exitCode: c.exitCode, status: metricStatus, problem,
    minutes: result.duration_ms ? Math.round(result.duration_ms / 60000) : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null,
    ...(problem ? { error: errText.slice(-600) } : {}),
  });
  // Kurze Zusammenfassung des Laufs dauerhaft festhalten: Grundlage für den Verbesserungs-Lauf
  try {
    const runsDir = join(cfg.dataDir, "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}__${c.repo.replace("/", "__")}__${c.issue}__${c.phase}.json`), JSON.stringify({
      repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode, exitCode: c.exitCode,
      status: metricStatus, problem, reported: status,
      result: typeof result.result === "string" ? redact(result.result.slice(0, 4000)) : null,
      turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, errTail,
      ...(dockerTail ? { dockerTail } : {}), ...(claudeVersion ? { claudeVersion } : {}),
    }, null, 2));
  } catch (e) { log("runs:error", { error: String(e) }); }
  // Dauerhaft festhalten, auch nach dem Aufräumen: Grundlage für factory-stats
  try {
    const seconds = Math.max(0, Math.round((Date.parse(c.finishedAt) - Date.parse(c.startedAt)) / 1000));
    appendFileSync(join(cfg.dataDir, "metrics.jsonl"), JSON.stringify({
      t: new Date().toISOString(), repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode,
      status: metricStatus, exitCode: c.exitCode, seconds: Number.isFinite(seconds) ? seconds : null,
      turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, model: rc.model,
      ...(claudeVersion ? { claudeVersion } : {}), ...(maxTempC !== undefined ? { maxTempC: Math.round(maxTempC) } : {}),
    }) + "\n");
  } catch (e) { log("metrics:error", { error: String(e) }); }

  // 4. Melden
  if (paused) {
    // Der Fehler trifft alle Läufe: Issue bleibt in seinem Zustand, neue Starts pausieren, einmal melden
    if (Date.now() >= pausedUntil) {
      const until = new Date(pauseStarts(cfg)).toISOString();
      log("breaker:tripped", { repo: c.repo, issue: c.issue, phase: c.phase, until, error: errText.slice(-300) });
      await notifyIssue(cfg, c.repo, c.issue,
        `Sicherungsschalter: Login oder Limit, Pause ${cfg.pauseMinutes ?? 30} Minuten\n${errText.slice(-200)}`, { high: true });
    }
  } else if (lost) {
    log("job:lost", { repo: c.repo, issue: c.issue, phase: c.phase, exitCode: c.exitCode });
  } else if (!ended) {
    await notifyIssue(cfg, c.repo, c.issue, `Fehlgeschlagen: ${problem}`, { high: true, title, url });
  } else {
    const stand = status.status === "review" ? (status.unresolved ? "Abnahme nicht bestanden, du entscheidest" : "Bereit zum Review")
      : ({ question: "Rückfrage", rejected: "Abgelehnt", failed: "Fehlgeschlagen" } as Record<string, string>)[status.status ?? ""];
    if (stand) await notifyIssue(cfg, c.repo, c.issue, stand, { high: status.status === "failed" });
  }
  await docker(["rm", "-f", c.name]).catch(() => {});
}

// ---------- Vorschau pro Pull Request (optional) ----------

const CADDYFILE = "/etc/software-factory/Caddyfile";
const PREVIEW_PORT = (slot: number) => 4000 + slot; // von außen erreichbar (mit Passwort)
const INTERNAL_PORT = (slot: number) => 5000 + slot; // nur lokal, dahinter läuft die App
let caddyHash: string | null = null;
let caddyFresh = false; // Caddy einmal pro Runner-Start neu aufsetzen (Konfiguration kann sich geändert haben)
const previewNoticePosted = new Set<string>();

type Preview = { name: string; repo: string; issue: number; sha: string; slot: number; running: boolean };

async function listPreviews(): Promise<Preview[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=sf.preview=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Preview[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    const l = info.Config.Labels;
    result.push({ name, repo: l["sf.repo"], issue: Number(l["sf.issue"]), sha: l["sf.sha"], slot: Number(l["sf.slot"]), running: info.State.Running });
  }
  return result;
}

export const previewLink = (cfg: Config, slot: number) =>
  cfg.preview?.domain ? `https://${cfg.preview.domain}:${PREVIEW_PORT(slot)}` : `http://${cfg.preview?.host}:${PREVIEW_PORT(slot)}`;

export function caddyConfig(cfg: Config, slots: number[], hash: string): string {
  const domain = cfg.preview?.domain;
  // Mit Domain holt Caddy selbst ein Zertifikat (Ports 80 und 443 müssen erreichbar sein). Ohne Domain nur HTTP.
  const global = domain ? `{\n  admin localhost:2019\n}` : `{\n  auto_https off\n  admin localhost:2019\n}`;
  const blocks = slots.map((slot) =>
    `${domain ? `${domain}:${PREVIEW_PORT(slot)}` : `:${PREVIEW_PORT(slot)}`} {\n  basic_auth {\n    factory ${hash}\n  }\n  reverse_proxy 127.0.0.1:${INTERNAL_PORT(slot)}\n}`);
  if (domain) blocks.unshift(`${domain} {\n  respond "Software Factory: Vorschauen laufen auf eigenen Ports." 200\n}`);
  return `${global}\n\n${blocks.join("\n\n")}\n`;
}

async function writeCaddy(cfg: Config, previews: Preview[]) {
  if (!cfg.preview) return;
  if (!caddyHash) caddyHash = (await docker(["run", "--rm", "caddy:2-alpine", "caddy", "hash-password", "--plaintext", cfg.preview.password])).trim();
  writeFileSync(CADDYFILE, caddyConfig(cfg, previews.map((p) => p.slot), caddyHash));
  const running = (await docker(["ps", "--filter", "name=^sf-caddy$", "--format", "{{.Names}}"])).trim();
  if (!running || !caddyFresh) {
    await docker(["rm", "-f", "sf-caddy"]).catch(() => {});
    // Zertifikate liegen im Volume sf-caddy-data und überleben Neustarts
    await docker(["run", "-d", "--name", "sf-caddy", "--network", "host", "--restart", "unless-stopped",
      "-v", `${CADDYFILE}:/etc/caddy/Caddyfile:ro`, "-v", "sf-caddy-data:/data", "caddy:2-alpine"]);
    caddyFresh = true;
  } else {
    await docker(["exec", "sf-caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
  }
}

const previewDir = (cfg: Config, name: string) => join(cfg.dataDir, "previews", name);

/** Startet/aktualisiert Vorschauen für offene Factory-PRs und räumt alte weg. */
async function syncPreviews(cfg: Config, repo: string, issues: Issue[]) {
  if (!cfg.preview) return;
  const max = cfg.preview.max ?? 1;
  let previews = (await listPreviews()).filter((p) => p.repo === repo);
  const wanted = new Map<number, { url: string; number: number; sha: string }>();
  for (const issue of issues.filter((i) => stageOf(i) === "review")) {
    const pr = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", branchOf(cfg, repo, issue.number), "--state", "open", "--json", "number,url,headRefOid"]))[0];
    if (pr) wanted.set(issue.number, { url: pr.url, number: pr.number, sha: pr.headRefOid });
  }

  let changed = !caddyFresh;
  // Weg mit Vorschauen ohne offenen PR, mit altem Stand oder abgestürzt
  for (const p of previews) {
    const w = wanted.get(p.issue);
    if (!w || w.sha !== p.sha || !p.running) {
      await docker(["rm", "-f", p.name]).catch(() => {});
      rmSync(previewDir(cfg, p.name), { recursive: true, force: true });
      log("preview:stopped", { repo, issue: p.issue, reason: !w ? "kein offener PR" : w.sha !== p.sha ? "neuer Stand" : "abgestürzt" });
      changed = true;
    }
  }
  const all = await listPreviews();
  previews = all.filter((p) => p.repo === repo);
  const usedSlots = new Set(all.map((p) => p.slot));

  for (const [issueNr, pr] of wanted) {
    if (previews.some((p) => p.issue === issueNr)) continue;
    const slot = Array.from({ length: max }, (_, i) => i + 1).find((s) => !usedSlots.has(s));
    if (!slot) { log("preview:no-slot", { repo, issue: issueNr }); continue; }
    usedSlots.add(slot);
    const name = `sf-preview-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${issueNr}`;
    const image = await imageFor(cfg, repo);

    // 1. Quellcode in einem kurzen Container mit GitHub-Zugang holen …
    const src = previewDir(cfg, name);
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    chownSync(src, CONTAINER_UID, CONTAINER_UID);
    const ghToken = repoToken(repo) ?? (await gh(["auth", "token"])).trim();
    await docker(["run", "--rm", "-e", `REPO=${repo}`, "-e", `BRANCH=${branchOf(cfg, repo, issueNr)}`, "-e", "GH_TOKEN",
      "-v", `${src}:/src`, "--entrypoint", "bash", image, "-c",
      `gh auth setup-git >/dev/null && gh repo clone "$REPO" /src/app -- --quiet --depth 1 --branch "$BRANCH"`], { GH_TOKEN: ghToken });

    // 2. … und die App ohne jegliche Zugangsdaten starten
    await docker(["run", "-d", "--name", name,
      "--label", "sf.preview=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issueNr}`,
      "--label", `sf.sha=${pr.sha}`, "--label", `sf.slot=${slot}`,
      "-p", `127.0.0.1:${INTERNAL_PORT(slot)}:3000`,
      "--memory", cfg.preview.memory ?? "1500m", "--pids-limit", "2048",
      "-v", `${src}/app:/app`, "--entrypoint", "/factory/preview.sh", image]);
    changed = true;
    const link = previewLink(cfg, slot);
    log("preview:started", { repo, issue: issueNr, pr: pr.number, url: link });

    const key = `${repo}#${pr.number}`;
    if (!previewNoticePosted.has(key)) {
      const comments = JSON.parse(await gh(["pr", "view", String(pr.number), "-R", repo, "--json", "comments"])).comments as Comment[];
      if (!comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}preview -->`))) {
        await gh(["pr", "comment", String(pr.number), "-R", repo, "--body-file", "-"],
          `${MARK}preview -->\n### 🔍 Vorschau zum Durchklicken\n\n${link}\n\nLogin: \`factory\` · Passwort: steht in \`/etc/software-factory/config.json\` auf dem Server.\n\n_Die Vorschau braucht nach jedem neuen Stand 1–2 Minuten zum Starten. Nach Merge oder Schließen des PRs wird sie entfernt._`);
      }
      previewNoticePosted.add(key);
    }
  }
  if (changed) await writeCaddy(cfg, await listPreviews());
}

// ---------- Verbesserungs-Lauf ----------
// Wertet alle bisherigen Läufe aus und schlägt Änderungen an Playbook/Skills als PR im Factory-Repo vor.
// Auslöser: `factory-improve` (legt eine Anforderungs-Datei an) oder automatisch alle improve.everyDays Tage.
// Belegt einen Agent-Platz wie jeder andere Lauf.

async function improveRunning(cfg: Config): Promise<boolean> {
  const lines = (await docker(["ps", "-a", "--filter", "label=sf.improve=1", "--format", "{{.Names}}|{{.State}}|{{.RunningFor}}"])).trim().split("\n").filter(Boolean);
  let running = false;
  for (const line of lines) {
    const [name, state] = line.split("|");
    if (state === "running") {
      const started = JSON.parse(await docker(["inspect", name]))[0].State.StartedAt;
      if ((Date.now() - Date.parse(started)) / 60000 <= cfg.jobTimeoutMinutes) { running = true; continue; }
      log("improve:timeout", { container: name });
      await docker(["kill", name]).catch(() => {});
    }
    const out = await docker(["logs", "--tail", "5", name]).catch(() => "");
    log("improve:finished", { container: name, tail: redact(out.trim().slice(-600)) });
    await docker(["rm", "-f", name]).catch(() => {});
  }
  return running;
}

async function maybeImprove(cfg: Config, freeSlots: number) {
  if (freeSlots <= 0) return;
  const requested = join(cfg.dataDir, "improve-requested");
  const lastRun = join(cfg.dataDir, "improve-last");
  const days = cfg.improve?.everyDays;
  const due = !!days && (!existsSync(lastRun) || Date.now() - statSync(lastRun).mtimeMs > days * 86400000);
  if (!existsSync(requested) && !due) return;
  rmSync(requested, { force: true });
  if (!cfg.factoryRepo) { log("improve:error", { error: "factoryRepo fehlt in der Config" }); return; }
  writeFileSync(lastRun, new Date().toISOString());

  const work = join(cfg.dataDir, "improve-work");
  const runs = join(cfg.dataDir, "runs");
  const metrics = join(cfg.dataDir, "metrics.jsonl");
  mkdirSync(work, { recursive: true }); mkdirSync(runs, { recursive: true });
  if (!existsSync(metrics)) writeFileSync(metrics, "");
  chownSync(work, CONTAINER_UID, CONTAINER_UID);
  const ghToken = (await gh(["auth", "token"])).trim();
  const authVar = process.env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
  await docker(["run", "-d", "--name", "sf-improve", "--label", "sf.improve=1",
    ...agentLimits(cfg),
    "-e", `REPO=${cfg.factoryRepo}`, "-e", `MODEL=${cfg.model}`, "-e", "GH_TOKEN", "-e", authVar,
    "-v", `${work}:/work`, "-v", `${runs}:/data/runs:ro`, "-v", `${metrics}:/data/metrics.jsonl:ro`,
    "--entrypoint", "/factory/improve.sh", cfg.image], { GH_TOKEN: ghToken });
  log("improve:started", { repo: cfg.factoryRepo });
}

// ---------- Hauptschleife ----------

/**
 * Ein Lauf ging verloren (z. B. Server-Neustart): einmal automatisch neu starten, danach entscheidet der Mensch.
 * `limit` = erlaubte Starts ohne Ergebnis: 1 bei einem verlorenen Lauf, 2 bei einem planmäßigen Start (der erste zählt mit).
 */
async function lostJob(cfg: Config, repo: string, issue: Issue, phase: Phase, limit = 1): Promise<boolean> {
  const s = getState(cfg, repo, issue.number);
  const n = s.lostRetries ?? 0;
  if (n < limit) {
    setState(cfg, repo, issue.number, { ...s, lostRetries: n + 1 });
    if (n >= limit - 1) {
      log("job:lost-restart", { repo, issue: issue.number, phase });
      await notifyIssue(cfg, repo, issue.number, "Lauf verloren, wird einmal automatisch neu gestartet", { title: issue.title, url: issue.url });
    }
    return true;
  }
  await setStage(repo, issue, "failed");
  await syncBoard(cfg, issue.url, "failed");
  // Die Phase kommt vom Aufrufer: Ein verlorener Prüf-Lauf darf nach „nochmal" nicht als Bau weiterlaufen
  await comment(repo, issue.number, `failed:${phase}`,
    `### ⚠️ Der Lauf ist wiederholt verloren gegangen\n\nDie Factory startet ihn nicht noch einmal automatisch, damit keine Endlosschleife entsteht.\n\n_Schreib einen Kommentar, dann versucht sie es erneut._`);
  setState(cfg, repo, issue.number, {});
  await notifyIssue(cfg, repo, issue.number, "Fehlgeschlagen: Der Lauf ist wiederholt verloren gegangen", { high: true, title: issue.title, url: issue.url });
  return false;
}

/**
 * Welche der gelisteten Issues eigene Aufträge sind. Ein Sub-Issue ist nur dann Teil einer Spec (z. B. ein
 * Ticket aus /to-tickets), wenn sein Parent selbst ein Fabrik-Auftrag ist. Hängt es unter etwas anderem
 * (Epic, Map), ist es ein eigener Auftrag. Bis 2026-12-20 fiel jedes Sub-Issue heraus, darum blieb
 * MoCAQ#752 (eine Spec unter dem Epic #28) ohne jede Meldung liegen.
 */
export function ownTasks(issues: Issue[]): { tasks: Issue[]; skipped: { issue: number; parent: number }[] } {
  const listed = new Set(issues.map((i) => i.number));
  const tasks: Issue[] = [];
  const skipped: { issue: number; parent: number }[] = [];
  for (const i of issues) {
    if (i.parent && listed.has(i.parent.number)) skipped.push({ issue: i.number, parent: i.parent.number });
    else tasks.push(i);
  }
  return { tasks, skipped };
}

/**
 * Was als Nächstes zu tun ist. lostLimit > 0 = Start ohne neues Ergebnis seit dem letzten, zählt gegen die
 * Schleifenbremse (siehe lostJob). null = nichts zu tun. Bei „review" prüft der Aufrufer, ob ein PR offen ist.
 */
export function nextStep(cfg: Config, issue: Issue, current: string, runs?: RunWindow[]): { phase: Phase; mode: Mode; lostLimit: number } | null {
  const marker = lastFactoryMarker(issue);
  // Ohne Freigabe durch die Prüfung startet nie ein Bau und nie eine Abnahme
  const approved = hasApproval(issue);
  const safe = (p: string | undefined, fallback: Phase): Phase => {
    const phase = (["check", "build", "accept"] as Phase[]).find((x) => x === p) ?? fallback;
    return phase !== "check" && !approved ? "check" : phase;
  };
  if (current === "new") return { phase: "check", mode: "new", lostLimit: 0 };
  if (current === "checking") return { phase: "check", mode: "retry", lostLimit: 1 };          // Prüf-Job verloren
  if (current === "approved") return { phase: "build", mode: "new", lostLimit: 0 };
  if (current === "working") {
    return marker?.status === "rework"
      ? { phase: "build", mode: "rework", lostLimit: 2 }                                       // Rückgabe aus der Abnahme
      : { phase: "build", mode: "retry", lostLimit: 1 };                                       // Job verloren
  }
  if (current === "accepting") return { phase: "accept", mode: "new", lostLimit: 2 };
  if (humanCommentsSinceFactory(cfg, issue, runs).length === 0) return null;
  if (current === "question") return { phase: safe(marker?.phase, "check"), mode: "answer", lostLimit: 0 };
  if (current === "rejected") return { phase: "check", mode: "answer", lostLimit: 0 };
  if (current === "failed") return { phase: safe(marker?.phase, "build"), mode: "retry", lostLimit: 0 };
  if (current === "review") return { phase: "build", mode: "change-request", lostLimit: 0 };
  return null;
}

async function tickRepo(cfg: Config, repo: string, containers: Container[], slots: { free: number; hold?: string }) {
  const { tasks: issues, skipped } = ownTasks(await listOpenIssues(cfg, repo));
  for (const s of skipped) logOnce(`skip:${repo}#${s.issue}`, "issue:skipped", { repo, ...s, reason: "Sub-Issue einer Fabrik-Spec" });
  issues.sort((a, b) => a.number - b.number); // älteste zuerst
  const openNumbers = new Set(issues.map((i) => i.number));

  // Label entfernt oder Issue geschlossen → laufenden Job stoppen und als beendet erfassen
  for (const c of containers.filter((c) => c.repo === repo && !openNumbers.has(c.issue))) {
    log("job:stopped", { repo, issue: c.issue, reason: "Label entfernt oder Issue geschlossen" });
    await docker(["kill", c.name]).catch(() => {});
    await docker(["rm", "-f", c.name]).catch(() => {});
    const st = getState(cfg, repo, c.issue);
    if (st.runs?.some((r) => !r.end)) setState(cfg, repo, c.issue, { ...st, runs: closeRuns(st.runs, new Date().toISOString(), true) });
    if (c.running) slots.free++;
  }

  // Alte Labels aus der ersten Version umstellen
  for (const issue of issues) {
    const legacy = LEGACY[stageOf(issue) ?? ""];
    if (legacy) await setStage(repo, issue, legacy);
  }

  // Review abgeschlossen: PR gemergt → Fertig
  const closed: Issue[] = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", "factory:review", "--state", "closed",
    "--json", "number,title,body,url,labels,comments", "--limit", "20"]));
  for (const issue of [...closed, ...issues.filter((i) => stageOf(i) === "review")]) {
    const prs: Pr[] = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", branchOf(cfg, repo, issue.number), "--state", "all", "--json", "number,url,state,mergedAt,closedAt"]));
    const outcome = prOutcome(prs);
    if (!outcome) continue;
    const st = getState(cfg, repo, issue.number);
    const key = `${outcome.status}:${outcome.pr.number}`;
    // Kennzahl zum Ergebnis, je PR genau einmal: gemergt oder ohne Merge geschlossen (verworfen)
    if (st.outcome !== key) {
      try { appendFileSync(join(cfg.dataDir, "metrics.jsonl"), JSON.stringify(outcomeMetric(cfg, repo, issue, st.runs, outcome)) + "\n"); }
      catch (e) { log("metrics:error", { error: String(e) }); }
      setState(cfg, repo, issue.number, { ...st, outcome: key });
      log("job:outcome", { repo, issue: issue.number, status: outcome.status, pr: outcome.pr.number });
    }
    if (outcome.status === "merged") {
      await setStage(repo, issue, "done");
      await syncBoard(cfg, issue.url, "done");
      rmSync(jobDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(scenarioDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(stateFile(cfg, repo, issue.number), { force: true });
      log("job:done", { repo, issue: issue.number });
    }
  }

  for (const issue of issues) {
    const status = stageOf(issue);
    const running = containers.find((c) => c.repo === repo && c.issue === issue.number && openNumbers.has(c.issue));
    if (running) {
      // Genauen Schritt aus dem laufenden Job aufs Board bringen
      const step = readJobJson(join(jobDir(cfg, repo, issue.number), "status.json"), 10_000)?.step || undefined;
      if (status) await syncBoard(cfg, issue.url, status, step);
      continue;
    }
    if (!status) { await setStage(repo, issue, "new"); }
    const current = stageOf(issue)!;
    await syncBoard(cfg, issue.url, current);
    if (current === "done") continue;

    // Kein Container mehr da: offene Laufzeitfenster schließen
    let st = getState(cfg, repo, issue.number);
    if (st.runs?.some((r) => !r.end)) { st = { ...st, runs: closeRuns(st.runs, new Date().toISOString()) }; setState(cfg, repo, issue.number, st); }

    // Was als Nächstes zu tun ist
    const step = nextStep(cfg, issue, current, st.runs);
    if (!step) {
      // Im Review: Eine fremde Prüfung (watchStatus) hat den PR-Kopf rot gemeldet → einmal von selbst nacharbeiten
      const watch = cfgFor(cfg, repo).watchStatus;
      if (current !== "review") continue;
      try {
        const pr = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", branchOf(cfg, repo, issue.number), "--state", "open", "--json", "number,url,headRefOid,baseRefName,mergeable"]))[0] as { number: number; url: string; headRefOid: string; baseRefName?: string; mergeable?: string } | undefined;
        if (!pr) continue;
        // Meldet GitHub einen Konflikt, mergt die Fabrik den Standard-Branch von selbst ein: Auf ihren Branches
        // darf je nach Repo niemand sonst schreiben, und GitHub wertet lokale Merge-Regeln (.gitattributes) nicht aus.
        // Der Stand des Standard-Branches kommt frisch von GitHub: baseRefOid am PR zieht nicht mit, wenn er weiterzieht
        const base = pr.mergeable === "CONFLICTING" && pr.baseRefName
          ? (await gh(["api", `repos/${repo}/commits/${pr.baseRefName}`, "--jq", ".sha"])).trim() : "";
        const conflict = conflictAction(pr.mergeable, base, st.conflictRework);
        if (conflict === "notify") {
          setState(cfg, repo, issue.number, { ...st, conflictRework: { ...st.conflictRework!, notified: base } });
          await notifyIssue(cfg, repo, issue.number, `Der PR steht nach dem Einmergen weiter im Konflikt mit dem Standard-Branch. Jetzt entscheidest du.`, { high: true, url: pr.url });
          log("conflict:still", { repo, issue: issue.number, base });
          continue;
        }
        if (conflict === "rework") {
          if (slots.free > 0 && !slots.hold) {
            const extra = `GitHub meldet den PR als Konflikt mit dem Standard-Branch. Es gibt keinen Änderungswunsch eines Menschen. Merge \`origin/$FACTORY_DEFAULT_BRANCH\` in den Branch (kein Rebase, kein Force-Push). Löst Git den Merge lokal von selbst auf (Merge-Regeln aus \`.gitattributes\`), genügt der Merge-Commit. Echte Konflikte löst du inhaltlich auf: Beide Seiten bleiben erhalten, nichts vom Standard-Branch geht verloren. Ändere sonst nichts am Fachcode und an den Tests. Schreibt das Repo vor, dass bestimmte Sammeldateien in deinem PR nicht geändert werden, nimm deine Einträge dort heraus. Danach die Checks wie üblich.`;
            if (await launch(cfg, repo, issue, "build", "change-request", pr.url, extra)) {
              setState(cfg, repo, issue.number, { ...getState(cfg, repo, issue.number), conflictRework: { base } });
              slots.free--;
              log("conflict:rework", { repo, issue: issue.number, head: pr.headRefOid, base });
            }
          }
          continue;
        }
        if (!watch) continue;
        // Die Liste kommt neueste zuerst: der erste Eintrag des Kontexts ist der gültige
        const list: { context: string; state: string; description?: string; target_url?: string }[] = JSON.parse(await gh(["api", `repos/${repo}/commits/${pr.headRefOid}/statuses?per_page=100`]));
        const s = list.find((x) => x.context === watch);
        const action = statusAction(s?.state, pr.headRefOid, st.statusRework);
        if (action === "notify") {
          setState(cfg, repo, issue.number, { ...st, statusRework: { ...st.statusRework!, notified: pr.headRefOid } });
          await notifyIssue(cfg, repo, issue.number, `\`${watch}\` ist nach der Nacharbeit wieder rot: ${s?.description ?? "ohne Beschreibung"}. Jetzt entscheidest du.`, { high: true, url: pr.url });
          log("status:red-again", { repo, issue: issue.number, head: pr.headRefOid });
        } else if (action === "rework" && slots.free > 0 && !slots.hold) {
          const extra = `Die verbindliche Prüfung \`${watch}\` ist auf dem Kopf ${pr.headRefOid.slice(0, 10)} rot: ${s?.description ?? "ohne Beschreibung"}${s?.target_url ? ` (${s.target_url})` : ""}. Es gibt keinen Änderungswunsch eines Menschen. Finde die Ursache (\`gh pr checks ${pr.number}\`), behebe sie im Code und schwäche keinen Test ab. Lässt sich die Ursache im Container nicht nachstellen, melde das mit \`question\`.`;
          if (await launch(cfg, repo, issue, "build", "change-request", pr.url, extra)) {
            setState(cfg, repo, issue.number, { ...getState(cfg, repo, issue.number), statusRework: { head: pr.headRefOid } });
            slots.free--;
            log("status:rework", { repo, issue: issue.number, head: pr.headRefOid, status: watch });
          }
        }
      } catch (e) { log("status:error", { repo, issue: issue.number, error: String(e) }); }
      continue;
    }
    const phase = step.phase;
    let mode = step.mode;
    // Unterbrochener Lauf (Sicherungsschalter, Docker-Neustart): im ursprünglichen Modus fortsetzen
    const resume = st.resume?.phase === phase ? st.resume : undefined;
    if (resume) mode = resume.mode;
    let prUrl: string | undefined;
    if (phase === "accept" || mode === "rework" || mode === "change-request") prUrl = (await findPr(cfg, repo, issue.number, "open"))?.url;
    if (mode === "change-request" && !prUrl) {
      if (step.mode === "change-request") continue; // Änderungswunsch ohne offenen PR: nichts zu tun
      mode = step.mode;
    }
    // Ein gemeinsamer Platz-Pool für alle Phasen. Ohne freien Platz bleibt das Issue in seinem Status und kommt beim nächsten Durchlauf dran.
    // Dasselbe gilt, solange der Sicherungsschalter oder der Temperatur-/Lastschutz Starts aufhält.
    if (slots.free <= 0 || slots.hold) continue;
    if (step.lostLimit && !resume?.free && !(await lostJob(cfg, repo, issue, phase, step.lostLimit))) continue;

    let started: boolean;
    if (phase === "accept") {
      const reworks = reworksSinceApproval(issue);
      const last = reworks >= cfg.maxReworks;
      started = await launch(cfg, repo, issue, "accept", mode, prUrl,
        `Abnahme-Runde: ${reworks + 1}${last ? " (letzte Runde: keine Rückgabe mehr. Bestanden → accepted, sonst unresolved)" : ""}`);
    } else {
      started = await launch(cfg, repo, issue, phase, mode, prUrl);
    }
    if (started) slots.free--;
  }

  await syncPreviews(cfg, repo, issues).catch((e) => log("preview:error", { repo, error: String(e) }));
}

async function tick(cfg: Config) {
  await refreshAppTokens(cfg);
  let containers = await listContainers();
  const tempC = readTempC(cfg.guard?.tempPath);

  // 1. Beendete Container auswerten, zu lange laufende stoppen und als Fehlschlag erfassen
  for (const c of containers) {
    try {
      if (!c.running) { await finish(cfg, c); continue; }
      trackTemp(c, tempC);
      const limit = cfgFor(cfg, c.repo).jobTimeoutMinutes;
      const minutes = (Date.now() - Date.parse(c.startedAt)) / 60000;
      if (minutes > limit) {
        log("job:timeout", { repo: c.repo, issue: c.issue, minutes: Math.round(minutes) });
        await docker(["kill", c.name]).catch(() => {});
        await finish(cfg, { ...c, running: false, exitCode: 137, finishedAt: new Date().toISOString() },
          `Zeitlimit von ${limit} Minuten überschritten.`);
      }
    } catch (e) {
      log("finish:error", { repo: c.repo, issue: c.issue, error: String(e) });
    }
  }
  // Beendete Container, deren Auswertung gerade scheiterte, bleiben in der Liste: Ihr Issue wartet auf den
  // nächsten Versuch, statt als „verloren" neu zu starten (das würde das Ergebnis wegwerfen).
  const rest = await listContainers();
  containers = rest.filter((c) => c.running);
  const improving = await improveRunning(cfg);
  const slots = { free: cfg.maxParallel - containers.length - (improving ? 1 : 0), hold: startHold(cfg, tempC, loadavg()[0]) };

  // Ein fehlerhaftes Repo darf die anderen nicht blockieren. Reihenfolge: nach dem zuletzt bedienten Repo beginnen.
  for (const repo of repoOrder(cfg.repos)) {
    if (appBlocked(cfg, repo)) { log("app:blocked", { repo }); continue; }
    try { await tickRepo(cfg, repo, rest, slots); }
    catch (e) { log("repo:error", { repo, error: String(e) }); }
  }

  await maybeImprove(cfg, slots.hold ? 0 : slots.free).catch((e) => log("improve:error", { error: String(e) }));
}

async function main() {
  const once = process.argv.includes("--once");
  let cfg = loadConfig();
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    log("config:error", { error: "Weder CLAUDE_CODE_OAUTH_TOKEN noch ANTHROPIC_API_KEY gesetzt" });
    process.exit(1);
  }
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN && process.env.ANTHROPIC_API_KEY) {
    log("config:warning", { warning: "Beide Login-Arten gesetzt. Es wird nur CLAUDE_CODE_OAUTH_TOKEN an die Jobs gegeben." });
  }
  CONTAINER_UID = Number((await docker(["run", "--rm", "--entrypoint", "id", cfg.image, "-u"])).trim());
  FACTORY_LOGIN = (await gh(["api", "user", "--jq", ".login"])).trim();
  await initBoard(cfg);
  log("runner:started", {
    login: FACTORY_LOGIN, allowedUsers: cfg.allowedUsers ?? [],
    preview: cfg.preview ? previewLink(cfg, 1).replace(/:4001$/, ":4001…") : "aus",
    containerUid: CONTAINER_UID, repos: cfg.repos, maxParallel: cfg.maxParallel, model: cfg.model, workflow: cfg.workflow,
  });
  while (true) {
    try {
      cfg = loadConfig();
      await tick(cfg);
    } catch (e) {
      log("tick:error", { error: String(e) });
    }
    if (once) break;
    await Bun.sleep(cfg.pollSeconds * 1000);
  }
}

export { finish, tick, launch, lostJob }; // für Tests

if ((import.meta as any).main) main();
