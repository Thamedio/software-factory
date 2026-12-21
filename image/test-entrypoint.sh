#!/usr/bin/env bash
# Probe für image/entrypoint.sh: Budget-Rechnung, Wahl des Wegs (kurz/voll/Wiedereinstieg), Zeitlimit,
# frühe Abbrüche. Führt den Entrypoint wirklich aus, mit Attrappen für claude, gh und factory-report.
# Braucht Linux mit bash, git, jq und timeout. Fasst nur ein eigenes Temp-Verzeichnis an.
#
#   image/test-entrypoint.sh             alles (rund 5 Minuten, weil echte Zeitlimits ablaufen)
#   image/test-entrypoint.sh --schnell   ohne die Fälle, die auf ein Zeitlimit warten
set -uo pipefail

HIER="$(cd "$(dirname "$0")" && pwd)"
ENTRY="$HIER/entrypoint.sh"
SCHNELL=0; [ "${1:-}" = "--schnell" ] && SCHNELL=1
for w in jq timeout git; do command -v "$w" >/dev/null || { echo "Es fehlt: $w" >&2; exit 2; }; done

T=$(mktemp -d "${TMPDIR:-/tmp}/sf-entry.XXXXXX")
trap 'rm -rf "$T"' EXIT
OK=0; FEHLER=0
gut() { OK=$((OK + 1)); echo "  ✓ $1"; }
schlecht() { FEHLER=$((FEHLER + 1)); echo "  ✗ $1"; }
gleich() { if [ "$2" = "$3" ]; then gut "$1 = $3"; else schlecht "$1: erwartet '$3', bekommen '$2'"; fi; }
enthaelt() { if grep -qF -- "$3" "$2" 2>/dev/null; then gut "$1"; else schlecht "$1: '$3' fehlt in $2"; fi; }
enthaelt_nicht() { if grep -qF -- "$3" "$2" 2>/dev/null; then schlecht "$1: '$3' steht in $2"; else gut "$1"; fi; }

