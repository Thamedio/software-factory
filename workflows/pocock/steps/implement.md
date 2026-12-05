## Factory-Modus für /implement (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory, auf dem Branch `$FACTORY_BRANCH` mit offenem PR. Was zu tun ist, steht oben im Auftrag (Modus) und in den letzten Kommentaren: Befunde aus der Abnahme, ein Änderungswunsch des Menschen oder ein Hinweis nach einem Fehler.

- Setze genau das um, auf demselben Branch, mit `tdd` wo sinnvoll. Ein Befund aus der Abnahme bekommt zuerst einen roten Test, dann den Fix.
- **Nähte für `tdd`:** Es bestätigt niemand. Die „Testing Decisions“ der Spec gelten als vereinbart und bestätigt. Fehlen sie, nimm die höchste vorhandene Naht, die das Verhalten erreicht, und nenne sie im PR. Keine neue Naht ohne zweiten Adapter.
- Commit und `git push`. Keinen neuen PR öffnen, nie in den Standard-Branch mergen.
- **Review:** Statt `code-review` aus dem Skill läuft das Review der Factory. Lies `/factory/workflows/pocock/steps/review.md` und führe es vollständig aus, über den ganzen Diff des PRs. Vergleichspunkt `origin/$FACTORY_DEFAULT_BRANCH`, Spec ist #$ISSUE. Die Reviewer bekommen zusätzlich die Befunde bzw. den Änderungswunsch als Maßstab. Die `/work/review.md` des letzten Laufs ist gelöscht, schreibe sie neu.
- Den Text des Spec-Issues nie ändern.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden.
