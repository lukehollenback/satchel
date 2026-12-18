# Milestone 2a: Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One process imports, searches and serves a library over an HTTP API, so that a person can browse it, confirm its licenses and upload to it.

**Architecture:** The query layer gets a search index, license actions, license copies and a derived Inbox. A Hono app exposes them under `/api/v1` with zod schemas that the web UI (plan 2b) imports as types. `satchel serve` runs that app beside the job runner and the watcher of milestone 1, in one process and under the same library lock.

**Tech Stack:** Node.js 24 running TypeScript directly, better-sqlite3 with FTS5, Kysely, zod, sharp. New → `hono` 5.0.3, `@hono/node-server` 2.1.13, `ipaddr.js` 2.5.0, `parse5` (the exact current version, chosen in Task 3).

**Spec:** [docs/specs/satchel.md](../specs/satchel.md), §2, §7, §7.1, §8, §11 and §11.1. Plan 2b covers the pages.

## Global Constraints

- The spec is the authority. A task that adds behavior writes its spec text and criteria first, then tests, then code. Criterion ids are never reused. Each criterion has a test whose name starts with its id.
- Migration `0001-initial` is frozen. Everything here goes into one new migration, `0002-browse`, which is frozen when this plan is merged. Every table has a ULID `id` and the four audit columns (AC-D1).
- Only `src/query/` reads or writes SQLite. Routes, jobs and commands call it.
- Writes run in `inTransaction` and record one event through `ctx.events`.
- Only a context whose actor source is `human` may confirm a license, edit terms, dismiss an item, split or merge. The query function checks it, not only the route.
- Nothing that came out of an archive, a sidecar or a web page is trusted. It is never run, never used as a path, and never sent as a page that a browser would run.
- Tests use no network and leave nothing behind. Everything that reads the web takes its reader as a parameter.
- No real vendor, store or pack name in code, tests, fixtures or docs. The repository is public.
- Every dependency at an exact version, with no install script. No others than those above.
- JSON uses camelCase. Times are ISO 8601 in UTC. Lists page with opaque cursors.
- `npm run check` passes before each commit, on macOS, Linux and Windows.

## Review Focus

1. A search for a word that nearly every file has, such as `png`, in a library of 400,000 assets → answers in under 500 ms, like any other.
2. A person clicks around while a large pack imports → pages answer, because long writes are cut into parts. Task 6 measures it.
3. A web page in the same browser, or a DNS name that points at the server, sends a request that changes something → refused, with and without a password.
4. An SVG or HTML file from a pack is opened → it is downloaded or shown as an image, and no script in it runs.
5. A pack's only license file is a link, the linked page answers 403, 404, a login page or 50 MB → the import succeeds and the Inbox asks for the text.

## File Structure

| File | Responsibility |
| --- | --- |
| `src/db/migrations/0002-browse.ts` | All new tables, columns and indexes |
| `src/rules/search-words.ts` | Splits names and paths into search words (AC-Q1) |
| `src/query/search-index.ts` | Keeps the index equal to the library |
| `src/query/search.ts` | Shelves, assets of a pack, facets, cursors |
| `src/query/asset-details.ts`, `src/query/pack-details.ts` | What one page shows |
| `src/query/license-admin.ts` | List, read, edit, assign and confirm licenses |
| `src/query/license-uses.ts` | Which packs have a license, and the revision of each |
| `src/query/license-local-copy.ts` | Turns a curated license into a local one |
| `src/query/license-evidence.ts` | Compares the evidence of packs with a license |
| `src/query/license-copies.ts` | Store and list copies |
| `src/licenses/read-page.ts` | Reads one web address safely |
| `src/licenses/page-text.ts` | Turns a page or file into plain text |
| `src/licenses/copy-job.ts` | The job that saves a copy |
| `src/query/inbox.ts` | Derives Inbox items, stores dismissals |
| `src/previews/` | Recipes per kind, rendering, cache |
| `src/query/grouping-decisions.ts` | Split, merge and their protection |
| `src/api/contract.ts` | zod schemas and types of every request and answer |
| `src/api/app.ts`, `src/api/guard.ts`, `src/api/routes/*.ts` | Hono app, access checks, one file per area |
| `src/uploads/` | Upload sessions |
| `src/serve-command.ts` | Runs server, runner and watcher together |

---

### Task 1: Search index and shelves

