# Milestone 2b: Web Pages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person opens Satchel in a browser, finds assets on shelves, and does all work that needs a person in one Inbox.

**Architecture:** A React app in `web/` is built by Vite into static files, which `satchel serve` sends from `/`. It talks only to `/api/v1` and takes every request and answer type from `src/api/contract.ts`. Everything that can be wrong without a browser (layout, addresses, wording) is plain TypeScript without React, so `node --test` covers it. Pages are tested in a real browser against a real server with a small library.

**Tech Stack:** react and react-dom 19.3.1, vite 8.4.4, @vitejs/plugin-react 6.3.1, @tanstack/react-query 5.108.9, @google/model-viewer 4.4.0 with three 0.183 (exact patch chosen in Task 3). Types → @types/react 19.3.4, @types/react-dom 19.3.0. Tests → playwright-core 1.66.1.

**Spec:** [docs/specs/satchel.md](../specs/satchel.md), §7, §7.1, §8, §11 and §11.1. The server is [plan 2a](2026-12-18-milestone-2a-server.md), which has to be merged into the milestone branch first.

## Global Constraints

- The spec is the authority. A task that adds behavior writes its spec text and criteria first, then tests, then code. Criterion ids are never reused, so look up the next free one. Each criterion has a test whose name starts with its id.
- The page loads nothing from any other server: no fonts, scripts, decoders, icons or counters. Only a link that a person follows leaves Satchel, with `rel="noreferrer"`.
- Text from a pack, a sidecar or a license is untrusted. It is rendered as text and never as markup. `dangerouslySetInnerHTML` is not used.
- The server decides. The page sends the `revision` that it showed, and a 409 never overwrites what a person typed.
- Navigation, buttons and headings use Title Case. Body text uses sentence case. A button says what it does, and its result uses the same word. Errors say what happened and what to do.
- "Not confirmed" and "Copy missing" are shown wherever the state of a license is shown, as words or with a text alternative, and never by color alone.
- Everything works by keyboard, with a visible focus. `prefers-reduced-motion` stops animated previews until they are asked for. Text has a contrast of at least 4.5 to 1 in both themes.
- No real vendor, store or pack name in code, tests, fixtures or docs. The repository is public.
- Every dependency at an exact version, with no install script and a license that allows redistribution. All of the above are devDependencies, because only their build is shipped. No others.
- `npm run check` and `npm run check:web` pass before each commit.

## Review Focus

1. A library without any pack → the Library says how to add the first one and opens the upload, instead of "Nothing matches".
2. A name of 300 characters without a space, or one that looks like HTML or is written from right to left → it stays inside its box and is shown as text.
3. The session ends while a person has typed a license text → the login opens over the page, and the text is still there afterwards.
4. The server restarts or the network drops → the page says so once, keeps what it shows, and recovers by itself.
5. A pack of 50,000 assets is scrolled to its end, then its size slider is moved → the page stays responsive and the same asset stays in view.

## Look

The mockup was approved and is not in the repository, so its rules are here.

| Token | Light | Dark |
| --- | --- | --- |
| ground / raised / slot | `#e6e9ef` / `#f5f6f9` / `#cfd5df` | `#232938` / `#2c3345` / `#374057` |
| line | `#b9c1ce` | `#465069` |
| ink / quiet | `#1b2233` / `#55607a` | `#eef1f7` / `#a9b3c9` |
| act / text on act | `#2c4fc4` / `#ffffff` | `#93aaff` / `#182040` |
| warn / warn fill | `#8f5e00` / `#e0a526` | `#f0bf55` / `#e0a526` |
| ok / no | `#24734f` / `#b02e2e` | `#7fd0a8` / `#ff9d93` |

