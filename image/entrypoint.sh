#!/usr/bin/env bash
# Startet einen Factory-Job: Repo holen, Branch auschecken, Claude Code mit Playbook laufen lassen.
# Erwartet: REPO, ISSUE, BRANCH, MODEL, WORKFLOW, GH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN (oder ANTHROPIC_API_KEY)
# und /work/prompt.md (vom Runner geschrieben). Optional: JOB_TIMEOUT_MINUTES (Gesamtlimit des Runners, sonst 120).
# Liest /work/triage.json (aus der Prüfung), schreibt /work/claude-version.txt und /work/umsetzung-fertig.json.
set -euo pipefail

# Nur für Tests überschreibbar (image/test-entrypoint.sh); im Container gelten immer /work und /factory.
WORK="${FACTORY_WORK:-/work}"
FACTORY="${FACTORY_ROOT:-/factory}"
START_TS=$(date +%s)

log() { echo "[factory] $*"; }

# ---------- Zeitbudget ----------
# Der Runner schießt den Container nach JOB_TIMEOUT_MINUTES ab. Damit vorher noch Meldung und Summenzeile
# geschrieben werden, läuft jeder Claude-Aufruf unter `timeout` mit einem eigenen Budget.
ABSTAND_S=120      # Abstand zum Limit des Runners, insgesamt
KILL_NACH_S=30     # Schonfrist zwischen TERM und KILL
MIN_SCHRITT_S=60   # mit weniger Restzeit wird kein Schritt mehr gestartet

# gesamt_minuten <wert>: Gesamtlimit in Minuten, 120 wenn der Wert fehlt oder keine positive Zahl ist
gesamt_minuten() {
  case "${1:-}" in ''|*[!0-9]*) echo 120; return ;; esac
  local n=$((10#$1))
  if [ "$n" -gt 0 ]; then echo "$n"; else echo 120; fi
}

# reserve_sekunden <gesamt_min>: Reserve für den Abschluss-Schritt (15 Minuten, bei Gesamt < 45 Minuten ein Drittel)
reserve_sekunden() {
  if [ "$1" -lt 45 ]; then echo $(( $1 * 60 / 3 )); else echo 900; fi
}

# budget_sekunden <gesamt_min> <verbraucht_s> <art>: Sekunden, die ein Schritt jetzt noch laufen darf.
#   art = vor-abschluss  es folgt noch der Abschluss, seine Reserve bleibt unangetastet
#   art = abschluss | einzeln  letzter bzw. einziger Aufruf, nur der Abstand zum Runner-Limit bleibt frei
budget_sekunden() {
  local reserve=0
  [ "$3" = "vor-abschluss" ] && reserve=$(reserve_sekunden "$1")
  echo $(( $1 * 60 - ABSTAND_S - reserve - $2 ))
}

dauer_text() { if [ "$1" -ge 120 ]; then echo "$(( $1 / 60 )) Minuten"; else echo "$1 Sekunden"; fi; }

# ---------- Wahl des Wegs im Pocock-Bau ----------
# triage_pfad <datei>: "kurz" nur bei gültiger Datei mit path == "kurz", sonst immer "voll"
triage_pfad() {
  local p
  p=$(jq -r 'if type == "object"
               and (.risk == "niedrig" or .risk == "mittel" or .risk == "hoch")
               and (.path == "kurz" or .path == "voll") then .path else "voll" end' "$1" 2>/dev/null) || p=voll
  if [ "$p" = "kurz" ]; then echo kurz; else echo voll; fi
}

# bau_weg <mode> <anzahl-sub-issues|?> <triage-pfad> <bug-schritt-vorhanden 0|1> <wiedereinstieg 0|1> <offener-pr 0|1>
#   nacharbeit  Rückgabe, Änderungswunsch, Antwort bei offenem PR: /implement, dann Abschluss
#   Eine Antwort auf eine Rückfrage vor dem ersten PR (aus /to-tickets oder dem Kurzpfad) läuft wie ein neuer Lauf weiter.
#   abschluss   Wiedereinstieg: direkt zum Abschluss
#   kurz        /implement mit den Anweisungen aus steps/bug.md, dann Abschluss
#   voll        /to-tickets (falls noch keine Tickets), /implement-spec, dann Abschluss
bau_weg() {
  case "$1" in
    new|retry) ;;
    answer) if [ "${6:-0}" = "1" ]; then echo nacharbeit; return; fi ;;
    *) echo nacharbeit; return ;;
  esac
  if [ "$1" = "retry" ] && [ "$5" = "1" ]; then echo abschluss; return; fi
  # Kurzpfad nur ohne Tickets: gibt es schon Sub-Issues (retry nach vollem Pfad) oder ist ihre Zahl unbekannt, bleibt es beim vollen Pfad
  if [ "$3" = "kurz" ] && [ "$2" = "0" ] && [ "$4" = "1" ]; then echo kurz; return; fi
  echo voll
}

