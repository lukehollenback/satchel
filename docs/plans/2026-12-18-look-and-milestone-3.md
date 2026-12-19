# New Look and Milestone 3 Implementation Plan

> **For agentic workers:** Each task is done by one agent in its own worktree and branch, reviewed once, and then joined into the branch `next`.

**Goal:** Satchel looks and speaks as §11.4 says, shows one form of notice everywhere, and gets policies, entitlements, reviews, export and trusted restore.

**Spec:** [docs/specs/satchel.md](../specs/satchel.md) → §11, §11.1 and §11.4 for the look. §6.4, §6.5, §7, §8, §10 and "Policies on the pages" in §11 for milestone 3. The text and criteria are written. A task amends them only where it finds them wrong or silent.

## Global Constraints

- The "Global Constraints" of [plan 2b](2026-12-18-milestone-2b-web.md) hold, except for its words about sentence case and "Not confirmed", which §11.4 replaces.
- One new dependency → `@fontsource-variable/recursive` 5.3.1 (OFL-1.1, no scripts, no dependencies) as devDependency. No others.
- Texts → Title Case or a full sentence (§11.4). No explanation beside a label. Shared words live in `web/src/words.ts`, those of notices in `web/src/notice-words.ts`.
- Glyphs → only from `web/src/glyphs.ts`, only at 12, 24 or 48 px, one meaning each.
- Shapes, surfaces and type come from the variables in `web/src/styles/tokens.css`. No page sets a color, a radius or a font of its own.
- Every page is built for 320 px to 1920 px, for both themes, and for keyboard and touch.

## Order

| Runs | Tasks |
| --- | --- |
| First, side by side | 1 Foundation of the look · 2 Notices in the server · 3 Policies, entitlements and reviews in the server · 4 Export and restore in the server · 11 Editing in the server |
| After 1, 2 and 11 | 5 Library and pack · 6 Asset · 7 Inbox and uploads · 8 Licenses |
| After 3 to 8 | 9 Policies, purchase and filters on the pages · 10 Review, restore and export on the pages |
| Last | Speed with 400,000 assets, pictures of the README, review of the whole |

The look goes to `main` after task 8, milestone 3 after task 10.

## Interfaces

### Task 1 → everyone on the pages

| File | Gives |
| --- | --- |
| `web/src/glyphs.ts` | `GLYPHS: Readonly<Record<GlyphName, { art: readonly string[]; meaning: string; group: GlyphGroup }>>` |
| `web/src/glyph.tsx` | `<Glyph name size={12 \| 24 \| 48} label? />` → with `label` it has a text alternative and a tooltip, without one it is hidden from screen readers |
| `web/src/logo.tsx` | `<Logo />`, and the same picture as the icon of the page |
| `web/src/notice.tsx` | `<NoticeList label>` and `<Notice type subject? fact? problem? form? actions />`, with the hand-over of the focus that the Inbox has today |
| `web/src/notice-words.ts` | `NOTICES: Record<NoticeType, { title; glyph; tone: "warn" \| "no" \| "info" }>` |
| `web/src/term-marks.tsx` | `<TermMarks terms />` for the three terms of §11.4, from a record of the three or from the list of all terms |
| `web/src/term-tone.ts` | `toneOf(key, value): "ok" \| "no" \| "warn"`, which is also the class of the answer |
| `web/src/sheet.tsx` | `<Sheet label onClose>` → in place in a large window, a sheet from the bottom in a small one, with scrim, Escape and the return of the focus. It is open as long as it is rendered. In a large window Escape is for the page |
| `web/src/edit-form.tsx` | `<EditForm label problem isSaving onSave onCancel>` with the rows `<TextRow>`, `<ChoiceRow>` and `<ChipsRow>`. Each takes `problem` for a refused field and `now` for what something else saved meanwhile, and lies where the read-only row `.kv` was |
| `web/src/top-bar.tsx` | `<InTopBar>` puts a button of a page into the bar at the top of a small window |
| `test/support/texts.ts`, `test/web/texts.test.ts` | The check of AC-U160. A page that gets the new look adds its components to `COMPONENTS` |
| `web/src/small-window.ts` | `useSmallWindow(): boolean` for 900 px and below |
| `web/src/styles/tokens.css`, `base.css` | Colors, surfaces, shapes and type, and the classes `.glass`, `.card`, `.inset`, `.act`, `.plain`, `.chip`, `.count`, `.round`, `.segments`, `.row-link`, `.rows` with `.kv`, `.marks`, `.state`, `.sheet`. A page is below the bars, so it keeps `--above` and `--below` free |

### Task 2 → pages, task 4

In `src/api/contract.ts`:

- Every Inbox item gets `about: "license" | "pack" | "asset" | "archive"` and `subject: { id, name, assetKind: AssetKind | null } | null`, which is null when it is about several. `needsPerson` goes. `canDismiss` stays.
- New types `file-missing` (`files`, `assets`, `packId`) and `ready-for-review` with `packs: { id, name }[]`.
- `packDetailsSchema`, `assetDetailsSchema` and `licenseDetailsSchema` get `notices: InboxItemView[]`, the related ones in the order of the Inbox, the subject's own first. The server takes them from the remembered Inbox, so they cost no new look at the library.
- A shelf gets `notices: number` and `collection: { id, name } | null`, and no longer needs `hasLicenseCopy`. The list of licenses gets `notices: number`.
- A card gets `hasNotice: boolean`, which is true when a file of the asset is missing.
- `GET /activity` → `inbox` is the number of all items.

