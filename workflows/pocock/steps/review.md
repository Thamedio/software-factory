## Review nach dem Bau (Factory)

Pflicht nach der Umsetzung, vor dem Ende des Schritts. Es läuft **statt** `code-review` aus dem Skill, nicht zusätzlich. Ohne gültige `/work/review.md` nimmt der Runner `built` nicht an.

**Vergleichspunkt** ist immer `origin/<Standard-Branch>` (steht im aufrufenden Schritt, in der Shell `origin/$FACTORY_DEFAULT_BRANCH`). Nie der lokale Standard-Branch, der kann veraltet sein.

**Kleine Einheiten statt großer Reviewer.** Jeder Werkzeugaufruf eines Subagenten liest dessen ganzen Verlauf neu. Ein Reviewer, der den ganzen Diff mit allen Blickrichtungen liest, braucht Dutzende Aufrufe bei wachsendem Kontext. Deshalb bekommt jeder Reviewer **einen Ausschnitt des Diffs** und **eine enge Blickrichtung** und liest nur die Dateien seines Ausschnitts. Du selbst liest keinen Code und keinen Diff-Inhalt, nur die Statistik.

### 1. Vorbereiten

- Alles committet und gepusht? `git status --short` muss leer sein. `git diff --stat origin/<Standard-Branch>...HEAD` muss auflösen und darf nicht leer sein. Commit-Liste: `git log origin/<Standard-Branch>..HEAD --oneline`.
- Risiko lesen: `jq -r '.risk // "mittel"' /work/triage.json 2>/dev/null || echo mittel`

### 2. Ausschnitte schneiden

Aus `git diff --numstat origin/<Standard-Branch>...HEAD`:

- Insgesamt bis etwa 400 geänderte Zeilen: **ein** Ausschnitt, der ganze Diff.
- Darüber: Dateien in Ausschnitte von je etwa 400 geänderten Zeilen teilen. Was zusammengehört, bleibt zusammen: Dateien desselben Tickets (Ticketnummer in den Commit-Nachrichten), desselben Moduls, Test neben dem Code, den er prüft.
- Erzeugtes (Lockfiles, Snapshots, Build-Ausgaben) gehört in keinen Ausschnitt. Nenne es nur in der Zusammenfassung.

### 3. Reviewer starten

Reviewer sind Subagenten mit **frischem Kontext**, die **nur lesen** (Dateien, `git diff`, `git log`, `gh issue view`). Sie ändern nichts und committen nichts. Blickrichtungen:

- **Korrektheit und Spec-Treue:** Tut der Diff, was Spec und Tickets verlangen? Fehlt etwas oder ist es nur halb da? Randfälle? Nichts Unverlangtes: kleinste Änderung, keine Fallbacks, keine versteckten Defaults.
- **Standards:** Konventionen des Repos (`CLAUDE.md`/`AGENTS.md`, `CODING_STANDARDS.md`, `docs/stack.md`, Nachbarcode), dazu die Smell-Liste aus `~/.claude/skills/code-review/SKILL.md` (Abschnitt 3). Wiederverwendung statt Duplikat. Was Werkzeuge schon erzwingen, überspringen.
- **Architektur:** Skill `codebase-design` laden (oder `~/.claude/skills/codebase-design/SKILL.md` lesen) und seine Begriffe nutzen. Für jedes neue oder verbreiterte Modul im Diff: Löschtest (verschwindet die Komplexität oder wandert sie nur zu den Aufrufern?), ist die Schnittstelle kleiner als die Implementierung, gibt es eine Naht mit nur einem Adapter, wird am Interface vorbei getestet, bleibt Zusammengehöriges lokal? **Kern oder Erweiterung:** Trennt das Repo einen Kern von Erweiterungen (Ordner wie `extensions/` oder `plugins/`, Regeln dazu in `CLAUDE.md`/`AGENTS.md`, `docs/stack.md` oder einer ADR), dann für jede neue oder verschobene Datei und jede neue Abhängigkeit im Diff fragen: Gilt das für jeden Betreiber des Programms, oder nur für einen Kunden, einen Standort, ein angebundenes Fremdsystem? Muss-Befund sind Kunden- oder Firmenspezifisches im Kern (feste Namen, Kataloginhalte, Sonderregeln eines Betriebs), ein Import aus einer Erweiterung in den Kern und allgemein Nutzbares, das ohne Not in einer Erweiterung landet. Die Regel des Repos mit Fundstelle nennen. Kennt das Repo keine solche Trennung, entfällt der Punkt.
- **Tests:** Neues Verhalten ist getestet. Tests prüfen Verhalten über die Schnittstelle, nicht Implementierungsdetails, und rechnen den Erwartungswert nicht so nach wie der Code. Kein bestehender Test abgeschwächt, übersprungen, gelöscht oder für den Sonderfall verbogen (jede Änderung an bestehenden Testdateien einzeln ansehen).
- **Sicherheit:** nur bei Risiko `hoch` oder wenn der Diff Auth, Rechte, Eingaben in Abfragen/Shell/HTML oder Geheimnisse berührt. Fehlende Rechteprüfung, ungeprüfte Eingaben, Injektion, Geheimnisse in Code, Logs oder Fehlermeldungen.
- **Vollständigkeit** (nur wenn es mehr als einen Ausschnitt gibt): Jede User Story und jedes Akzeptanzkriterium der Spec und der Tickets hat eine Entsprechung im Diff. Dieser Reviewer liest Spec, Tickets, Commit-Liste und `git diff --stat`, Code nur gezielt, um eine Lücke zu bestätigen.

