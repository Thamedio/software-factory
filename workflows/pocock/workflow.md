# Workflow: Matt Pocock

Baut auf den Skills aus [mattpocock/skills](https://github.com/mattpocock/skills) von Matt Pocock auf (MIT-Lizenz). Die Skills sind im Job-Image installiert (fester Commit, siehe `image/Dockerfile`).

## Aufgabenteilung

- **Du (lokal mit Claude Code):** einmal pro Repo `/setup-matt-pocock-skills` (GitHub als Tracker, das Label für `ready-for-agent` heißt `factory`). Pro Feature: `/grill-with-docs` → `/to-spec`. Die Spec landet als GitHub Issue und bekommt automatisch das Label `factory`. Damit übernimmt die Factory.
- **Factory (auf dem Server, ohne dich):** Prüfung der Spec mit Einstufung (Risiko, Pfad), `/to-tickets` (Tickets als Sub-Issues), `/implement-spec`, aufgefächertes Review durch Subagenten, Pull Request, unabhängige Abnahme. Bugs und kleine Änderungen gehen den Kurzpfad ohne Zerlegung.
- **Du:** Pull Request prüfen, mergen, danach `/retro` bzw. der Verbesserungs-Lauf der Factory.

## Ablage

- **Spec:** das GitHub Issue selbst (Vorlage aus `/to-spec`: Problem Statement, Solution, User Stories, Implementation Decisions, Testing Decisions, Out of Scope). Die Factory ändert den Issue-Text nie.
- **Tickets:** Sub-Issues des Spec-Issues mit nativen Abhängigkeiten („blocked by“). Kein Label `factory` an Tickets.
- **Domänen-Doku:** `GLOSSARY.md` und `docs/adr/` im Repo (entstehen beim Grillen).
- **Konfiguration für die Skills:** `docs/agents/*.md` im Repo (von `/setup-matt-pocock-skills`).
- **Stack und Prüfbefehle:** weiterhin `docs/stack.md` und `.factory/setup.json`. `.factory/` ist geschützt: Ein PR, der dort etwas ändert, wird nicht angenommen.
- **Im Container, außerhalb des Repos:** `/work/triage.json` (Einstufung aus der Prüfung), `/work/review.md` (Ergebnis des Reviews).

## Zuordnung zu den Factory-Phasen

- **Prüfung** (eigener Lauf, entwickelt nichts): Ist das Issue eine vollständige Spec bzw. ein klarer Bug? Testbar, widerspruchsfrei, im Stack? Bei Freigabe Testszenarien nach `/scenarios/scenarios.md` (außerhalb des Repos) und die **Einstufung** per `factory-report approved … --risk niedrig|mittel|hoch --path kurz|voll`. Sie landet in `/work/triage.json`; fehlt die Datei, gilt `mittel`/`voll`.
- **Bau** (die Factory ruft die Skills nacheinander auf, jeder Schritt mit frischem Kontext):
  1. Schritt **Architektur** → `/to-tickets` (ohne Rückfrage an den Menschen; Zerlegung als Info-Kommentar ins Spec-Issue)
  2. Schritt **Umsetzung** → `/implement-spec` auf dem Branch `factory/<nummer>` (oder das für das Repo eingestellte Präfix), Entwurfs-PR. Der Hauptagent orchestriert nur: Ein Ticket = ein frischer Umsetzer-Subagent (`steps/implementer.md`, `/tdd`), der selbst committet und pusht und höchstens fünf Zeilen zurückmeldet. Unabhängige Tickets parallel in eigenen Worktrees (höchstens drei), die Umsetzer integrieren selbst, kein Merger. Bei genau einem Ticket ohne Worktree.
  3. **Review** am Ende der Umsetzung (`steps/review.md`, ersetzt `/code-review`): Subagenten mit frischem Kontext lesen je einen Ausschnitt des Diffs gegen `origin/<Standard-Branch>` (etwa 400 Zeilen) mit engen Blickrichtungen: Korrektheit/Spec-Treue, Standards, Architektur (`codebase-design`), Tests, bei Bedarf Sicherheit, bei mehreren Ausschnitten Vollständigkeit. Risiko niedrig → eine Gruppe, mittel → zwei, hoch → eine je Blickrichtung; Reviewer = Gruppe × Ausschnitt, höchstens zehn. Muss-Befunde behebt ein frischer Umsetzer, das Ergebnis steht in `/work/review.md` (erste Zeile `REVIEW: <Zahl> Befunde, <Zahl> behoben`). Ohne diese Datei kein `built`.
  4. Schritt **Tests** → Abschluss: `factory-verify` auf dem gepushten Stand, PR-Text nach `/pr` mit den Abschnitten „Review“ und „Hier hinschauen“, Meldung `built`
- **Kurzpfad** (`path: kurz`, Bugs und kleine Änderungen): statt Schritt 1 und 2 `/implement` mit `steps/bug.md`, direkt auf `factory/<nummer>` (oder das für das Repo eingestellte Präfix), bei Bugs erst ein roter Test. Auch hier setzt ein frischer Umsetzer-Subagent um, der Hauptagent orchestriert. Review und Abschluss wie oben.
- **Abnahme** (eigener Lauf, neuer Agent): Spec-Issue, Akzeptanzkriterien der Tickets und Testszenarien prüfen, im Browser oder bei Repos ohne Oberfläche per Aufruf. Der Prüfer startet die App einmal und verteilt die Szenarien in Gruppen zu zwei bis drei an frische Tester-Subagenten. Der volle Bericht steht im PR, im Issue nur die Zusammenfassung. Bestanden → **Review**, sonst zurück in den Bau (max. 2 Runden, danach Review mit „Abnahme nicht bestanden“).
- **Rückgabe, Änderungswunsch:** `/implement` mit den Befunden auf demselben Branch: je Befund bzw. Arbeitspaket ein frischer Umsetzer, nacheinander; wieder mit Review, dann Abschluss.
- **Erneuter Versuch nach einem Fehler:** derselbe Weg wie beim ersten Lauf; war die Umsetzung schon fertig (offener PR auf dem ausgecheckten Stand, sauberer Arbeitsbaum), direkt der Abschluss.
- **Antwort auf eine Rückfrage:** mit offenem PR `/implement`, ohne PR weiter wie ein neuer Lauf.

Stack-Regeln: `/factory/workflows/starter-kit/stacks/<name>.md` (laut `docs/stack.md`).
