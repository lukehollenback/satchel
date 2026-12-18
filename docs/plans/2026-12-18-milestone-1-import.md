# Milestone 1: Foundation and Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A folder of archives, with or without sidecars, imports from the command line into a cataloged, grouped SQLite library with a clean report.

**Architecture:** Pure rule modules (grouping, naming, matching) take plain data and return plain data. An import pipeline reads disk, calls the rules, and writes through a query layer that is the only code touching SQLite. A job queue in SQLite drives the pipeline, and a scanner decides what is new by content hash.

**Tech Stack:** Node.js 24 running TypeScript directly, better-sqlite3, Kysely, zod, yauzl, sharp, music-metadata, chokidar, `node --test`, Biome.

**Spec:** `docs/specs/satchel.md`

## Global Constraints

- Node.js 24 runs `.ts` files directly → erasable syntax only (no `enum`, no parameter properties), and relative imports end in `.ts`.
- Dependencies are already installed at exact versions. Do not add any without a ruling.
- Only files under `src/query/` and `src/db/` import Kysely, better-sqlite3, or run SQL.
- Never write to, rename or delete anything the user put in `downloads/`.
- Nothing in code, tests, fixtures or docs names a real vendor, store or pack. Fixtures are generated in the test.
- Ids are ULIDs. Every table has `created_at`, `created_by`, `updated_at`, `updated_by`. Timestamps are ISO 8601 UTC strings.
- Stored paths are relative, use `/`, and are Unicode NFC.
- An agent or importer write never overwrites a protected field (spec §3).
- Each acceptance criterion has a test whose name starts with its id, for example `test("AC-I5 groups numbered walk frames into one animation", …)`.
- Never skip a test. Tests use temp directories they create and remove, and no network.
- Follow `docs/CODING_STANDARDS.md` and `docs/CODING_STANDARDS--typescript.md`: named exports, kebab-case files, explicit return types on exports, no `any`, comments say why and end in a period.
- `npm run check` passes before every commit. Commit messages are full sentences with a period and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Archive entries that differ only by case → both survive (Task 3, AC-I19).
2. A collection named "Downloads", or an unrelated folder already at a pack's destination → no file outside the pack's own folder is touched (Task 5, AC-I20).
3. A corrupt image inside a good pack → cataloged with a warning (Task 5, AC-I21).
4. An empty, truncated or password-protected archive → fails with that reason, and importing it again after it is replaced works (Task 5, AC-I21).
5. A pack of 8,000+ files → imports without loading file contents into memory, in one transaction (Task 5).

## File Structure

```
src/
  config.ts                    environment → typed config
  context.ts                   Context, Actor, EventSink, IdentityProvider
  paths.ts                     path normalization, safe names, slugs, junk
  db/database.ts               open, pragmas, migrate
  db/schema.ts                 Kysely table types
  db/migrations/0001-initial.ts
  db/seeds.ts                  term definitions and seeded licenses
  query/fields.ts              field writes with provenance and protection
  query/jobs.ts, archives.ts, packs.ts, assets.ts, licenses.ts, events.ts
  jobs/job-runner.ts
  archive/hash.ts              file and folder hashes
  archive/read-zip.ts, read-seven-zip.ts, extract.ts
  rules/grouping.ts, naming.ts, kinds.ts, words.ts, updates.ts, evidence.ts
  import/probe.ts              size, MIME, dimensions, duration
  import/discover.ts           what counts as a pack in downloads/
  import/scan.ts               new, known, moved, changed
  import/plan-assets.ts        files + sidecar → asset drafts
  import/import-archive.ts     the import job
  sidecar/schema.ts, match.ts, trust.ts, apply.ts
  watcher.ts
  cli.ts
test/  mirrors src/, plus test/support/ for fixtures
```

---

### Task 1: Configuration, database and protected fields

**Files:**
- Create: `src/config.ts`, `src/context.ts`, `src/db/database.ts`, `src/db/schema.ts`, `src/db/migrations/0001-initial.ts`, `src/db/seeds.ts`, `src/query/fields.ts`, `src/query/events.ts`, `test/support/library.ts`
- Test: `test/config.test.ts`, `test/db/database.test.ts`, `test/query/fields.test.ts`

**Interfaces — Produces:**

