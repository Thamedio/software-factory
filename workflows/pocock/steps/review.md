## Review nach dem Bau (Factory)

Pflicht nach der Umsetzung, vor dem Ende des Schritts. Es läuft **statt** `code-review` aus dem Skill, nicht zusätzlich. Ohne gültige `/work/review.md` nimmt der Runner `built` nicht an.

**Vergleichspunkt** ist immer `origin/<Standard-Branch>` (steht im aufrufenden Schritt, in der Shell `origin/$FACTORY_DEFAULT_BRANCH`). Nie der lokale Standard-Branch, der kann veraltet sein.

### 1. Vorbereiten

- Alles committen. `git diff origin/<Standard-Branch>...HEAD` muss auflösen und darf nicht leer sein. Commit-Liste: `git log origin/<Standard-Branch>..HEAD --oneline`.
- Risiko lesen: `jq -r '.risk // "mittel"' /work/triage.json 2>/dev/null || echo mittel`

### 2. Reviewer starten

Reviewer sind Subagenten mit **frischem Kontext**, die **nur lesen** (Dateien, `git diff`, `git log`, `gh issue view`). Sie ändern nichts und committen nichts. Blickrichtungen:

- **Korrektheit und Spec-Treue:** Tut der Diff, was Spec und Tickets verlangen? Fehlt etwas oder ist es nur halb da? Randfälle? Nichts Unverlangtes: kleinste Änderung, keine Fallbacks, keine versteckten Defaults.
- **Standards:** Konventionen des Repos (`CLAUDE.md`/`AGENTS.md`, `CODING_STANDARDS.md`, `docs/stack.md`, Nachbarcode), dazu die Smell-Liste aus `~/.claude/skills/code-review/SKILL.md` (Abschnitt 3). Wiederverwendung statt Duplikat. Was Werkzeuge schon erzwingen, überspringen.
- **Architektur:** Skill `codebase-design` laden (oder `~/.claude/skills/codebase-design/SKILL.md` lesen) und seine Begriffe nutzen. Für jedes neue oder verbreiterte Modul im Diff: Löschtest (verschwindet die Komplexität oder wandert sie nur zu den Aufrufern?), ist die Schnittstelle kleiner als die Implementierung, gibt es eine Naht mit nur einem Adapter, wird am Interface vorbei getestet, bleibt Zusammengehöriges lokal? **Kern oder Erweiterung:** Trennt das Repo einen Kern von Erweiterungen (Ordner wie `extensions/` oder `plugins/`, Regeln dazu in `CLAUDE.md`/`AGENTS.md`, `docs/stack.md` oder einer ADR), dann für jede neue oder verschobene Datei und jede neue Abhängigkeit im Diff fragen: Gilt das für jeden Betreiber des Programms, oder nur für einen Kunden, einen Standort, ein angebundenes Fremdsystem? Muss-Befund sind Kunden- oder Firmenspezifisches im Kern (feste Namen, Kataloginhalte, Sonderregeln eines Betriebs), ein Import aus einer Erweiterung in den Kern und allgemein Nutzbares, das ohne Not in einer Erweiterung landet. Die Regel des Repos mit Fundstelle nennen. Kennt das Repo keine solche Trennung, entfällt der Punkt.
- **Tests:** Neues Verhalten ist getestet. Tests prüfen Verhalten über die Schnittstelle, nicht Implementierungsdetails, und rechnen den Erwartungswert nicht so nach wie der Code. Kein bestehender Test abgeschwächt, übersprungen, gelöscht oder für den Sonderfall verbogen (jede Änderung an bestehenden Testdateien einzeln ansehen).
- **Sicherheit:** nur bei Risiko `hoch` oder wenn der Diff Auth, Rechte, Eingaben in Abfragen/Shell/HTML oder Geheimnisse berührt. Fehlende Rechteprüfung, ungeprüfte Eingaben, Injektion, Geheimnisse in Code, Logs oder Fehlermeldungen.

Auffächerung nach Risiko:

- `niedrig` → **ein** Reviewer mit allen Blickrichtungen.
- `mittel` → **zwei**: Korrektheit + Standards, Architektur + Tests. Berührt der Diff Sicherheit, ein dritter dafür.
- `hoch` → **jede Blickrichtung ein eigener Reviewer**, also fünf.

Mehrere Reviewer startest du **parallel in einer Nachricht**, im Vordergrund.

Jeder Reviewer bekommt nur Zeiger, keine Einschätzung von dir: Diff-Befehl und Commit-Liste, Nummer des Spec-Issues und der Tickets (bzw. die Befunde oder den Änderungswunsch, um die es geht), seine Blickrichtung(en) im Wortlaut von oben und diesen Auftrag:

> Höchstens 400 Wörter. Jeder Befund mit `Datei:Zeile` und einem Satz, was falsch ist. Zwei Listen je Blickrichtung: **Muss behoben werden** (Fehler, Spec-Lücke, abgeschwächter Test, klarer Konventionsbruch mit Fundstelle der Regel, flaches Modul ohne Not, Code auf der falschen Seite der Grenze zwischen Kern und Erweiterung) und **Hinweis** (alles andere). Nichts gefunden: „keine Befunde“. Kein Lob, keine Zusammenfassung des Diffs.

### 3. Befunde beheben

- Jeden Muss-Befund am Code nachprüfen. Stimmt er: beheben, bei Verhalten mit Test. Stimmt er nicht: nicht beheben und begründen.
- Hinweise beheben, wenn es in wenigen Zeilen geht. Sonst nur aufführen.
- Die festen Regeln gelten auch hier: `.factory/` nie ändern, keinen Test abschwächen.
- Danach die volle Testsuite, committen, pushen. Eine Runde genügt. Nur wenn ein Fix selbst größer wurde als der Befund, den betroffenen Reviewer noch einmal auf diesen Fix ansetzen.

### 4. `/work/review.md` schreiben

Die **erste Zeile** muss exakt so aussehen, sonst lehnt der Runner ab: `REVIEW: <Zahl> Befunde, <Zahl> behoben`. Gezählt werden die Muss-Befunde, doppelte nur einmal. Auch ohne Befunde: `REVIEW: 0 Befunde, 0 behoben`.

```markdown
REVIEW: 3 Befunde, 2 behoben

Risiko mittel, 2 Reviewer.

## Korrektheit und Spec-Treue
- behoben: `src/…:42` <was falsch war>
- nicht behoben: `src/…:17` <Befund>. Begründung: <warum bewusst nicht>

## Standards
keine Befunde

## Architektur
- behoben: …

## Tests
- Hinweis, offen: …
```

Die Datei liegt außerhalb des Repos und wird nicht committet. Der Abschluss übernimmt sie in den PR-Text.