- Type → `"Avenir Next", "Segoe UI", system-ui, sans-serif`, 15 px on 1.45. Nothing is downloaded for it.
- Library → filters at the left (232 px), shelves, and the asset panel at the right (372 px) when one is open. Other pages are one column of at most 860 px. Below 900 px the filters open with a button, and the panel covers the lower part of the page.
- A shelf is a line with the pack's name, vendor, number of assets and license, and at most 3 rows of cells below it. "Show All" with the number takes the last two cells when not all fit.
- Cells are squares of one size without gaps in the order, like items in a bag: an icon takes 1, other images 1 to 4 by their larger side (up to 64, 192, 512 px and above), a background 4, each in its own proportions. Small assets fill the gaps that large ones leave. The slider sets the size of one cell from 52 to 132 px.
- A cell whose license is not confirmed has a corner in the warn fill, and its text alternative says so.
- The first visit follows the system's theme. The button in the header changes and remembers it.

## Needed from the Server

Task 6 of plan 2a provides these besides the routes that it lists.

| What | Why |
| --- | --- |
| `GET packs/:id/files/<path>` → a file of the pack, found by its path in the database | A glTF model names its textures and buffers by relative paths |
| `hasLicenseCopy` on shelves, packs and assets | "Copy missing" is shown wherever the state is |
| The license files and readmes of each pack on `GET licenses/:id` and `GET packs/:id`, with file ids | A person has to see the evidence before confirming |
| `libraryVersion` in `GET activity`, which changes with the library | Open pages can offer fresh data |
| `GET settings` → paths, optional tools, whether a password is set | Settings page, AC-A3 |
| The static files with their own headers (Task 1) | The page itself |

## File Structure

| File | Responsibility |
| --- | --- |
| `web/index.html`, `web/vite.config.ts`, `web/tsconfig.json` | Build into `dist/web`, which is git-ignored |
| `web/src/main.tsx`, `web/src/app.tsx` | Start, header, page by address, login over the page |
| `web/src/address.ts` | Addresses of pages and filters, to and from the address bar. No React |
| `web/src/api.ts` | Typed requests, `ApiError` with `code`, `message` and `status` |
| `web/src/live.ts` | Asks for the activity, and says when data is old |
| `web/src/words.ts` | Labels of kinds, states, terms, sizes and counts. No React |
| `web/src/library/layout.ts` | Places cells. No React |
| `web/src/library/{library-page,pack-page,shelves,cells,filters}.tsx` | Library and pack |
| `web/src/asset/{asset-panel,stage,model-stage,regroup}.tsx` | One asset |
| `web/src/licenses/{licenses-page,license-page,terms,copies,uses}.tsx` | Licenses |
| `web/src/inbox/{inbox-page,items,activity,upload}.tsx`, `web/src/inbox/upload-queue.ts` | Inbox and uploads |
| `web/src/settings-page.tsx` | Settings |
| `web/src/styles/*.css` | Tokens, then one file per area. No inline styles except positions |
| `src/api/pages.ts` | Sends the built files |
| `test/web/*.test.ts` | Tests without a browser |
| `test/browser/*.test.ts`, `test/support/browser.ts` | Tests with a browser |

Order → 1, then 2 and 4 and 5 side by side, 3 after 2, 6 after 5, 7 last.

---

### Task 1: Build, serve and open the page

**Files:** Create `web/` with the start, header, login, `address.ts`, `api.ts`, `live.ts`, `words.ts` and the tokens, `src/api/pages.ts`, `test/support/browser.ts`, `scripts/run-browser-tests.ts`, tests. Modify `package.json`, `biome.json`, `.gitignore`, `Dockerfile`, `.github/workflows/check.yml`, `src/api/app.ts`, `src/serve-command.ts`, `README.md`, the verify skill.

**Produces:**

```ts
// web/src/address.ts
export type Page = "library" | "pack" | "inbox" | "licenses" | "license" | "settings";
export interface Address { readonly page: Page; readonly id?: string; readonly asset?: string; readonly filter: LibraryFilter }
export function readAddress(url: URL): Address;         // an unknown path is the library
export function writeAddress(address: Address): string; // the shortest form, readAddress gives it back
// web/src/api.ts
export class ApiError extends Error { readonly status: number; readonly code: string }
// web/src/live.ts
export function useActivity(): { readonly activity: Activity | null; readonly isOffline: boolean };
```

