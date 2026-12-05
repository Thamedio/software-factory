#!/usr/bin/env bash
# Neue Version der Factory von Hand auf dem Server übernehmen. Als root aufrufen.
#
#   deploy/rollout.sh                        zeigt nur, was käme (laufende Jobs, neue Commits)
#   deploy/rollout.sh --ja                   führt aus: Dienst stoppen, pull, Image bauen, Dienst-Datei, Dienst starten, Aufräumen
#   deploy/rollout.sh --ja --claude-version 2.1.337   baut das Image mit fester Claude-Code-Version
#
# Bricht ab, solange ein Fabrik-Container läuft: ein Neustart mitten im Job mischt alten und neuen Stand.
set -euo pipefail

FACTORY_DIR="${SF_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
BRANCH=pocock
IMAGE=software-factory-job:latest
UNIT=/etc/systemd/system/software-factory.service

JA=0; CLAUDE_VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ja) JA=1; shift ;;
    --claude-version) CLAUDE_VERSION="${2:?--claude-version braucht einen Wert (stable, latest oder z. B. 2.1.337)}"; shift 2 ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unbekannte Option: $1 (erlaubt: --ja, --claude-version <version>)" >&2; exit 2 ;;
  esac
done

say() { printf "\n\033[1m▶ %s\033[0m\n" "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Bitte als root ausführen (sudo $0)" >&2; exit 1; }
cd "$FACTORY_DIR"

say "Laufende Fabrik-Container"
LAUFEND=$(docker ps --filter label=software-factory=1 --format '{{.Names}}  ({{.Status}})')
if [ -n "$LAUFEND" ]; then
  echo "$LAUFEND"
  if [ "$JA" = 1 ]; then
    echo "Es läuft noch ein Job. Warte, bis er fertig ist, und starte dann erneut." >&2
    exit 1
  fi
  echo "  Achtung: Mit --ja bräche das Rollout hier ab."
else
  echo "  keine"
fi

say "Neue Commits auf origin/$BRANCH"
AKTUELL=$(git rev-parse --abbrev-ref HEAD)
[ "$AKTUELL" = "$BRANCH" ] || { echo "Ausgecheckt ist '$AKTUELL', erwartet wird '$BRANCH'. Nichts geändert." >&2; exit 1; }
git fetch --quiet origin "$BRANCH"
NEU=$(git log --oneline "HEAD..origin/$BRANCH")
if [ -n "$NEU" ]; then echo "$NEU"; else echo "  keine (Image und Dienst werden mit --ja trotzdem neu gebaut bzw. gestartet)"; fi

if [ "$JA" != 1 ]; then
  say "Nur Anzeige. Zum Ausführen: $0 --ja"
  exit 0
fi

# Der Dienst steht während des Rollouts: So startet kein Job mit altem Image neben neuem Runner-Code.
# Scheitert danach ein Schritt, geht der Klon auf den alten Stand zurück und der Dienst startet wieder.
say "Dienst anhalten"
ALT=$(git rev-parse HEAD)
systemctl stop software-factory
zurueck() {
  echo "Rollout gescheitert. Der Klon geht zurück auf ${ALT:0:7}, der Dienst startet mit dem alten Stand." >&2
  git reset --quiet --hard "$ALT" || true
  systemctl start software-factory || true
}
trap zurueck ERR
SPAET=$(docker ps --filter label=software-factory=1 --format '{{.Names}}')
if [ -n "$SPAET" ]; then
  echo "Inzwischen ist ein Job gestartet ($SPAET). Der Dienst läuft wieder, bitte später erneut versuchen." >&2
  trap - ERR; systemctl start software-factory; exit 1
fi

say "git pull --ff-only"
git pull --ff-only origin "$BRANCH"

say "Job-Image bauen"
BUILD_ARGS=()
[ -n "$CLAUDE_VERSION" ] && BUILD_ARGS+=(--build-arg "CLAUDE_CODE_VERSION=$CLAUDE_VERSION")
docker build -q -t "$IMAGE" -f image/Dockerfile "${BUILD_ARGS[@]}" . >/dev/null
echo "  ✓ $IMAGE"

say "Dienst-Datei"
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
sed "s#/opt/software-factory#$FACTORY_DIR#g" deploy/software-factory.service > "$TMP"
if [ -f "$UNIT" ] && cmp -s "$TMP" "$UNIT"; then
  echo "  unverändert"
else
  install -m 644 "$TMP" "$UNIT"
  systemctl daemon-reload
  echo "  ✓ aktualisiert, daemon-reload ausgeführt"
fi

say "Dienst starten"
systemctl start software-factory
trap - ERR
echo "  ✓ software-factory gestartet"

say "Alte Images aufräumen (nur unbenannte Reste)"
docker image prune -f || true

say "Stand"
echo "  Commit: $(git log -1 --format='%h %s')"
echo "  Claude Code im Image: $(docker run --rm --entrypoint claude "$IMAGE" --version 2>&1 | head -n 1)"
systemctl status software-factory --no-pager --lines 5 || true
