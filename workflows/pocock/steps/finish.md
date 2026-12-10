## Abschluss des Bau-Laufs (Factory)

Die Umsetzung ist fertig. Jetzt die Belege, dann die Meldung.

1. `factory-report verifying "Pflicht-Checks und Pull Request"`
2. Prüfe `head -n 1 /work/review.md`. Fehlt die Datei oder beginnt sie nicht mit `REVIEW: <Zahl> Befunde, <Zahl> behoben`: das Review **jetzt nachholen** nach `/factory/workflows/pocock/steps/review.md` (Vergleichspunkt `origin/$FACTORY_DEFAULT_BRANCH`, Spec ist #$ISSUE). Nie ohne Review melden, der Runner lehnt `built` sonst ab.
3. Stelle sicher, dass alles committet und `$FACTORY_BRANCH` gepusht ist. Dann `factory-verify` im Repo-Ordner.
   - Rot: Debugge nicht selbst. Gib den Fehler an **einen** frischen Subagenten im Vordergrund: „Lies zuerst `/factory/workflows/pocock/steps/implementer.md` und halte dich daran. Auftrag: Check `<name>` ist rot, siehe `/work/verify.md`. Ursache im Code beheben. Arbeitsort: direkt. Spec: #$ISSUE.“ Nach seiner Rückmeldung `git pull --ff-only -q` und erneut `factory-verify` (höchstens drei Runden, je Runde ein frischer Subagent). Bleibt es rot: `factory-report failed "<was nicht grün wird und warum>"` und beenden.
   - Grün wird es durch den Fix im Code, nie durch einen abgeschwächten oder übersprungenen Test.
4. Bei sichtbaren Änderungen: App starten (`.factory/setup.json` → `dev`, freier Port, PID merken, danach stoppen) und Screenshots mit `factory-screenshot`. Ohne `dev` entfällt das.
5. PR-Text aktualisieren (Skill `pr`: Summary, Evidence, Merge Danger). Ergänze die Checks aus `/work/verify.md`, die Screenshots und eine Zeile „Spec: #$ISSUE“. Behalte `Closes #…` für Spec und Tickets. Dazu zwei Abschnitte:
   - **Review:** der Inhalt von `/work/review.md`, die erste Zeile unverändert.
   - **Hier hinschauen:** Nenne ausdrücklich mit Datei, wenn der PR eines davon berührt: Auth/Rechte, Geld, Deploy/CI/Hosting, Datenbank-Schema oder Migrationen, Produktionsdaten, Mailversand, neue Abhängigkeiten. Maßstab ist `git diff --stat origin/$FACTORY_DEFAULT_BRANCH...HEAD`, nicht dein Eindruck. Sonst genau: „nichts davon berührt“.
6. PR als bereit markieren: `gh pr ready <url>`.
7. `factory-report built "<1–2 Sätze, was umgesetzt wurde>" --pr <url>` und beenden.

Der Runner übernimmt `built` nur, wenn `factory-verify` auf genau dem gepushten Commit grün war, `/work/review.md` gültig ist und der PR nichts unter `.factory/` ändert. Nach jedem weiteren Commit also erneut `factory-verify`.