# Marke: Die Umsetzung war fertig und der Abschluss-Schritt wurde gestartet. Sie bleibt nur liegen,
# wenn der Abschluss ohne eigene Meldung des Agenten endete (abgeschossen, Zeitbudget, Absturz).
MARKE="$WORK/umsetzung-fertig.json"
marke_schreiben() {
  local head
  head=$(git rev-parse --verify --quiet "refs/heads/$BRANCH" 2>/dev/null) || head=$(git rev-parse HEAD 2>/dev/null) || return 0
  jq -n --arg branch "$BRANCH" --arg head "$head" '{branch: $branch, head: $head, at: (now | todate)}' > "$MARKE" 2>/dev/null || rm -f "$MARKE"
}

# wiedereinstieg_pruefen: Exit 0 = direkt zum Abschluss. Gibt den Grund als Text aus. Im Zweifel Exit 1.
wiedereinstieg_pruefen() {
  local dirty head prs n oid mhead subs
  dirty=$(git status --porcelain 2>/dev/null) || { echo "git status fehlgeschlagen"; return 1; }
  [ -z "$dirty" ] || { echo "Arbeitsbaum nicht sauber"; return 1; }
  head=$(git rev-parse HEAD 2>/dev/null) || { echo "HEAD nicht lesbar"; return 1; }
  prs=$(gh pr list -R "$REPO" --head "$BRANCH" --state open --json number,headRefName,headRefOid 2>/dev/null) || { echo "PR-Abfrage fehlgeschlagen"; return 1; }
  n=$(jq -r --arg b "$BRANCH" '[.[] | select(.headRefName == $b)] | length' <<<"$prs" 2>/dev/null) || n=""
  [ "$n" = "1" ] || { echo "kein eindeutiger offener PR für $BRANCH"; return 1; }
  oid=$(jq -r --arg b "$BRANCH" '[.[] | select(.headRefName == $b)][0].headRefOid // empty' <<<"$prs" 2>/dev/null) || oid=""
  [ -n "$oid" ] && [ "$oid" = "$head" ] || { echo "Stand des PRs weicht vom ausgecheckten Stand ab"; return 1; }
  # Beleg 1: Marke eines früheren Laufs, deren Commit im jetzigen Stand enthalten ist
  if [ -f "$MARKE" ]; then
    mhead=$(jq -r --arg b "$BRANCH" 'select(type == "object" and .branch == $b) | .head // empty' "$MARKE" 2>/dev/null) || mhead=""
    if [ -n "$mhead" ] && git merge-base --is-ancestor "$mhead" HEAD 2>/dev/null; then
      echo "offener PR, sauberer Arbeitsbaum, Umsetzung laut Marke fertig (${mhead:0:7})"; return 0
    fi
  fi
  # Beleg 2: Es gibt Tickets und alle sind geschlossen
  subs=$(gh issue view "$ISSUE" -R "$REPO" --json subIssues \
    --jq '.subIssues | if .totalCount > 0 and (.nodes | length) == .totalCount and all(.nodes[]; .state == "CLOSED") then "zu" else "offen" end' 2>/dev/null) || subs=""
  if [ "$subs" = "zu" ]; then echo "offener PR, sauberer Arbeitsbaum, alle Tickets geschlossen"; return 0; fi
  echo "kein Beleg, dass die Umsetzung fertig war"; return 1
}