**Files:** Create `src/db/migrations/0002-browse.ts`, `src/rules/search-words.ts`, `src/query/search-index.ts`, `src/query/search.ts`, `scripts/make-synthetic-library.ts`, `scripts/bench-search.ts`. Modify `src/db/database.ts`, `src/db/schema.ts`, and each place that changes a pack's name, assets, tags, license or status. Tests in `test/rules/search-words.test.ts`, `test/query/search.test.ts`, `test/query/search-index.test.ts`.

**Schema.** The migration holds the tables of all tasks, so that they do not compete for it.

| Table | Columns besides id and audit |
| --- | --- |
| `asset_search` | `row_no` INTEGER UNIQUE, `asset_id` UNIQUE, `pack_id`, `kind`, `status`, `license_state`, `name_key`, `has_preview` |
| `assets_fts` | FTS5, `content=''`, `contentless_delete=1`, columns name, tags, description, pack, paths. Its rowid is `row_no`, because the rowid of a table with a text key can change |
| `license_copies` | `license_id`, `source` (`pack_file`, `web_page`, `person`, `sidecar`), `url`, `file_id`, `sha256`, `media_type`, `text`, `taken_at`, `taken_by`, unique (`license_id`, `sha256`) |
| `license_copy_attempts` | `license_id` UNIQUE, `url`, `state` (`failed`, `refused`), `reason`, `tried_at` |
| `inbox_dismissals` | `item_key` UNIQUE, `fingerprint` |
| `preview_failures` | `content_key` UNIQUE, `reason` |
| `packs`, `assets` | new column `confirmed_copy_id` |
| `assets` | new column `grouped_by` (`human` or null) |

**Interfaces, produces:**

```ts
export function searchWords(text: string): string;              // "Stone_wall02.png" → "stone wall 02 png stonewall02"
export async function refreshPackSearch(ctx: Context, packId: string): Promise<void>;
export async function rebuildSearch(ctx: Context): Promise<void>;   // when the migration has just run

export interface AssetFilter {
  readonly query?: string; readonly kinds?: readonly AssetKind[]; readonly packId?: string;
  readonly collectionId?: string; readonly tags?: readonly string[]; readonly tagMode?: "all" | "any";
  readonly licenseStates?: readonly LicenseState[]; readonly statuses?: readonly PackStatus[];
}
export interface AssetCard { id; packId; name; kind; path; width; height; isPixelArt; previewKey: string | null; licenseState; isAgentNamed: boolean }
export interface Shelf { packId; name; vendor; licenseId; licenseName; licenseState; total: number; assets: readonly AssetCard[] }
export interface Page<T> { readonly items: readonly T[]; readonly nextCursor: string | null }
export function searchShelves(ctx, filter, page: { cursor?: string; limit: number; perShelf: number }): Promise<Page<Shelf>>;
export function listPackAssets(ctx, filter & { packId }, page: { cursor?: string; limit: number }): Promise<Page<AssetCard>>;
export function countFacets(ctx, filter): Promise<{ total; packs; kinds; licenseStates; collections }>;
```

- `isPixelArt` is true when the larger side is at most 128 px, or when style or a tag says pixel art. The UI then scales without smoothing.
- Shelves without a query are sorted by pack name, with numbers in natural order. With a query, by the best match in the pack. `total` counts all matches in the pack.
- Every word of the query must match, the last one as a prefix. User text is quoted, so no FTS5 syntax reaches the index.
- BM25 weights → name 10, tags 5, pack 3, description 2, paths 1.
- Each facet is counted without its own filter, so a person sees what another choice would give.

- [ ] **Step 1:** Write the tests → `AC-Q1 names split on _ - . digits and camel case`, `AC-Q1 stone_wall_02.png matches "stone wall"`, `AC-Q2 filters combine with AND, and tags with any`, `AC-Q3 paging over shelves and pack assets neither repeats nor skips`, `AC-Q5 ignored assets are absent unless asked for`, `AC-U5 a search shows only packs with a match, with their true number`, `a query of quotes, stars and operators is plain text`, `the index equals a rebuild after import, sidecar, regroup, tag and license changes` (compare every row of `refreshPackSearch` with `rebuildSearch` after generated changes, using `test/support/generated-packs.ts`).
- [ ] **Step 2:** Run them and see them fail. Then implement, calling `refreshPackSearch` inside the same transaction as the change.
- [ ] **Step 3:** Write the synthetic library script (400,000 assets in 1,400 packs, one pack of 50,000, seeded random words) and the benchmark. AC-Q4 → the first page of shelves with facets in under 500 ms, for no query, a rare word, a common word and `png`. Record the numbers in the report. An index that needs longer is changed until it does not.
- [ ] **Step 4:** Check that importing has not become more than 15% slower on a generated library of 200 packs. `npm run check`, commit.