# ---------- Teil A: Funktionen direkt ----------
echo "== Budget-Rechnung =="
(
  export FACTORY_WORK="$T/a"; mkdir -p "$FACTORY_WORK"
  # shellcheck source=/dev/null
  source "$ENTRY"
  set +e
  r() { echo "$1 → $2"; }
  r "gesamt_minuten ''"      "$(gesamt_minuten "")"
  r "gesamt_minuten abc"     "$(gesamt_minuten abc)"
  r "gesamt_minuten 0"       "$(gesamt_minuten 0)"
  r "gesamt_minuten 090"     "$(gesamt_minuten 090)"
  r "reserve 120"            "$(reserve_sekunden 120)"
  r "reserve 45"             "$(reserve_sekunden 45)"
  r "reserve 44"             "$(reserve_sekunden 44)"
  r "reserve 30"             "$(reserve_sekunden 30)"
  r "budget 120 0 vor-abschluss"    "$(budget_sekunden 120 0 vor-abschluss)"
  r "budget 120 600 vor-abschluss"  "$(budget_sekunden 120 600 vor-abschluss)"
  r "budget 120 6000 abschluss"     "$(budget_sekunden 120 6000 abschluss)"
  r "budget 120 0 einzeln"          "$(budget_sekunden 120 0 einzeln)"
  r "budget 30 0 vor-abschluss"     "$(budget_sekunden 30 0 vor-abschluss)"
  r "budget 4 0 vor-abschluss"      "$(budget_sekunden 4 0 vor-abschluss)"
  echo '{"risk":"niedrig","path":"kurz"}' > "$T/a/t1.json"
  echo '{"risk":"mittel","path":"voll"}'  > "$T/a/t2.json"
  echo '{"risk":"egal","path":"kurz"}'    > "$T/a/t3.json"
  echo '{"path":"kurz"'                   > "$T/a/t4.json"
  echo '["kurz"]'                         > "$T/a/t5.json"
  r "triage gültig kurz"     "$(triage_pfad "$T/a/t1.json")"
  r "triage gültig voll"     "$(triage_pfad "$T/a/t2.json")"
  r "triage risk ungültig"   "$(triage_pfad "$T/a/t3.json")"
  r "triage kaputtes JSON"   "$(triage_pfad "$T/a/t4.json")"
  r "triage kein Objekt"     "$(triage_pfad "$T/a/t5.json")"
  r "triage fehlt"           "$(triage_pfad "$T/a/gibtsnicht.json")"
  #                     mode  subs triage bug wieder
  r "weg new 0 kurz bug"            "$(bau_weg new 0 kurz 1 0)"
  r "weg new 0 kurz ohne bug.md"    "$(bau_weg new 0 kurz 0 0)"
  r "weg new 0 voll"                "$(bau_weg new 0 voll 1 0)"
  r "weg retry 3 kurz (Tickets da)" "$(bau_weg retry 3 kurz 1 0)"
  r "weg retry ? kurz (unbekannt)"  "$(bau_weg retry '?' kurz 1 0)"
  r "weg retry 0 kurz"              "$(bau_weg retry 0 kurz 1 0)"
  r "weg retry 3 voll wieder"       "$(bau_weg retry 3 voll 1 1)"
  r "weg new 3 voll wieder (nur retry)" "$(bau_weg new 3 voll 1 1)"
  r "weg rework"                    "$(bau_weg rework 3 kurz 1 1)"
  r "weg change-request"            "$(bau_weg change-request 0 kurz 1 0)"
) > "$T/a.out" 2>&1
cat "$T/a.out"
cat > "$T/a.soll" <<'EOF'
gesamt_minuten '' → 120
gesamt_minuten abc → 120
gesamt_minuten 0 → 120
gesamt_minuten 090 → 90
reserve 120 → 900
reserve 45 → 900
reserve 44 → 880
reserve 30 → 600
budget 120 0 vor-abschluss → 6180
budget 120 600 vor-abschluss → 5580
budget 120 6000 abschluss → 1080
budget 120 0 einzeln → 7080
budget 30 0 vor-abschluss → 1080
budget 4 0 vor-abschluss → 40
triage gültig kurz → kurz
triage gültig voll → voll
triage risk ungültig → voll
triage kaputtes JSON → voll
triage kein Objekt → voll
triage fehlt → voll
weg new 0 kurz bug → kurz
weg new 0 kurz ohne bug.md → voll
weg new 0 voll → voll
weg retry 3 kurz (Tickets da) → voll
weg retry ? kurz (unbekannt) → voll
weg retry 0 kurz → kurz
weg retry 3 voll wieder → abschluss
weg new 3 voll wieder (nur retry) → voll
weg rework → nacharbeit
weg change-request → nacharbeit
EOF
if diff "$T/a.soll" "$T/a.out" >/dev/null; then gut "alle Rechen- und Wegfälle wie erwartet"; else schlecht "Abweichung:"; diff "$T/a.soll" "$T/a.out"; fi

# ---------- Teil B: ganze Läufe mit Attrappen ----------
BIN="$T/bin"; mkdir -p "$BIN"
cat > "$BIN/claude" <<'EOF'
#!/usr/bin/env bash
# Attrappe: erkennt den Schritt am Auftrag und verhält sich laut $SF_T/verhalten (name=ok|haengt|stur|absturz)
if [ "${1:-}" = "--version" ]; then echo "9.9.9 (Claude Code Attrappe)"; exit 0; fi
P="$2"
case "$P" in
  "/to-tickets "*) S=to-tickets ;;
  "/implement-spec "*) S=implement-spec ;;
  "/implement "*) if grep -q "SCHRITT bug" <<<"$P"; then S=kurz; else S=implement; fi ;;
  *) if grep -q "SCHRITT finish" <<<"$P"; then S=abschluss; else S=einzeln; fi ;;