# ---------- Claude-Aufrufe ----------
# Feste Kontextlast je Aufruf senken (FACTORY_SCHLANK=0 schaltet das für Vergleichsläufe ab). Jeder Modellaufruf liest
# Systemprompt, Werkzeuge und Listen neu; bei hunderten Aufrufen je Lauf zählt jedes Tausend Token. Geprüft an der
# Init-Nachricht von Claude Code 2.1.299 (lokal) gegen einen Mitschnitt aus dem Image (2.1.341):
#   --strict-mcp-config            keine MCP-Server aus der .mcp.json des Ziel-Repos (MoCAQ: chrome-devtools, 37 Werkzeuge,
#                                  in keinem Lauf benutzt). Ohne --mcp-config bleibt die Liste leer.
#   --disallowedTools …            Werkzeuge, die headless nie gebraucht werden, fallen aus der Werkzeugliste (auch bei Subagenten)
#   CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1   die eingebauten Skills (verify, simplify, loop, claude-api, dataviz …), die kein
#                                  Schritt nutzt; die Skills unter ~/.claude/skills und im Repo bleiben
#   CLAUDE_CODE_DISABLE_AUTO_MEMORY=1      kein Abschnitt zum Auto-Gedächtnis im Systemprompt; der Container vergisst ohnehin alles
UNGENUTZTE_WERKZEUGE="CronCreate,CronDelete,CronList,DesignSync,NotebookEdit,PushNotification,RemoteTrigger,ScheduleWakeup,Workflow"
claude_schlank_flags() {
  [ "${FACTORY_SCHLANK:-1}" = 0 ] && return 0
  printf '%s\n' --strict-mcp-config --disallowedTools "$UNGENUTZTE_WERKZEUGE"
}
claude_schlank_env() {
  [ "${FACTORY_SCHLANK:-1}" = 0 ] && return 0
  printf '%s\n' CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
}

# Mitschnitt je Aufruf: mitschnitte/claude-<phase>-<zeit>-<schritt>.jsonl. Der Runner leert vor jeder Phase nur
# claude.jsonl, der Ordner bleibt: so lassen sich auch Bauläufe noch auswerten, nachdem die Abnahme gelaufen ist
# (scripts/kontextlast.ts). Es bleiben die neuesten MITSCHNITTE_BEHALTEN Dateien je Issue.
MITSCHNITTE_BEHALTEN=40
mitschnitt_datei() { # mitschnitt_datei <schritt>
  local schritt; schritt=$(printf '%s' "$1" | tr 'A-Z' 'a-z' | sed -e 's/[^a-z0-9]\{1,\}/-/g' -e 's/^-//' -e 's/-$//')
  mkdir -p "$WORK/mitschnitte"
  echo "$WORK/mitschnitte/claude-${PHASE:-build}-$(date -u +%Y%m%d-%H%M%S)-${schritt:-aufruf}.jsonl"
}
mitschnitte_aufraeumen() {
  local alt
  alt=$(ls -1t "$WORK/mitschnitte"/claude-*.jsonl 2>/dev/null | tail -n +$((MITSCHNITTE_BEHALTEN + 1))) || return 0
  [ -n "$alt" ] && printf '%s\n' "$alt" | while IFS= read -r f; do rm -f "$f"; done
  return 0
}