- Addresses → `/`, `/packs/:id`, `/inbox`, `/licenses`, `/licenses/:id`, `/settings`. Filters and the open asset are in the query, so back, reload and a shared link give the same view. No router library.
- `src/api/pages.ts` sends `index.html` for each of these paths, and 404 for others. Hashed files are cached for a year, `index.html` never. Every answer has `nosniff`, `Referrer-Policy: no-referrer` and this policy: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:; connect-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
- `serve` refuses to start without the built pages, and names `npm run build`. The host check of plan 2a applies to them. With a password set, the page itself loads without a session and holds no data.
- Activity is asked for every 5 seconds while the page is visible, and not at all while it is hidden. When `libraryVersion` changes, the number in the Inbox changes at once. Lists that a person is reading are not moved. They offer "Show Changes".
- A 401 opens the login over the page and repeats nothing that changes something. Being offline shows one line below the header, and the next good answer removes it.
- `npm run build` runs Vite. `npm run check:web` type-checks `web/`, builds, and runs the browser tests. The image gets a stage that builds the pages, and ships only `dist/web`. `check.yml` runs `check:web` on all three systems, and its image job reads `/` from the container.
- Browser tests start `serve` on a free port with a library that the test imports. They use the installed Chrome (`channel: "chrome"`), which GitHub's machines have, or the browser that `SATCHEL_TEST_BROWSER` names. Without one they fail with that name. They never download one, and each fails on an error in the console or a request to another host.

- [ ] **Step 1:** Spec → §2.1 and §11, with criteria for: an address opens the same view again (back, reload), the page asks no other server for anything, an expired session keeps what was typed, a library that changed is offered and not forced.
- [ ] **Step 2:** Tests → `every address is read back as it was written` (generated filters, also with `&`, `#`, `%` and emoji), `an unknown path is 404 and a page path gives the app`, `serve without built pages names npm run build`, and in the browser the four criteria above, `AC-A5 the login opens the page`, `the theme is remembered`.
- [ ] **Step 3:** See them fail, implement, pass, `npm run check && npm run check:web`, commit.

### Task 2: Library

**Files:** Create `web/src/library/` without the pack page, styles, `test/web/layout.test.ts`, `test/browser/library.test.ts`.

**Produces:**

```ts
// web/src/library/layout.ts
export interface Cell { readonly card: AssetCard; readonly x: number; readonly y: number; readonly w: number; readonly h: number }
export interface Packed { readonly cells: readonly Cell[]; readonly rows: number }
export function cellSpan(card: AssetCard, columns: number): { readonly w: number; readonly h: number };
export function packCells(before: Packed | null, cards: readonly AssetCard[], columns: number): Packed; // adds to `before` and moves nothing in it
export function fillShelf(cards: readonly AssetCard[], columns: number, rows: number): readonly Cell[]; // keeps the last two cells of the last row free
export function cellsBetween(packed: Packed, top: number, bottom: number): readonly Cell[];             // without looking at all cells
export function nextCell(cells: readonly Cell[], from: Cell, direction: "left" | "right" | "up" | "down"): Cell | null;
```

- Shelves load 30 at a time before the end is reached. Only shelves and cells within 400 px of the view are in the page. `cellsBetween` uses an index by row.
- Filters → kind, license state and collection, each with its counts, and tags. A choice without a match is dimmed and not removed. The search waits 120 ms after a key, and an old answer never replaces a newer one. `/` goes to the search, Escape closes the panel.
- `AC-Q7` → an animated preview plays on hover and on focus, and is a still otherwise. A cell without a preview, or whose preview fails, shows its kind and file name.
- The line above the shelves says how many assets in how many packs match, and is read out when it changes.