```ts
// config.ts
export interface Config {
  readonly libraryRoot: string; readonly downloadsDir: string; readonly dataDir: string;
  readonly jobConcurrency: number; readonly extractMaxBytes: number; readonly extractMaxFiles: number;
  readonly sevenZipPath: string | null;
}
export function loadConfig(env: Record<string, string | undefined>): Config;

// context.ts
export type ActorSource = "human" | "agent" | "importer";
export interface Actor { readonly source: ActorSource; readonly name: string }
export interface DomainEvent { readonly type: string; readonly entity: string; readonly entityId: string; readonly payload?: unknown }
export interface EventSink { record(ctx: Context, event: DomainEvent): Promise<void> }
export interface IdentityProvider { currentActor(): Actor }
export interface Context { readonly db: Kysely<DatabaseSchema>; readonly actor: Actor; readonly now: () => Date; readonly newId: () => string; readonly events: EventSink }
export function withActor(ctx: Context, actor: Actor): Context;

// db/database.ts
export function openDatabase(file: string): Promise<Kysely<DatabaseSchema>>;  // migrates and seeds; ":memory:" allowed
export function createContext(db: Kysely<DatabaseSchema>, actor: Actor): Context;
export function inTransaction<T>(ctx: Context, work: (ctx: Context) => Promise<T>): Promise<T>;

// query/fields.ts
export type FieldEntity = "pack" | "asset";
export interface FieldOrigin { readonly confidence?: number; readonly evidence?: string }
export interface FieldWriteResult { readonly written: readonly string[]; readonly protected: readonly string[] }
export function writeFields(ctx: Context, entity: FieldEntity, id: string, values: Readonly<Record<string, string | null>>, origin?: FieldOrigin): Promise<FieldWriteResult>;
export function acceptFields(ctx: Context, entity: FieldEntity, id: string): Promise<void>;  // sets accepted_at on every field of the entity
```

**Schema.** Create these tables with the key columns in spec §3: `collections`, `packs`, `archives`, `assets`, `files`, `tags`, `pack_tags`, `asset_tags`, `provenance`, `licenses`, `license_terms`, `term_definitions`, `entitlements`, `license_evidence`, `events`, `users`, `jobs`. The rest arrive with the milestone that uses them. Decisions the spec leaves open:

- `archives.state` is `queued`, `held`, `imported`, `ignored` or `failed`; `sha256` is unique; `kind` is `archive` or `folder`; also `mtime_ms`, `sidecar_path`, `sidecar_pending` (0 or 1).
- `packs.root_path` is unique. `packs.status` and `assets.status` have CHECK constraints for the spec's statuses, as do `license_state`, `provenance.source` and term values.
- `files`: unique (`pack_id`, `rel_path`), indexes on `sha256`, `asset_id`, and (`rel_path`, `size`).
- `provenance`: unique (`entity`, `entity_id`, `field`) → the latest write only. History lives in `events`.
- `license_evidence`: `pack_id`, `license_id`, `kind` (`license_file` or `url`), `file_id`, `url`, `note`.
- `jobs`: `type`, `payload`, `state` (`queued`, `running`, `done`, `failed`), `attempts`, `error`, `dedupe_key` unique among queued and running jobs (partial index).
- Foreign keys are on. WAL and `busy_timeout = 5000` are set on file databases.

**Seeds** (idempotent): the ten term definitions from spec §7, the owner row in `users`, and five licenses with `is_curated = 1`.

| Slug | SPDX | yes | no | unknown |
| --- | --- | --- | --- | --- |
| `cc0-1.0` | CC0-1.0 | commercial_use, modification, redistribute_source, resale_as_asset, ai_training, ai_generation_input | attribution_required, engine_restricted, seat_limited, project_limited | |
| `cc-by-4.0` | CC-BY-4.0 | commercial_use, modification, attribution_required, redistribute_source, resale_as_asset | engine_restricted, seat_limited, project_limited | ai_training, ai_generation_input |
| `cc-by-sa-4.0` | CC-BY-SA-4.0 | as CC BY, with the note "Adaptations must use the same license." on modification | as CC BY | as CC BY |
| `ofl-1.1` | OFL-1.1 | as CC BY, with the notes "The copyright notice and license must accompany the font files." on attribution_required and "Fonts may be bundled but not sold by themselves." on resale_as_asset | as CC BY | as CC BY |
| `mit` | MIT | as CC BY, with the note "The copyright and license notice must be included." on attribution_required | as CC BY | as CC BY |

- [ ] **Step 1: Write the failing config tests**

```ts
test("AC-A1 refuses to start without LIBRARY_ROOT and names the variable", () => {
  assert.throws(() => loadConfig({}), /LIBRARY_ROOT/);
});
test("reads defaults and size suffixes", () => {
  const config = loadConfig({ LIBRARY_ROOT: "/library", EXTRACT_MAX_BYTES: "2MiB" });
  assert.equal(config.downloadsDir, "/library/downloads");
  assert.equal(config.extractMaxBytes, 2 * 1024 * 1024);
  assert.equal(config.extractMaxFiles, 200_000);
  assert.equal(config.jobConcurrency, 2);
  assert.equal(config.sevenZipPath, null);
});
test("rejects a malformed size and names the variable", () => {
  assert.throws(() => loadConfig({ LIBRARY_ROOT: "/library", EXTRACT_MAX_BYTES: "lots" }), /EXTRACT_MAX_BYTES/);
});
```

