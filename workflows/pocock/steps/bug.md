## Factory-Modus für /implement, Kurzpfad (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory. Die Prüfung hat das Issue oben als **Kurzpfad** eingestuft: ein Bug oder eine kleine Änderung, in einem Zug umsetzbar. Das Issue #$ISSUE ist die ganze Aufgabe.

- **Direkt auf `$FACTORY_BRANCH` arbeiten.** Der Branch ist ausgecheckt. Kein Sub-Issue, kein Worktree, kein weiterer Branch, kein Merge-Commit.
- **Bug:** erst nachstellen, dann einen Test schreiben, der genau wegen dieses Fehlers rot ist, dann beheben. Die Ursache steht in der Commit-Nachricht. Hartnäckig: Skill `diagnosing-bugs` (seine Rückfragen an den Nutzer entfallen). Lässt sich der Fehler nicht nachstellen, ist das eine Rückfrage.
- **Kleine Änderung:** mit `tdd`, ein Test je Verhalten.
- **Nähte für `tdd`:** Es bestätigt niemand. Nimm die höchste vorhandene Naht, die das Verhalten erreicht, und nenne sie im PR. Keine neue Naht ohne zweiten Adapter.
- Nur das Verlangte ändern. Wird es größer als gedacht (mehrere Module, Schema, neue Abhängigkeit), nicht weiterbauen: Stelle die Einstufung um (`jq '.path = "voll"' /work/triage.json > /work/triage.tmp && mv /work/triage.tmp /work/triage.json`) und melde `factory-report question "<warum der Kurzpfad nicht reicht>" --question "Soll das Issue über den vollen Pfad laufen (Zerlegung in Tickets)? Antworte mit ja, oder schränke die Aufgabe ein."`. Die Antwort startet dann den vollen Pfad. Vorher nichts pushen und keinen PR öffnen.
- Commit und `git push -u origin $FACTORY_BRANCH`. Dann einen **Entwurfs-PR** gegen `$FACTORY_DEFAULT_BRANCH` öffnen, mit `Closes #$ISSUE`, Text nach dem Skill `pr`. Gibt es schon einen offenen PR für den Branch, nutze ihn weiter.
- **Review:** Statt `code-review` aus dem Skill läuft das Review der Factory. Lies `/factory/workflows/pocock/steps/review.md` und führe es vollständig aus. Vergleichspunkt `origin/$FACTORY_DEFAULT_BRANCH`, Spec ist #$ISSUE.
- Den PR **nicht** als bereit markieren, nie mergen. Das Issue nicht von Hand schließen, seinen Text nie ändern.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden. Technisch festgefahren: `factory-report failed "…"`.
