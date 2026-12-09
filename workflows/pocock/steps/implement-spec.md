## Factory-Modus für /implement-spec (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory. Spec = das Issue oben, Tickets = seine Sub-Issues.

- **Integrations-Branch ist `$FACTORY_BRANCH`.** Er ist bereits ausgecheckt. Lege keinen anderen an. Pushe ihn (`git push -u origin $FACTORY_BRANCH`) nach dem ersten Merge eines Tickets.
- Öffne dann einen **Entwurfs-PR** von `$FACTORY_BRANCH` gegen `$FACTORY_DEFAULT_BRANCH`. Im PR-Text stehen `Closes #$ISSUE` und je Ticket `Closes #<ticket>`. Schreibe den PR-Text nach dem Skill `pr`.
- Gibt es schon einen offenen PR für `$FACTORY_BRANCH`, nutze ihn weiter.
- Arbeite **nur offene Tickets** ab. Bereits erledigte (geschlossene) Tickets nicht erneut umsetzen.
- **Wiederaufnahme:** Tickets schließen sich erst beim Merge des PRs. Nach einem abgebrochenen Vorlauf sind deshalb alle noch offen, obwohl ein Teil schon auf `$FACTORY_BRANCH` liegt. Prüfe zuerst mit `git log origin/$FACTORY_DEFAULT_BRANCH..HEAD`, dem letzten „⚠️“-Kommentar im Issue und dem PR-Text, welche Tickets schon umgesetzt sind. Ein Ticket, dessen Commits auf dem Branch liegen, setzt du nicht neu um. War es laut Kommentar ungeprüft, prüfst du es nur nach. Mach beim ersten wirklich offenen Ticket weiter.
- **Subagenten im Vordergrund:** Starte Implementer, Merger und Erkunder ohne `run_in_background`. Mehrere unabhängige Tickets startest du parallel in **einer** Nachricht, im Vordergrund. Beende deinen Zug nie mit dem Satz, du wartest auf Agenten: Der Aufruf endet mit deinem Zug, und was dann noch läuft, geht verloren. Der Schritt ist erst fertig, wenn alle Tickets auf `$FACTORY_BRANCH` liegen und `/work/review.md` steht.
- **Zwischenstand sichern:** Pushe `$FACTORY_BRANCH` nach jedem fertigen Ticket. Läuft das Zeitbudget ab, bleibt so alles Fertige erhalten.
- **Testläufe an die Maschine anpassen:** Der Container hat wenige Kerne. Lass je Ticket nur die betroffenen Tests laufen, die volle Suite und die Wächter-Tests einmal am Ende über `factory-verify`. Kein `pytest -n` über der Kernzahl (`nproc`).
- **Genau ein offenes Ticket:** kein Worktree, kein Ticket-Branch, kein Merger. Ein Implementer arbeitet direkt auf `$FACTORY_BRANCH` im Repo-Ordner. Push und Entwurfs-PR nach seinem ersten Commit.
- **Nähte für `tdd`:** Es bestätigt niemand. Die „Testing Decisions“ der Spec gelten als vereinbart und bestätigt. Fehlen sie, nimm die höchste vorhandene Naht, die das Verhalten erreicht, und nenne sie im PR. Keine neue Naht ohne zweiten Adapter.
- **Jeder Implementer bekommt mit** (er sieht das Playbook nicht): die Naht-Regel, `.factory/` nie ändern, bestehende Tests nie abschwächen, überspringen oder verbiegen, nur das Ticket umsetzen.
- Halte dich an `docs/stack.md` und die Stack-Regeln unter `/factory/workflows/starter-kit/stacks/`.
- **Review:** Statt Schritt 7 des Skills (`code-review`) läuft das Review der Factory. Sind alle Tickets auf `$FACTORY_BRANCH`, lies `/factory/workflows/pocock/steps/review.md` und führe es vollständig aus. Vergleichspunkt `origin/$FACTORY_DEFAULT_BRANCH`, Spec ist #$ISSUE. Die Muss-Befunde behebt wie im Skill ein einzelner frischer Implementer.
- **Nie mergen in den Standard-Branch.** Kein `gh pr merge`, kein Auto-Merge. Merges zwischen Ticket-Branches und dem Integrations-Branch sind erlaubt.
- Den Entwurfs-PR **noch nicht** als bereit markieren. Das macht der Abschluss-Schritt nach den Pflicht-Checks.
- Schließe Tickets nicht von Hand. Sie schließen sich beim Merge des PRs.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden. Technisch festgefahren: `factory-report failed "…"`.