The default of `EXTRACT_MAX_BYTES` is `20GiB`, and accepted suffixes are `KiB`, `MiB`, `GiB` or none (bytes).

- [ ] **Step 2: Run `npm test` and confirm the tests fail because the module is missing.**
- [ ] **Step 3: Implement `loadConfig` with zod.**
- [ ] **Step 4: Write the failing database and field tests**

Assert: reopening a database file runs no migration twice and seeds once; each license above has all ten terms; **AC-D1** every table in `sqlite_master` (except Kysely's own) has the four audit columns, and ids match `/^[0-9A-HJKMNP-TV-Z]{26}$/`; a bad status is rejected by the database. Then:

```ts
test("AC-D4 an importer write never replaces a person's value", async () => {
  await writeFields(asHuman, "asset", id, { name: "Oak Tree" });
  const result = await writeFields(asImporter, "asset", id, { name: "oak_01", kind: "sprite" });
  assert.deepEqual(result, { written: ["kind"], protected: ["name"] });
});
test("AC-D4 an agent write never replaces an accepted value", …);   // acceptFields, then agent write → protected
test("an agent may replace an importer value", …);                   // written, provenance source becomes agent
test("a person may replace any value", …);
```

- [ ] **Step 5: Implement the schema, migration, seeds, context and `writeFields`.** `writeFields` rejects field names outside an allow-list: `name`, `description`, `kind`, `style` for assets; `name`, `description`, `vendor`, `source_url`, `version` for packs. It records one `metadata.changed` event when anything was written. `createContext` uses a monotonic ULID factory. `test/support/library.ts` exports `openTestLibrary()` giving an in-memory context, a temp `Config`, and `close()`.
- [ ] **Step 6: Run `npm run check`, then commit.**

---

### Task 2: Job queue

**Files:**
- Create: `src/query/jobs.ts`, `src/jobs/job-runner.ts`
- Test: `test/jobs/job-runner.test.ts`

**Interfaces — Consumes:** `Context` (Task 1). **Produces:**

```ts
// query/jobs.ts
export interface JobRow { readonly id: string; readonly type: string; readonly payload: unknown; readonly attempts: number }
export function enqueueJob(ctx: Context, type: string, payload: unknown, dedupeKey: string): Promise<string>; // returns the existing id when the key is queued or running
export function claimNextJob(ctx: Context): Promise<JobRow | null>;  // oldest queued → running, attempts + 1, atomic
export function finishJob(ctx: Context, id: string): Promise<void>;
export function failJob(ctx: Context, id: string, error: string): Promise<void>;
export function requeueInterruptedJobs(ctx: Context): Promise<number>;
export function retryJob(ctx: Context, id: string): Promise<void>;

// jobs/job-runner.ts
export type JobHandler = (payload: unknown) => Promise<void>;
export class JobRunner {
  constructor(options: { ctx: Context; handlers: Readonly<Record<string, JobHandler>>; concurrency: number });
  start(): Promise<void>;   // requeues interrupted jobs, then processes until stop()
  wake(): void;             // call after enqueueing
  idle(): Promise<void>;    // resolves when nothing is queued or running
  stop(): Promise<void>;    // waits for running handlers
}
```

- [ ] **Step 1: Write failing tests** → jobs run oldest first; never more than `concurrency` handlers at once; a throwing handler marks its job `failed` with the message and the next job still runs; an unknown type fails its job with the type in the error; enqueueing the same dedupe key twice gives one job, and a third time after it finishes gives a new one; **AC-A4** a job left `running` by a previous process runs again after `start()`; `idle()` resolves only after a job enqueued by a handler has finished; `stop()` waits for the running handler.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** No polling timers: the runner sleeps on a promise that `wake()` resolves. Tests use deferred promises, not delays.
- [ ] **Step 4: Run `npm run check`, then commit.**

---

### Task 3: Hashing and safe extraction

**Files:**
- Create: `src/paths.ts`, `src/archive/hash.ts`, `src/archive/read-zip.ts`, `src/archive/read-seven-zip.ts`, `src/archive/extract.ts`, `test/support/archives.ts`
- Test: `test/paths.test.ts`, `test/archive/extract.test.ts`, `test/archive/hash.test.ts`

**Interfaces — Produces:**

```ts
// paths.ts
export function normalizeRelPath(path: string): string;        // "\\" → "/", NFC, no leading "./"
export function toSafeRelPath(path: string): string;            // normalizeRelPath, then per segment: <>:"|?* and control characters → "_", trailing dots and spaces removed, CON/NUL/COM1… get a "_" suffix
export function isArchiveLeftover(path: string): boolean;      // __MACOSX/, ._*, .DS_Store
export function slugify(text: string): string;                 // lowercase ASCII, "-" separators, never empty ("untitled")
export const ARCHIVE_EXTENSIONS: readonly [".zip", ".7z", ".rar"];

// archive/hash.ts
export function hashFile(path: string): Promise<string>;       // sha256 hex, streamed
export function hashFolder(path: string): Promise<{ sha256: string; size: number }>;

// archive/extract.ts
export class ArchiveError extends Error { readonly reason: ArchiveErrorReason }
export type ArchiveErrorReason = "unsafe_path" | "link_entry" | "too_many_files" | "too_large" | "empty" | "encrypted" | "corrupt" | "tool_missing";
export interface ArchiveEntry { readonly path: string; readonly size: number }   // safe path, wrapper removed, leftovers removed
export interface ExtractLimits { readonly maxBytes: number; readonly maxFiles: number }
export interface ExtractOptions { readonly limits: ExtractLimits; readonly sevenZipPath: string | null }
export function listArchive(path: string, options: ExtractOptions): Promise<readonly ArchiveEntry[]>;
export function extractArchive(path: string, destination: string, options: ExtractOptions): Promise<{ readonly warnings: readonly string[] }>;
export function copyFolderPack(source: string, destination: string, options: ExtractOptions): Promise<{ readonly warnings: readonly string[] }>;
```

**Rules the tests do not show:**

- Bytes are counted as they are written, not trusted from the archive's header, and nested archives count toward the same limits.
- `destination` must not exist. On any error it is removed before the error is thrown.
- Wrapper removal looks at the entries left after `isArchiveLeftover`. It applies once per archive, and again to each nested archive.
- Case collisions are found across the whole pack by comparing lowercased paths. The later entry gets `~2`, `~3`, … before its extension.
- A nested `.7z` or `.rar` with no tool set stays a file, with a warning. A top-level one fails as `tool_missing`, with `SEVENZIP_PATH` in the message.
- 7-Zip: list with `l -slt -ba`, apply every check to the listing, then read the contents from `x -so`, cut them by the listed sizes, check each CRC32, and write them through the same writer as a zip (spec §5.3). 7-Zip never writes to disk. Tests use the binary from the `7zip-bin` dev dependency (`path7za`). It ships without the executable bit, so `test/support/archives.ts` copies it to a temp folder and makes the copy executable.
- `copyFolderPack` refuses symbolic links with `link_entry` and applies the same names, limits and nested extraction.
- zip names: `getFileNameLowLevel` from yauzl when the UTF-8 flag or a Unicode extra field is present; otherwise UTF-8 when the bytes are valid, else CP437.

- [ ] **Step 1: Write failing tests.** `test/support/archives.ts` exports `writeZip(path, entries: Record<string, string | Buffer>)` using yazl, and `patchZip(path, from, to)`, which replaces equal-length bytes to make names yazl refuses to write, such as `../evil.txt`. Cover:
  - **AC-I3** `../evil.txt`, `/abs.txt` and `C:\evil.txt` → `unsafe_path`; a symlink entry (unix mode `0o120777`) → `link_entry`; over `maxFiles` and over `maxBytes` → their reasons. In each case `destination` does not exist afterwards and nothing was written outside it.
  - **AC-I13** `Pack/a.png` beside `__MACOSX/Pack/._a.png` extracts to `a.png` only, the same as without the leftovers.
  - **AC-I19** `Hero.png` and `hero.png` give two files with both contents.
  - **AC-I21** an empty zip → `empty`; a truncated zip → `corrupt`; an entry with the encrypted flag → `encrypted`.
  - A nested zip extracts into a folder named after it and its own file is gone; at the third level it stays a file; a corrupt nested zip stays a file with a warning.
  - A zip with a CP437 name and one with a UTF-8 name but no flag both decode correctly.
  - A 7z archive lists and extracts. Without a tool, its error names `SEVENZIP_PATH`.
  - `hashFolder` is the same whatever order the disk returns files, and changes when a file is renamed or edited.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run check`, then commit.**

---

### Task 4: Grouping, naming, kinds, updates and evidence rules

Pure functions only: no disk, no database, no clock.

**Files:**
- Create: `src/rules/words.ts`, `src/rules/grouping.ts`, `src/rules/naming.ts`, `src/rules/kinds.ts`, `src/rules/updates.ts`, `src/rules/evidence.ts`
- Test: one test file per module under `test/rules/`

**Interfaces — Produces:**

```ts
// grouping.ts
export interface GroupingFile { readonly path: string; readonly width: number | null; readonly height: number | null; readonly references: readonly string[] } // references: pack-relative texture paths a model file names
export type GroupRule = "sidecar" | "sheet" | "model" | "animation" | "forms" | "single";
export interface GroupMember { readonly path: string; readonly frameIndex: number | null; readonly form: string | null }
export interface FileGroup { readonly rule: GroupRule; readonly primary: string; readonly members: readonly GroupMember[] }
export function groupFiles(files: readonly GroupingFile[]): readonly FileGroup[];

// naming.ts
export function deriveName(group: FileGroup, packName: string): string;
// kinds.ts
export const ASSET_KINDS: readonly [...];  // the spec §3 list, in order
export type AssetKind = (typeof ASSET_KINDS)[number];
export function deriveKind(input: { group: FileGroup; width: number | null; height: number | null; durationMs: number | null; packName: string }): AssetKind;
export function isNonAsset(path: string): boolean;  // thumbs.db, desktop.ini, and .url .lnk .webloc .txt .md .rtf .html .htm
// updates.ts
export function isVersionVariant(a: string, b: string): boolean;  // archive filenames
// evidence.ts
export function isLicenseFile(path: string): boolean;  // base name starts with license, licence, eula, terms or copying, and is .txt .md .rtf .html .htm .pdf or has no extension
export function extractUrls(text: string): readonly string[];  // http and https, deduplicated, trailing punctuation removed
```

**Words** (`words.ts`, matched whole, ignoring case, after splitting camel case, digits, `_`, `-`, spaces and `.`):

- `MOTION_WORDS` → idle walk walking run running jump jumping fall falling land landing attack attacking slash slashing shoot shooting throw throwing cast casting hurt hit die dying dead death stun stunned kick kicking punch slide sliding climb climbing fly flying swim swimming roll dash block spawn explosion explode taunt blink blinking move moving loop
- `EXPLICIT_ANIMATION_WORDS` → anim anims animation animations animated sequence sequences frame frames
- Icon words → icon icons

**Grouping rules**, in this order; each file joins at most one group:

1. `sheet` → a `.png`, `.webp` or `.jpg` with a `.json`, `.atlas` or `.xml` of the same base name in the same folder. Primary is the image.
2. `model` → a `.glb`, `.gltf`, `.fbx`, `.obj`, `.blend` or `.dae` with the images in its `references`, plus images in its folder sharing its base name, and an `.obj`'s `.mtl`. Primary is the model.
3. `animation` → spec §5.4 rule 4. Needs three or more consecutive frames and known, equal dimensions. The trailing number is the last run of digits in the base name, optionally in parentheses, with separators before it ignored. "Nearest folders" means the two closest to the file. `frameIndex` counts from 0 in number order. Primary is the first frame.
4. `forms` → spec §5.4 rule 5, within one media class (image and source art: png jpg jpeg webp gif bmp tga tif tiff svg psd ai eps aseprite ase; audio: wav ogg mp3 flac m4a aif aiff; font: ttf otf woff woff2). Compared ignoring case. `form` is the removed folders and size suffix, then the extension, lowercased and joined by one space, leaving out a folder equal to the extension → `PNG/shadow/5.png` is `shadow png`. Primary is the image with the most pixels, then the first path.
5. `single`.

Groups and members come back in a stable order that does not depend on input order.

- [ ] **Step 1: Write failing tests**, including:

```ts
test("AC-I5 groups numbered walk frames into one animation", …);        // Walk_00…Walk_23 → 1 group, 24 members, frameIndex 0…23
test("AC-I5 leaves numbered icons apart", …);                           // Icons/icon1…icon48 → 48 singles
test("AC-I6 splits a run at a gap and at a size change", …);
test("AC-I14 needs an explicit word when the path names icons", …);     // SkillsIcons/VampireAttack_1…4 → 4; Icons_Animation/Crystal1…12 → 1
test("AC-I15 joins shadow, size and format versions", …);               // forms: "shadow png", "without_shadow png", "psd"
test("orders ten after nine without zero padding", …);                  // run1…run12
test("AC-I16 never names an asset with only a number", …);
test("AC-I12 does not treat volume numbers as versions", …);
```

| Path or group | Pack | Expected name |
| --- | --- | --- |
| `PNG/oak_tree.png` | Forest | Oak Tree |
| `02 - Game Screen.png` | Menus | Game Screen |
| `DurableWoodenDoor.png` | Props | Durable Wooden Door |
| `PNG/without_shadow/12.png` | Magic Books | Magic Books 12 |
| `Potions/7.png` | Loot | Potions 7 |
| animation `Zombie3/Death/Death_000.png`… | Undead | Zombie 3 Death |
| animation `Wizard/PNG/Wizard_Run_0.png`… | Heroes | Wizard Run |

| Path | Size | Pack | Expected kind |
| --- | --- | --- | --- |
| `Tiles/grass.png` | 32×32 | Forest | tileset |
| `PNG/7.png` | 64×64 | Skill Icons | icon |
| `Background/Day/1.png` | 576×324 | City | background |
| `GUI/button.png` | 90×30 | Menus | ui |
| `rock_normal.png` | 1024×1024 | Rocks | texture |
| `hero.png` | 48×64 | Heroes | sprite |
| `wide.png` | 1920×1080 | Scenes | background |
| `step.wav`, 400 ms | | Sounds | audio_sfx |
| `town.ogg`, 95 s | | Sounds | audio_music |
| `notes.xyz` | | Sounds | other |

  Kind words are checked in the file name, then each folder from nearest to farthest, then the pack name → spritesheet: spritesheet, sheet; tileset: tile, tiles, tileset, tilesets; background: background, backgrounds, bg, parallax; icon: icon, icons, avatar, avatars, portrait, portraits; ui: ui, gui, hud, button, buttons, panel, cursor; texture: texture, textures, albedo, normal, roughness, metallic; vfx: vfx, fx, effect, effects. With no word, a width of at least 1500 and a width-to-height ratio over 1.2 is a background, and any other image is a sprite. Audio is music when a word is music, theme, bgm, ost or ambient, or it lasts 30 seconds or more.

  `isVersionVariant` is true for `pack-v1.2.zip`/`pack-v1.3.zip`, `pack.zip`/`pack (1).zip`, `pack-2024-01-05.zip`/`pack-2025-02-01.zip` and `pack_v1.zip`/`pack_v2.zip`, and false for `pack-vol1.zip`/`pack-vol2.zip`, `pack-1.zip`/`pack-2.zip` and unrelated names.

- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run check`, then commit.**

---

### Task 5: Scan and import without sidecars

**Files:**
- Create: `src/query/archives.ts`, `src/query/packs.ts`, `src/query/assets.ts`, `src/import/probe.ts`, `src/import/discover.ts`, `src/import/scan.ts`, `src/import/plan-assets.ts`, `src/import/import-archive.ts`, `src/cli.ts`
- Test: `test/import/discover.test.ts`, `test/import/scan.test.ts`, `test/import/import-archive.test.ts`, `test/cli.test.ts`

**Interfaces — Consumes:** everything above. **Produces:**

```ts
// import/discover.ts
export interface Candidate { readonly path: string; readonly kind: "archive" | "folder"; readonly sidecarPath: string | null }  // relative to downloads/
export function discoverCandidates(downloadsDir: string): Promise<{ readonly candidates: readonly Candidate[]; readonly looseFiles: readonly string[] }>;

// import/scan.ts
export interface ScanResult { readonly queued: number; readonly known: number; readonly moved: number; readonly unsettled: readonly string[]; readonly looseFiles: readonly string[] }
export function scanDownloads(ctx: Context, config: Config, options: { readonly settleMs: number }): Promise<ScanResult>;

// import/plan-assets.ts
export interface AssetDraft { readonly group: FileGroup; readonly name: string; readonly kind: AssetKind; readonly status: "imported" | "ignored" }
export function planAssets(files: readonly ProbedFile[], packName: string): readonly AssetDraft[];

// import/import-archive.ts
export interface ImportReport { readonly files: number; readonly assets: number; readonly animations: number; readonly ignored: number; readonly warnings: readonly string[] }
export function importArchive(ctx: Context, config: Config, archiveId: string): Promise<void>;
export function releaseHeldArchive(ctx: Context, archiveId: string, decision: "import" | "ignore"): Promise<void>;

// query/packs.ts
export function refreshPackStatus(ctx: Context, packId: string): Promise<void>;  // spec §3, "Pack status"
```

**Behavior the tests do not show:**

- Discovery follows spec §5.1, "What counts as a pack". A sidecar is `<name>.satchel.json` beside its archive or folder. Hidden entries and partial downloads (`.part`, `.crdownload`, `.tmp`) are ignored.
- Settling: stat every new or changed candidate, wait `settleMs` once for the whole batch, and stat again. Any difference means unsettled, and the candidate is left for the next scan. The CLI uses 2000 ms.
- A candidate whose path, size and modification time match its row is known without hashing. For a folder, compare total size, file count and newest modification time.
- A known hash at a new path updates the stored path when the old path is gone, and is otherwise ignored. New content at the path of a `failed` or `held` archive replaces that row's hash and queues it again.
- The pack row is created with status `staged` when the archive is queued. Its name comes from the filename: extension removed, split into words, Title Case.
- `importArchive` order: check for a possible update (spec §5.1) with `listArchive` → hold or continue; reserve `root_path`; extract into `<LIBRARY_ROOT>/.satchel-tmp/<archiveId>`; hash and probe there; plan assets; move into place; write all rows, the report and the final status in one transaction.
- Reserving `root_path`: `<collection-slug or "unsorted">/<pack-slug>`. Add `-2`, `-3`, … while the path is reserved by another pack or already exists on disk. `downloads` is never used as a collection slug. Once a path is reserved by a still-`staged` pack, anything found there is that pack's interrupted import and may be replaced.
- The import runs at most `config.jobConcurrency × 8` probes at a time. Inserts are chunked to stay under SQLite's variable limit.
- Failures set the archive's state to `failed` with a plain sentence in `error`. The job itself also fails.
- Probing: MIME from the extension with a small local table and `application/octet-stream` as the fallback; image dimensions and frame count from sharp's `metadata()`; audio duration from music-metadata; texture references from glTF JSON and the JSON chunk of GLB. A probe error becomes a warning naming the file.
- Evidence rows: one `license_file` row per license file, and one `url` row per distinct address found in `.txt`, `.md`, `.url`, `.webloc`, `.html` and `.rtf` files up to 1 MiB.
- Names, kinds and statuses get `importer` provenance, inserted in bulk.

**CLI** (`node src/cli.ts <command>`, parsed with `util.parseArgs`): `import` scans once, runs jobs until idle, prints totals and any failures, and exits 1 when an archive failed; `status` prints counts by archive state and pack status, and lists held and failed archives with their ids; `held import|ignore <id…>`; `retry <id…>`. Unknown commands print usage and exit 2. Export `runCli(argv, env, write): Promise<number>` so tests call it directly.

- [ ] **Step 1: Write failing tests** with small generated archives and PNGs made by sharp. Cover **AC-I1**, **AC-I2** (without sidecar), **AC-I4** (make the database write throw once, then run the job again → one pack, no leftovers), **AC-I7** (append to the file during the settle wait), **AC-I9**, **AC-I11** (both halves that need no sidecar), **AC-I16**, **AC-I17**, **AC-I18**, **AC-I20**, **AC-I21**, **AC-D2** (a rescan after deleting and restoring an extracted file sets and clears `missing`), **AC-D3** (the report from `status` counts duplicate files), **AC-D5** (no stored path contains `\`), and **AC-A3** for a 7z archive without the tool. Also: an unrelated folder already at the destination is untouched, and a generated pack of 8,500 tiny files imports with one `assets` row each.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm run check`, then commit.**

---

### Task 6: Sidecars

**Files:**
- Create: `src/sidecar/schema.ts`, `src/sidecar/match.ts`, `src/sidecar/trust.ts`, `src/sidecar/apply.ts`, `src/query/licenses.ts`, `scripts/write-sidecar-schema.ts`, `docs/sidecar.schema.json`
- Modify: `src/import/plan-assets.ts`, `src/import/import-archive.ts`, `src/import/scan.ts`, `src/cli.ts`, `package.json` (script `sidecar-schema`)
- Test: `test/sidecar/schema.test.ts`, `match.test.ts`, `trust.test.ts`, `apply.test.ts`

**Interfaces — Produces:**

```ts
// schema.ts
export const sidecarSchema: z.ZodType<Sidecar>;  // spec §6 example; unknown keys are rejected
export type Sidecar = …;
export function parseSidecar(text: string): Sidecar;  // throws SidecarError naming the field and reason
// match.ts
export interface PathMatch { readonly matched: ReadonlyMap<string, string>; readonly unmatched: readonly string[]; readonly ambiguous: readonly string[] }
export function matchSidecarPaths(sidecarPaths: readonly string[], filePaths: readonly string[]): PathMatch;
// trust.ts
export function capUntrustedClaims(sidecar: Sidecar): Sidecar;  // spec §6.4 table
// plan-assets.ts gains an optional third argument
export function planAssets(files: readonly ProbedFile[], packName: string, sidecar?: MatchedSidecar): readonly AssetDraft[];
// apply.ts
export function applySidecar(ctx: Context, archiveId: string, sidecar: Sidecar): Promise<SidecarReport>;
export interface SidecarReport { readonly matchedEntries: number; readonly unmatchedPaths: readonly string[]; readonly ambiguousPaths: readonly string[]; readonly ignoredEntries: readonly string[]; readonly licenseConflicts: readonly string[]; readonly warnings: readonly string[] }
// query/licenses.ts
export function ensureLicense(ctx: Context, license: SidecarLicense): Promise<{ readonly licenseId: string; readonly conflicts: readonly string[] }>;
```

**Behavior the tests do not show:**

- The schema covers every field in the spec's example, plus `slug` on license, `standalone`, `primary_file`, `style`, `status` and `license` on assets, `entitlement` on the pack, and `accepted` on provenance. Asset status is `imported`, `analyzed`, `reviewed` or `ignored`.
- Matching follows spec §6.2. Both sides pass through `toSafeRelPath`. Suffix matches respect folder boundaries: `oak.png` does not match `big_oak.png`.
- `ImportReport` gains `sidecar: SidecarReport | null`.
- At import, the sidecar is read first, so its name and collection decide the folder. An invalid sidecar adds a warning and the pack imports without it (**AC-S7**).
- A sidecar for an already imported pack that never had one is applied by an `apply-sidecar` job on the next scan. A changed one sets `sidecar_pending`, and `satchel apply-sidecar <archive-id…>` applies it.
- Late application follows spec §6.3: only assets whose files the sidecar groups or splits are regrouped, and fields are written with `writeFields`, so protection holds.
- A license name that matches a seeded license (by slug, then exact name) reuses it. New licenses have `is_curated = 0` and a row for all ten terms, `unknown` where not given.

- [ ] **Step 1: Write failing tests** for **AC-S1**, **AC-S2** (compare a normalized dump of both libraries, without ids, folders and timestamps), **AC-S4**, **AC-S5**, **AC-S6**, **AC-S7**, **AC-S8**, and **AC-I2** with a sidecar (imported and still flagged). Also: an entry with several files becomes that asset even without an animation word; `standalone` keeps a frame out of its animation; two sidecars naming one license share a record and the second's different terms are reported, not applied; a wrong `archive.sha256` warns; the generated JSON Schema equals `docs/sidecar.schema.json`, and the spec's example validates against `sidecarSchema`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** Generate the JSON Schema with zod's `z.toJSONSchema`.
- [ ] **Step 4: Run `npm run check`, then commit.**

---

### Task 7: Watcher, container and CI

**Files:**
- Create: `src/watcher.ts`, `Dockerfile`, `.dockerignore`, `compose.example.yaml`, `.github/workflows/check.yml`, `.claude/skills/verify/SKILL.md`, `docs/importing.md`
- Modify: `src/cli.ts`, `README.md`
- Test: `test/watcher.test.ts`

**Interfaces — Produces:**

```ts
export class DownloadsWatcher {
  constructor(options: { downloadsDir: string; onChange: () => Promise<void>; debounceMs: number });
  start(): Promise<void>;  // runs onChange once at startup
  stop(): Promise<void>;
}
```

- `satchel watch` opens the library, starts the runner, scans at startup and on change, and rescans after `settleMs` while anything is unsettled. SIGINT and SIGTERM stop it cleanly. Scans never overlap; a change during a scan causes one more.
- `Dockerfile`: two stages from `node:24.24.0-bookworm-slim`, `npm ci --omit=dev`, copies only `src/`, `package.json`, `package-lock.json`, `LICENSE` and `node_modules`, runs as the `node` user, `ENTRYPOINT ["node", "src/cli.ts"]`, `CMD ["watch"]`, with `LIBRARY_ROOT=/library` and `DATA_DIR=/data` as defaults.
- `compose.example.yaml` has the app service only, with `user: "${PUID}:${PGID}"` and the two volumes. The auth proxy joins in milestone 4.
- CI runs on pushes and pull requests: `npm ci` and `npm run check` on `ubuntu-24.04` and `macos-15`, then builds the image and runs `import` on a small zip it creates. Actions are pinned to a full commit SHA.
- `docs/importing.md` explains, for a person, where to put archives and sidecars, the commands, what held and failed mean, and how to write a sidecar, linking to the spec and the JSON Schema.

- [ ] **Step 1: Write failing watcher tests** → a file added after `start()` triggers `onChange`; changes during a running `onChange` cause exactly one more run; after `stop()` nothing runs. Wait on promises resolved by the callback, with a 10 second test timeout, and never on a fixed delay.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement the watcher and the command, then write the remaining files.**
- [ ] **Step 4: Run `npm run check`, run `satchel watch` by hand against a temp folder and confirm a copied zip imports, then commit.**

---

## Not in this plan

Previews are milestone 2. Splitting and merging in the UI (AC-I10) and upload (AC-I8) are milestone 2. Export, trusted restore and bulk confirmation (AC-S3, AC-S9, AC-L*) are milestone 3.

## Carried into later milestones

Found while building and reviewing milestone 1, and left out on purpose.

**Milestone 2**

- A person's split or merge must be recorded and protected from a late sidecar (AC-I10).
- Many assets in one pack share a name, and only the path tells them apart. Decide how the UI shows them. Judge the grouping of background pairs there too.
- List the folders that a failed import kept because they held files Satchel did not write.
- Flush extracted files to disk before they are recorded, so that a power loss cannot leave short files behind. Add a way to check a pack and extract it again.
- An import that waited long in the queue can meet a sidecar that is being written at that moment, and then refuses it.
- `watch` and `status` call a sidecar a loose file while its archive is missing. Give it its own wording.
- A capped list of warnings counts the line about the rest as a warning and not the true number.
- `satchel status | head` ends with an `EPIPE` stack trace.
- A 7z or rar import that is killed leaves a small folder with a link in the system's temp folder.

**Milestone 3**

- Confirming a license must record the person in `provenance`.
- A license that grouping lowered can keep another asset's agent as its source, when the confirmed one had no provenance.