- [ ] **Step 1:** Tests without a browser → `no two cells overlap and each is inside the columns` and `adding a page moves no cell` (1,000 generated lists), `a shelf never covers its Show All`, `cellsBetween gives what a full scan gives`, `50,000 cells are placed in under 200 ms`.
- [ ] **Step 2:** Tests with a browser → `AC-U5`, `AC-Q7 an animation plays on hover`, `the arrow keys reach every cell of a shelf and the next shelf`, `an unconfirmed license is marked on the shelf and on each cell`, `clearing search and filters shows all again`, the cases 1 and 2 of the review focus.
- [ ] **Step 3:** See them fail, implement, pass, both checks, commit.

### Task 3: Pack and asset

**Files:** Create `web/src/library/pack-page.tsx`, `web/src/asset/`, styles, `test/browser/pack.test.ts`, `test/browser/asset.test.ts`. Modify `web/vite.config.ts` (decoders).

- Pack → name, vendor, collection, store link, license with its state, terms, evidence files, the archive, then all assets in the layout of Task 2, 200 at a time. The same filters apply.
- Asset panel → preview on a background that can be grey, light, dark or checks, pixel art scaled by whole numbers, name, kind, size, description, tags, path with "Copy Path", license with its state and terms, pack, files with sizes and a download each. A name that an agent chose is marked.
- Audio plays with the browser's own controls and shows its length. A font shows its sample. GLB and glTF open in `<model-viewer>`, which is loaded only then. Its decoders are copied from the installed `three` into the build, so nothing is fetched from elsewhere. The first view of a model without a preview captures one and sends it with `PUT assets/:id/preview`.
- Split and merge → "Split Asset" lets a person choose files and name the new asset. "Merge" collects assets of the same pack and asks for the one that keeps its name. Both say what will happen before it does, and the server's refusal is shown in place.

- [ ] **Step 1:** Tests → `AC-Q7 an animation plays on the asset page`, `AC-Q6 a failed preview shows the kind and says why`, `AC-L16 every term is shown as Yes, No or Not stated with its note`, `a glTF model with a texture beside it is shown and its preview is kept`, `a model that needs a decoder loads it from Satchel`, `an HTML file of a pack is downloaded and not opened`, `AC-I10 a split and a merge show at once`, `the panel keeps its asset after a reload and gives the focus back when it closes`.
- [ ] **Step 2:** See them fail, implement, pass, both checks, commit.

### Task 4: Licenses

**Files:** Create `web/src/licenses/`, styles, `test/browser/licenses.test.ts`.

- List → each license with its packs, its state, "Copy missing", and three terms: commercial use, attribution and AI training. "Add License" asks for a name, and an address if there is one.
- License page → name, states, link to the original, then "What It Allows", "Copy", "Packs" and the confirmation.
- Terms → Yes, No and Not stated as one group of three for each term, with note and quoted source. Changes are collected and saved together with "Save Terms". A curated license says before saving that this makes a local copy, and the page then shows that copy.
- Copy → "Source" links to the address or names the file in the pack. "Copy" shows the whole text with date and way, and older ones can be chosen. Without one, the same field takes the pasted text or a file with "Save Copy". "Check for Changes" shows the difference line by line when the text differs.
- Packs → in four groups by evidence: same, mentioned, different, none. Only `same` is selected at first. Each pack links to its license files and readmes. The button names the number, such as "Confirm for 1,382 Packs".
- After a 409 the page loads the new state, says what changed, and keeps the person's choices and text that still apply. Nothing is sent again by itself.

- [ ] **Step 1:** Tests → `AC-L9 only packs with the same license file are selected`, `AC-L5 only the chosen packs are confirmed`, `AC-L15 markup in a copy is shown as text`, `AC-L16`, `AC-L17`, `AC-L18 a change by someone else is shown before anything is confirmed`, `AC-L21 typed terms are still there after a refusal`, `AC-L6 saving a curated license opens its local copy`, case 3 of the review focus.
- [ ] **Step 2:** See them fail, implement, pass, both checks, commit.

### Task 5: Inbox

