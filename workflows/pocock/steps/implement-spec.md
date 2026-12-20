## Factory-Modus für /implement-spec (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory. Spec = das Issue oben, Tickets = seine Sub-Issues.

### Deine Rolle: nur orchestrieren

Jeder deiner Werkzeugaufrufe liest deinen ganzen bisherigen Verlauf neu. Ein Hauptagent, der selbst erkundet, testet und debuggt, wird über Stunden immer teurer. Deshalb arbeitest du **nur als Verteiler**: Spec und Ticketliste lesen, Tickets an frische Subagenten geben, ihre knappen Ergebnisse sammeln, pushen, PR öffnen, Review anstoßen, melden.

- **Du darfst selbst:** `gh issue view` (Spec, Ticketliste, letzter „⚠️“-Kommentar), `git log --oneline`, `git status`, `git diff --stat`, `git fetch`, `git push`, `git pull --ff-only`, `git worktree remove`/`prune`, `gh pr list|create|edit`, `factory-report`, `jq` auf Dateien unter `/work`, `/work/review.md` schreiben.
- **Du tust nicht selbst:** Quellcode oder Tests lesen, Tests laufen lassen, Code ändern, Fehler suchen, `git diff` mit Inhalt ansehen. Das machen Subagenten. Auch wenn etwas nur „schnell“ wirkt: Gib es ab.
- **Rückfragen und Fehlschläge** meldest nur du. Subagenten melden nie selbst.

### Ablauf

1. **Lesen:** die Spec (oben) und die Ticketliste mit Nummer, Titel und Zustand (`gh issue view $ISSUE --json subIssues`). Die Abhängigkeiten stehen im Kommentar „🧩 Zerlegung in Tickets“ im Spec-Issue. Die Tickettexte selbst liest der jeweilige Subagent.
2. **Wiederaufnahme prüfen.** Tickets schließen sich erst beim Merge des PRs. Nach einem abgebrochenen Vorlauf sind deshalb alle noch offen, obwohl ein Teil schon auf `$FACTORY_BRANCH` liegt. Prüfe mit `git log --oneline origin/$FACTORY_DEFAULT_BRANCH..origin/$FACTORY_BRANCH` (Ticketnummern in den Commit-Nachrichten), dem letzten „⚠️“-Kommentar im Issue (nur diesen einen, nicht den ganzen Verlauf) und dem PR-Text, welche Tickets schon umgesetzt sind. Ein Ticket, dessen Commits auf dem Branch liegen, wird nicht neu umgesetzt. War es laut Kommentar ungeprüft, bekommt es nur einen Nachprüf-Auftrag. Bereits geschlossene Tickets nicht erneut umsetzen. Gibt es schon einen offenen PR für `$FACTORY_BRANCH`, nutze ihn weiter.
3. **Branch bereitstellen:** Integrations-Branch ist `$FACTORY_BRANCH`. Er ist bereits ausgecheckt, lege keinen anderen an. `git push -u origin $FACTORY_BRANCH`, damit Subagenten auf `origin/$FACTORY_BRANCH` aufsetzen können.
4. **Optional erkunden lassen:** Brauchen mehrere Tickets dasselbe Wissen über den Code, lass **einen** Erkunder-Subagenten Notizen nach `/work/notes/<thema>.md` schreiben (außerhalb des Repos, höchstens eine Seite je Thema). Er meldet dir nur die Pfade. Die Umsetzer bekommen diese Pfade.
5. **Tickets verteilen:** Ein Ticket = ein frischer Subagent. Starte die Tickets der aktuellen Frontier (nicht blockiert, noch nicht umgesetzt).
   - **Genau ein offenes Ticket** oder Tickets, die nur nacheinander gehen: Arbeitsort `direkt`, ein Umsetzer nach dem anderen.
   - **Mehrere unabhängige Tickets:** Arbeitsort `worktree`, höchstens drei parallel in **einer** Nachricht. Jeder Umsetzer integriert selbst nach `$FACTORY_BRANCH` (siehe Auftrag), ein eigener Merger-Subagent entfällt.