### Task 2: License actions

**Files:** Create `src/query/license-admin.ts`, `test/query/license-admin.test.ts`. Modify `src/rules/license-terms.ts` (add `label` for each term, exactly as in spec §7), `src/query/licenses.ts` where code is shared.

**Interfaces, produces:**

```ts
export interface LicenseTermView { key; label; question; value: "yes" | "no" | "unknown"; note: string | null; sourceText: string | null }
export interface LicenseSummary { id; slug; name; url; isCurated; packs: { confirmed; proposed }; hasCopy: boolean; revision: string; terms: readonly LicenseTermView[] }
export interface LicenseUse { packId; name; state; isPackLicense: boolean; evidence: "same" | "mentioned" | "different" | "none"; assetOverrides: number; revision: string }
export function listLicenses(ctx): Promise<readonly LicenseSummary[]>;
export function getLicense(ctx, id): Promise<LicenseSummary & { uses: readonly LicenseUse[]; copies: readonly LicenseCopyView[] }>;
export function createLicense(ctx, input: { name; url?; terms? }): Promise<string>;
export function editLicenseTerms(ctx, { licenseId, revision, terms: Partial<Record<LicenseTermKey, { value; note? }>> }): Promise<string>; // id of the record that now holds them
export function assignLicense(ctx, packIds, licenseId): Promise<void>;       // state becomes proposed
export function confirmLicense(ctx, { licenseId, revision, packs: readonly { packId: string; revision: string }[] }): Promise<{ confirmed: number }>;
```

- `confirmLicense` also confirms asset overrides of the same license in those packs. It fails as a whole when the license has another `revision`, or a pack in its list has, and then names the pack. It stores `confirmed_copy_id`, the provenance of the person, and one event per pack.
- The `revision` of a license is a hash of what the page shows about it: name, address, all ten terms with notes and sources, the id of the newest copy, and for a curated license whether any pack has it. `editLicenseTerms` refuses another one too (AC-L21).
- The `revision` of a use is a hash of `isPackLicense`, the sorted ids of the assets that have the license themselves, and `evidence`. `isPackLicense` is false when only single assets have the license.
- `LicenseConflictError` → 409, and `NotFoundError` for an unknown license or pack → 404. Packs with the status `staged` are a conflict (AC-L22).
- Only a pack with the evidence `same` may be preselected for a confirmation (AC-L9).
- A changed term in a curated license makes a local copy and moves its packs there (AC-L6).
- Saving the same values writes nothing.

- [ ] **Step 1:** Tests → `AC-L4 only a person can confirm, edit or assign`, `AC-L5 only the given packs are confirmed, with one event for each`, `AC-L6 …`, `AC-L9 packs without evidence are told apart`, `AC-L16 every license has all ten terms with label, value and note`, `confirming records the newest copy and the person`, `a confirmation is refused when a pack changed its license meanwhile`, `a late sidecar leaves a license that was confirmed here` (AC-S11 paths).
- [ ] **Step 2:** Fail, implement, pass, `npm run check`, commit.

### Task 3: License copies

**Files:** Create `src/query/license-copies.ts`, `src/licenses/read-page.ts`, `src/licenses/page-text.ts`, `src/licenses/copy-job.ts` and tests beside each. Modify `src/import/import-archive.ts`, `src/sidecar/schema.ts` and `apply.ts` (license `copies`), `docs/sidecar.schema.json` (by its script), `src/config.ts` (`LICENSE_FETCH`), `src/cli.ts` and `src/watch-command.ts` (both assume that each job has an `archiveId`).

**Interfaces, produces:**

```ts
export interface LicenseCopyView { id; source; url; fileId; mediaType; text: string | null; takenAt; takenBy }
export function addLicenseCopy(ctx, copy: NewLicenseCopy): Promise<{ id: string; isNew: boolean }>;
export type PageReader = (url: string, signal: AbortSignal) => Promise<{ url: string; mediaType: string; body: Buffer }>;
export class PageRefusedError extends Error { readonly reason: string }
export function createPageReader(options?: { lookup?: LookupAll; maxBytes?: number; timeoutMs?: number; maxRedirects?: number }): PageReader;
export function toPlainText(body: Buffer, mediaType: string): string | null;   // null when it holds no readable text
export const LICENSE_COPY_JOB = "save-license-copy";
export function createLicenseCopyHandler(ctx, readPage: PageReader | null): JobHandler;
```