esac
echo "$S" >> "$SF_T/aufrufe.log"
echo "$S ${CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS-fehlt}" >> "$SF_T/bgwait.log"
# Grundlast: Flags ohne den Auftrag ($2) und die Schalter aus der Umgebung
echo "$S ${*:3} | bundled=${CLAUDE_CODE_DISABLE_BUNDLED_SKILLS-fehlt} memory=${CLAUDE_CODE_DISABLE_AUTO_MEMORY-fehlt}" >> "$SF_T/flags.log"
A=$(grep "^$S=" "$SF_T/verhalten" 2>/dev/null | tail -n 1 | cut -d= -f2); A=${A:-ok}
case "$A" in
  haengt|stur)
    [ "$A" = stur ] && trap '' TERM
    printf '{"type":"assistant","message":{"abgeschnit'   # unvollständige Zeile wie nach einem Abschuss
    sleep 600 & echo $! > "$SF_T/kind.pid"
    wait ;;
  absturz) echo "Attrappe: Absturz in $S" >&2; exit 1 ;;
  *)
    [ "$S" = abschluss ] && factory-report built "fertig" --pr https://github.com/o/r/pull/1 >/dev/null
    [ "$S" = einzeln ] && factory-report approved "geprüft" >/dev/null
    echo '{"type":"assistant","message":"…"}'
    echo "{\"type\":\"result\",\"is_error\":false,\"num_turns\":3,\"duration_ms\":1000,\"total_cost_usd\":0.5,\"result\":\"fertig: $S\"}" ;;
esac
EOF
cat > "$BIN/factory-report" <<'EOF'
#!/usr/bin/env bash
# Attrappe: merkt sich die Meldung und schreibt status.json mit demselben Status wie das Original
echo "$1 | $2" >> "$SF_T/meldungen.log"
case "$1" in built) ST=accepting ;; architecture|implementing|verifying) ST=working ;; *) ST="$1" ;; esac
jq -n --arg s "$ST" '{status: $s}' > "$FACTORY_WORK/status.json"
EOF
cat > "$BIN/gh" <<'EOF'
#!/usr/bin/env bash
# Attrappe: nur die Aufrufe, die der Entrypoint braucht
case "$1 $2" in
  "auth setup-git") exit 0 ;;
  "api user") [ "$4" = ".login" ] && echo tester || echo 42 ;;
  "repo clone")
    if [ -f "$SF_T/klon-kaputt" ]; then echo "fatal: Zugriff verweigert mit Token $GH_TOKEN" >&2; exit 1; fi
    git clone --quiet "$SF_T/origin.git" "$4" ;;
  "repo view") echo main ;;
  "issue view") jq -r "${@: -1}" "$SF_T/subissues.json" ;;
  "pr list")
    case "$(cat "$SF_T/pr" 2>/dev/null)" in
      passt) jq -n --arg o "$(git -C "$SF_T/origin.git" rev-parse refs/heads/factory/7)" '[{number: 1, headRefName: "factory/7", headRefOid: $o}]' ;;
      anders) echo '[{"number":1,"headRefName":"factory/7","headRefOid":"0000000000000000000000000000000000000000"}]' ;;
      *) echo '[]' ;;
    esac ;;
  *) echo "gh-Attrappe: unbekannt: $*" >&2; exit 1 ;;