Gruppen der Blickrichtungen nach Risiko:

- `niedrig` → **eine** Gruppe mit allen Blickrichtungen.
- `mittel` → **zwei** Gruppen: Korrektheit + Standards, Architektur + Tests. Berührt der Diff Sicherheit, eine dritte dafür.
- `hoch` → **jede Blickrichtung eine eigene Gruppe**, also fünf.

**Reviewer = Gruppe × Ausschnitt**, dazu bei mehreren Ausschnitten der eine Vollständigkeits-Reviewer. Höchstens zehn Reviewer; sonst die Ausschnitte größer schneiden. Kleiner Diff mit Risiko `niedrig` bleibt ein einziger Reviewer.

Alle Reviewer startest du **parallel in einer Nachricht**, im Vordergrund (ohne `run_in_background`).

Jeder Reviewer bekommt nur Zeiger, keine Einschätzung von dir: den Diff-Befehl **eingeschränkt auf seine Dateien** (`git diff origin/<Standard-Branch>...HEAD -- <dateien>`), die Commit-Liste, Nummer des Spec-Issues und der Tickets seines Ausschnitts (bzw. die Befunde oder den Änderungswunsch, um die es geht), seine Blickrichtung(en) im Wortlaut von oben und diesen Auftrag:

> Lies nur die Dateien deines Ausschnitts, Nachbarcode nur gezielt (`grep -n`, Zeilenbereich), keine Datei zweimal. Führe keine Tests aus. Ziel: höchstens etwa 15 Werkzeugaufrufe. Höchstens 300 Wörter. Jeder Befund mit `Datei:Zeile` und einem Satz, was falsch ist. Zwei Listen je Blickrichtung: **Muss behoben werden** (Fehler, Spec-Lücke, abgeschwächter Test, klarer Konventionsbruch mit Fundstelle der Regel, flaches Modul ohne Not, Code auf der falschen Seite der Grenze zwischen Kern und Erweiterung) und **Hinweis** (alles andere). Nichts gefunden: „keine Befunde“. Kein Lob, keine Zusammenfassung des Diffs.

### 4. Befunde beheben

Das machst nicht du, sondern frische Umsetzer-Subagenten, **nacheinander** im Vordergrund. Teile die Befunde in Pakete: **höchstens drei Muss-Befunde je Umsetzer**, Befunde zu denselben Dateien ins selbe Paket, die Hinweise in das Paket, dessen Dateien sie betreffen. Ein Umsetzer für alles wächst auf über 250k Kontext und kostet ein Vielfaches (MoCAQ#752: 13 Befunde, 171 Aufrufe, rund 23 $, und das Zeitlimit). Auftrag je Paket:

```
Lies zuerst /factory/workflows/pocock/steps/implementer.md und halte dich daran.
Auftrag: Review-Befunde beheben, Paket <k> von <n>. Arbeitsort: direkt. Spec: #<spec>.
<die Befunde dieses Pakets im Wortlaut, mit ihren Nummern aus der Gesamtliste>
Jeden Muss-Befund am Code nachprüfen. Stimmt er: beheben, bei Verhalten mit Test. Stimmt er nicht: nicht beheben, ein Satz Begründung.
Hinweise beheben, wenn es in wenigen Zeilen geht, sonst liegen lassen.
Nur die Testdateien laufen lassen, die deine Änderungen betreffen, nicht die volle Suite. Danach committen und pushen.
Rückmeldung: die üblichen fünf Zeilen, dazu je Befund eine Zeile „<nr>: behoben | nicht behoben: <Begründung> | Hinweis offen“.
```

Vor dem nächsten Paket im Repo-Ordner `git pull --ff-only -q`.

- Die festen Regeln gelten auch hier: `.factory/` nie ändern, keinen Test abschwächen.
- Eine Runde genügt. Nur wenn ein Fix selbst größer wurde als der Befund (meldet der Umsetzer unter „Offen“), den betroffenen Reviewer noch einmal auf diesen Fix ansetzen, eingeschränkt auf dessen Dateien.
- Keine Muss-Befunde und keine kleinen Hinweise: Schritt entfällt.
- Danach im Repo-Ordner `git pull --ff-only -q`.

### 5. `/work/review.md` schreiben

Aus den Reviewer-Listen und der Rückmeldung des Umsetzers. Die **erste Zeile** muss exakt so aussehen, sonst lehnt der Runner ab: `REVIEW: <Zahl> Befunde, <Zahl> behoben`. Gezählt werden die Muss-Befunde, doppelte nur einmal. Auch ohne Befunde: `REVIEW: 0 Befunde, 0 behoben`.

```markdown
REVIEW: 3 Befunde, 2 behoben

Risiko mittel, 2 Ausschnitte, 5 Reviewer (2 Gruppen × 2 Ausschnitte + Vollständigkeit).

## Korrektheit und Spec-Treue
- behoben: `src/…:42` <was falsch war>
- nicht behoben: `src/…:17` <Befund>. Begründung: <warum bewusst nicht>

## Standards
keine Befunde

## Architektur
- behoben: …

## Tests
- Hinweis, offen: …

## Vollständigkeit
keine Befunde
```

Die Datei liegt außerhalb des Repos und wird nicht committet. Der Abschluss übernimmt sie in den PR-Text.