- The reader resolves the name itself, checks every address with `ipaddr.js` (only range `unicast`, with IPv4 addresses inside IPv6 unwrapped), and connects to the checked address. The check runs again for each redirect. Ports 80 and 443 only, no user name in the address, at most 5 redirects, 2 MiB after decompression, 15 seconds in all.
- The request says `User-Agent: Satchel/<version>` and nothing about the person or the library. No cookies, no referrer.
- An answer other than 200, a type other than `text/html`, `text/plain` or `text/markdown`, and a page with fewer than 200 characters of text are refusals with a reason in plain words. None of them is a failed job, because trying again at once would not help.
- The job runs once per license (`dedupeKey` `license-copy:<id>`), for a license that has an address, is used by a pack, has no copy and no attempt. "Check for Changes" ignores the last two.
- From the pack → files that `isLicenseFile` finds, at most 1 MiB. `txt`, `md`, no extension and `html` give text. `pdf` and `rtf` are kept as a copy with `text` null, which the UI shows as a link to the file. Write that into §7.1. A file with only an address sets a missing license address (AC-L14).
- A curated license takes no copy from a pack's file.

- [ ] **Step 1:** Tests → `AC-L10` (200 packs, one read, one copy), `AC-L11` with a fake `lookup` (loopback, private, link-local, `0.0.0.0`, IPv6 forms, a name with one public and one private address, a redirect to each), `AC-L12`, `AC-L13`, `AC-L14`, `AC-L15` (the text of scripts and styles is dropped, entities are decoded, the result is plain text), `a page that never ends is cut off`, `a compressed page that grows is cut off`, `LICENSE_FETCH=false reads nothing`, `copies in a sidecar keep their date and address`, `a killed save leaves no half copy`. Local servers on loopback test the reader, with a `lookup` and address check that the test passes in.
- [ ] **Step 2:** Fail, implement, pass. Test configs set `LICENSE_FETCH=false`, so no existing test reads the web. `npm run check`, commit.

### Task 4: Inbox

**Files:** Create `src/query/inbox.ts`, `test/query/inbox.test.ts`. **Consumes** Tasks 2 and 3.

```ts
export type InboxItem = { key: string; fingerprint: string; needsPerson: boolean; canDismiss: boolean } & (
  | { type: "confirm-license"; license: LicenseSummary; packs: number; onlyPack: string | null }
  | { type: "choose-license"; vendor: string | null; packs: readonly { id; name }[] }
  | { type: "license-copy"; licenseId; name; url; reason: string | null }
  | { type: "possible-update"; archiveId; path; packName; sameFiles; files }
  | { type: "failed-import"; archiveId; path; reason; keptFolders: readonly string[] }
  | { type: "sidecar"; archiveId; path; problem: "changed" | "invalid" | "unmatched"; detail: string }
  | { type: "ready-for-review"; packs: number });
export function listInbox(ctx): Promise<readonly InboxItem[]>;
export function countInbox(ctx): Promise<number>;
export function dismissInboxItem(ctx, key: string, fingerprint: string): Promise<void>;
```

- The order is the order of the table in §11.1. The fingerprint changes when the thing does, for example the archive's hash and error, so a dismissal ends by itself (AC-U8). Dismissing with an old fingerprint is refused.

- [ ] **Step 1:** Tests → `AC-U6`, `AC-U7 the count equals the items that need a person`, `AC-U8`, one test per row of the table for when the item appears and leaves, and `an empty library has an empty Inbox`.
- [ ] **Step 2:** Fail, implement, pass. `listInbox` on the synthetic library takes under 300 ms. `npm run check`, commit.

### Task 5: Previews

**Files:** Create `src/previews/recipes.ts`, `src/previews/render.ts`, `src/previews/preview-store.ts`, tests in `test/previews/`. Modify `src/import/import-archive.ts` only if a needed fact is not stored yet.

```ts
export type PreviewSize = 256 | 1024;
export interface PreviewStore {
  get(assetId: string, size: PreviewSize, signal: AbortSignal): Promise<{ path: string; etag: string } | { failed: string }>;
  putCaptured(assetId: string, png: Buffer): Promise<void>;    // kind model only, at most 2 MiB, re-encoded
}
export function createPreviewStore(ctx: Context, options: { libraryRoot; cacheDir; concurrency: number }): PreviewStore;
```

