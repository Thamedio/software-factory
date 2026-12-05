#!/usr/bin/env bash
# Eigenes Docker-Netz für die Agent-Container, abgeschottet vom Heimnetz und vom Host.
# Läuft als ExecStartPre des Dienstes und ist beliebig oft ausführbar.
# Erlaubt bleibt nur das Internet. Gesperrt sind private Netze (LAN, andere Container,
# Tailscale) und alle Dienste des Hosts selbst.
set -euo pipefail
NET="${SF_NETWORK:-sf-net}"
BRIDGE="${SF_BRIDGE:-br-sf}"
SUBNET="${SF_SUBNET:-172.30.250.0/24}"

docker network inspect "$NET" >/dev/null 2>&1 || docker network create \
  --driver bridge --subnet "$SUBNET" \
  -o com.docker.network.bridge.name="$BRIDGE" \
  -o com.docker.network.bridge.enable_icc=false \
  "$NET" >/dev/null

rule() { # rule <chain> <regel...>: einfügen, falls sie fehlt
  local chain="$1"; shift
  iptables -C "$chain" "$@" 2>/dev/null || iptables -I "$chain" "$@"
}
# Weitergeleiteter Verkehr (Container → LAN, andere Container, veröffentlichte Ports, Tailscale)
for ziel in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
  rule DOCKER-USER -i "$BRIDGE" -d "$ziel" -j DROP
done
# Antworten auf Verbindungen, die von außen in das Netz kamen, gibt es nicht: nichts freizugeben.
# Verkehr an den Host selbst (SSH, Dienste auf 0.0.0.0). DNS läuft über Dockers eingebauten
# Resolver im Container und ist davon nicht betroffen.
rule INPUT -i "$BRIDGE" -j DROP
echo "Netz $NET ($SUBNET, $BRIDGE) steht, private Ziele und der Host sind gesperrt."