# run_claude <sekunden> <prompt> [schritt]: ein Claude-Code-Aufruf. Er schreibt in seinen eigenen Mitschnitt, danach
# wird der an claude.jsonl angehängt: dort stehen alle Aufrufe eines Laufs hintereinander (Runner und Summenzeile lesen das).
# timeout läuft als eigene Prozessgruppe und beendet Claude samt Kindprozessen: erst TERM, nach der Schonfrist KILL.
# Nicht jedes timeout schickt das KILL an die ganze Gruppe (GNU ja, uutils nur an Claude selbst): deshalb räumt
# der Entrypoint die Gruppe danach selbst ab. Die Gruppen-ID ist die PID von timeout.
#
# CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0: Beendet der Agent seinen Zug, während Subagenten im Hintergrund laufen,
# wartet `claude -p` sonst nur 10 Minuten und bricht sie dann ab. Der Schritt endet dann „erfolgreich“ ohne Umsetzung
# (Pannen 2026-12-09, MoCAQ #669 und #672). Mit 0 wartet der Aufruf, die Grenze setzt allein das Zeitbudget des Schritts.
run_claude() {
  local pid rc datei flags=() umgebung=()
  datei=$(mitschnitt_datei "${3:-aufruf}")
  mapfile -t flags < <(claude_schlank_flags)
  mapfile -t umgebung < <(claude_schlank_env)
  log "Mitschnitt: ${datei#"$WORK"/}"
  env "${umgebung[@]}" CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS="${CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS:-0}" \
  timeout -s TERM -k "$KILL_NACH_S" "$1"     claude -p "$2"     --append-system-prompt-file "$PLAYBOOK"     --add-dir "$FACTORY/workflows"     --model "$MODEL"     --dangerously-skip-permissions     "${flags[@]}"     --output-format stream-json --verbose     > "$datei" 2>> "$WORK/claude.err" < /dev/null &
  pid=$!
  wait "$pid"; rc=$?
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then kill -KILL -- "-$pid" 2>/dev/null; fi
  # An claude.jsonl anhängen; eine abgeschnittene letzte Zeile (Abbruch) darf nicht mit dem nächsten Aufruf verkleben
  cat "$datei" >> "$WORK/claude.jsonl" 2>/dev/null
  [ -s "$WORK/claude.jsonl" ] && [ -n "$(tail -c 1 "$WORK/claude.jsonl")" ] && echo >> "$WORK/claude.jsonl"
  mitschnitte_aufraeumen
  return "$rc"
}

# Hat der Agent schon einen Endstand gemeldet (Rückfrage, Fehlschlag …)? Dann keinen weiteren Schritt starten.
reported_end() {
  local st; st=$(jq -r '.status // empty' "$WORK/status.json" 2>/dev/null || true)
  case "$st" in question|failed|rejected|approved|accepting|review) return 0 ;; esac
  # Die Abnahme meldet eine Rückgabe als Status „working“: auch das ist ihr Urteil
  if [ "$st" = "working" ] && [ "${PHASE:-}" = "accept" ]; then return 0; fi
  return 1
}

ZEIT_ABBRUCH=""   # Meldung, falls ein Schritt ins Zeitbudget gelaufen ist
zeit_abbruch() {
  ZEIT_ABBRUCH="$1"
  log "$1"
  echo "[factory] $1" >> "$WORK/claude.err"
  if reported_end; then
    log "Der Agent hatte bereits einen Endstand gemeldet, keine zusätzliche Meldung."
  else
    factory-report failed "$1" >/dev/null 2>> "$WORK/claude.err" || log "factory-report failed ließ sich nicht absetzen (siehe claude.err)"
  fi
}

# run_step <name> <art> <prompt>: ein Schritt unter seinem Zeitbudget. Exit-Code von Claude; nach einem Abbruch
# durch das Budget 0 und ZEIT_ABBRUCH gesetzt (der Lauf endet dann regulär, mit Meldung und Summenzeile).
run_step() {
  local name="$1" art="$2" budget t0 rc dauer hinweis=""
  [ "$art" = "vor-abschluss" ] && hinweis=", $(dauer_text "$(reserve_sekunden "$GESAMT_MIN")") Reserve für den Abschluss"
  budget=$(budget_sekunden "$GESAMT_MIN" "$(( $(date +%s) - START_TS ))" "$art")
  if [ "$budget" -lt "$MIN_SCHRITT_S" ]; then
    zeit_abbruch "Zeitbudget aufgebraucht: Schritt „$name“ wurde nicht mehr gestartet (Rest $budget Sekunden, Gesamtlimit $GESAMT_MIN Minuten$hinweis)."
    return 0
  fi
  log "$name: Zeitbudget $(dauer_text "$budget")"
  t0=$(date +%s)
  run_claude "$budget" "$3" "$name"; rc=$?
  dauer=$(( $(date +%s) - t0 ))
  # 124 = von timeout beendet. 137 nach Ablauf des Budgets = die Schonfrist hat nicht gereicht (KILL).
  if [ "$rc" -eq 124 ] || { [ "$rc" -eq 137 ] && [ "$dauer" -ge "$budget" ]; }; then
    zeit_abbruch "Zeitbudget überschritten: Schritt „$name“ nach $(dauer_text "$dauer") abgebrochen (Budget des Schritts $(dauer_text "$budget"), Gesamtlimit $GESAMT_MIN Minuten$hinweis). Was bis dahin gepusht wurde, liegt auf dem Branch."
    return 0
  fi
  return "$rc"
}

