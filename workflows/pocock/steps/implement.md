## Factory-Modus für /implement (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory, auf dem Branch `$FACTORY_BRANCH` mit offenem PR. Was zu tun ist, steht oben im Auftrag (Modus) und in den letzten Kommentaren: Befunde aus der Abnahme, ein Änderungswunsch des Menschen, ein Hinweis nach einem Fehler oder ein Konflikt mit dem Standard-Branch.

**Deine Rolle: nur orchestrieren.** Jeder deiner Werkzeugaufrufe liest deinen ganzen bisherigen Verlauf neu, und dein Verlauf beginnt hier schon groß. Deshalb erkundest, testest und debuggst du nicht selbst. Du zerlegst die Aufgabe in Arbeitspakete, gibst jedes an einen frischen Subagenten, sammelst die knappen Rückmeldungen, stößt das Review an und meldest. Kein Quellcode lesen, keine Tests laufen lassen, keinen `git diff` mit Inhalt ansehen. Erlaubt sind dir `git log --oneline`, `git status`, `git diff --stat`, `git pull --ff-only`, `git push`, `gh pr view|edit`, `gh issue view`, `jq`, `factory-report`.

1. **Arbeitspakete schneiden:** ein Paket je Befund, zusammengehörige Befunde (gleiche Ursache, gleiche Stelle) in ein Paket. Ein Änderungswunsch ist meist ein Paket. Ein Konflikt mit dem Standard-Branch ist ein eigenes Paket, das zuerst läuft.
2. **Je Paket ein frischer Umsetzer**, nacheinander (alle arbeiten auf demselben Branch), im Vordergrund ohne `run_in_background`. Auftrag, genau diese Teile:
   ```
   Lies zuerst /factory/workflows/pocock/steps/implementer.md und halte dich daran.
   Auftrag: <Befund bzw. Änderungswunsch im Wortlaut, mit den Schritten zum Nachstellen>.
   Spec: #$ISSUE. Arbeitsort: direkt.
   Betroffene Stelle: <Pfade, soweit aus dem Befund bekannt; sonst „selbst finden“>.
   Befund aus der Abnahme: erst ein Test, der genau deswegen rot ist, dann der Fix. Sonst tdd, wo sinnvoll.
   Pflicht: nur dieses Paket; Naht-Regel; .factory/ nie ändern; bestehende Tests nie abschwächen; Commit mit #$ISSUE, danach push nach $FACTORY_BRANCH.
   Rückmeldung: höchstens fünf Zeilen im Format aus implementer.md.
   ```
   Für einen Konflikt mit dem Standard-Branch lautet der Auftrag: `origin/$FACTORY_DEFAULT_BRANCH` in den Branch mergen (kein Rebase, kein Force-Push), Konflikte inhaltlich lösen, sonst nichts am Fachcode ändern; dazu den Hinweis aus dem Auftrag oben im Wortlaut.
3. **Rückmeldung auswerten** (nur die Rückmeldung, nie nachsehen): `fertig` → `git pull --ff-only -q`, nächstes Paket. `festgefahren` oder rot → ein neuer Umsetzer mit „Fix: <Zeile>“, höchstens drei Runden je Paket, dann `factory-report failed "<Grund>"`. `rückfrage` → `factory-report question "…" --question "<Frage mit 2–3 Optionen und Empfehlung>"` und beenden.
4. **Nähte für `tdd`:** Es bestätigt niemand. Die „Testing Decisions“ der Spec gelten als vereinbart und bestätigt. Fehlen sie, nimm die höchste vorhandene Naht, die das Verhalten erreicht, und nenne sie im PR (die Umsetzer melden sie dir). Keine neue Naht ohne zweiten Adapter.
5. Alles liegt committet und gepusht auf demselben Branch. Keinen neuen PR öffnen, nie in den Standard-Branch mergen, nie force-pushen.
6. **Review:** Statt `code-review` aus dem Skill läuft das Review der Factory. Lies `/factory/workflows/pocock/steps/review.md` und führe es vollständig aus, über den ganzen Diff des PRs. Vergleichspunkt `origin/$FACTORY_DEFAULT_BRANCH`, Spec ist #$ISSUE. Die Reviewer bekommen zusätzlich die Befunde bzw. den Änderungswunsch als Maßstab. Die `/work/review.md` des letzten Laufs ist gelöscht, schreibe sie neu.

- Den Text des Spec-Issues nie ändern.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden.
