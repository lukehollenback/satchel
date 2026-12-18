---
description: How a spec in docs/specs/ is structured — numbered sections, acceptance-criterion ids, code and tests that cite them, resolved decisions. Read before writing or changing a spec.
---

# Spec Standards

Format for the specs that `RULES.md` §1 makes the single source of truth. One spec per
product (`docs/specs/<project>.md`); a large product grows sections, not files.

---

## Structure

1. **Goals & Non-Goals** → what the product is for and what it deliberately does not do.
   Each non-goal carries its reason, so the next reader knows whether it still holds.
2. **Numbered sections per area** (`## 4. Behavior`, `### 4.2 Main app`), each describing
   behavior in present-tense prose: what the user sees, what the system does, what
   persists. A section that touches an earlier one cites it (`§4.9`).
3. **Acceptance criteria per area**, listed under the section they verify, each with a
   stable id prefixed by the area (`AC-D14` dataset, `AC-B20` behavior, `AC-M8`
   monetization). Ids are never renumbered or reused; a retired criterion is deleted and
   its number left vacant.
4. **Resolved Decisions** → an appendix of choices that were debated and settled, with the
   reason, so they are not relitigated.

## Writing Criteria

- One observable behavior per criterion, phrased so a test can fail it: "A linked word
  replaces the open sheet rather than presenting another" → not "linked words work well."
- State the trigger, the result, and what persists. Edge cases (empty, offline, first
  launch, upgrade from a previous version) get their own criteria.
- A criterion that rests on a product decision names it (`see §7`).

## Citing the Spec

- Code comments explain *why* by citing the section and criterion they implement:
  `// A promo never covers the welcome (spec §4.11, AC-M5).` A reader can go from any
  non-obvious branch to the sentence that demanded it.
- Each criterion has at least one test (`RULES.md` §1); the test's name or a comment
  carries the id so coverage is greppable.

## Keeping It Current

- Every change assesses the spec first (`RULES.md` §1): new behavior adds or amends
  criteria before the code changes; a bug fix records whether the spec was wrong, silent,
  or simply unimplemented.
- Release notes, store copy, and onboarding copy derive from the spec, never the other way
  round.