# Nächsten Schritt nur starten, wenn der vorige sauber endete, im Budget blieb und kein Endstand gemeldet ist
weiter() { [ "$CODE" -eq 0 ] && [ -z "$ZEIT_ABBRUCH" ] && ! reported_end; }

# Eine Gesamtzeile für den Runner: Kosten, Schritte und Dauer aller Aufrufe zusammen.
# total_cost_usd ist je Sitzung kumuliert: Meldet ein Aufruf mehrere Ergebnisse (Hintergrund-Agenten),
# zählt nur sein Höchstwert. Schritte und Dauer gelten je Ergebnis und werden addiert (MoCAQ#672, 21.12.2026).
# Verträgt eine abgeschnittene letzte Zeile (Claude wurde mitten im Schreiben beendet).
summenzeile() {
  local zeile
  [ -s "$WORK/claude.jsonl" ] && [ -n "$(tail -c 1 "$WORK/claude.jsonl")" ] && echo >> "$WORK/claude.jsonl"
  zeile=$(jq -R -c 'fromjson? | select(type == "object" and .type == "result")' "$WORK/claude.jsonl" 2>/dev/null \
    | jq -s -c --arg abbruch "$ZEIT_ABBRUCH" '{type: "result", subtype: "factory-total",
        is_error: (map(.is_error // false) | any), num_turns: (map(.num_turns // 0) | add // 0),
        duration_ms: (map(.duration_ms // 0) | add // 0), total_cost_usd: (to_entries | group_by(.value.session_id // .key)
          | map(map(.value.total_cost_usd // 0) | max) | add // 0),
        result: (if $abbruch != "" then $abbruch else (last.result // "") end)}
        + (if $abbruch != "" then {factory_timeout: true} else {} end)' 2>/dev/null) || zeile=""
  [ -n "$zeile" ] && echo "$zeile" >> "$WORK/claude.jsonl"
  return 0
}

# Anweisungen eines Schritts mit den Werten dieses Laufs
step_text() {
  local b; b=$(printf '%s' "$DEFAULT_BRANCH" | sed -e 's/[\\/&|]/\\&/g')
  local f; f=$(printf '%s' "$BRANCH" | sed -e 's/[\\/&|]/\\&/g')
  sed -e 's|\$FACTORY_DEFAULT_BRANCH|'"$b"'|g' -e 's|\$FACTORY_BRANCH|'"$f"'|g' -e 's|\$ISSUE|'"$ISSUE"'|g' "$FACTORY/workflows/$WORKFLOW/steps/$1.md"
}

# ---------- Frühe Abbrüche sichtbar machen ----------
# Bricht der Entrypoint vor dem ersten Claude-Aufruf ab (gh-Login, Klon, Checkout), steht die Ursache sonst nur
# in den Docker-Logs, und die verschwinden mit dem Container. Bis dahin sammelt entrypoint.err die Fehlerausgabe.
maskiert() { # Zugangsdaten nie in die Ausgabe
  local z g
  while IFS= read -r z || [ -n "$z" ]; do
    for g in "${GH_TOKEN:-}" "${CLAUDE_CODE_OAUTH_TOKEN:-}" "${ANTHROPIC_API_KEY:-}" "$( [ -n "${GH_TOKEN_FILE:-}" ] && cat "$GH_TOKEN_FILE" 2>/dev/null )"; do
      [ -n "$g" ] && z=${z//"$g"/***}
    done
    printf '%s\n' "$z"
  done
}
FRUEH=0; FRUEH_GEMELDET=0
frueh_abbruch() { # frueh_abbruch <exit-code> <zeile> <befehl, unausgewertet>
  { [ "$FRUEH" = 1 ] && [ "$FRUEH_GEMELDET" = 0 ]; } || return 0
  FRUEH_GEMELDET=1
  {
    echo "[factory] Abbruch vor dem ersten Claude-Aufruf: Zeile $2, Exit-Code $1, Befehl: $3"
    if [ -s "$WORK/entrypoint.err" ]; then tail -n 15 "$WORK/entrypoint.err" | maskiert; fi
  } >> "$WORK/claude.err" 2>/dev/null || true
}
frueh_ende() { # Fehlerausgabe wieder direkt ausgeben, das Gesammelte nachreichen
  [ "$FRUEH" = 1 ] || return 0
  FRUEH=0
  exec 2>&3 3>&-
  if [ -s "$WORK/entrypoint.err" ]; then maskiert < "$WORK/entrypoint.err" >&2; fi
  return 0
}

# Nur die Funktionen laden (Tests): beim Einbinden per `source` hier aufhören
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

# Ausgaben eines früheren Laufs sofort leeren: nach einem frühen Abbruch läse der Runner sonst alte Ergebnisse
: > "$WORK/claude.jsonl" 2>/dev/null || true
: > "$WORK/claude.err" 2>/dev/null || true
: > "$WORK/entrypoint.err" 2>/dev/null || true
rm -f "$WORK/claude-version.txt"
FRUEH=1
exec 3>&2 2>> "$WORK/entrypoint.err"
trap 'frueh_abbruch "$?" "$LINENO" "$BASH_COMMAND"' ERR
# Abbrüche ohne ERR (z. B. fehlende Pflicht-Variable) fängt EXIT
trap 'rc=$?; if [ "$FRUEH" = 1 ]; then [ "$rc" -ne 0 ] && frueh_abbruch "$rc" "?" "(Abbruch der Shell)"; frueh_ende; fi' EXIT

: "${REPO:?}" "${ISSUE:?}" "${BRANCH:?}"
MODEL="${MODEL:-opus}"
export PHASE="${PHASE:-build}"   # check = prüfen, build = entwickeln, accept = unabhängige Abnahme
WORKFLOW="${WORKFLOW:-starter-kit}"
GESAMT_MIN=$(gesamt_minuten "${JOB_TIMEOUT_MINUTES:-}")

# Version festhalten: der Runner liest die Datei, Claude Code wird im Image nicht bei jedem Bau gleich sein
CLAUDE_VERSION=$(claude --version 2>/dev/null | head -n 1) || CLAUDE_VERSION=""
if [ -n "$CLAUDE_VERSION" ]; then
  printf '%s\n' "$CLAUDE_VERSION" > "$WORK/claude-version.txt"
  log "Claude Code: $CLAUDE_VERSION"
else
  log "Claude-Code-Version ließ sich nicht ermitteln"
fi

# Workflow-Skills als Nutzer-Skills bereitstellen (landen nicht im Ziel-Repo)
mkdir -p "$HOME/.claude/skills"
if [ -d "$FACTORY/workflows/$WORKFLOW/skills" ]; then
  cp -r "$FACTORY/workflows/$WORKFLOW/skills/." "$HOME/.claude/skills/"
fi

if [ -n "${GH_TOKEN_FILE:-}" ]; then
  # GitHub App: Das Token gilt 60 Minuten, der Runner erneuert die Datei. gh und git lesen sie bei jedem Aufruf neu.
  GH_ECHT=$(command -v gh)
  mkdir -p "$HOME/bin"
  printf '%s\n' '#!/bin/bash' 't=$(cat "$GH_TOKEN_FILE" 2>/dev/null) && [ -n "$t" ] && export GH_TOKEN="$t"' "exec $GH_ECHT \"\$@\"" > "$HOME/bin/gh"
  chmod +x "$HOME/bin/gh"
  export PATH="$HOME/bin:$PATH"
  git config --global credential.https://github.com.helper ""
  git config --global --add credential.https://github.com.helper '!f() { test "$1" = get && echo username=x-access-token && echo "password=$(cat "$GH_TOKEN_FILE")"; }; f'
else
  gh auth setup-git >/dev/null
fi
# Eine App kann /user nicht abfragen: der Runner gibt Login und ID des Bots mit
GH_LOGIN=${GH_LOGIN:-$(gh api user --jq .login)}
GH_ID=${GH_ID:-$(gh api user --jq .id)}
git config --global user.name "$GH_LOGIN (Software Factory)"
git config --global user.email "${GH_ID}+${GH_LOGIN}@users.noreply.github.com"
git config --global init.defaultBranch main

cd "$WORK"
if [ ! -d repo/.git ]; then
  log "Klone $REPO"
  gh repo clone "$REPO" repo -- --quiet
fi
cd repo
git fetch --quiet origin
DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
# Ein abgeschossener Vorlauf kann einen halben Merge oder geänderte Dateien hinterlassen. Ohne Aufräumen scheitert
# der Checkout dann bei jedem weiteren Versuch. Die Reste gehen nicht verloren: Stash und Branch factory-rest/<nr>.
if [ "$PHASE" != "accept" ] && git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  git merge --abort 2>/dev/null || git reset --quiet --merge 2>/dev/null || true
  git rebase --abort 2>/dev/null || true
  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    log "Reste des Vorlaufs im Arbeitsbaum: werden als Stash beiseitegelegt"
    git stash push --quiet -u -m "factory: Rest des Vorlaufs" 2>/dev/null || { git reset --quiet --hard && git clean -ffdq; }
  fi
  git branch -f "factory-rest/$ISSUE" HEAD >/dev/null 2>&1 || true
fi
if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  git checkout --quiet -B "$BRANCH" "origin/$BRANCH"
  # Die Abnahme startet immer mit genau dem gepushten Stand, ohne Reste früherer Läufe
  if [ "$PHASE" = "accept" ]; then git reset --quiet --hard "origin/$BRANCH" && git clean -ffdxq; fi
else
  git checkout --quiet -B "$BRANCH" "origin/$DEFAULT_BRANCH"
fi

# Abhängigkeiten installieren (zum Entwickeln und für die Abnahme nötig)
if [ "$PHASE" != "check" ] && [ -f .factory/setup.json ]; then
  INSTALL=$(jq -r '.install // empty' .factory/setup.json)
  if [ -n "$INSTALL" ]; then
    log "Setup: $INSTALL"
    bash -lc "$INSTALL" > "$WORK/setup.log" 2>&1 || log "Setup fehlgeschlagen (siehe /work/setup.log), der Agent kümmert sich"
  fi
fi

export FACTORY_DEFAULT_BRANCH="$DEFAULT_BRANCH"
MODE="${MODE:-new}"

# Playbook: eigenes pro Workflow, sonst das allgemeine
PLAYBOOK="$FACTORY/workflows/$WORKFLOW/playbook.md"
[ -f "$PLAYBOOK" ] || PLAYBOOK="$FACTORY/playbook.md"

# Ab hier entscheidet der Exit-Code von Claude, nicht mehr `set -e`
trap - ERR
frueh_ende
set +e
CODE=0
log "Gesamtlimit $GESAMT_MIN Minuten, verbraucht bisher $(( $(date +%s) - START_TS )) Sekunden"
if [ "$WORKFLOW" = "pocock" ] && [ "$PHASE" = "build" ]; then
  # Matt Pococks Skills dürfen nur per /befehl gestartet werden: die Factory ruft sie nacheinander auf, jeder Schritt mit frischem Kontext.
  ISSUE_URL="https://github.com/$REPO/issues/$ISSUE"
  SUBS=$(gh issue view "$ISSUE" -R "$REPO" --json subIssues --jq '.subIssues.totalCount' 2>/dev/null) || SUBS=""
  case "$SUBS" in ''|*[!0-9]*) SUBS="?" ;; esac
  TRIAGE=$(triage_pfad "$WORK/triage.json")
  BUG_SCHRITT=0; [ -f "$FACTORY/workflows/$WORKFLOW/steps/bug.md" ] && BUG_SCHRITT=1
  [ "$TRIAGE" = "kurz" ] && [ "$BUG_SCHRITT" = 0 ] && log "Kurzpfad gewünscht, aber steps/bug.md fehlt: voller Pfad"
  WIEDER=0
  if [ "$MODE" = "retry" ]; then
    if GRUND=$(wiedereinstieg_pruefen); then WIEDER=1; fi
    log "Wiedereinstieg direkt in den Abschluss: $([ "$WIEDER" = 1 ] && echo ja || echo nein) ($GRUND)"
  fi
  # Offener PR für den Branch? Im Zweifel (Abfrage scheitert) ja: dann bleibt es beim bisherigen Weg der Nacharbeit
  PR_OFFEN=$(gh pr list -R "$REPO" --head "$BRANCH" --state open --json number --jq 'if length > 0 then 1 else 0 end' 2>/dev/null) || PR_OFFEN=1
  case "$PR_OFFEN" in 0|1) ;; *) PR_OFFEN=1 ;; esac
  WEG=$(bau_weg "$MODE" "$SUBS" "$TRIAGE" "$BUG_SCHRITT" "$WIEDER" "$PR_OFFEN")
  log "Weg: $WEG (Modus $MODE, Sub-Issues $SUBS, Triage $TRIAGE, offener PR $PR_OFFEN)"
  # Sobald wieder umgesetzt wird, gilt eine alte Marke nicht mehr
  # Dasselbe gilt für ein altes Review: Der Runner lässt es bei einem erneuten Versuch liegen, damit der Wiedereinstieg es nutzen kann
  [ "$WEG" = "abschluss" ] || rm -f "$MARKE" "$WORK/review.md"

  case "$WEG" in
    voll)
      if [ "$SUBS" = "0" ] || [ "$SUBS" = "?" ]; then
        log "Schritt 1: /to-tickets"
        factory-report architecture "Spec wird in Tickets zerlegt (/to-tickets)" >/dev/null
        run_step "/to-tickets" vor-abschluss "/to-tickets $ISSUE_URL

$(step_text to-tickets)

$(cat "$WORK/prompt.md")"; CODE=$?
      fi
      if weiter; then
        log "Schritt 2: /implement-spec"
        factory-report implementing "Tickets werden umgesetzt (/implement-spec)" >/dev/null
        run_step "/implement-spec" vor-abschluss "/implement-spec $ISSUE_URL

$(step_text implement-spec)

$(cat "$WORK/prompt.md")"; CODE=$?
      fi ;;
    kurz)
      log "Schritt 2: /implement (Kurzpfad)"
      factory-report implementing "Kurzpfad: direkte Umsetzung (/implement)" >/dev/null
      run_step "/implement (Kurzpfad)" vor-abschluss "/implement $ISSUE_URL

$(step_text bug)

$(cat "$WORK/prompt.md")"; CODE=$? ;;
    nacharbeit)
      log "Schritt 2: /implement ($MODE)"
      factory-report implementing "Befunde bzw. Änderungswunsch werden umgesetzt (/implement)" >/dev/null
      run_step "/implement ($MODE)" vor-abschluss "/implement $ISSUE_URL

$(step_text implement)

$(cat "$WORK/prompt.md")"; CODE=$? ;;
    abschluss)
      log "Schritte 1 und 2 entfallen: die Umsetzung liegt bereits vor" ;;
  esac
  if weiter; then
    [ "$WEG" = "abschluss" ] || marke_schreiben
    log "Schritt 3: Abschluss"
    run_step "Abschluss" abschluss "$(cat "$WORK/prompt.md")

$(step_text finish)"; CODE=$?
    # Hat der Agent im Abschluss selbst einen Endstand gemeldet, ist die Marke erledigt
    # Ausnahme „built“ (Status accepting): Lehnt der Runner den Bau danach ab, soll „nochmal“ wieder direkt im Abschluss landen
    if [ -z "$ZEIT_ABBRUCH" ] && reported_end && [ "$(jq -r '.status // empty' "$WORK/status.json" 2>/dev/null)" != "accepting" ]; then rm -f "$MARKE"; fi
  fi
  summenzeile
else
  log "Starte Claude Code ($MODEL, Phase: $PHASE, Workflow: $WORKFLOW) für $REPO#$ISSUE auf $BRANCH"
  run_step "Claude Code ($PHASE)" einzeln "$(cat "$WORK/prompt.md")"; CODE=$?
  # Ohne Abbruch stammt die letzte Zeile von Claude selbst; nach einem Abbruch fehlt sie
  [ -n "$ZEIT_ABBRUCH" ] && summenzeile
fi
set -e
log "Claude Code beendet mit Exit-Code $CODE"
tail -n 1 "$WORK/claude.jsonl" | jq -r '"Ergebnis: " + ((.result // "-") | tostring | .[0:500])' 2>/dev/null || true
exit $CODE