### Task 3 → task 9

- `PolicyEvaluator` in `src/rules/policy.ts`: `evaluatePolicy(policy, license: { state, terms } | null): readonly BlockReason[]`, where `BlockReason = "license_missing" | "license_unconfirmed" | LicenseTermKey`.
- `GET /policies` → `{ items: { id, name, rules: { [term]: ("yes" | "no")[] }, allowUnconfirmed, isDefault, revision, passing, total }[] }`. `GET /policies/:id` → the same and `blockedBy: { reason, assets }[]`. `POST /policies`, `PUT /policies/:id`, `DELETE /policies/:id?revision=`, `POST /policies/:id/default`, `POST /policies/foretold` `{ rules, allowUnconfirmed }` → `{ passing, total, blockedBy }`.
- The filters of shelves, facets and the assets of a pack get `policy=<id>` and `policyResult=allowed|blocked`. With a policy, a card has `blockedBy: BlockReason[]` (null without one), a shelf `allowed: number`, and the facets `policy: { allowed, blocked }`. `GET /packs/:id` and `GET /assets/:id` take `policy=` and then have `policy: { id, name, blockedBy }`.
- `PUT /packs/:id/entitlement` `{ revision: string | null, entitlement: {…, licenseId?: string} | null }`. The entitlement in the pack has a `revision`, and the `licenseId` and `licenseName` that were bought. An edit without `licenseId` keeps that license. The only other one that can be given is the license of the pack.
- `POST /packs/reviewed` `{ packs: { id, revision }[] }` → `{ changed, outdated: string[] }`. `outdated` has the ids of the packs that changed since they were shown and were left out. The revision is in each of the `packs` of the notice `ready-for-review`, and is the `reviewRevision` of `GET /packs/:id`. `POST /packs/imported` `{ packIds }` → `{ changed }`.

### Task 4 → task 10

- `POST /export/sidecars` `{ packIds?: string[] }` → 202. `GET /export/sidecars` → the running or last export: `{ startedAt, finishedAt, done, total, written, unchanged, leftOut: { packId, packName, reason }[], moreLeftOut } | null`. Command `satchel export`.
- `POST /restore/foretold` `{ packIds }` (at most 20) → `{ packs: { packId, packName, sidecar, revision, changes: { subject, field, from, to, isPersonal }[], moreChanges, personal, otherPacks, problem }[] }`.
- `POST /restore` `{ packs: { packId, sidecar, revision }[] }` → 202 with `{ queued, changed: { packId, packName }[] }`.
- Notice `sidecar-claims` with `packs: { id, name }[]`, after task 2 is joined.

### Task 11 → tasks 5, 6 and 8

Spec §3.1 and "Editing on the pages" in §11. Each page task builds the editing of what it shows, with the form pieces of Task 1.

- `PATCH /assets/:id` `{ revision, fields: { name?, kind?, description?, style?, tags?, licenseId?, primaryFileId?, isIgnored? } }`. `licenseId: null` means that of the pack.
- `PATCH /packs/:id` `{ revision, fields: { name?, vendor?, collection?, description?, sourceUrl?, version?, tags?, licenseId?, isIgnored? } }`. `collection` is a name, or null. `licenseId: null` takes the license away. Both, and those of a collection and a tag, answer `{ id }`.
- `GET /collections/:id` and `GET /tags/named?name=` → `{ id, name, packs, assets, revision }`. `PATCH /collections/:id` and `PATCH /tags/:id` `{ revision, name, mergeInto? }` (the id of what has the name), `DELETE /tags/:id?revision=&count=` → 204, where `count` is the `assets` that were shown.
- `PATCH /licenses/:id` `{ revision, details?, terms? }` → `{ id }`, instead of `/licenses/:id/terms`.
- `GET /suggestions?field=vendor|style|collection&query=` → `{ items: { name, count }[] }`, up to 20 that begin with a text, the most used first. Without a text, the most used of all.
- What is edited gets an `editRevision` in its details, apart from the `revision` of an asset, which is about its files. A request sends the former as `revision`.
- A refusal of a field is 400 with `fields: { [field]: message }`. Another state is 409. A name that is taken is 409 with `taken: { id, name }`.

## Review Focus

1. An export is killed or the disk is full → the old sidecar is whole and still there.
2. A restore brings a confirmation for terms that have changed since → the license is not confirmed, and a person sees it.
3. A library with more than a thousand packs → the Inbox, a review of all packs, an export and the pages stay quick.
4. An asset is opened at the edge of the window, with large cells, near the end of a long pack → nothing jumps and nothing changes its size.
5. A phone in landscape with its keyboard open → the search can be seen, and the bars cover nothing that has to be pressed.