- Previews are made when they are first asked for, not at import, because a library has hundreds of thousands of assets and a person looks at few. Requests for the same preview share one rendering.
- The cache key is the content hash of the files, the recipe version and the size, so equal files share a preview. Files are written beside their place and renamed.
- Recipes → §8 table: still images, animation frames as animated WebP (at most 60 frames, at the pack's frame order, 100 ms each), sheets with frame data, fonts as a sample line, and an image inside another asset. Waveforms wait for a later milestone.
- sharp gets `limitInputPixels` of 100 million, `failOn: "error"`, and a time limit. Pixel art uses the `nearest` kernel and is never enlarged by a fraction.
- A failure is stored under the same key with its reason, and is not tried again until the recipe version changes.

- [ ] **Step 1:** Tests → `AC-Q6 a preview is made once`, `AC-Q6 a failed one gives its reason and is not tried again`, `AC-Q7 frames become an animated WebP in order`, `two assets with equal content share one file`, `pixel art keeps hard edges` (compare pixels), `a small file that claims a huge image fails without using the memory`, `an SVG that refers to other files or addresses reads none`, `an interrupted rendering leaves no file under the final name`.
- [ ] **Step 2:** Fail, implement, pass, `npm run check`, commit.

### Task 6: HTTP server and `satchel serve`

**Files:** Create `src/api/contract.ts`, `src/api/app.ts`, `src/api/guard.ts`, `src/api/routes/{session,library,licenses,inbox,archives,files}.ts`, `src/query/asset-details.ts`, `src/query/pack-details.ts`, `src/serve-command.ts`, tests in `test/api/`. Modify `src/config.ts`, `src/cli.ts`, `src/watch-command.ts` (share the runner and watcher with `serve`, without copying them), `Dockerfile`, `compose.example.yaml`, `.github/workflows/check.yml`, `docs/importing.md`, `README.md`, the verify skill.

| Route under `/api/v1` | Does |
| --- | --- |
| `GET session`, `POST login`, `POST logout` | Password session |
| `GET shelves`, `GET facets`, `GET packs/:id`, `GET packs/:id/assets`, `GET assets/:id` | Browse. An asset has its files, effective terms with state, tags and provenance |
| `GET assets/:id/preview?size=`, `PUT assets/:id/preview` | Preview, captured preview |
| `GET files/:id/content` | One file, with ranges |
| `GET licenses`, `POST licenses`, `GET licenses/:id`, `PATCH licenses/:id/terms` | Licenses |
| `POST licenses/:id/confirmations`, `POST licenses/:id/copies`, `POST licenses/:id/check`, `POST packs/license` | License actions. `PATCH licenses/:id/terms` takes `{ revision, terms }` and answers with the id that now holds them. `POST licenses/:id/confirmations` takes `{ revision, packs: { packId, revision }[] }`. Another revision is 409 |
| `GET inbox`, `POST inbox/dismissals` | Inbox |
| `GET archives`, `POST archives/:id/{import,ignore,retry,apply-sidecar}`, `GET activity` | Imports. Activity has running and waiting jobs, the last 50 imports and the Inbox count |

- **Guard.** Every request needs a `Host` that is `localhost`, an IP address or the host of `PUBLIC_BASE_URL`, because other names can be pointed at the server by a stranger's page. The 421 answer names `PUBLIC_BASE_URL`. Every request that changes something needs `Sec-Fetch-Site` `same-origin` or an `Origin` equal to the host, and a JSON or binary body. No CORS headers.
- **Password.** Compared in constant time, 5 wrong tries per minute and address. The session is an `HttpOnly`, `SameSite=Strict` cookie, signed with `SIGNING_SECRET`, valid for 30 days, and ended by a new password.
- **Files.** Found through the database by id only. Sent with `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, and as an attachment unless the type is a raster image, audio, font or glTF.
- **Errors** are `{ error: { code, message } }` with a plain sentence. An unexpected one is logged with its cause and answered without it.
- **`serve`** holds the library lock, starts the runner, the watcher and the server, prints the address, and stops all three on a signal. A port in use ends it with a message that names `BIND`. It becomes the command of the container. `watch` stays for a library without a server.
- **Spec** → new text in §2 and criteria `AC-A16` (host check), `AC-A17` (requests from other sites), `AC-A18` (a shelf request answers within 250 ms at the 95th percentile while a pack of 20,000 files imports), `AC-A19` (no file from a pack runs as a page).

- [ ] **Step 1:** Write the contract with zod and derive the types. Tests parse every answer with it, so it cannot drift.
- [ ] **Step 2:** Tests → `AC-A1`, `AC-A3` (the part about tools, through `GET session` or settings data), `AC-A5`, `AC-A16` to `AC-A19`, `every changing route refuses a request from another site` (loop over the app's routes, so a new route is covered), `an unknown id is 404 and a malformed one is 400`, `a range request gets its part`, `a file that is gone from the disk is 410 and names the file`.
- [ ] **Step 3:** Fail, implement, pass. The CI image job starts the container, imports an archive and reads a shelf over HTTP. `npm run check`, commit.

### Task 7: Uploads

**Files:** Create `src/uploads/upload-store.ts`, `src/api/routes/uploads.ts`, tests. **Consumes** Task 6.

| Route | Does |
| --- | --- |
| `POST uploads` `{ files: [{ path, size }] }` | Opens a session, checks names and free names in `downloads/` |
| `PUT uploads/:id/files?path=` | Streams one file |
| `POST uploads/:id/commit` | Moves all into `downloads/` and wakes the scan |
| `DELETE uploads/:id` | Drops it |

- Files are written under `<LIBRARY_ROOT>/.satchel-tmp/uploads/<id>/`, on the same disk, so a commit is a rename. A sidecar is moved before its archive, so the archive is never seen without it.
- Names pass through `toSafeRelPath`. An existing name in `downloads/` is refused at the start and again at the commit, and is never overwritten.
- A session that gets nothing for an hour is dropped, and all of them at startup. No more bytes than announced are taken, and the sum is limited by `EXTRACT_MAX_BYTES`.

- [ ] **Step 1:** Tests → `AC-U3 an upload that breaks off leaves nothing in downloads`, `AC-I8` as the spec words it, `a folder arrives whole or not at all`, `a name that exists is refused and the old file is unchanged`, `a path that climbs out is refused`, `a file larger than announced is refused`, `leftovers are gone after a restart`.
- [ ] **Step 2:** Fail, implement, pass, `npm run check`, commit.

### Task 8: Split and merge

**Files:** Create `src/query/grouping-decisions.ts`, `test/query/grouping-decisions.test.ts`, routes in `src/api/routes/library.ts`. Modify `src/sidecar/regroup.ts` so that it respects `grouped_by`.

```ts
export function splitAsset(ctx, assetId: string, fileIds: readonly string[], name: string): Promise<string>;  // the new asset
export function mergeAssets(ctx, targetId: string, otherIds: readonly string[]): Promise<void>;
```

- Both set `grouped_by` to `human` on every asset they touch. A late sidecar then changes neither the files of those assets nor takes files from them, and reports the entry.
- A merge needs one pack and one license (§6.3, "Licenses and groups"), and takes the lowest status and license state. A split keeps both. Reuse `src/query/regroup.ts`.

- [ ] **Step 1:** Tests → `AC-I10` as the spec words it, `AC-S10` and `AC-S11` again with splits and merges among the generated changes, `a split of all files or none is refused`.
- [ ] **Step 2:** Fail, implement, pass, `npm run check`, commit.

### Task 9: Loose ends of milestone 1

From "Carried into later milestones" in the [plan of milestone 1](2026-12-18-milestone-1-import.md), in one commit each:

- [ ] Extracted files and their folders are flushed to disk before the import is recorded. Measure the cost on 10,000 small files, and flush with bounded concurrency. New criterion `AC-I28`, tested through `test/support/fs-hook.ts`.
- [ ] An import that meets a sidecar being written waits and tries again instead of refusing it.
- [ ] `watch` and `status` call a sidecar without its archive "Sidecars that wait for their archive".
- [ ] The line about further warnings is not counted as a warning.
- [ ] `satchel status | head` ends quietly.
- [ ] The temporary folder of a killed 7z import is removed at the next start, and only when Satchel made it.
- [ ] Remove each done item from the list in the old plan, and leave "check a pack and extract it again" there.

## Not in this plan

Pages, the bundled font, the model viewer and browser tests → plan 2b. Waveforms, policies, entitlements, export and trusted restore → milestone 3. `/files/:token` and `/mcp` → milestone 4.

## Order

1 first, because it holds the migration. Then 2, 5 and 9 can run at the same time, each in its own worktree. 3 follows 2, 4 follows 3, 6 follows 4 and 5, and 7 and 8 follow 6.