esac
EOF
chmod +x "$BIN"/*

# Fabrik-Ordner mit kleinen Schritt-Texten
F="$T/factory"; mkdir -p "$F/workflows/pocock/steps"
echo "Playbook" > "$F/workflows/pocock/playbook.md"; echo "Playbook allgemein" > "$F/playbook.md"
for s in to-tickets implement-spec implement finish bug; do echo "SCHRITT $s für #\$ISSUE gegen \$FACTORY_DEFAULT_BRANCH" > "$F/workflows/pocock/steps/$s.md"; done

# Ziel-Repo mit Standard-Branch und Arbeits-Branch
G=(git -c user.name=t -c user.email=t@example.invalid -c init.defaultBranch=main)
"${G[@]}" init --quiet --bare "$T/origin.git"
"${G[@]}" clone --quiet "$T/origin.git" "$T/saat" 2>/dev/null
( cd "$T/saat" && "${G[@]}" checkout --quiet -b main && echo a > a.txt && "${G[@]}" add a.txt && "${G[@]}" commit --quiet -m start && "${G[@]}" push --quiet origin main \
  && "${G[@]}" checkout --quiet -b factory/7 && echo b > b.txt && "${G[@]}" add b.txt && "${G[@]}" commit --quiet -m arbeit && "${G[@]}" push --quiet origin factory/7 )
git -C "$T/origin.git" symbolic-ref HEAD refs/heads/main

# lauf <name> <VAR=wert …>: ein Entrypoint-Lauf im Arbeitsordner $W. Der Runner löscht status.json vor jedem Start.
W=""
neu() { W="$T/work-$1"; mkdir -p "$W"; echo "AUFTRAG Testlauf" > "$W/prompt.md"; : > "$T/verhalten"; echo '{"subIssues":{"nodes":[],"totalCount":0}}' > "$T/subissues.json"; echo kein > "$T/pr"; rm -f "$T/klon-kaputt"; }
lauf() {
  local name="$1"; shift
  rm -f "$W/status.json"; : > "$T/aufrufe.log"; : > "$T/meldungen.log"
  local t0; t0=$(date +%s)
  env -i PATH="$BIN:$PATH" HOME="$T/home" SF_T="$T" FACTORY_WORK="$W" FACTORY_ROOT="$F" \
    REPO=o/r ISSUE=7 BRANCH=factory/7 WORKFLOW=pocock PHASE=build MODE=new GH_TOKEN=geheim-token-123 "$@" \
    bash "$ENTRY" > "$W/aus.log" 2> "$W/fehler.log"
  RC=$?
  AUFRUFE=$(paste -sd, "$T/aufrufe.log")
  echo "-- $name: Exit $RC, $(( $(date +%s) - t0 )) s, Claude-Aufrufe: ${AUFRUFE:-keine}"
  grep -E "Weg:|Wiedereinstieg|Zeitbudget|Kurzpfad" "$W/aus.log" | sed 's/^/     /'
}
letzte() { tail -n 1 "$W/claude.jsonl"; }

echo; echo "== Kostensumme =="
# Panne 2026-12-21 (MoCAQ #672, #527): total_cost_usd ist je Sitzung kumuliert und wurde mehrfach addiert
mkdir -p "$T/kosten"
cat > "$T/kosten/claude.jsonl" <<'EOF2'
{"type":"result","session_id":"a","num_turns":6,"duration_ms":100,"total_cost_usd":1,"result":"zwischen"}
{"type":"result","session_id":"a","num_turns":1,"duration_ms":10,"total_cost_usd":1,"result":"zwischen"}
{"type":"result","session_id":"a","num_turns":2,"duration_ms":10,"total_cost_usd":5.5,"result":"a fertig"}
{"type":"result","session_id":"b","num_turns":3,"duration_ms":10,"total_cost_usd":0.25,"result":"b fertig"}
{"type":"result","num_turns":1,"duration_ms":10,"total_cost_usd":0.25,"result":"ohne Sitzung"}
{"type":"result","num_turns":1,"duration_ms":10,"total_cost_usd":0.5,"result":"ende"}
EOF2
( export FACTORY_WORK="$T/kosten"; source "$ENTRY"; set +e; ZEIT_ABBRUCH=""; summenzeile )
gleich "Höchstwert je Sitzung, Schritte und Dauer addiert" "$(tail -n 1 "$T/kosten/claude.jsonl" | jq -c '[.total_cost_usd, .num_turns, .duration_ms, .result]')" '[6.5,14,150,"ende"]'

echo; echo "== Wege =="
neu voll
lauf "voller Pfad (new, keine Triage)"
gleich "Aufrufe" "$AUFRUFE" "to-tickets,implement-spec,abschluss"; gleich "Exit" "$RC" 0
gleich "Summenzeile" "$(letzte | jq -c '[.subtype, .num_turns, .total_cost_usd, .is_error, .result]')" '["factory-total",9,1.5,false,"fertig: abschluss"]'
gleich "Version" "$(cat "$W/claude-version.txt")" "9.9.9 (Claude Code Attrappe)"
enthaelt "Version im Log" "$W/aus.log" "Claude Code: 9.9.9"
# Panne 2026-12-09 (MoCAQ #669, #672): claude -p brach Hintergrund-Subagenten nach 10 Minuten ab
enthaelt "Hintergrund-Wartezeit unbegrenzt" "$T/bgwait.log" "implement-spec 0"
# Nach built bleibt die Marke liegen: Lehnt der Runner den Bau ab, landet "nochmal" wieder direkt im Abschluss
[ -e "$W/umsetzung-fertig.json" ] && gut "Marke bleibt nach built liegen" || schlecht "Marke fehlt nach built"
rm -f "$W/umsetzung-fertig.json"
# Grundlast: kein MCP aus dem Ziel-Repo, ungenutzte Werkzeuge und eingebaute Skills aus, kein Auto-Gedächtnis
gleich "Aufrufe mit --strict-mcp-config" "$(grep -c -- '--strict-mcp-config --disallowedTools CronCreate,' "$T/flags.log")" 3
enthaelt "Workflow-Werkzeug aus" "$T/flags.log" ",Workflow --output-format stream-json"
gleich "Schalter in jedem Aufruf" "$(grep -c 'bundled=1 memory=1' "$T/flags.log")" 3
# Mitschnitt je Aufruf, claude.jsonl bleibt die Summe für den Runner
gleich "Mitschnitte" "$(cd "$W/mitschnitte" && ls | sed 's/-[0-9]\{8\}-[0-9]\{6\}-/-ZEIT-/' | sort | paste -sd, -)" \
  "claude-build-ZEIT-abschluss.jsonl,claude-build-ZEIT-implement-spec.jsonl,claude-build-ZEIT-to-tickets.jsonl"
gleich "Mitschnitt enthält nur seinen Aufruf" "$(jq -r 'select(.type=="result") | .result' "$W"/mitschnitte/*-to-tickets.jsonl)" "fertig: to-tickets"
gleich "claude.jsonl enthält alle Aufrufe und die Summe" "$(jq -r 'select(.type=="result") | .result' "$W/claude.jsonl" | paste -sd, -)" \
  "fertig: to-tickets,fertig: implement-spec,fertig: abschluss,fertig: abschluss"
enthaelt "Mitschnitt im Log" "$W/aus.log" "Mitschnitt: mitschnitte/claude-build-"
# Die nächste Phase leert claude.jsonl (Runner), die Mitschnitte des Baus bleiben
: > "$T/flags.log"
lauf "Abnahme im selben Ordner, Grundlast abgeschaltet" PHASE=accept FACTORY_SCHLANK=0
gleich "Mitschnitte nach der Abnahme" "$(ls "$W/mitschnitte" | wc -l | tr -d ' ')" 4
enthaelt_nicht "FACTORY_SCHLANK=0: kein strict-mcp-config" "$T/flags.log" "--strict-mcp-config"
enthaelt "FACTORY_SCHLANK=0: Schalter fehlen" "$T/flags.log" "bundled=fehlt memory=fehlt"
: > "$T/flags.log"

neu kurz; echo '{"risk":"niedrig","path":"kurz"}' > "$W/triage.json"
lauf "Kurzpfad (new, Triage kurz, keine Tickets)"
gleich "Aufrufe" "$AUFRUFE" "kurz,abschluss"
enthaelt "Meldung Kurzpfad" "$T/meldungen.log" "implementing | Kurzpfad: direkte Umsetzung (/implement)"

neu kurz-tickets; echo '{"risk":"niedrig","path":"kurz"}' > "$W/triage.json"
echo '{"subIssues":{"nodes":[{"state":"OPEN"},{"state":"CLOSED"}],"totalCount":2}}' > "$T/subissues.json"
lauf "retry nach vollem Pfad (Triage kurz, aber Tickets da)" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "implement-spec,abschluss"

neu kurz-ohne-bug; echo '{"risk":"niedrig","path":"kurz"}' > "$W/triage.json"
mv "$F/workflows/pocock/steps/bug.md" "$T/bug.md.weg"
lauf "Triage kurz, steps/bug.md fehlt"
mv "$T/bug.md.weg" "$F/workflows/pocock/steps/bug.md"
gleich "Aufrufe" "$AUFRUFE" "to-tickets,implement-spec,abschluss"

neu triage-kaputt; echo '{"path":"kurz"' > "$W/triage.json"
lauf "Triage ungültig"
gleich "Aufrufe" "$AUFRUFE" "to-tickets,implement-spec,abschluss"

neu nacharbeit
lauf "Rückgabe aus der Abnahme" MODE=rework
gleich "Aufrufe" "$AUFRUFE" "implement,abschluss"

neu einzeln
lauf "einzelner Aufruf (Prüfung)" PHASE=check
gleich "Aufrufe" "$AUFRUFE" "einzeln"; gleich "Exit" "$RC" 0
gleich "letzte Zeile stammt von Claude" "$(letzte | jq -r '.subtype // "ohne"')" "ohne"

echo; echo "== Wiedereinstieg =="
neu wieder
echo "abschluss=absturz" > "$T/verhalten"
lauf "Vorlauf: Abschluss stürzt ohne Meldung ab"
gleich "Aufrufe" "$AUFRUFE" "to-tickets,implement-spec,abschluss"; gleich "Exit" "$RC" 1
[ -s "$W/umsetzung-fertig.json" ] && gut "Marke bleibt liegen: $(jq -c '{branch, head: .head[0:7]}' "$W/umsetzung-fertig.json")" || schlecht "Marke fehlt"
: > "$T/verhalten"
echo '{"subIssues":{"nodes":[{"state":"OPEN"},{"state":"OPEN"}],"totalCount":2}}' > "$T/subissues.json"
cp "$W/umsetzung-fertig.json" "$T/marke.json"

lauf "retry, Marke da, aber kein offener PR" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "implement-spec,abschluss"
cp "$T/marke.json" "$W/umsetzung-fertig.json"; echo anders > "$T/pr"
lauf "retry, Marke da, PR zeigt auf anderen Commit" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "implement-spec,abschluss"
cp "$T/marke.json" "$W/umsetzung-fertig.json"; echo passt > "$T/pr"; echo rest > "$W/repo/rest.txt"
# Reste des Vorlaufs legt der Entrypoint vor dem Checkout als Stash beiseite, der Baum ist danach sauber
lauf "retry, Marke und PR da, Reste im Arbeitsbaum" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "abschluss"
[ ! -e "$W/repo/rest.txt" ] && gut "Reste beiseitegelegt" || schlecht "Reste liegen noch im Arbeitsbaum"
[ -n "$(git -C "$W/repo" stash list 2>/dev/null)" ] && gut "Reste im Stash auffindbar" || schlecht "kein Stash"
rm -f "$W/repo/rest.txt"; cp "$T/marke.json" "$W/umsetzung-fertig.json"
lauf "new, Marke und PR da (Wiedereinstieg nur bei retry)" MODE=new
gleich "Aufrufe" "$AUFRUFE" "implement-spec,abschluss"
cp "$T/marke.json" "$W/umsetzung-fertig.json"
lauf "retry, Marke, offener PR auf HEAD, sauber" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "abschluss"; gleich "Exit" "$RC" 0
# Nach built bleibt die Marke liegen: Lehnt der Runner den Bau ab, landet "nochmal" wieder direkt im Abschluss
[ -e "$W/umsetzung-fertig.json" ] && gut "Marke bleibt nach built liegen" || schlecht "Marke fehlt nach built"
rm -f "$W/umsetzung-fertig.json"
lauf "retry, keine Marke, Tickets offen" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "implement-spec,abschluss"
echo '{"subIssues":{"nodes":[{"state":"CLOSED"},{"state":"CLOSED"}],"totalCount":2}}' > "$T/subissues.json"
lauf "retry, keine Marke, alle Tickets geschlossen" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "abschluss"
jq -n '{branch: "factory/7", head: "1111111111111111111111111111111111111111"}' > "$W/umsetzung-fertig.json"
echo '{"subIssues":{"nodes":[{"state":"OPEN"}],"totalCount":1}}' > "$T/subissues.json"
lauf "retry, Marke mit fremdem Commit" MODE=retry
gleich "Aufrufe" "$AUFRUFE" "implement-spec,abschluss"

echo; echo "== Frühe Abbrüche =="
neu frueh; touch "$T/klon-kaputt"; echo '{"type":"result","result":"ALT"}' > "$W/claude.jsonl"
lauf "Klon schlägt fehl"
[ "$RC" -ne 0 ] && gut "Exit ungleich 0 ($RC)" || schlecht "Exit 0 trotz Abbruch"
sed 's/^/     claude.err: /' "$W/claude.err"
enthaelt "Zeile mit Befehl" "$W/claude.err" 'Abbruch vor dem ersten Claude-Aufruf: Zeile'
enthaelt "Befehl unausgewertet" "$W/claude.err" 'gh repo clone "$REPO" repo -- --quiet'
enthaelt "Fehlerausgabe des Befehls" "$W/claude.err" 'fatal: Zugriff verweigert mit Token ***'
enthaelt_nicht "Token nicht in claude.err" "$W/claude.err" "geheim-token-123"
enthaelt_nicht "Token nicht in der Fehlerausgabe" "$W/fehler.log" "geheim-token-123"
[ ! -s "$W/claude.jsonl" ] && gut "altes claude.jsonl geleert" || schlecht "claude.jsonl enthält noch den alten Lauf"
gleich "Claude-Aufrufe" "${AUFRUFE:-keine}" "keine"
neu frueh2
lauf "Pflicht-Variable fehlt" ISSUE=
sed 's/^/     claude.err: /' "$W/claude.err"
enthaelt "Abbruch ohne ERR gemeldet" "$W/claude.err" "Abbruch vor dem ersten Claude-Aufruf"

if [ "$SCHNELL" = 1 ]; then
  echo; echo "== Zeitlimit: übersprungen (--schnell) =="
else
  echo; echo "== Zeitlimit =="
  neu knapp
  lauf "Budget reicht nicht für den ersten Schritt (Gesamt 4 Minuten)" JOB_TIMEOUT_MINUTES=4
  gleich "Aufrufe" "${AUFRUFE:-keine}" "keine"; gleich "Exit" "$RC" 0
  enthaelt "Meldung failed" "$T/meldungen.log" "failed | Zeitbudget aufgebraucht: Schritt „/to-tickets“ wurde nicht mehr gestartet"
  gleich "Summenzeile" "$(letzte | jq -c '[.subtype, .factory_timeout]')" '["factory-total",true]'

  neu zeit1; echo "einzeln=haengt" > "$T/verhalten"
  lauf "einzelner Aufruf hängt, reagiert auf TERM (Gesamt 4 Minuten, Budget rund 120 s)" PHASE=check JOB_TIMEOUT_MINUTES=4
  gleich "Exit" "$RC" 0
  enthaelt "Meldung failed" "$T/meldungen.log" "failed | Zeitbudget überschritten: Schritt „Claude Code (check)“ nach"
  gleich "Summenzeile trotz abgeschnittener Zeile" "$(letzte | jq -c '[.subtype, .factory_timeout, .is_error]')" '["factory-total",true,false]'
  kill -0 "$(cat "$T/kind.pid")" 2>/dev/null && { schlecht "Kindprozess lebt noch"; kill -9 "$(cat "$T/kind.pid")"; } || gut "Kindprozess beendet"

  neu zeit2; echo "implement-spec=stur" > "$T/verhalten"
  lauf "/implement-spec hängt und ignoriert TERM (Gesamt 5 Minuten, Budget rund 80 s, dann 30 s Schonfrist)" JOB_TIMEOUT_MINUTES=5
  gleich "Aufrufe (kein Abschluss mehr)" "$AUFRUFE" "to-tickets,implement-spec"; gleich "Exit" "$RC" 0
  grep "^failed" "$T/meldungen.log" | sed 's/^/     Meldung: /'
  enthaelt "Meldung failed" "$T/meldungen.log" "failed | Zeitbudget überschritten: Schritt „/implement-spec“"
  gleich "Summenzeile" "$(letzte | jq -c '[.subtype, .factory_timeout, .num_turns]')" '["factory-total",true,3]'
  gleich "status.json" "$(jq -r .status "$W/status.json")" "failed"
  kill -0 "$(cat "$T/kind.pid")" 2>/dev/null && { schlecht "Kindprozess lebt noch"; kill -9 "$(cat "$T/kind.pid")"; } || gut "Kindprozess beendet (KILL)"
  [ ! -e "$W/umsetzung-fertig.json" ] && gut "keine Marke nach Abbruch in der Umsetzung" || schlecht "Marke trotz Abbruch"
fi

echo; echo "Ergebnis: $OK bestanden, $FEHLER fehlgeschlagen"
[ "$FEHLER" -eq 0 ]