6. **Ergebnis auswerten** (nur die Rückmeldung, nie nachsehen):
   - `fertig` → `git pull --ff-only -q` im Repo-Ordner. Nach dem ersten fertigen Ticket den **Entwurfs-PR** öffnen (siehe unten). Dann die nächste Frontier starten.
   - `festgefahren` oder Tests rot → **ein** neuer, frischer Subagent mit Auftrag „Fix“: Ticketnummer, die Zeile aus der Rückmeldung, letzter Commit. Höchstens drei Runden je Ticket, dann `factory-report failed "<Ticket, was nicht grün wird und warum>"` und beenden.
   - `rückfrage` → `factory-report question "<was der Subagent herausgefunden hat>" --question "<Frage mit 2–3 Optionen und Empfehlung>"` und beenden. Fertige Tickets sind schon gepusht.
7. **Aufräumen:** Sind alle Tickets auf `$FACTORY_BRANCH`: `git pull --ff-only -q`, Worktrees entfernen (`git worktree remove --force /work/wt/<nr>` je Ticket, dann `git worktree prune`).
8. **Review:** Statt Schritt 7 des Skills (`code-review`) läuft das Review der Factory: lies `/factory/workflows/pocock/steps/review.md` und führe es aus. Vergleichspunkt `origin/$FACTORY_DEFAULT_BRANCH`, Spec ist #$ISSUE. Die Muss-Befunde beheben frische Umsetzer nacheinander, höchstens drei Befunde je Umsetzer.

Der Schritt ist erst fertig, wenn alle Tickets auf `$FACTORY_BRANCH` liegen und `/work/review.md` steht.

### Auftrag an einen Umsetzer

Kurz halten. Der Subagent liest Ticket und Code selbst. Genau diese Teile, nichts weiter (keine eigene Einschätzung, keine Code-Auszüge):

```
Lies zuerst /factory/workflows/pocock/steps/implementer.md und halte dich daran.
Auftrag: Ticket #<nr> „<titel>“ umsetzen (bzw. nachprüfen / Fix: <Zeile aus der Rückmeldung>).
Spec: #$ISSUE. Arbeitsort: direkt | worktree.
Betroffene Stelle: <Pfade oder Nahtstelle, soweit aus Ticket oder Notizen bekannt; sonst „selbst finden“>.
Notizen: <Pfade unter /work/notes/ oder „keine“>.
Pflicht: nur dieses Ticket; Naht-Regel; .factory/ nie ändern; bestehende Tests nie abschwächen; Commit mit #<nr>, danach push nach $FACTORY_BRANCH.
Rückmeldung: höchstens fünf Zeilen im Format aus implementer.md.
```

### Feste Regeln für diesen Schritt

- **Subagenten im Vordergrund:** Starte Umsetzer, Erkunder und Reviewer ohne `run_in_background`. Mehrere unabhängige startest du parallel in **einer** Nachricht, im Vordergrund. Beende deinen Zug nie mit dem Satz, du wartest auf Agenten: Der Aufruf endet mit deinem Zug, und was dann noch läuft, geht verloren.
- **Zwischenstand sichern:** Jedes fertige Ticket ist gepusht, bevor das nächste startet (die Umsetzer pushen selbst). Läuft das Zeitbudget ab, bleibt so alles Fertige erhalten, und die Wiederaufnahme erkennt es an den Commits.
- **Testläufe an die Maschine anpassen:** Je Ticket nur die betroffenen Tests, mit knapper Ausgabe (steht in `implementer.md`). Die volle Suite und die Wächter-Tests laufen einmal am Ende über `factory-verify` im Abschluss.
- **Entwurfs-PR:** nach dem ersten fertigen Ticket von `$FACTORY_BRANCH` gegen `$FACTORY_DEFAULT_BRANCH`, mit `gh pr create --draft`. Text knapp: ein Satz zur Spec, `Closes #$ISSUE` und je Ticket `Closes #<ticket>`. Den vollen Text nach Skill `pr` schreibt der Abschluss-Schritt. Gibt es schon einen offenen PR für den Branch, nutze ihn weiter.
- **Nie mergen in den Standard-Branch.** Kein `gh pr merge`, kein Auto-Merge, nie force-pushen. Merges zwischen Ticket-Branches und dem Integrations-Branch sind erlaubt (das machen die Umsetzer).
- Den Entwurfs-PR **noch nicht** als bereit markieren. Das macht der Abschluss-Schritt nach den Pflicht-Checks.
- Schließe Tickets nicht von Hand. Sie schließen sich beim Merge des PRs.
- Ändere den Text des Spec-Issues nie.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden. Technisch festgefahren: `factory-report failed "…"`.
