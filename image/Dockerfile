# Job-Image: Jeder Factory-Job läuft in einem eigenen Container aus diesem Image.
# Enthält Claude Code, GitHub CLI, git, Node und einen Chromium für Screenshots/E2E-Tests.
FROM mcr.microsoft.com/playwright:v1.65.0-noble

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends git jq curl ca-certificates gnupg \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update -qq && apt-get install -y -qq gh \
 && rm -rf /var/lib/apt/lists/*

# Playwright als globales Paket (Browser sind im Basis-Image schon vorhanden)
RUN npm install -g playwright@1.65.0 && npm cache clean --force
ENV NODE_PATH=/usr/lib/node_modules

# Factory-Werkzeuge, Playbook und Workflow
COPY image/bin/ /usr/local/bin/
COPY image/entrypoint.sh /factory/entrypoint.sh
COPY image/preview.sh /factory/preview.sh
COPY image/improve.sh /factory/improve.sh
COPY playbooks/factory.md /factory/playbook.md
COPY playbooks/improve.md /factory/improve.md
COPY workflows/ /factory/workflows/
RUN chmod +x /usr/local/bin/factory-* /factory/entrypoint.sh /factory/preview.sh /factory/improve.sh

# Claude Code als normaler Nutzer installieren (offizieller Installer).
# Der Installer nimmt als Argument stable, latest oder eine feste Version (z. B. 2.1.337).
# Festen Stand bauen: docker build --build-arg CLAUDE_CODE_VERSION=2.1.337 …
ARG CLAUDE_CODE_VERSION=latest
USER pwuser
ENV HOME=/home/pwuser
RUN curl -fsSL https://claude.ai/install.sh | bash -s -- "$CLAUDE_CODE_VERSION"
# Python-Projekte: uv (verwaltet Python-Versionen und Pakete selbst)
RUN curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH=/home/pwuser/.local/bin:$PATH
# Matt Pococks Skills (github.com/mattpocock/skills, MIT-Lizenz), fester Stand für reproduzierbare Läufe.
# Aktualisieren: Commit-Hash ändern und das Image neu bauen (factory-rollout).
# Nur die Skills, die die Schritte in workflows/pocock aufrufen, samt denen, die diese selbst laden
# (implement → tdd, code-review; tdd → codebase-design). Jeder weitere Skill steht mit Beschreibung in der Liste,
# die jeder Claude-Aufruf und jeder Subagent neu liest. Fehlt ein Name im Skill-Repo, bricht der Bau ab.
ARG MATT_SKILLS_REF=d65391149dbb5fe76478e76fa8d5122b2aa5a70e
ARG MATT_SKILLS="code-review codebase-design diagnosing-bugs domain-modeling implement implement-spec pr tdd to-tickets triage"
RUN git clone -q https://github.com/mattpocock/skills /tmp/mps \
 && git -C /tmp/mps checkout -q "$MATT_SKILLS_REF" \
 && mkdir -p /home/pwuser/.claude/skills \
 && for s in $MATT_SKILLS; do d=$(ls -d /tmp/mps/skills/*/"$s"/ 2>/dev/null | head -n 1); test -n "$d" || { echo "Skill fehlt: $s" >&2; exit 1; }; cp -r "$d" /home/pwuser/.claude/skills/; done \
 && cp /tmp/mps/LICENSE /home/pwuser/.claude/skills/LICENSE-mattpocock-skills \
 && rm -rf /tmp/mps

WORKDIR /work
ENTRYPOINT ["/factory/entrypoint.sh"]