**Files:** Create `web/src/inbox/` without the upload, styles, `test/browser/inbox.test.ts`.

- Items in the order of §11.1, grouped as "Licenses" and "Imports", then "When You Have Time" for what does not count. Each item has one main action, and at most one other, such as "Dismiss" or "Ignore".
- "Review License" opens the license page. "Choose License" lists the packs of the vendor, all selected, and takes a license from the catalog or a new one. A held archive shows how many files are the same and in which pack, with "Import Separately" and "Ignore". A failed import shows its reason, with "Try Again" and "Dismiss".
- "Recent Activity" → running jobs with their progress, waiting ones as a number, and the last imports with their assets and warnings. The warnings open in place.
- An empty Inbox says that nothing needs the person.

- [ ] **Step 1:** Tests → `AC-U6`, `AC-U7`, `AC-U8`, `AC-L12 a page that refused asks for the text with the address`, `choosing a license for a vendor leaves out packs that were unchecked`, `an import that fails while the Inbox is open appears without a reload`, `an item that was settled elsewhere says so when it is used`.
- [ ] **Step 2:** See them fail, implement, pass, both checks, commit.

### Task 6: Uploads

**Files:** Create `web/src/inbox/upload.tsx`, `web/src/inbox/upload-queue.ts`, `test/web/upload-queue.test.ts`, `test/browser/upload.test.ts`.

```ts
// web/src/inbox/upload-queue.ts, without React
export function createUploadQueue(files: readonly UploadFile[], send: SendFile, notify: (state: UploadState) => void): UploadQueue; // start, cancel
```

- Archives, sidecars and whole folders can be dropped anywhere on the Inbox or chosen with a button. The server's answer about names comes before the first byte, and names each file that cannot be taken and why.
- Two files are sent at a time, each with its progress. A file that fails can be sent again without the others. "Cancel" and closing the page drop the upload on the server. Leaving the page while one runs asks first.
- When all have arrived they are committed, and the imports show up under "Recent Activity".

- [ ] **Step 1:** Tests → `AC-U3 each file shows its progress and an upload that is cancelled leaves nothing in downloads`, `a folder keeps its structure`, `a sidecar dropped with its archive is applied`, `a name that exists is told before anything is sent`, and for the queue `no more than two are sent at once`, `a failure leaves the others running`, `nothing is committed while a file is missing`.
- [ ] **Step 2:** See them fail, implement, pass, both checks, commit.

### Task 7: Settings, limits and the whole

**Files:** Create `web/src/settings-page.tsx`, `test/browser/settings.test.ts`, `test/browser/whole.test.ts`, `scripts/bench-pages.ts`. Modify `docs/importing.md`, `README.md`, the spec, the verify skill.

- Settings → the folders, each optional tool as found or missing with what it would add and its variable, and whether a password is set. Without one it says that anyone who can reach the port can act as the person. Nothing can be changed there in this milestone.
- `docs/importing.md` tells how to open the pages with Node and with Docker, set a password and upload. `README.md` gets pictures made from generated assets.
- `scripts/bench-pages.ts` opens the pages on the synthetic library of 400,000 assets and measures scrolling. Goal → no frame above 100 ms and 95 of 100 under 33 ms, with less than 2,000 cells in the page at any time.

- [ ] **Step 1:** Tests → `AC-A3 Settings lists each optional tool as missing`, `AC-U1` with 5,000 assets in one pack and the limit of cells in the page, case 5 of the review focus, `AC-U2 a person uploads, finds, opens and confirms by keyboard alone`, `AC-U2 each image has a text alternative and each control a name` on every page, `text has enough contrast in both themes` from the tokens, case 4 of the review focus.
- [ ] **Step 2:** See them fail, implement, pass, both checks. Run the benchmark once, with nothing else running, and write its numbers into the report. Commit.
- [ ] **Step 3:** Done when an imported library can be browsed from another device on the network, and one person can confirm its licenses from the Inbox (§14, milestone 2).
