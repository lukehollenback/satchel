# Satchel

Status → approved 2026-12-18. Covers v1.

Satchel is a self-hosted game asset library. People browse it in a web UI, agents use it over MCP, and license and AI-training terms are part of the data model.

## 1. Goals & Non-Goals

**Problem.** Game developers collect large archives of paid and free assets. Existing tools are either desktop-only browsers or MCP servers with no UI, and none tracks whether an asset may be used commercially, must be credited, or may be redistributed or trained on.

**Users.** v1 serves a solo developer with a NAS or home server, whose agents run while they are away. Studios and teams come later, as a paid tier.

### 1.1 Goals

1. One container serves a web UI for people and an MCP endpoint for agents, from one process and one query layer.
2. SQLite is the single source of truth for metadata. Asset files stay on disk in a layout the app owns.
3. Every library, of any origin, enters through one import path. Satchel does the mechanical work, agents propose, and a person signs off.
4. Licenses are first-class records with structured terms, including AI training. Every search can be filtered by a named policy.
5. Agents change metadata only through proposals with provenance. Only people confirm licenses.

### 1.2 Non-goals

| Not in v1 | Reason |
| --- | --- |
| Multi-user accounts, SSO, audit trail | Team tier. v1 only defines the interfaces (§12). |
| Semantic or embedding search | Deferred to v2 → nothing in the schema blocks it. |
| Desktop app | Later Tauri wrapper. v1 only holds the constraints that keep it cheap (§13). |
| FBX and OBJ conversion, Aseprite previews | Need heavy optional tools. Files are still cataloged and fetchable. |
| Asset version history | A possible update is flagged for the person, not versioned. |
| Hosted offering, curated catalog service | Outside self-hosting. |
| Vendor-specific or library-specific code | The product must treat every library alike (§5.1). A person with an existing index converts it to sidecars (§6) outside this repo. |
| Store scrapers and store downloaders | They break when a store changes its pages, and downloading needs the person's store login. An agent with web access reads the store page instead and proposes what it finds (§10). Saving a copy of the one page that a license names as its address is not scraping (§7.1). |

### 1.3 Anti-goals

Any of these means v1 failed, even if every feature works.

- An asset reads as usable when its license is unknown or unconfirmed.
- A library imported one way looks or behaves differently from a library imported another way.
- Animation frames or junk files drown search and review.

## 2. Architecture

One Node process runs the HTTP API, the web UI static files, the MCP endpoint and a background job runner. There are no worker containers, no Postgres and no Redis.

- **Query layer** → the only code that reads or writes SQLite. The API, MCP tools and jobs all call it.
- **HTTP server** → `/api/v1/*` for the UI, `/mcp` for Streamable HTTP MCP, `/files/:token` for signed downloads, `/` for the built UI. `satchel serve` runs it together with the runner and the watcher, and is what the container runs (§2.4).
- **Job runner** → an in-process queue backed by the `jobs` table. CPU-heavy work (hashing, extraction, image processing) does not block the HTTP event loop. Jobs left running by a crash are requeued at startup. A job that was started 3 times and cut off each time is not run again, because it may be what ends the process. It fails instead, with the cleanup of any other failure, and asking for its work again starts the count again. Jobs that ran beside it count as cut off too. Jobs that read web pages have 4 places of their own beside `JOB_CONCURRENCY`, so however many pages are slow, an import starts as if there were none. When Satchel stops, it breaks off the pages that it is reading. Those jobs wait for the next start, and this is not counted as a start. Work that a person asks for while the same work is running is done once more after it.
- **Command line** → `serve`, `import`, `watch`, `status`, `held`, `retry`, `apply-sidecar` and `export` say what a person has to know or decide. `import` prints the warnings of each archive, at most 20, and then how many more there are. It lists the archives that it held, each with the pack it may update, and says what to do next. It prints all of this before it waits for web pages. Then it says how many pages it still reads, and waits for all of them together for at most 2 minutes. The pages that are left are read at the next start. It also says how many licenses need a person because Satchel has no copy of their text, and names at most 20 with their address and the reason (§7.1). A page that is slow or refuses is no failure, so it changes nothing about the exit code. The command ends after its last line, also when a name server never answers. `watch` prints a line for each archive, with the number of warnings and where to read them. It tells each unreadable folder, unreadable pack folder, loose file and sidecar without its archive once, and again only after it was gone. `status` lists what is held, ignored and failed, and the sidecars that wait, and looks into `downloads/` itself for unreadable folders, loose files and sidecars without their archive. When it cannot look there, it says why and shows the rest. `status <id>` prints one archive with its whole report. `held import` also takes an ignored archive, and `retry --all` takes every failed one. When the program that reads the output stops early, as `head` does, a command does its work to the end without printing the rest, and `watch` goes on until it is stopped.
- **Library lock** → only one process at a time runs jobs on a library or changes it from the command line. It takes an exclusive lock on `<DATA_DIR>/satchel.lock` before it opens the database for writing and requeues interrupted jobs, because a job that looks interrupted may be running elsewhere. The operating system releases the lock when the process dies. A second process that needs it stops with a message and changes nothing. `status` needs no lock. It opens the database read-only, so it neither migrates nor seeds, and when nothing is set up yet it says that nothing has been imported and creates no file. A database that an older version left may lack what `status` reads, so it says that another command has to update the library first.
- **Transactions** → each one takes SQLite's write lock when it begins, so one that meets another writer waits for it instead of failing halfway. A commit is on the disk before it returns, on every system, so an import's reservation of a folder is there before a folder is renamed to it, and its rows are there before its marker goes (§5.3). On macOS that takes the setting `fullfsync`, which adds about 22 ms to the import of a small pack. Without it a power loss could undo the last commits, and the next start would make a second copy of the pack that nothing reports. Schema migrations and the record of them are committed in one transaction. The first migration is frozen after milestone 1. Every later change of the schema is a new migration.
- **Watcher** → `satchel watch` watches `downloads/` at any depth, sidecars included, and holds the library lock until it exits. It scans at startup and once more right after, because the system can drop the events of the first moments. After that it scans when changes have settled, but steady changes hold a scan back for 10 seconds at most, and they never delay a retry or a rescan that is planned. After a scan ends, a scan that a change caused starts no sooner than the last scan took, at most 60 seconds, so that scans of a slow disk do not run back to back. A scan that fails is tried again after a minute. When it was a full one, the scans that changes cause until then are not full. A full rescan runs every 10 minutes after the last full one, whatever scans came between, because file system events are not reliable on network drives and in some container setups. Only the startup scan, the periodic ones and `import` look for imported files that are gone, because that walks every imported pack and is nearly all of the time of a scan. An error of the system's watcher, such as an unreadable folder or the limit of watched folders, is told once for each folder, and the limit of watched folders once for the process, never ends the process, and leaves what is not watched to the rescan. A link inside `downloads/` is not followed, and a `downloads/` that is itself a link gets no events, only the rescan.
- **7-Zip process** → it must not die of the Ctrl-C that asks `watch` to finish, and it must end with Satchel. On Linux and macOS it runs in a process group of its own, and Satchel ends it when Satchel exits, crashes or is stopped by a signal. Nothing can answer SIGKILL, so after that 7-Zip runs on until it next writes its output or is done. On Windows it runs in a hidden console of its own, and the system ends it with Satchel, whatever ends Satchel.
- **Windows** → Ctrl-C is the only stop that waits for running imports, because Windows has no SIGTERM. Ctrl-Break, closing the console window, and ending the process from outside, for example with the Task Manager, end Satchel at once, and the next start recovers what was cut off.
- **stdio entry point** → `bin/mcp-stdio` starts the same query layer and tools without HTTP. It may run beside the server on the same database, and only the server runs jobs and the watcher.

### 2.1 Stack

| Concern | Choice |
| --- | --- |
| Runtime | Node.js 24 LTS, TypeScript, ESM |
| HTTP | Hono |
| Database | better-sqlite3, WAL, FTS5; Kysely for typed queries and migrations |
| Validation | zod, shared by API and MCP schemas |
| MCP | Official TypeScript MCP SDK |
| Web UI | React and TanStack Query, built by Vite into static files in `dist/web`; `<model-viewer>` for GLB and glTF |
| Tests of the pages | playwright-core with an installed Chrome, or the browser that `SATCHEL_TEST_BROWSER` names |
| Images | sharp |
| Audio metadata | music-metadata; ffmpeg optional for waveforms |
| Archives | zip built in; 7z and rar through an optional `7zz` binary |

The server runs its TypeScript as it is. Only the pages have a build, `npm run build`, and what they need for it is a development dependency, because only the result is shipped.

Every npm dependency is declared at an exact version and installed with `npm ci`. Container images and tools baked into the image use exact tags. Upgrades happen by pull request.

### 2.2 Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `LIBRARY_ROOT` | required | Root of the asset library |
| `DATA_DIR` | `./data` | SQLite file, preview cache, logs. Must be a local disk, never a network share |
| `BIND` | `127.0.0.1:8480` | Listen address. `0.0.0.0:8480` lets other computers in |
| `PUBLIC_BASE_URL` | `http://localhost:8480` | The address that people use, when it has a name. Base of signed links |
| `SIGNING_SECRET` | generated on first run into `DATA_DIR` | HMAC key for download tokens and sessions, at least 32 characters |
| `DOWNLOAD_TTL` | `15m` | Lifetime of a signed link |
| `JOB_CONCURRENCY` | `2` | Background workers. Reading web pages has places of its own (§2) |
| `EXTRACT_MAX_BYTES` | `20GiB` | Limit on the extracted size of one archive, and on the size of one archive or folder that is uploaded (§11.3) |
| `EXTRACT_MAX_FILES` | `200000` | Limit on the file count of one archive |
| `FFMPEG_PATH`, `SEVENZIP_PATH`, `BLENDER_PATH` | unset | Optional tools |
| `LICENSE_FETCH` | `true` | Whether Satchel may visit the address of a license to save a copy (§7.1) |
| `UI_PASSWORD` | unset | Optional password for the web UI and API |
| `MCP_LOCAL_ONLY` | `false` | `/mcp` accepts only loopback connections |

### 2.3 Deployment

The reference compose file runs the app and [`sigbit/mcp-auth-proxy`](https://github.com/sigbit/mcp-auth-proxy) with host networking on a NAS. The proxy provides OAuth for remote MCP clients and reaches the app on `127.0.0.1`, so `MCP_LOCAL_ONLY=true` keeps `/mcp` closed to the LAN while the UI stays open to it.

The proxy requires an OAuth token on every path, so a signed link sent through it fails. The public entrance (a tunnel or reverse proxy) therefore routes by path.

| Public path | Goes to | Protected by |
| --- | --- | --- |
| `/files/*` | The app | The signed, short-lived token in the link |
| Everything else | `mcp-auth-proxy` | OAuth |

Nothing else may be routed straight to the app. A tunnel on the same host counts as loopback, so `MCP_LOCAL_ONLY` would not stop a misrouted `/mcp`. The deployment docs give a working example and a check for both routes.

With bridge networking the proxy is not a loopback client, so `MCP_LOCAL_ONLY` must be off, and the docs say that `/mcp` is then open to anything that can reach the port.

### 2.4 HTTP server

Satchel often runs in a home network without a password, and the people there use the same browser for other sites. So the server has to tell its own page from every other one, and a file out of a pack must never act as a page of Satchel.

- **Host** → every request, also one for a file or a page, must name a host that is `localhost`, an IP address or the host of `PUBLIC_BASE_URL`. A stranger can point a name of their own at the address of the server, and a browser then takes their page and Satchel for one site. They cannot do that with these names. Any other host gets 421 with a message that names `PUBLIC_BASE_URL`. Ports are not compared, because a browser keeps them apart. A host that is not even the form of one gets 400.
- **Requests that change something** → are all that are not `GET` or `HEAD`. Each needs `Sec-Fetch-Site: same-origin`. Browsers leave that header out on plain `http`, except for `localhost`, and then the request needs an `Origin` that is the address it was sent to. When both are there, the first one decides. The address is `http` with the host of the request, or `PUBLIC_BASE_URL` when the request names its host and port. Anything else gets 403. The body must be JSON, a PNG or plain bytes by its `Content-Type`, which a form of another site cannot send, or the request gets 415.
- **Requests that read** → get 403 under `/api/v1` when the browser says `Sec-Fetch-Site: cross-site`. Another site could not read the answer, but it could make Satchel work for it, for example draw previews. A link from another site to a page of Satchel still works.
- **Answers** → none has a CORS header, so no other site can read one. All have `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: same-origin`, so no other site can show one either.
- **Password** → `UI_PASSWORD` is compared in constant time. After 5 wrong tries within a minute, an address has to wait until the first of them is a minute old, also with the right password. The address is that of the connection, whatever a header says. The session is a cookie that scripts cannot read and that other sites cannot send (`HttpOnly`, `SameSite=Strict`). It is signed with a key made from `SIGNING_SECRET` and the password, so a new password ends every session. It lasts 30 days. On `https` at the host of `PUBLIC_BASE_URL` it is `Secure` as well. Logging out removes the cookie from that browser.
- **Files of packs** → are found by the id that the database gave them, or by a pack and the path that the database has for the file, and never by a path on the disk. A path is compared after the same changes that the import made to the names (§5.3), so a model finds its textures by the names that it has for them. A link is not followed. A file is sent under its own type only when it is a raster image, audio, a font or glTF. Everything else is sent as `application/octet-stream` and as a download, SVG and HTML too. All of them carry `Content-Security-Policy: sandbox; default-src 'none'`. One range can be asked for, so audio can be played from the middle. A file that is gone from the disk gets 410 with its name.
- **Pages** → the built files are read once at the start, and only those are sent, so no path in a request reaches the disk. Hidden files, which an operating system puts into folders, are left out. Each address of a page (§11) gives the same `index.html`, also without a session, because it holds no data. Every other address gets 404. Files with a hash in their name may be kept for a year, and `index.html` is never kept, so an update shows at the next load. The policy of the pages lets them load scripts, styles, pictures and data only from Satchel itself, no other site can show them in a frame, and a link that leaves Satchel does not say where it came from.
- **Errors** → `{ "error": { "code", "message" } }`. The message is a sentence for a person. An unexpected error is printed with its cause by `serve`, and the answer only says that it happened. An id that nothing has gets 404, one that is no id 400, and a change to something that is different by now 409.
- **Limits** → every text, list and number in a request has a limit, and the body of a request is at most 2 MiB. Only a file of an upload may be larger, up to the size that was announced for it (§11.3). Such a file may take as long as it needs to arrive, because a large one over a slow network takes hours. Every other request has to be there within 60 seconds, and the headers of each one, too. After that Satchel answers 408 and ends the connection, so nobody can hold one open without a password. The time begins before anything looks at the request, so it also ends one that is malformed and was answered long ago. A request that is refused before all of its body arrived is answered at once. Then the rest is read and thrown away, because a connection that is closed with unread data in it can lose the answer. That lasts as long as the request may take to arrive, and 5 seconds for a file of an upload, of which many gigabytes can be left.
- **Reading while importing** → requests that read use a database connection of their own, so they do not wait for the transaction of an import. What writes gives way to waiting requests about every 10 milliseconds, also in the middle of a transaction. One statement cannot be interrupted, so none may read or write a whole large library. The longest one is the commit of a large pack.
- **`serve`** → needs the built pages, and without them it says to run `npm run build` and ends before it touches the library. It holds the library lock, opens the port before it starts any work, and prints the address. It says before the first request can be answered when the search index has to be built, because that can take a while after an update. A port that cannot be opened ends it with a message that names `BIND`. Without a password it warns when it can be reached from other computers. A signal stops it as it stops `watch`, and requests that are running may finish for 5 seconds. `watch` stays for a library that needs no server.

### 2.5 Acceptance criteria

- **AC-A1** The server refuses to start without `LIBRARY_ROOT`, naming the variable.
- **AC-A2** With `MCP_LOCAL_ONLY=true`, a non-loopback request to `/mcp` gets 403 and the same client can still load the UI. Forwarded-for headers do not change the result.
- **AC-A3** Without the optional tools, startup succeeds, Settings lists each tool as missing, and no job fails because of it, except that 7z and rar archives fail with a message naming `SEVENZIP_PATH`. They fail in the same way when the variable names something that the system cannot run as a program.
- **AC-A4** A job interrupted by a crash runs again after restart and leaves no duplicate rows.
- **AC-A5** With `UI_PASSWORD` set, every `/api/v1` route except login returns 401 without a session. `/mcp` and `/files/:token` are not covered by it.
- **AC-A6** The stdio entry point lists the same tools as `/mcp` and works with no HTTP server running.
- **AC-A7** The example public routing serves a signed link without OAuth and answers 401 for `/mcp`, `/` and `/api/v1` without it.
- **AC-A8** Two processes never run jobs on one library at once. The second changes nothing and says why, the lock is free again when its holder is killed, and an import never records fewer files than it extracted. `status` runs at any time, also while a new library is created, and never disturbs an import.
- **AC-A9** A migration that fails or is killed halfway changes nothing, and the next start completes it.
- **AC-A10** A database from a newer version is refused unchanged, also by `satchel status`, with a message that says a newer Satchel made it. `satchel status` changes nothing about one from an older version either, and says that `import` or `watch` updates it.
- **AC-A11** `satchel watch` imports what arrives, including a sidecar that arrives after its archive. It stops on SIGINT or SIGTERM by claiming no more jobs, waiting for the running ones, releasing the lock and exiting 0. A second signal exits at once. A fatal error of the job runner exits 1. A scan that fails is printed and tried again, and never ends the process. Scans that changes cause leave a pause as long as the last scan took, at most 60 seconds. A stop also ends a scan that is running, between archives, while it waits for files to settle and while it hashes, and what the scan had recorded stays whole. A 7-Zip that is running does not get the terminal's Ctrl-C, and ends when Satchel ends, also when Satchel is stopped by SIGHUP or SIGQUIT, which end it at once. On Windows the stop that waits is Ctrl-C alone, and 7-Zip ends with Satchel after Ctrl-Break and after a kill as well.
- **AC-A12** An import that was started 3 times and interrupted each time fails at the next start with "The import was interrupted 3 times." Its folders and its pack are then as after any other failure, and `retry` imports it. If its rows were already written, it is finished instead. A late sidecar is refused in the same way, until it changes or a person uses `apply-sidecar`.
- **AC-A13** `satchel import` prints at most 20 warnings below each archive and how many more there are, and `satchel status <id>` prints all of them with the path, state, reason and pack. A held archive names the pack that it may update and how many of its files are the same there, `import` says what to do about it, and an ignored archive can still be imported.
- **AC-A14** `satchel status` lists the loose files and the unreadable folders of `downloads/` as they are now. It writes nothing and needs no lock, and without the library it says so and shows the rest.
- **AC-A15** `satchel watch` says how many warnings an import had and how to read them. It tells each loose file, unreadable folder and unreadable pack folder once, and again only after it was gone.
- **AC-A16** A request whose `Host` is not `localhost`, an IP address or the host of `PUBLIC_BASE_URL` gets 421, whatever it asks for, with a message that names `PUBLIC_BASE_URL`. One that has not the form of a host gets 400.
- **AC-A17** A request from another site changes nothing. Every route that changes something answers 403 to one without `Sec-Fetch-Site: same-origin` or the `Origin` of Satchel itself, and 415 to a body that a form can send. Every route that reads answers 403 to one with `Sec-Fetch-Site: cross-site`. No answer has a CORS header.
- **AC-A18** While a pack of 20,000 files is imported, a request for shelves is answered within 250 ms at the 95th percentile.
- **AC-A19** No file from a pack runs as a page of Satchel. HTML, SVG and every other type that a browser could run are downloads, every file is sandboxed, and a file that only has the name of an image is never read as anything else.
- **AC-A20** A sidecar whose archive is not there is listed by `import` and `status` under "Sidecars that wait for their archive", and told once by `watch`, and never as a loose file. Once the archive arrives, it is applied and no longer listed.
- **AC-A21** `satchel status | head` ends without an error message and exits 0. An import whose output nobody reads any more is finished all the same.
- **AC-A22** `satchel serve` imports what arrives and answers requests at the address that it prints. A signal ends the server, the watcher and the runner and exits 0. When its port is taken, it imports nothing, names `BIND` and exits 1. When the search index has to be built first, it says so.
- **AC-A23** After 5 wrong passwords within a minute, an address gets 429 for the right one too, and another address can still log in. A session ends after 30 days and when the password changes, and a cookie that was made or changed by somebody else is none.
- **AC-A24** `libraryVersion` is another one after files of a pack are found missing or back, after an archive moved, failed, was held, tried again or released, after a sidecar was applied, restored, refused, listed or is settled, after a license copy was saved, asked for or could not be saved, after a dismissal, and when a job ended. A scan that finds nothing new leaves it.
- **AC-A25** The address of a page gives the app, with `UI_PASSWORD` set also without a session. Any other address gets 404. Every answer says which sources a page may use, hides where a link came from, and forbids guessing a type. A file with a hash in its name may be kept for a year, and the page itself never.
- **AC-A26** `satchel serve` without the built pages exits 1 with a message that names `npm run build`, and creates no file.
- **AC-A27** Hidden files among the built pages change nothing. Any other file of an unknown type stops `satchel serve` with a message that names the file and `npm run build`.

## 3. Data Model

The pack is the unit of purchase and license. The asset is the unit people and agents search. The file is the unit on disk.

| Table | Holds | Key columns |
| --- | --- | --- |
| `collections` | Top-level grouping | name, slug |
| `vendors` | Who packs are from | name, slug |
| `packs` | One purchased or downloaded pack | collection_id, vendor_id, name, slug, description, source_url, version, root_path, status, ready_at (when it last became `analyzed`), revision (another number after each change of what a review accepts, §10), license_id, license_state, entitlement_id, confirmed_copy_id (§7.1) |
| `archives` | Every archive or folder seen in `downloads/` | path, sha256, size, first_seen_at, state, error, report, sidecar_path, sidecar_sha256, sidecar_pending, sidecar_listed (the content that was listed), sidecar_noted_at (when a sidecar was last listed, refused or applied), sidecar_error, sidecar_trust (what is known about the claims of the applied sidecar, §6.4), sidecar_claims_at (when they were lowered), sidecar_writing, sidecar_hidden and sidecar_replaced (what an export is about to put there, where it is until then, and what it replaces, §6.5), failed_at, pack_id, possible_update_of, held_files and held_same_files (§5.1) |
| `archive_copies` | Files and folders in `downloads/` with the content of an archive at another path (§5.1) | path, kind, sha256, size, mtime_ms, file_count |
| `assets` | A logical item made of one or more files | pack_id, name, kind, description, style, status, primary_file_id, license_id (override), license_state and confirmed_copy_id (for the override), preview_path, grouped_by (`human` when a person split or merged it) |
| `files` | Every extracted file | pack_id, asset_id, rel_path, sha256, size, mime, width, height, duration_ms, frame_count, frame_index, form, missing, gone_at (when it was last found missing) |
| `tags`, `pack_tags`, `asset_tags` | Tag vocabulary and assignments | category; source and confidence per assignment |
| `provenance` | Who set each field and how | entity, field, source, actor, confidence, evidence, set_at, accepted_at |
| `proposals` | Suggested changes awaiting review | entity, payload, actor, confidence, evidence, state |
| `licenses`, `license_terms`, `term_definitions` | Licenses and their terms | §7 |
| `license_copies` | Saved copies of license texts (§7.1) | license_id, source, url, file_id, sha256, media_type, text, taken_at, taken_by |
| `license_copy_attempts` | The last visit to a license's page and how it ended | license_id, url, state (`saved`, `unchanged`, `refused`, `failed`), reason, tried_at |
| `inbox_dismissals` | Inbox items that a person dismissed (§11.1) | item_key, fingerprint |
| `preview_failures` | Why a preview could not be made (§8) | content_key, reason |
| `entitlements`, `license_evidence` | A person's grant of a license, and the proof | §7 |
| `policies` | Named rule sets | name, rules, allow_unconfirmed, is_default |
| `projects`, `project_assets` | Game projects and the assets fetched into them | name, path, policy_id; fetched_at, actor |
| `former_names` | Names that a person took away from a collection, vendor, tag or license (§3.1) | entity, name_key, target_id (null for a removed tag) |
| `events` | Local event log | type, actor, entity, payload, ts |
| `users` | One implicit owner in v1 | display_name, role |
| `jobs` | Background queue | type, payload, next_payload (one more run after the running one), state, attempts, error |
| `asset_search` | What searches filter and sort by, one row for each asset (§8) | row_no, asset_id, pack_id, kind, status, license_id (the one that applies), license_state, name_key, has_preview |
| `assets_fts` | FTS5 index without stored text, whose rowid is `row_no` (§8) | name, tags, description, pack (with its collection and vendor), paths |

**Asset kinds** → `sprite`, `spritesheet`, `tileset`, `background`, `icon`, `texture`, `material`, `model`, `animation`, `hdri`, `audio_sfx`, `audio_music`, `font`, `ui`, `vfx`, `shader`, `other`.

**Pack and asset statuses** → `staged`, `imported`, `analyzed`, `reviewed`, `ignored` (§5.2).

**Provenance sources** → `human`, `agent`, `importer`.

**Protected fields.** A field is protected when its latest value came from a person, or when a person accepted it. Values applied by auto-accept are not protected.

**Pack status.** Once a pack has assets, its status is that of its least advanced asset that is not ignored. Setting a status on a pack sets it on those assets.

### 3.1 Editing

A person can change everything that describes the library. What a file is, such as its size, its path and its hash, is read and not edited.

| What | Fields |
| --- | --- |
| Asset | name, kind, description, style, tags, its own license or that of the pack, main file |
| Pack | name, vendor, collection, description, source address, version, tags, license, entitlement (§7) |
| Collection, vendor | name |
| Tag | name, or remove it from everything |
| License | name, version, publisher, SPDX id, address, credit text, all terms with their notes (§7), saved copies (§7.1) |
| Policy | §7 |

- **What a person writes** has the source `human` and is protected. That holds for a field that they emptied too, so nothing fills it again. A field that the person did not change keeps its value and its provenance. Saving without a change writes nothing.
- **Accepting** → an edit can also name a field with the value that it has. The person then accepts what an agent or the importer gave. It keeps the record of who gave it and is protected from then on (§3). A value that nobody gave, such as an empty one or a main file that only the rules chose, and one that a person gave stay as they are. A review accepts such a main file too (§10). Accepting tags accepts the list as a whole. An asset can also be accepted as set aside, or as not set aside. A pack has the status of its assets, so that is accepted at them. It is no review and no confirmation of a license.
- **An edit is whole** → all of its fields are checked and written in one transaction, with one event and the index of the search. It names the revision that was shown, and is refused when that is another one now. Nothing is written over a change that the person did not see. This revision covers the fields that the form shows and nothing else, so a new preview, a missing file or a review refuses no edit. One edit follows the other. While a large collection, vendor or tag is changed, another edit waits, for some seconds in a large library, and is then done, or refused when the first one changed what it is about. Reading never waits for an edit (AC-D12).
- **Values** → have the limits of a sidecar (§6) and are cleaned in the same way. An empty text is none. The name and the kind cannot be empty, and a name needs something that can be seen. So does any other value on one line that is not empty. A sidecar with such a value gives none. A merge can leave an asset more tags than a person could type (§5.4). Such a list can be saved when no tag in it is new.
- **Main file** → is one of the files of the asset. The one that a person chose or accepted stays as long as the asset has it. When it leaves, the rules choose again.
- **Names** → a collection, vendor, tag or license whose name is taken, compared without case and spacing, is refused, except that a tag, a collection or a vendor can be merged with the one that has the name, when the person says so. A merge names the one that the person saw, and is refused when that has another name by now or is gone. Packs and assets can share a name. A tag that nothing has holds no name.
- **Former names** → after a person renamed or merged a collection, vendor, tag or license, a sidecar that still has an old name means the one that has the new name, however often it was renamed. For a license that counts only when neither its slug nor a present name is found, and the rules of §6.4 stay as they are. A tag that a person removed comes back by no sidecar, also not with a pack that is imported later. When a person uses an old name again, it means what they made with it from then on. So a removed tag that a person typed again is a new one, also for sidecars, even when the person takes it away from the asset later. The former names of a collection or a vendor are gone with it, when its last pack leaves it. An address of the library or of a pack with a former name of a tag leads to the tag as it is called now, unless another tag has that name by now.
- **Collection and vendor** → a pack names one of each that exists or a new one, or none. Names that differ only in case and spacing are one, with the spelling that it has already. One without packs is gone, whoever took the last one away. No folder on the disk moves (§4). Only a person renames or merges one, and that is no change that a review has to see again, but another vendor or collection of a pack is (§10).
- **Older libraries** → earlier versions kept the vendor of a pack as a text. The first start makes vendors of these texts. Those that differ only in case and spacing become one, with the spelling that most packs have, and of those that equally many have the one of the pack that was added first. Nothing else changes: no provenance, no revision and no dismissal.
- **Tags** → an asset shows those of its pack apart from its own, and only its own are edited there. A new tag is added by typing it. Renaming or removing one changes every pack and asset that has it. Removing names the number of assets that was shown, and is refused when it is another one now, because no sidecar brings the tag back. The list that a person edited is theirs as a whole, so no sidecar adds to it or takes from it. When a sidecar groups two assets with such lists, the asset that stays keeps its own, and a warning names the other. A tag that stayed in it keeps the record of who gave it.
- **License** → giving a pack or an asset another one makes its state `proposed`, as in §7. A curated license gets a local copy with the first edit, as for its terms. A new address asks for its page once more, also when there is a copy, and the last visit is forgotten, because it was to another page. An asset can also go back to the license of its pack, and then has the state that this has there. A pack can also go without a license, which makes its state `unknown`. No sidecar replaces any of these choices, and a confirmation is never taken along to another license.
- **Ignored** → a person can set an asset or a pack aside, and take it back as `imported`. A pack sets all of its assets aside, and takes back those that were set aside with it. When none were, it takes back those that the import did not set aside itself, and when there are none of these either, all of them. Whether a person accepted what the import did makes no difference there. What was taken back is new again, so a sidecar can raise its status, but not set it aside once more. That holds also when the assets of a pack are taken back one by one, and for an asset that a person accepted as not set aside. A pack without assets has nothing to set aside, so it refuses both.
- **Status** → an edit changes no other status. Only a review does that (§10).

### 3.2 Acceptance criteria

- **AC-D1** Ids are ULIDs. Every table carries `created_at`, `created_by`, `updated_at`, `updated_by`. `assets_fts` is an index and not a table, so it has neither.
- **AC-D2** A file that disappears from disk is flagged `missing`, never deleted, and the flag clears when it returns.
- **AC-D3** Files with equal hashes in different packs stay separate rows and are reported as duplicates.
- **AC-D4** A write from an agent or the importer never overwrites a protected field.
- **AC-D5** Paths are stored with `/` separators, and the library opens on Windows, macOS and Linux.
- **AC-D6** A person can change each field of the table in §3.1, and after a rescan, a late sidecar and a regrouping it is as they left it, also when they emptied it.
- **AC-D7** An edit of something that changed since it was shown changes nothing and is refused, and so is one with a field that is not valid, however many others are.
- **AC-D8** An edit finds the new words in the search at once and the old ones no more, also for all assets of a renamed collection, vendor or tag.
- **AC-D9** Saving what a person gave or accepted once more writes nothing. A field that the edit does not name keeps its provenance.
- **AC-D10** A collection, vendor or tag can take the name of another one only by a merge that the person asked for. Afterwards each pack or asset has it once. A merge with one that was renamed or removed meanwhile changes nothing, and is no renaming either.
- **AC-D11** Only a person can edit, and each edit writes an event that names its fields.
- **AC-D12** While a collection, vendor or tag with 100,000 assets is renamed, merged or removed, every request that only reads is answered without a wait of a second, and finds the old state until all of it is changed. An edit that comes meanwhile waits until then, and no time limit ends it. It is done afterwards, or refused when the change was about the same thing.
- **AC-D13** A collection and a vendor are gone with their last pack, after an edit and after a sidecar. No edit moves a folder.
- **AC-D14** A sidecar that names a collection, vendor, tag or license as it was called before a person renamed or merged it gives the pack the one with the new name, and it brings back no tag that a person removed. A person can use the old name for a new one.
- **AC-D15** An asset that gets a license of its own has it as `proposed`, also when the pack has the same one confirmed, and one that goes back to its pack has the state of the pack. No late sidecar changes either.
- **AC-D16** A pack that was set aside and taken back has the same assets in the search as before. Those that the import or a person had set aside alone stay aside, also when a person accepted it.
- **AC-D17** A refusal names each field that is not valid, all of them at once, and a name that is taken comes with what has it.
- **AC-D18** The suggestions for vendor, style and collection begin with the typed text, without regard to case and spacing. They are at most 20, the most used first. Those for a pack and a license have a word that begins with it, and come with the id and the number of assets that a filter by it finds.
- **AC-D19** An edit that names a field with its present value marks it as accepted and keeps who gave it. No value, no status and nothing in the search changes. Neither a later sidecar nor an agent replaces it. That holds also for a main file that a sidecar chose, and for what is set aside or not. An asset accepted as not set aside can still get a higher status.
- **AC-D20** An edit with more than 100 tags is refused, unless every one of them is there already.
- **AC-D21** A late sidecar that names a curated license leaves a pack or an asset at the local copy of it that a person edited, with no warning.
- **AC-D22** A tag that more or fewer assets have than were shown is not removed, and the refusal says both numbers.
- **AC-D23** A library whose packs have their vendor as a text gets vendors at the next start. Equal texts but for case and spacing are one, under the most frequent spelling. No other value, no provenance and no revision of a pack changes, nothing waits for a review again, and what was dismissed stays so.

## 4. Library Layout

```
<LIBRARY_ROOT>/
  downloads/                          every archive ever imported, original filenames, never moved
    <archive>.satchel.json            optional sidecar (§6)
  <collection-slug>/<pack-slug>/...   extracted files, original internal structure kept
  .satchel-tmp/<archive-id>/          what a running import works on, gone when it ends (§5.3)
  .satchel-tmp/uploads/<upload-id>/   what a browser is sending, gone when it is added or dropped (§11.3)
```

Satchel owns this layout. It never writes to, renames or deletes an archive. It adds what a person uploads to `downloads/`, and only under names that are free there. A pack with no collection goes under `unsorted/`. Changing a pack's collection or name later changes metadata only → its folder does not move. To have packs land in their collection's folder, copy sidecars in before or together with the archives. A collection whose name differs from an existing one only in case or spacing is the same collection.

## 5. Import

### 5.1 One path in

Archives and folders arrive in `downloads/` by web upload or by copying them in. Both take the same path, and nothing in the product recognizes a particular vendor, store or index format.

**What counts as a pack.** Each archive is one pack, at any depth in `downloads/`. A folder is one pack, unless everything in it is archives, sidecars, junk or more such folders. Then it only organizes, and each archive inside is its own pack. A folder that has its own sidecar is always one pack. Sidecars inside a folder that is one pack are files of it and are not applied, also when their archive or folder is beside them. The import then has one warning for the pack, with how many there are, the first 3 names and what to do: put what they belong to into `downloads/` on its own, or take the loose files out and rename the folder (AC-I40). Something can be added while `downloads/` is listed, and then the list can have the folder and not the sidecar that was there before it. So Satchel looks for the sidecar on the disk before it decides what a folder without one is. Loose files at the top level are not imported, and `import`, `watch` and `status` tell them. A sidecar with nothing of its archive's name beside it is no loose file. It is listed as a sidecar that waits for its archive. An original that an export kept (§6.5) is passed over like a hidden file.

**What a folder is, is decided once.** A folder that holds a recorded archive or folder pack at its recorded path, at any depth, stays an organizer whatever is added to it, also a sidecar. Its loose files are listed like those at the top level, and each of its other subfolders is decided on its own. A folder that is recorded as a folder pack stays one, also when only archives are left in it. So nothing that is imported can become a part of another pack. To have a folder decided again, a person renames it.

**What is new.** Satchel decides by content hash, never by filename. A folder's hash is computed over its sorted relative paths and file hashes. A file still being copied is not picked up until its size has been stable for a short settle period. A copy of a known archive at another path is no second pack. It is read once, and then only when it changes or when its original is gone, because then it may be where the archive moved to.

**What is tried again.** An import that failed only because its archive was missing, or changed between the scan and the import, is queued again when a scan finds its content. Any other failure waits for a person to retry it, or for new content at the same path. So does an import that was interrupted 3 times (§2).

**What cannot be read.** A folder or archive that the disk refuses to read is reported, and everything else goes on. A folder is left out as a whole when an unreadable subfolder hides whether it is one pack or several. An imported pack that cannot be read keeps its `missing` flags. When `LIBRARY_ROOT` itself is absent the scan fails, so an unmounted disk never flags a whole library as missing.

**Possible updates.** An archive with a new hash is a possible update when an existing pack's archive has the same filename, or a filename that differs only by a version or date, or when more than half of their files have the same path and size. Paths alone are not enough, because numbered icon packs often share every path. A plain number such as `vol1` and `vol2` is not a version. A person chooses to import it as a separate pack or to ignore it, for one or many at a time. To help with that, a held archive remembers how many files it has and how many of them are in that pack with the same path and size, also when only the filename matched. An archive inside it counts as one file if it was held before it was extracted. The numbers go when the archive is no longer held. Before a folder is held, its content is hashed once more. A file that was renamed in it since the scan changes neither its size nor its time, and the folder would otherwise be known by a hash that is not its own. When the hash is another one, the import fails as changed, and the next scan records the folder as it is. An archive that was held by a version without them has none, and then nothing is said about it. Replacing a pack's files in place is not in v1. An archive with its own sidecar is imported without waiting, and is still flagged. Only a sidecar that can be used speaks for its archive → with an invalid one the archive waits like any other, and the sidecar is listed with its error.

### 5.2 Status flow

1. **`staged`** → an unknown hash appeared. A pack row exists.
2. **`imported`** → files are extracted, cataloged and grouped, and previews are queued.
3. **`analyzed`** → an agent called `mark_analyzed`, or a sidecar said so. `mark_analyzed` never lowers a status.
4. **`reviewed`** → a person reviewed the asset or accepted what was proposed for it, or auto-accept applied it (§10). Editing a field is no review (§3.1). License confirmation is a separate action.
5. **`ignored`** → files that are not assets, such as `Thumbs.db`, store shortcut files, and text notes like readme and license files. Indexed, but hidden from search. macOS archive leftovers (`__MACOSX`, `._*`, `.DS_Store`) are not extracted at all.

### 5.3 Extraction and cataloging

Extraction rejects absolute paths, parent traversal, symbolic and hard links, and paths that are over-long or over-deep (more than 1,024 characters, 250 bytes in one part, or 32 folders), and enforces the limits in §2.2. The limits count bytes as they are written. Work on inner archives that later fail still counts, up to twice the limit. Every folder that is created, and every 7-Zip entry that is read only to skip it, counts the same way, the folders already when an archive is listed. 7-Zip output is read as a stream and checked before anything is written, so 7-Zip never writes to disk itself. The folder it runs in holds nothing but a link to the archive, and is in the system's temporary folder, because a library's disk may not support links. On Windows, where links need extra rights, the folder is empty and 7-Zip gets the full path of the archive, in which no name can hold a wildcard. Extraction goes to `.satchel-tmp/<archiveId>` in the library, from where the pack's folder is renamed into place when complete, and the rows are written after that in one transaction. An archive found inside an archive is staged there as well, so it needs room on the library's disk and none in the system's temporary folder. What a killed import leaves there is removed when its archive is next imported or fails. The folder of 7-Zip that a killed import leaves in the system's temporary folder is removed when a command that changes the library next starts, once it holds the library lock. Other programs use that place too, so it goes only when it has the name that Satchel gives, belongs to the same user, and holds nothing but a link with the name that Satchel gives, to something in the `downloads/` or `.satchel-tmp/` of this library. A library inside the folder of another one is not touched by it. An empty one, which is all there is on Windows, does not show whose it was, and goes when it is older than a day. Any other folder is left alone. If everything except junk such as `__MACOSX` sits inside one wrapper folder, that folder is dropped. An archive inside an archive is extracted into a folder named after it, up to two levels deep, under the same limits, and the inner archive file is then dropped because the outer one is kept. An inner archive that cannot be read stays as a file, with a warning. Entry names are read as UTF-8 when flagged or valid, otherwise as CP437. Characters that Windows does not allow in a name become `_`, and two entries whose names differ only by case, including a file and a folder with the same name, both survive, the second with a `~2` suffix.

**Recovery.** An import interrupted at any point is completed by running it again. Before the rename, Satchel puts a marker file `.satchel-import-<archiveId>` into the folder. It lists the relative path and size of every file that the import put there, and it is removed once the rows are written. A later run removes the folder of an unfinished import only when the marker is a regular file of at most 64 MiB that can be read as such a list, and the folder holds nothing beyond that list, with equal sizes. What cannot be read proves nothing. In any other case a person may have used the folder, so Satchel leaves it alone, removes at most the marker, gives the pack the next free name, and names the folder in a warning in the import's report, if it is still there and not the pack's own by then. If the marker cannot be removed after the rows are written, the import is still a success, with a warning, and a later scan or job removes it. A pack that itself holds a file with its marker's name fails with that reason.

**Flushing.** What the rows describe is on the disk before they are written, so that a power loss cannot leave a recorded pack with short or empty files. The order is fixed → the contents of every extracted file, then the marker and every folder of the pack, then the rename, then the folder that the pack was moved into and the library's root, where that folder may be new, and last the rows. Files are flushed a few at a time. A file that cannot be flushed fails the import like a write error. A folder does too, unless the system cannot flush folders at all. That is so on Windows, where Node can open a folder but the system refuses to flush it (`EPERM`), and on file systems that answer that they do not support it (`EINVAL` or `ENOTSUP`), as some network and container mounts do. There the names of the files are as safe as the file system's own journal makes them, and their contents are flushed all the same.

Every file gets a hash, size and MIME type, plus dimensions, duration and frame count where they apply. Files whose names look like a license are recorded as `license_evidence`. They never set a license. Such a name starts with `license`, `licence`, `eula`, `terms` or `copying`, or has `license`, `licence`, `licenses`, `licences`, `eula` or `copying` as a word anywhere, as in `Pack_License.txt`. The file has no extension or is a text, Markdown, HTML, RTF, PDF, Word or OpenDocument file, so `license-plate.png` is none. Names are judged at import, so a pack that is in the library already gets no new evidence when a later version of Satchel knows more names. Text and shortcut files are also read for web addresses, which are kept as evidence for the pack's source and license. So is a license file without an extension, such as `LICENSE`, when it is text. Many packs ship a license file that holds only a link. Reading a file's content is bounded in size and, for audio, in time. A file that exceeds a limit is cataloged with a warning.

**What an archive can make Satchel remember.** A small archive can name far more than it holds, so everything that is kept of a file's content has a limit. At most 50 different web addresses are kept for one file and 500 for one pack. At most 10,000 images are read of one model, and at most 100,000 references from models to files of the pack are kept for one pack, which is more than a real model or pack of models has. Reading stops at the limit of a file, so memory stays bounded as well. The report has one warning for addresses and one for references, however many were left out. A report holds at most 1,000 warnings and then says how many more there were. Wherever warnings are counted, the number is the true one, with those that were left out.

### 5.4 Grouping

Grouping turns files into assets by general rules that read only names, folders, dimensions and file contents.

1. **Sidecar groups** (§6.1) win over every other rule.
2. **Sheet with its data** → an image and a JSON, atlas or XML file of the same base name in one folder.
3. **Model with its textures** → textures a model file references, or that share its base name.
4. **Animation frames** → three or more images form one `animation` asset when all of these hold.
   - They share a folder, extension, pixel size, and name apart from a trailing number.
   - Their numbers are consecutive. A number longer than nine digits is an id or a timestamp, not a frame number.
   - An animation word (for example walk, idle, attack, explosion, frame, sequence) appears in the shared name or in either of the two nearest folders. The word list is one constant in the code.
   - When the path names icons, only an explicit word (animation, sequence, frame) counts, because `VampireAttack_1.png` in an icon folder is one of several icons.
5. **Same item in several forms** → files whose paths are equal once these are ignored: the extension, a folder naming a format (`PNG`, `PSD`), a folder naming a shadow version (`shadow`, `without_shadow`), a folder naming a background version (`without background`, and `background` beside it), and a folder or name suffix giving a size (`64x64`, `32px`, `2x`). The largest image is the primary file. Each file keeps a label for its form. Two files in the same form are never one asset.
6. Any other file is its own asset.

A numbered run without an animation word is not grouped, because numbered icons and tiles look identical to frames by name. `inspect_pack` lists such runs as candidates, so an agent can propose the grouping. A person can split or merge groups in the UI.

**Split and merge.** Only a person can split an asset or merge assets. Both happen in one transaction with the search index and the status of the pack, record one event, and mark every asset that they touch as grouped by a person. No later rule, scan or sidecar changes the files of such an asset (§6.3). A request names the revision of each asset as the page showed it. The revision covers the asset's files with their order and main file, its values and who wrote or accepted them, its own tags, its status, and the license that applies with its state. When one of them is another by now, nothing changes and the answer is 409.

- **Split** → takes some files of an asset, but neither none nor all of them, and makes a new asset of them with the name that the person gives. The old asset keeps its id and everything that was written about it. The new one starts with the same description, style, tags, status and license, each with the record of who gave and who accepted it, because all of that was said about its files too. To take an asset apart into single files, a person splits it several times.
- **Merge** → puts the files of other assets of the same pack into one that the person chose. That one keeps its id and its name. The others are gone, and their ids answer 404 with the hint that the asset may be a part of another one. An answer can be lost on its way. So when the last split or merge of the asset was a merge of exactly the same others, the request is answered with what that one did, and changes nothing.
- **Order** → frames stay frames and are numbered from 0 without a gap. When assets are merged, all files together become one animation in the order of their numbers if they are one series → three or more images of one folder, extension and pixel size, whose names differ only in a trailing number, when no number is missing or when one of the assets was an animation before. An animation word is not needed, because the person has said what belongs together. Otherwise the frames of the chosen asset come first and those of the others follow in the order of the request, and a file that was no frame does not become one. A single file that is left is no frame.
- **Main file** → an animation is shown by its first frame, unless a person or a sidecar chose another one that it still has. Any other asset keeps its main file as long as it has it. Otherwise it is the main file of the first group that the rules see in its files, of which those without a kind come last.
- **Kind and first name** → the kind is derived again from the files. While the rules give the files the same kind as before, the one that somebody wrote stays. When they give another, it replaces the old one, also that of an agent, except on the old or chosen asset when a person wrote or accepted it there. A name that nobody but the import gave is derived again when a split takes the main file away.
- **Values in a merge** → a description or style that a person wrote, emptied or accepted moves to the chosen asset when no person decided about it there. One with a text goes before an empty one. One that anybody wrote also moves there when the chosen asset has none. The first asset in the request wins. It keeps the record of who wrote it. What a person wrote or accepted and the merged asset does not have afterwards, such as the name of an asset that is gone, is told in the answer, at most 50 values and how many more there are, and the event keeps all of it.
- **Tags in a merge** → the asset has the tags of all. When several have the same one, it is the person's if a person gave it to any of them. When a person edited the list of the chosen asset, it takes only the tags that a person gave to the others, because nothing else may fill that list.
- **Status in a merge** → the lowest, as for the groups of a sidecar (§6.3). When that takes back a person's review, the answer and the event say that the asset must be reviewed again. An `ignored` that a person gave and that is gone is among the values that are told.
- **License in a merge** → the rules of §6.3 hold. Assets under different licenses are not merged, and no license at all is different from any. The refusal names the licenses. The state is the lowest among them, so a confirmation only stays when every file had one. When one is taken back, the answer and the event say that the license must be confirmed again. When they were confirmed with different saved copies, the oldest one is recorded, and none if one of them was confirmed without a copy, because nobody confirmed all files with the newer text. A split keeps the license, its state and the copy for both parts, as it keeps the status, so it never takes back a review or a confirmation.
- **Previews** → are found by the content of the files (§8), so neither a split nor a merge can leave an old picture. A picture that a browser took shows a model with exactly these files, so a model whose files changed asks for a new one. The old one is used again when the same files are together again.

### 5.5 First name and kind

The importer gives every asset a starting name and kind, so a library is usable before any agent or person looks at it.

- **Name** → the file name split into words, without a leading number or file extension. When only a number is left, the nearest meaningful folder comes first, as in "Magic Books 12". An animation named only for its motion also gets the nearest meaningful folder, as in "Zombie 3 Death".
- **Kind** → from the file type where that settles it (audio, fonts, models). For images, from general words in the path and then the pack name (tileset, background, icon, UI, sheet), then from the dimensions. A word after "with", "without" or "no" does not count, and map words such as "normal" count only at the end of a file name. `other` when nothing fits.

Both have `importer` provenance, so agents and sidecars can replace them.

### 5.6 Acceptance criteria

- **AC-I1** An archive with an unknown hash is imported. The same archive renamed, moved or copied again creates no second pack.
- **AC-I2** An archive whose name or file list closely matches an existing pack but whose hash differs is flagged as a possible update. It waits for a person unless it has its own valid sidecar.
- **AC-I3** An archive with a traversal path, a link entry, or over a limit fails with a specific reason, leaves no extracted files, and can be retried.
- **AC-I4** Extraction interrupted halfway leaves no partial pack folder.
- **AC-I5** `Walk_00.png` to `Walk_23.png` of one size become one `animation` asset with 24 ordered files. `icon1.png` to `icon48.png` in `Icons/` stay 48 assets.
- **AC-I6** A gap in the numbers, or a change of pixel size, splits a run.
- **AC-I7** An archive still being copied is not imported until the copy finishes.
- **AC-I8** Importing a pack by upload and by copying it in gives identical packs, assets, files and groups.
- **AC-I9** A failed import shows its reason in the Inbox and does not block other imports.
- **AC-I10** A person can split a grouped asset into its files and merge assets into one. Both survive a rescan.
- **AC-I32** A split of no file, of all files or of a file that the asset does not have is refused. So is a merge of an asset with itself or with one of another pack. Nothing changes then.
- **AC-I33** A split and a merge that name another revision than the asset has get 409 and change nothing, for each of the assets in a merge. Only a person can do either.
- **AC-I34** After a split both assets have the tags, description, style, status and license that the whole had, with the same records of who gave and accepted them.
- **AC-I35** After a merge no tag of a person is lost and it stays a person's, and no other tag is lost unless a person edited the list of the chosen asset. A value that a person wrote or accepted is on the asset, or is named in the answer and kept in the event. Both also say when a review or the confirmation of the license was taken back.
- **AC-I36** Merging `Crystal1.png` to `Crystal12.png` gives an `animation` in the order of the numbers. A frame that was split off goes back to its place when it is merged again.
- **AC-I37** The id of an asset that was merged into another one gets 404 in plain words, on every route.
- **AC-I38** Splitting and merging an asset of 5,000 files, and merging 5,000 assets of one file, each take less than 5 seconds.
- **AC-I11** `downloads/bundle/` holding only archives gives one pack per archive. The same folder with a sidecar, or with loose images in it, gives one pack.
- **AC-I12** `pack-vol1.zip` and `pack-vol2.zip` are not flagged as updates of each other.
- **AC-I13** An archive with one wrapper folder beside `__MACOSX/` is unwrapped the same as one without `__MACOSX/`.
- **AC-I14** `SkillsIcons/VampireAttack_1.png` to `_4.png` stay four assets. `Icons_Animation/Crystal1.png` to `Crystal12.png` become one.
- **AC-I15** `PNG/shadow/5.png`, `PNG/without_shadow/5.png` and `PSD/5.psd` become one asset with three labeled files.
- **AC-I16** Every imported asset has a name that is not only a number, and a kind.
- **AC-I17** A web address in a pack's text file appears as evidence, and changes neither the license nor its state.
- **AC-I18** Two unrelated packs with identical file paths but different file sizes are not flagged as updates of each other.
- **AC-I19** `Hero.png` and `hero.png` in one archive both survive import on a case-insensitive disk.
- **AC-I20** A collection named "Downloads" never places packs inside `downloads/`.
- **AC-I21** A corrupt image or audio file is cataloged with a warning and does not fail its pack. An empty or password-protected archive fails with that reason.
- **AC-I22** `PNG/background/5.png` and `PNG/without background/5.png` in an icon pack become one `icon` asset with two labeled files. `Background/Day/1.png` with no such twin stays a `background`.
- **AC-I23** A person's folder at a pack's destination is never removed or changed, even when the pack's import crashed, failed or is running. The same holds for a pack folder of an unfinished import once a person has added anything to it or changed a file's size. Only Satchel's own marker is removed from it, and the report names the folder.
- **AC-I24** At most 50 addresses of one file and 500 of one pack become evidence, and the models of a pack keep at most 10,000 references each and 100,000 together. One warning for each kind says that something was left out. A report holds at most 1,000 warnings and says how many more there were. A pack with 1,003 warnings counts 1,003 in `import`, `status` and `watch`, and the line about the 3 that were left out is not one of them.
- **AC-I25** After `bundle/a.zip` is imported, adding `b.zip` and `readme.txt` to `bundle/` gives one new pack for `b.zip`, changes nothing about the first, and lists `bundle/readme.txt` as loose. A folder pack that loses its loose files stays one pack, and the archives left in it become no packs of their own.
- **AC-I26** A copy of a known archive that looks as it did when it was read costs a scan no read and no wait. When the original goes away, the copy is found as moved.
- **AC-I27** An archive inside an archive is staged in `.satchel-tmp/<archiveId>` of the library and never in the system's temporary folder. After the import nothing of that folder is left, also when an earlier run was killed.
- **AC-I28** Before an import writes its rows, it flushes the contents of each extracted file, then each folder of the pack, and after the rename the folder that the pack was moved into. The reservation of the pack's folder is on the disk before the rename, and the rows are before the marker is removed. When a file cannot be flushed, the import fails with the reason, leaves no extracted files and can be retried. A system that cannot flush folders does not stop an import.
- **AC-I29** The folder that a killed 7z or rar import left in the system's temporary folder is gone after the next start on that library. One that holds anything else, belongs to another library, or is empty and less than a day old stays as it is, and `status` removes nothing.
- **AC-I30** `Pack_License.txt` and `License.docx` are recorded as evidence for the license, and `license-plate.png` is an asset.
- **AC-I31** A folder in which a file was renamed after the scan is not held under its old hash, whether its name or its files match a pack. It fails as changed, the next scan decides again, and another folder with the first content still becomes a pack.
- **AC-I40** A folder that is one pack and holds, at any depth, sidecars with their archive or folder beside them gets one warning that says how many were not applied, names at most 3 and says what to do. Both ways that it names give packs with those sidecars. The warning shows in the Inbox and the commands like any other.

## 6. Sidecars

A sidecar is a JSON file that carries a pack's metadata. Satchel exports sidecars and imports the same format, so it serves backups, moving a library, and bringing in metadata from any other tool. A pack imported with a sidecar needs no agent analysis.

A sidecar sits beside its archive as `<archive filename>.satchel.json`, or is uploaded together with it. The JSON Schema is generated from the zod schema and published in `docs/sidecar.schema.json`.

```json
{
  "format": "satchel-sidecar",
  "version": 1,
  "archive": { "name": "forest-tiles.zip", "sha256": null },
  "provenance": { "source": "agent", "actor": "my-indexer" },
  "pack": {
    "name": "Forest Tiles",
    "description": "Hand-painted forest tiles.",
    "vendor": "Example Studio",
    "collection": "Tilesets",
    "source_url": "https://example.com/forest-tiles",
    "version": null,
    "status": "analyzed",
    "tags": ["forest", "tileset"],
    "license": {
      "name": "Example License",
      "url": "https://example.com/license",
      "state": "proposed",
      "terms": { "commercial_use": { "value": "yes", "source_quote": "..." } }
    }
  },
  "assets": [
    {
      "name": "Oak Tree",
      "kind": "sprite",
      "description": "Large oak tree.",
      "tags": ["tree"],
      "files": ["PNG/oak.png"],
      "provenance": { "source": "agent", "actor": "my-indexer", "confidence": 0.8 }
    }
  ]
}
```

Only `format`, `version`, `archive.name` and `pack.name` are required. An asset entry also needs `files`, and may have `primary_file`, `standalone`, `style`, `status` and `license`. A pack may have an `entitlement`, and a license a `slug` and `copies`, at most 50, each with its `text` of at most 2,097,152 characters and optionally its `source`, `url` and `taken_at` (§7.1). What only an export needs is in the table below. A value that is null, empty or absent says nothing. Files a sidecar does not mention go through normal grouping, and an asset it does not describe keeps what the importer derived. An exported sidecar also carries entitlements, per-field provenance and group membership, so a round trip loses nothing (§6.5).

| Where | Optional field | Says |
| --- | --- | --- |
| Sidecar | `complete` | It has all that the library has about the pack. So for a trusted restore a value that it leaves out is empty. An import does not look at it. |
| Sidecar | `origins` | A list of provenances, so that one that many values share is written once |
| Sidecar | `licenses` | Licenses in full, each once. A pack or an entry with a `license` of the same slug, or else the same name, has the details, terms and copies from here that it does not give itself. |
| Provenance | `set_at`, `accepted_at`, `evidence` | When the value was written and accepted, and what supports it |
| Pack, entry | `field_provenance` | For a field, the number of its provenance in `origins`, from 0, or null when there is no record of it. A field that is not named has the provenance of the entry, or else that of the sidecar. A field that is named and has no value was emptied, also the list of tags. `tags` and `primary_file` have a record of their own only when they are named here. |
| Pack, entry | `tag_sources` | The source and confidence of each tag that has others than the provenance of the field `tags` |
| Entry | `grouped_by` | `human` when a person split or merged the asset |
| Entry | `frames`, `forms` | The frame number and the form of each file, in the order of `files`, where they are not what the rules of §5.4 give. An import does not look at them. |
| License | `version`, `publisher`, `spdx_id`, `credit_text` | Its details |
| License of a pack or entry | `confirmed_copy` | The number of the copy that it was confirmed with, in the `copies` of the license, from 0 |
| Copy | `media_type`, `taken_by`, `sha256`, `file` | Its type and who saved it. A copy of a file that gives no text, such as a PDF, has no `text` and the `sha256` of the file instead, and its path when the file is in this pack. |
| Entitlement | `license` | The slug and name of its license, when that is another one than the pack's |

A sidecar is untrusted input. A file over 32 MiB, or one that is not a regular file, such as a symbolic link, is refused unread. One with more than 100,000 assets, 500,000 paths and tags or 100 different asset licenses, with a string over its limit, with an unknown field, or with an address that is not `http` or `https`, is refused once it is read, before anything in it is used. Control characters are removed from all of its text. A name or any other text of one line gets a space in place of a line break or tab, and descriptions, notes, quotes and the texts of licenses keep both. Nothing in a sidecar is used as a path on disk. File paths are only compared with the pack's own, and the names of the pack and its collection become folder names as plain lowercase words.

### 6.1 Entries and groups

- An entry with several files is a group → those files become that asset.
- An entry with one file describes whichever asset that file ends up in. It does not break up an animation. When several such entries land on one asset, the one for its first file applies and the rest are reported. The first file is the first frame of an animation, and the primary file of any other asset.
- An entry with several files of which the pack has only one is treated as an entry with one file.
- A file belongs to the first group that names it. A later entry that claims a file of that group is reported and not applied.
- An entry with `"standalone": true` makes its file an asset of its own. Export writes this where the automatic rules would otherwise group the file.

### 6.2 Matching files

A sidecar path is compared with the extracted files after Unicode and separator normalization. A path spelled like a file wins, and no other path can then match that file. Two spellings that are equal after the normalization are one path. Otherwise Satchel accepts a single file whose path ends with the sidecar path, or the reverse, which covers wrapper folders that another tool kept or dropped. Case is ignored only when that still leaves a single match. Anything ambiguous or absent is reported and never guessed, also not by elimination → a path that could mean several files stays ambiguous when other paths name some of them exactly, and a path whose only candidate is named exactly by another one is unmatched. Two cases are ambiguous even with a single candidate:

- Two different paths reach the same file, and neither is spelled like it.
- The path differs from the file in case or characters, and the file has a twin with a `~2` suffix or higher, which extraction gives to names that collide (§5.3). `hero.png` could then mean `Hero.png` or `hero~2.png`.

A sidecar whose `archive.sha256` is set and differs from the archive is still applied, with a warning.

### 6.3 When a sidecar is applied

- It is applied automatically once per pack → at import, or when a sidecar first appears for a pack that never had one.
- A scan notices a sidecar that appeared or changed beside an unchanged archive. One that is still being written waits for the next scan, and so does a new archive beside it. One that another program holds, so that it cannot be read, counts as still being written. Its archive waits if it is new, nothing is written about one that is already imported, and all other archives are handled as usual.
- An import reads the sidecar again, because it may have waited long in the queue. When the sidecar cannot be used, or another program holds it, the import looks again after 2 seconds, and goes on for as long as the sidecar changes between two looks, but for no more than 30 seconds of waiting. Only then is it refused, and the pack is imported without it. If it changes later, or the other program lets it go, it is applied like any late sidecar. This is part of one start of the job, so it does not count as an interruption (§2).
- A held archive that gets a valid sidecar is imported, and keeps its flag as a possible update (§5.1).
- A late sidecar is applied only while the archive beside it looks like the recorded one, in size and time. Otherwise it may belong to another archive, so nothing is applied and the next scan looks again. The same holds for `satchel apply-sidecar`, which also says so when the sidecar is the applied one already.
- An invalid sidecar is listed with its error, and tried again only after it changes. One whose application was interrupted 3 times (§2) is listed the same way.
- A late sidecar never moves a pack on disk. Everything it changes is written in one transaction.
- A sidecar that changes later is listed in the Inbox and by `satchel status`, and a person chooses to apply it, also with `satchel apply-sidecar`. Satchel remembers which content it listed, so one that changes again is listed anew, and one that did not change causes no write. A file Satchel exported itself is recognized and ignored.
- Applying never changes a protected field, lowers a status, or replaces a confirmed license. It does replace other values.
- `ignored` lowers a status too. A late sidecar sets only assets aside that are still `imported`.
- An entry for an asset without a license of its own does not replace the pack's license if a person chose or confirmed that, took it away, or took the asset back to it (§3.1). The entry's license is left out with a warning, unless it is the same one.
- When applying regroups files, the asset that holds the new group's first file keeps its id. Project records of absorbed assets move to it, and their open proposals close.
- If several new groups start in one asset, the one with most of its files keeps the id and every value that an agent, a person or an earlier sidecar wrote. On a tie it is the one with the old primary file, or else the one whose first path sorts first. The other groups start with derived values.
- Only groups that the sidecar makes, and groups that lose files to them, change. What a person wrote about an absorbed asset, also an empty field or list, moves to the group where nothing of theirs is in the way. An agent's values do not move.
- A warning names each asset whose values from an agent or a person no longer cover all the files they were written for.
- A group takes the lowest status among the assets its files came from, where an ignored one counts as `imported` unless all of them are ignored. The sidecar's own status may then raise it. So `reviewed` never spreads to a file that nobody reviewed.

**Licenses and groups.** The license of an asset is its own, or else its pack's, together with the state (§7). The pack's license from the sidecar is applied first.

1. Files under different licenses are never put into one asset, neither by an entry nor by the automatic rules. Such an entry is not applied. It is listed as ignored, with a warning that names the licenses, and other entries can still use its files. Only its own license is applied, by rule 5.
2. Files under the same license may be grouped. The group takes the lowest state among them, and its asset stores the license when any of them had one of its own. A license that a person chose or confirmed stays protected at the lower state, whatever its provenance says, and the report asks for a new confirmation. A license that stays confirmed keeps the record of the copy it was confirmed with.
3. No license at all, own or the pack's, is different from any license.
4. No regrouping raises the license state of any file, or moves a file to another license.
5. The license of an entry is a statement about its files, not about a group. So it also reaches them when the entry is not applied as a group, because its files are under different licenses (rule 1) or because a person split or merged the asset of one of them (AC-S16). Each asset whose files all belong to the entry gets it as `proposed`, unless a person chose or confirmed the one that applies. An asset that also has other files keeps what it has. When several entries give an asset a license, the first group in the sidecar wins, and an entry that only describes a file comes last. The warning names the files that did not get the license, and why. An entry of rule 1 that names a file of an earlier group would have lost to that one anyway. Its license is left out with a warning, because it would otherwise apply only when the same sidecar is applied again, after the earlier group got another license. A second application can still group files that are under one license only since the first, and then the license of another entry can reach what is left of their old assets. The warnings name that too.

**Where a late sidecar gives another result.** Without changes in between, it gives the same library as a sidecar from the start, except for ids and folders (AC-S2). It differs only where a person, an agent or an earlier sidecar did something first:

- A protected field, or a license that a person chose or confirmed, keeps its value.
- Values that the sidecar does not mention stay as they were written.
- Files that meanwhile are under different licenses are not grouped.
- A status that is already higher stays, and work on an asset keeps it from being ignored.
- Groups from an earlier sidecar stay until the new one names one of their files.
- Assets that a person split or merged keep their files, their order and their main file. An entry that groups any of these files in another way is kept out, also when its files are under different licenses. It claims none of its files and is listed as ignored with a warning, and only its license is applied, by rule 5 above. An entry for exactly the files of such an asset describes it, and so does an entry with one file. The automatic rules leave these files out.

### 6.4 Trust

Anyone can write a sidecar, so by default it cannot claim a person's authority.

| Claim in the sidecar | Normal import | Trusted restore |
| --- | --- | --- |
| License state `confirmed` | Becomes `proposed` | Kept |
| Status `reviewed` | Becomes `analyzed` | Kept |
| Provenance `human` | Becomes `importer` | Kept |
| Provenance `accepted` | Dropped | Kept |
| Provenance `human` or `accepted` of a single field, in `origins` | Lowered or dropped in the same way | Kept |
| When a value was accepted | Dropped | Kept |
| A field or a list of tags that a person emptied | Dropped, so it can be filled | Kept |
| Tag with the source `human` | Becomes `importer` | Kept |
| `grouped_by` a person | Dropped | Kept |
| Who confirmed a license, when, and with which copy | Dropped | Kept |
| Source of a saved copy, and who took it | Becomes `sidecar`, and whoever imports it | Kept |

Values without provenance in the sidecar get the source `importer` and the actor `sidecar`.

**Trusted restore** is an action a person takes in the UI for chosen packs. It has no MCP tool and no command. It makes a pack what its sidecar says, and replaces current values, including newer edits by a person. So it first shows what would change.

- When a normal import or application lowers or drops a claim of the table, Satchel remembers that for the archive. Those packs are the notice "Sidecar Not Trusted" in the Inbox (§11.1), and an export leaves their sidecars alone (§6.5). A sidecar without such a claim has nothing to restore. Nothing is known about the claims of sidecars that an older version applied, so the next scan reads the files on the disk, and lists those that claim something.
- Any imported pack whose sidecar is in `downloads/` and can be used can be restored, also without that notice, from its info in the library. A pack whose files are gone or were changed on the disk cannot.
- **What the sidecar says in vain** → a path that fits no file or more than one, an entry for files that another entry has, and an entry that is left out because its files are under different licenses are named with the reason, at most 200 and the number of the others. So is everything else that a restore drops: the terms and details of a license that the sidecar names before with others, a confirmation that does not hold because the license has other terms (below), the name of a license whose slug means another one, an entry of `licenses` that nothing in the sidecar names, and `frames` or `forms` that a group which is there already does not take. So is it told when the sidecar was made for another archive, because its sha256 is not that of this one. The next export would not have any of it, so it is a part of what was shown.
- **What would change** → for each chosen pack, each value with what it is and what it would be, the groups that would change, and how many of the values a person wrote or accepted. It is worked out by the same code that restores, in a transaction that is taken back, so it is what the restore does. A change of nothing but the record of who wrote a value is told once for all assets of the pack that have the same one. A list, such as the tags or files, is told as what goes away and what is added, and a long one is cut after that, so the two texts of a change are never the same. Who gave a tag that stays is told apart from that, also when others go or come. What a person wrote or accepted comes first, then the terms of licenses. At most 200 changes of a pack are listed, with the number of the others.
- **Terms that would hold** → when a pack or an asset gets another license, each term, note and quote that differs between the two is a change of it. One without a license counts as `unknown` everywhere. Beside the changes, every license that would become `confirmed` for the pack or an asset is listed with all of its terms, also those that stay the same, and this list is never cut. Nothing is confirmed whose terms are not in it.
- **The request** names for each of at most 20 packs the content of the sidecar and the state of the pack that were shown. A pack for which either is another one now is left as it is, and the answer names it. The job looks again right before it restores. A license that the restore of one pack changed can by then be what the sidecar of the next pack asks for, and that is no reason to refuse it. Any other change of a license is, also of its copies, of which other packs have it, and of its state there. The packs that are restored with the same request do not count for that. One that the answer names as changed does.
- **One pack at a time**, each in one transaction, as a job. A pack that fails leaves the others, and the activity says why. After a kill between the restore and the end of its job, the job starts again, finds the same sidecar taken over and nothing left to change, and is done.
- **Groups** → each asset has exactly the files of its entry, in their order, also when a person split or merged since. An asset keeps its id as in §6.3. Files that the sidecar does not mention keep their assets. An entry with one file, which the rules of §5.4 put together with others and which is not `standalone`, describes the asset of that file, as in §6.1. An entry that names no license and whose files are under different ones is left out, unless the sidecar is complete.
- **Values** → a value that the sidecar leaves out stays as it is, unless the sidecar is `complete`, as that of an export is. Then it is empty afterwards. A value gets the provenance of the sidecar with its dates. A date that is not given stays when the rest of the record is the same, and else is the time of the restore. One in the future counts as not given.
- **Names** → a collection, vendor, tag or license that a person renamed, merged or removed since is taken as an import takes it (§3.1, AC-D14): the pack gets the one with the new name, and a tag that was removed is left out. When two tags of the sidecar are one tag now, the one that has the present name says who gave it, then one that a person gave. The old name does not come back with a restore, and stays known.
- **Licenses** → are matched as below. The terms, the details and the copies of a local license become those of the sidecar, and that can change other packs with the same license. What would change names them by number. When this changes the terms of a license that is confirmed for other packs, those go back to `proposed`. The terms and details of a curated license are never changed. When its terms are not those of the sidecar, the pack gets a local license with the terms of the sidecar, and other packs with the same terms get the same one. Copies are never removed (§7.1). One that the license lacks is added, to a curated one too, because a confirmation can name it, and one that an import took from the sidecar gets its true source back. A license that gets another address is visited there, as after an edit (§7.1).
- **A confirmation** is kept only for the terms that it was given for. So a license is `confirmed` after a restore only when all of its terms, with their notes and quotes, are those of the sidecar. A term that the sidecar does not give counts as `unknown` here. A sidecar that gives no state says nothing about a confirmation, so one that the pack or the asset has for the same license stays, with who gave it, while the terms stay as they are.

A license named in a sidecar is matched to an existing record by slug, then by exact name, then by a name that is itself the slug of a curated license, such as `MIT`, then by a name that a person changed (§3.1). If the slug leads to a license with another name, the slug wins and a warning names both. Otherwise a new local license is created, and any term the sidecar does not give is `unknown`. Two sidecars naming the same license share one record. When that is a curated license, and the pack or the asset has the local copy that a person's edit made of it (§7), it stays at the copy, because the sidecar cannot know of the edit. Anything else gets the curated one. When a later sidecar gives different terms for an existing license, the existing terms are kept and the difference is reported. Copies of the text are treated alike → they are taken only by a local license that has no copy yet, and otherwise a warning says that they were left out (§7.1).

### 6.5 Export

An export writes the sidecar of each pack beside its archive or folder in `downloads/`, under the name that an import looks for. It is the backup of everything that people and agents added to the packs. `POST /export/sidecars` does it for all packs or for those that it names, and so does `satchel export`.

- **What it holds** → for the pack its name, description, vendor, collection, source address, version, status, tags, license, entitlement and which of these has which provenance. For each asset, also one whose files went through the normal grouping, the same and its kind, style, files in their order, main file and who grouped it. A license has its details, terms with notes and quotes, saved copies, and for the pack and each override its state and who confirmed it when. That a person emptied a value is in it too.
- **What it does not hold** → policies, projects, licenses that no pack has, former names, dismissals and the event log. They are in the database, so a full backup also has `DATA_DIR`. What speaks for a license (§7) and which files are missing is worked out again from the files.
- **Form** → JSON without spaces between its parts. A provenance and a license are in it once, however many assets have them, so that a pack of 50,000 assets fits into the limits of §6. The same state of the library gives the same text. All of a sidecar is of one moment, also when the library changes while a large one is made.
- **Writing** → to a hidden name beside it, through to the disk, and then under its own name, so there is never half of one. Where there was no sidecar, the name is given so that it replaces nothing that arrived meanwhile. A hidden file that a killed export left is removed when the export goes on, also when the archive was moved since. One that holds what a person saved is kept like an original (below). A sidecar with the same content is not written again. The archive itself is never touched.
- **What it never replaces** → a sidecar that is listed as changed, refused or still waiting, that claims what only a person can say and was neither restored nor dismissed (§6.4), or that is another one on the disk than Satchel read last, because nobody took over what it says. The pack is left out, and the result names it, with the reason as a sentence and as a short `cause` for pages that have words of their own for it. What counts is the file that is there when the export comes to the pack.
- **What it keeps** → an export destroys nothing that a person wrote. When it replaces a sidecar that no export wrote, that file stays beside the new one as `<archive>.satchel.original.json`. When one with other content has that name, the next one is `<archive>.satchel.original-2.json`, and so on. One with the same content is not kept twice. A pack whose archive has a name that is too long for such a file is left out. Scans, uploads and exports pass over these names, so such a file is never a sidecar, a loose file or a reason to take a folder for a pack. Inside a folder that is one pack, and inside an archive, it is a file of the pack, as a hidden file is. The result says how many were kept. This is why a sidecar that says something in vain (§6.4) is no reason to leave a pack without a backup.
- **A save in the last moment** → the old file gets its second name as a hard link, and only then the new one takes the first name. The second name is the one of an original, or a hidden one when an export wrote the old file. After that the content under the second name is looked at once more. When somebody wrote into the file meanwhile, it is put back, and the pack is left out as changed. A program that saves by putting a new file in the place of the old one is noticed up to the last look, right before the new name is given. Between the two there is a short moment in which such a file would be lost. A program that has the old file open since before the new name was given, and writes after the last look, writes into the original, and what it writes is lost when an export wrote the old file. A save is lost too when it comes between the check and the rename that puts an earlier save back. On a disk without hard links an original is a copy that is flushed first, and the same moment is left for every way to save, and also for a sidecar that arrives where none was.
- **What cannot be written** → a pack whose archive is not in `downloads/` or changed there, whose folder cannot be written to, or whose sidecar would be over a limit of §6 or be read as something else than was written, is left out and named. The limit counts here too, because a backup that nobody can read is none. A full disk leaves the old sidecar whole.
- Satchel remembers the content that it wrote as applied. So a scan does nothing about it, also after a restart. It remembers it before the file gets its name, so a kill in between changes nothing about that.
- It runs as one job, which takes turns with imports: while others wait, it gives way after 2 seconds and goes on behind them. After a stop it goes on where it was. Packs that are asked for while it runs are added to it. The activity says how many packs are done, and at the end how many were written, were the same already, or were left out and why, and how many originals were kept.
- `satchel export` waits for it, prints the same, and exits 1 when a pack was left out.
- **Download** → the sidecars that are beside their archives now come as one ZIP, each at its path in `downloads/`, so that unpacking it there puts each one beside its archive again. It also has those that an export left alone, because they are on the disk too. Originals are not in it. One that is gone, or that is over the limit of §6, is left out.

### 6.6 Acceptance criteria

- **AC-S1** A pack imported with a sidecar takes its metadata and status from it, and `list_unindexed` does not offer it when that status is `analyzed`.
- **AC-S2** A pack imported without a sidecar, then given one, ends up with the same metadata, groups and statuses as a pack that had it from the start, except where §6.3 says otherwise. Its folder and ids may differ.
- **AC-S3** Export, then trusted restore into an empty library, reproduces packs, assets, groups, tags, licenses, terms, entitlements and provenance.
- **AC-S4** Without trusted restore, no sidecar yields a `confirmed` license, a `reviewed` status or `human` provenance.
- **AC-S5** Paths that match only after removing a wrapper folder are matched. Ambiguous paths are reported, not applied.
- **AC-S6** The import result shows how many sidecar entries matched, and lists those that did not.
- **AC-S7** An invalid sidecar fails with the field and reason, and the pack still imports without it.
- **AC-S8** A sidecar with one entry for `Walk_00.png` leaves the 24-frame animation whole and describes it.
- **AC-S9** Exporting sidecars changes nothing in the library, including after a rescan and a restart.
- **AC-S10** No asset ever holds files that were under different licenses before a sidecar was applied. An entry that asks for it is not applied, and the report names the licenses. The license of the entry still reaches its files by rule 5 of §6.3, and the report says where it does not and why.
- **AC-S11** Over generated packs and sidecars, no file gets a higher license state by regrouping, and no file leaves a confirmed license. The same holds with splits and merges by a person in between.
- **AC-S12** A late sidecar is not applied when another archive has taken the place of its own since the scan, and the next scan decides again. Applying an unchanged sidecar says that nothing changed.
- **AC-S13** No text from a sidecar holds a control character, except line breaks and tabs in descriptions, notes, quotes and the texts of licenses.
- **AC-S14** An import that meets a sidecar that is still being written waits and applies it once it is complete, in the same start of its job. One that does not change is refused after one wait, and one that never stops changing, or that another program never lets go, after 30 seconds of waiting. The pack is then imported without it, and a later scan applies it once it can be used.
- **AC-S15** While another program holds the sidecar of one archive, a scan imports the others. A new archive waits, and is imported with its sidecar once that is free. About an imported pack nothing is written and no job is queued, and the next scan finds everything as before.
- **AC-S16** A late sidecar neither changes the files of an asset that a person split or merged, nor takes files from it or adds any. The report names each entry that asked for it, and what else the sidecar says is applied. The license of such an entry still applies to each asset whose files all belong to it, and the report says where it does not and why. So no file has a more permissive license than the sidecar gives it without a word, unless a person decided so.

- **AC-S17** An export never replaces a sidecar that waits to be applied or was refused, also one that is saved while the export runs, leaves no half file behind when it is killed, and writes nothing that an import would refuse. Each pack that was left out is named with the reason.
- **AC-S18** An exported sidecar is recognized as the applied one after a rescan and a restart. Copied with its archive into another library, it is imported like any other, without any claim of a person.
- **AC-S19** A trusted restore changes exactly what was shown before, and showing it changes nothing.
- **AC-S20** A pack or sidecar that changed since it was shown is not restored and is named, and the other packs are restored. A change of the copies of a license that would change, or of the other packs that have it, counts too.
- **AC-S21** A restore keeps no confirmation for terms that are not those it was given for, in the restored pack and in every other pack with the same license, and it changes no curated license.
- **AC-S22** A pack whose sidecar claimed the authority of a person is listed for a restore until it is restored or the person dismisses it. One whose sidecar claims none is not.
- **AC-S23** Export, restore and export again gives the same sidecars.
- **AC-S24** A field and a list of tags that a person emptied stay empty and protected through an export and a restore. After a normal import of the same sidecar they can be filled.
- **AC-S25** An export that is killed at any point leaves the old sidecar or the whole new one, and a scan before the export goes on lists and applies nothing. The next start finishes it, and no hidden file is left, also when the archive was moved in between.
- **AC-S26** While an export of many packs runs, an archive that arrives is imported before the export is done, also with `JOB_CONCURRENCY=1`, and requests are answered. Asking for another export meanwhile adds its packs to the running one.
- **AC-S27** An export leaves out a pack whose sidecar claims what only a person can say, until it is restored or the notice is dismissed, so the claims are not lost.
- **AC-S28** A pack of 50,000 assets, with provenance from an agent for each, is exported within the limits of §6.
- **AC-S29** `satchel export` writes the sidecars of all packs, says how many were written, were the same already and were left out with the reason, and exits 1 when one was left out.
- **AC-S30** Several packs with the same license are restored with one request, although the first of them changes the license. One whose license somebody else changed since it was shown is not. A pack that the same request left as changed counts as any other pack.
- **AC-S31** Each term, note and quote that differs between the license of a pack or an asset and the one that a restore gives it is listed, also when a local copy is used again. Every license that would become `confirmed` is listed with all of its terms, and nothing else is confirmed.
- **AC-S32** Whatever a restore drops of a sidecar is named with the reason before it, and the restore is refused when something else would be dropped by then. After the restore the Inbox does not list it any more. It is no reason for an export to leave a pack out.
- **AC-S33** An export keeps a sidecar that claims what only a person can say, also when an older version applied it or when it was away during a scan. After the next scan the Inbox lists it.
- **AC-S34** A restore gives a pack the collection, vendor, tags and licenses by their present names when the sidecar has names that a person changed, brings back no tag that was removed, and forgets none of these names. Two names of one tag give it once, with who gave the one that has the present name, or else the person among them.
- **AC-S35** The two texts of a listed change are never the same. A tag that stays and gets another source is told, also when other tags go or come.
- **AC-S36** A sidecar that gives no state keeps the confirmation of the same license and who gave it, unless it changes the terms.
- **AC-S37** A sidecar has the state of one moment, also when the library changes while the sidecar is made. Other work of the server goes on while a large pack is exported or restored.
- **AC-S38** When an export replaces a sidecar that no export wrote, the old content stays beside it under the name of an original, also after a kill at any step and without hard links. Other originals are never replaced, the same content is kept once, and the number is in the result. No scan, upload or export takes such a file for a sidecar, a loose file or a pack. After a kill nothing stays hidden, also when the folder of the archive was renamed since.
- **AC-S39** A restore that was committed before a kill counts as done when its job starts again.
- **AC-S40** The download has every sidecar that is beside an imported archive or folder, byte for byte and at its path in `downloads/`, and nothing else.

## 7. Licensing

A license is a reusable record with structured terms. An entitlement is a person's grant of it. A policy decides which assets an agent may see and fetch. Every term is `yes`, `no` or `unknown`, with an optional note and quoted source text.

| Term key | Label in the UI | Question it answers |
| --- | --- | --- |
| `commercial_use` | Commercial Use | Can it ship in a commercial product? |
| `modification` | Changes | Can it be modified? |
| `attribution_required` | Attribution Required | Must the creator be credited? (`yes` is an obligation) |
| `redistribute_source` | Sharing Raw Files | Can the raw files be redistributed, for example in a public repo? |
| `resale_as_asset` | Resale as Assets | Can it be resold inside another asset pack or template? |
| `ai_training` | AI Training | Can it be used to train AI models? |
| `ai_generation_input` | AI Input | Can it be used as input or reference for AI generation? |
| `engine_restricted` | Engine Lock | Is use limited to particular engines? (the note names them) |
| `seat_limited` | Seat Limit | Is the license per seat? |
| `project_limited` | Project Limit | Is it limited to a number of projects? |

**Records.** `licenses` hold slug, name, version, publisher, SPDX id, URL, full text, credit text, `is_curated` and `catalog_version`. Editing a curated license creates a local copy. `entitlements` hold license, store, account, order reference, purchase date, seats, receipt and notes. `license_evidence` holds files or URLs supporting an assignment, who added each, and for a license file whether it holds only an address (`is_address_only`).

The UI shows the values as Yes, No and Not Stated, never as a blank, each with its note and source. The same terms appear on the license, the pack and the asset.

**Effective terms.** An asset uses its own license when set, otherwise its pack's. License state is `unknown`, `proposed` or `confirmed`, and travels with whichever license applies. Editing the terms of a license keeps existing confirmations, because only a person can edit them.

**Policies.** A policy lists the acceptable values (`yes`, `no`) for each term it cares about, and ignores terms it does not mention. A rule cannot list `unknown`. A license that is not `confirmed` fails every policy unless the policy sets `allow_unconfirmed`. Policies are created and edited only by people.

- An asset without a license has `unknown` for every term and no confirmation.
- The result for an asset is that it passes, or the list of what blocks it: `license_unconfirmed`, and each term whose value the policy does not accept, in the order of the table above. A missing license is `license_missing` instead of `license_unconfirmed`, also for a policy with `allow_unconfirmed` that mentions a term. The terms that such a policy mentions are listed after it, because all of them are `unknown`. The same function decides for a page, for an agent and for a project, behind the interface `PolicyEvaluator` (§12).
- A policy has a name of its own, compared without case and spacing. One policy is the default, and always exactly one. It cannot be deleted before another one is the default, and neither can one that a project uses.
- An edit and a deletion name the revision of the policy that was shown, and are refused when it is another one now. The revision covers the name, the rules and `allow_unconfirmed`. Whether the policy is the default is not part of it, because no edit changes that.
- How many assets pass is counted over all that are not ignored.
- The starter policies are added to a library that has none. One that a person changed or deleted does not come back.

**License proposals.** A sidecar assigns its license to the pack with the state `proposed`. An agent's `propose_license` only moves the state from `unknown` to `proposed` → the license, and any draft terms, stay in the proposal until a person acts. Confirming a proposal creates the license record if it is a draft, assigns it and confirms it, in one step that shows the terms and evidence. Confirming always records the person in the provenance of the license. Other open license proposals for that pack are then rejected. Rejecting the last open proposal returns the state to `unknown`, unless a license is assigned.

**Bulk confirmation.** A person can select a license and confirm it for every pack that has it proposed, by sidecar or by an agent. It shows the pack count, the terms, the saved copy and the evidence. It can narrow the list to packs whose license file is identical, and it preselects only packs whose evidence is `same`. Those with `mentioned`, `different` and `none` are listed apart and unselected. A person confirms only what the page showed. So the request names the revision of the license and of each pack in its list, as they were shown. When any of them is different now, nothing is confirmed, and the error names the packs or says that the license changed.

- The revision of a license covers its details, all terms with their notes and sources, and the newest copy. For a curated license it also covers whether any pack has it, because an edit makes a local copy and takes the packs along. An edit of the license names a revision without the newest copy (`editRevision`), because a copy changes nothing that an edit could undo.
- The revision of a pack in the list covers whether the license is the pack's own, which of its assets have it themselves, and the evidence. Its state is not part of it, so the same request can be sent twice.

**Which packs have a license.** A pack has a license when it is the pack's own or when one of its assets has it as an override. Such a pack counts as confirmed only when every one of these is confirmed, and otherwise as proposed. The list says when only single assets have it. Confirming covers the pack's own license and the overrides with the same license, and never another license in the same pack. So a pack that got another license is refused, also when some of its assets still have the old one, and so is a pack in which other assets have the license now than were shown. Confirming again changes nothing, unless there is a newer copy or no person is recorded yet.

**Packs that are not imported yet.** A pack with the status `staged` can neither be given a license by a person nor be confirmed, because its files are not there yet and nobody can have seen them.

**Assigning.** A person can give packs another license. Its state is then `proposed`, also when the pack had the same license confirmed, and the person is recorded, so no sidecar replaces it. Overrides of single assets and the entitlement stay, because the entitlement says which license was bought. A person can also take the license of a pack away. Its state is then `unknown`, and the entitlement stays stored and shows again when the pack has a license.

**Editing.** Only the given details and terms change. The note stays when none is given, and an empty one removes it. The quoted source stays with its value. When the value changes, the quote is removed, because it supported the old one, and the event keeps it. Saving the same values writes nothing and makes no local copy. An edit names the revision of the license that was shown, like a confirmation, and is refused when it is another one now. So an old page can neither undo a newer edit nor make a second local copy of a license whose packs have moved.

- The local copy of a curated license takes over its details, terms and saved copies, and is called "… (local copy)", with a number when that name is taken, unless the same edit gives it a name. Packs, asset overrides and entitlements of the curated license move to it with their states. A confirmation then points to the same text as before.
- A new license and a new name need to be ones that no other license has, without regard to case and spacing, also not as the slug of a curated one (§6.4), because the two could not be told apart.
- The slug of a license stays when its name changes, so a sidecar that has the slug still means it.

**Entitlements.** The entitlement of a pack says what was bought: store, account, order reference, purchase date, seats, receipt and notes. Each is optional. A person adds, changes and removes it in the panel of the pack, for the license that applies there. It needs a license, so a pack without one refuses it. An edit names the revision of the entitlement that was shown, or that there was none. One in which nothing is filled in is the same as none. What a person wrote is protected, and no later sidecar replaces it. What a person removed stays removed, too. The entitlement names the license that was bought, so the page can still say what the purchase was for when the pack has another license by now. A new one is for the license that the pack has. An edit leaves it at the license that was bought, unless the person says that it is for the license of the pack. The edit then names that license, and is refused when the pack has another one by then. An entitlement changes no term, no confirmation and no policy result.

**Evidence.** A pack's evidence is each of its license files, and each web address in its files or given for its license by its sidecar, when that is the address of a license in the catalog or of a saved copy of one. A pack keeps the address from the sidecar that was applied last and gave one. When that is the address it has already, nothing is written. An address that a sidecar gives for the license of a single asset is no evidence for the pack. Any other address, such as a store page, says nothing about a license. Addresses are the same when they differ only in `http` or `https`, `www.`, the case of the host, the part after `#` or a slash at the end.

| Evidence | When |
| --- | --- |
| `same` | At least one license file belongs to this license, and nothing speaks for `different` |
| `mentioned` | There is no license file. The address of this license is found elsewhere, such as in a readme or the sidecar, and nothing speaks for `different`. The text beside it may say anything, so a person has to look |
| `different` | Any piece belongs to another license, or is a license file that cannot be tied to this one |
| `none` | There is none |

An address belongs to the license that has it. A license file belongs to the license with a saved copy of the same content. Without one, it belongs to the license whose address it holds, but only when it holds nothing else. That is so when it consists of exactly one address, with at most white space and a byte order mark around it. The import decides that when it reads the file, and marks the file (`is_address_only`). A file without the mark, such as one from before the mark existed, counts as a text. The address itself can carry words too, so in a license file it must have no user name or password, its path must have no parts such as `..` that lead back, also not encoded ones, and its part after `#` must be absent or the same as in the license's own address. Any other text can have terms of its own, even a single word, so it cannot be tied to the license. An empty license file holds no address, so it cannot be tied to one either. So `same` means a license file with a text or an address that the license page has, and no pack can vouch for itself by being imported later (§7.1). These rules read no text, so they are a help for the person and no proof. In doubt they say `different`, also when a license file repeats an address that another file of the pack already names, because the import stores each address once.

**Seeds.**

- Licenses → CC0 1.0, CC BY 4.0, CC BY-SA 4.0, OFL 1.1 and MIT. AI terms are `unknown` except for CC0.
- Policies → "Commercial Game" (the default: `commercial_use` and `modification` are `yes`), "Commercial, No Attribution" (adds `attribution_required` is `no`), "Open-Source Repo" (`commercial_use`, `modification` and `redistribute_source` are `yes`) and "AI Training" (`ai_training` is `yes`).

Settings says "Terms are notes, not legal advice.", and no other page repeats it.

### 7.1 Saved copies

A web page can change or vanish, and an archive often holds only a link to its license. So Satchel keeps its own copy of each license text, with the date it was taken. A copy is never changed or deleted by Satchel, and a newer one is added beside it.

| Source | When |
| --- | --- |
| `pack_file` | When a sidecar gives a pack its license, at import or later. A file in the pack whose name says that it is a license is evidence for the pack. It becomes a copy of the pack's license only when that license has no copy at all yet. |
| `web_page` | By a job, once for each license that has an address, is used by a pack, and has neither a copy nor an earlier attempt. So many packs under one license ask for its page once. The job is queued when a pack gets the license, and at each start for the licenses that still wait. A start also tries a page again that failed more than a day ago. A page that refused is only read again when a person asks. |
| `person` | When a person pastes the text or uploads a file on the license page. |
| `sidecar` | When a sidecar carries copies, for a local license that has none yet. They keep their date and address. A date in the future, or none, becomes the time of the import, so that the copy does not stay the newest for good. |

- A license file that holds nothing but a web address is not a copy. Its address becomes the license's address when that has none, unless the license is curated, or the address has a user name or a path that leads back.
- An empty text is never a copy, whatever its source, and one with only white space, a byte order mark or characters that nobody can see, such as a space without width, is empty. Otherwise every empty license file would be the same as that copy.
- Only one file of a pack becomes a copy → the one nearest to the top folder, of at most 1 MiB, and one whose text can be read before any other. The others can hold terms for a part of the pack, such as its fonts, and stay evidence. Text, Markdown and HTML files, and those without an extension, give their text. Any other, such as a PDF, RTF or Word file, is kept as a copy without text, and the page links to the file. Satchel looks at no more than 20 license files of one pack for this.
- A pack's own license file never changes a curated license. Once a license has a copy, whatever its source, the file of a later pack is not added to it either. It stays in the pack as its evidence. A person can still add its text by hand. When the file differs from the copies of the pack's license, the license page names the packs that have another text, and bulk confirmation lists them apart.
- Satchel saves the text and never interprets it. Terms come from a sidecar, an agent's proposal or a person.
- Satchel asks for a page openly, as itself. It sends no cookies, runs no scripts and does not try to get past a site that refuses. Then the Inbox asks a person to open the page and paste the text.
- The address can come from an untrusted file, and Satchel runs inside a home network. So a page is read only over `https`, from a server with a valid certificate for the name in the address. A router and most other devices at home have none, so the connection to them ends before a request is sent. That helps also where no list of addresses does: a router answers under the public address of the home, and a second network of the same home has public IPv6 addresses. What is left is a device with a public name and a valid certificate of its own, such as a network storage, when its address also passes the checks below. It can get a request for a page, without cookies or a password. Nothing in the environment turns the check off. `NODE_EXTRA_CA_CERTS` can name more authorities.
- An `http` address is read as `https`. A page that exists only over `http` is for a person, and the reason says so. An IP address in place of a name, a port other than that of `https`, and a user name are refused. At most 5 redirects are followed, and all of this holds again after each one.
- The addresses behind the name are checked as a second line. Every one has to be public, and so does the one that the connection really has, before anything is sent. One that is not public refuses the page, also when others are. An IPv4 address inside an IPv6 one counts as what it is. An address in a network that the machine itself is in is refused as well. No proxy from the environment is used, because it would connect in Satchel's place. Names are asked of the name servers of the system, and names that only this machine knows, for example from its `hosts` file, are not found. IPv4 and IPv6 addresses are asked for separately, and some home routers never answer one of the two. Once one answer has come, Satchel waits about a second for the other and goes on with the addresses it has.
- A page is at most 2 MiB, also after decompression, and takes at most 15 seconds in all. Reading ends then, and when Satchel stops, even if the connection never says that it ended. An answer other than 200, another type than HTML, plain text or Markdown, and a page with fewer than 200 characters of text are refusals. Satchel stores the reason in plain words and does not ask such a site again on its own. A site that is not found, does not answer or breaks off is a failure. So is one without a valid certificate, because that often passes, for example with a wrong clock or behind the sign-in page of a hotel.
- A reason is at most 200 characters, has no control characters, and names no host, because a redirect can lead to one with any name. The address after the redirects is stored with the copy when it passes the same check as every address that is stored, and otherwise the license's own.
- A text is not saved again when it equals the newest copy of the license, so a page that goes back to an older text gives a new copy. A pack's file and the copies of a sidecar are compared with all copies, because they can be applied again.
- A copy is shown as plain text, never as a page. The same holds for a file of a pack that is read on the page (§11). A character that turns the direction of text, such as U+202E, is written as its code in brackets, also in a comparison, because with it a text can read as something that it does not say.
- Every license page has the same "Copy" section, with two fields. "Source" links to the address that the text came from or names the file in the pack, and a text that a person added without an address says "Added by Hand". Without a copy it links to the address of the license, where a text can be found. "Copy" shows the whole text with the date and way it was saved, and older copies can be chosen. Without a copy the same field takes the pasted text.
- A license without a copy has the notice "License Copy Missing" (§11.1), in the same way as "License Not Confirmed", and it says what a person can do about it.
- Satchel does not look for changes on its own. "Check for Changes" on the license page takes a new copy, and shows the difference when there is one. A new copy changes neither terms nor confirmations.
- The license page says when the page was last visited and how that ended: a new copy was saved, the text was the same as the newest copy, the site refused, or the visit failed, the last two with the reason. It says so also when the license has a copy, and while a visit waits or runs it says that instead. Only the last visit is kept.
- Confirming a license records which copy was the newest at that time. A license without a copy can be confirmed, and the page says that there is none.
- With `LICENSE_FETCH=false` nothing is fetched and no visit is queued, and the Inbox asks for the text instead. Nothing is stored about it either, so the pages are read once it is turned on. Asking for a page by hand is refused, and the message names the setting.
- A person can paste a text of at most 1 MiB for any license, with the address that it came from.

### 7.2 Acceptance criteria

- **AC-L1** A term that is `unknown` blocks every policy that mentions it.
- **AC-L2** An asset whose license is not `confirmed` fails every policy without `allow_unconfirmed`, even when all terms match.
- **AC-L3** An asset license override is evaluated instead of the pack license, including its state.
- **AC-L4** No MCP tool, agent proposal setting or ordinary import produces a `confirmed` license.
- **AC-L5** Bulk confirmation confirms only the packs shown, and writes one event per pack.
- **AC-L6** Editing a seeded license leaves the seeded record unchanged and points its packs at the local copy.
- **AC-L7** Each result reports pass or fail for the active policy and the terms that block it.
- **AC-L8** A draft license from an agent does not appear in the license catalog until a person confirms it.
- **AC-L9** Only packs with a license file that belongs to the license, and with no evidence for anything else, are preselected in bulk confirmation. Packs with no evidence, and packs that only mention the address of the license, are told apart from them.
- **AC-L10** Importing many packs under one license asks for its page once, and makes one copy.
- **AC-L11** A license page is read only over `https` from a server with a valid certificate for the name in its address, also after a redirect and whatever the environment says. An `http` address is read as `https`, and an IP address is refused however it is written. A name that leads to a private, loopback or link-local address, or into a network of this machine, is not connected to. No other server receives a request.
- **AC-L12** When a page refuses or fails, the import still succeeds, no copy is stored, and the Inbox asks for the text with the address.
- **AC-L13** A text becomes a new copy when it differs from the newest one. A later copy leaves the earlier ones, the terms and the confirmations as they are.
- **AC-L14** A license file that holds only an address is not stored as a copy.
- **AC-L15** Markup and scripts in a copy are shown as text.
- **AC-L16** Every term of a license is shown as Yes, No or Not Stated. Its note is on the page of the license and in the info of the license and of the pack, and not in the panel of an asset.
- **AC-L17** The license page shows the whole text of the newest copy and its source. Without a copy it has the notice "License Copy Missing" (§11.1) and takes the text in the same place.
- **AC-L18** A person confirms only what the page showed. When the license changed since, nothing is confirmed. The same holds when one of the chosen packs no longer has the license in the way that was shown, on the same assets and with the same evidence, and the error names the pack.
- **AC-L19** Giving packs another license makes it `proposed` and leaves the overrides of their assets as they are. A sidecar does not replace it.
- **AC-L20** A pack whose license file has another text than the copies of its license is told apart from packs with the same text, and its file is not added to the copies.
- **AC-L21** Terms that are saved from a page that is out of date are refused, and nothing changes.
- **AC-L22** A license is neither given to nor confirmed for a pack that is not imported yet.
- **AC-L23** A license file that holds more than the address of a license is not taken as that license. The same holds for an empty file, and for an address with a user name, a password, a path that leads back, or another part after `#`.
- **AC-L24** A license file of a pack becomes a copy only of a local license without any copy, whether the sidecar came with the archive or later. A file whose text cannot be read is kept as a copy without text. An empty text is never a copy, whatever its source.
- **AC-L25** However many license pages are slow, a new archive is imported as soon as without them. `satchel import` prints the results of the archives before it waits for pages, waits for at most 2 minutes, ends without an error when pages are slow or refuse, and says how many licenses need a person.
- **AC-L26** Copies in a sidecar keep their date and address. One dated in the future gets the time of the import. They change neither a curated license nor one that has a copy.
- **AC-L27** Only a person can add a text by hand or ask for a page again. A request that comes while the page is being read leads to one more visit. An empty text and one over 1 MiB are refused.
- **AC-L28** With `LICENSE_FETCH=false` no page is read, no visit waits for one, a request for one is refused, and the licenses without a text still count as needing a person.
- **AC-L29** A page that failed is tried again at a start more than a day later. One that refused is only read again when a person asks.
- **AC-L30** The license page shows the last visit to the page with its time and result, whichever of the four it was, and whether a visit waits or runs. Each result, and the end of each visit, gives another `libraryVersion`.
- **AC-L31** A merged asset has the lowest license state of its parts. It is confirmed only when all of them were, with the oldest copy that one of them was confirmed with, or with none when one was confirmed without a copy. Assets under different licenses are not merged, and the refusal names the licenses.
- **AC-L32** The policy results of a page, of a filter and of the counts are the same for every asset, and change with the terms, the license, the state of the license and the policy. Also while others change the library, each answer is about one state of it, so an asset that was never allowed is never shown as allowed.
- **AC-L33** There is always exactly one default policy. The default one and one that a project uses cannot be deleted, and the refusal says which of the two it is.
- **AC-L34** A policy that was changed since it was shown is neither changed nor deleted, and a name that is taken is refused, also when the two differ only in characters that nobody can see. So is a name in which there is nothing to read.
- **AC-L35** The number of passing assets that the editor shows for rules that are not saved is the number that the saved policy has, and asking for it changes nothing.
- **AC-L36** A starter policy that a person changed or deleted is as they left it after a restart.
- **AC-L37** An entitlement can be added, changed and removed by a person, is refused for a pack without a license or when it is another one by now, and is not replaced by a later sidecar. It names the license that was bought. An edit after a change of the license keeps that one, unless the person says that the purchase is for the license of the pack.

## 8. Search & Previews

Full-text search covers asset name, description, tags, pack, collection and vendor names, and file paths. `stone_wall_02.png` matches "stone wall". Filters are kind, tags (all or any), collection, vendor, pack, license, status, license state, policy, file format, has-preview, dimensions and duration. Ranking is BM25 with boosts for name and tag matches. Every search returns facet counts. Pagination uses cursors.

- **Words** → names, paths and queries are split by one rule, at every character that is not a letter or a digit, between letters and digits, and at camel case. A part such as `Stone_wall02` is also found as one word, `stonewall02`. Case and accents do not matter.
- **Query** → every word has to match, and the last one may be unfinished. It is plain text, so quotes, stars and words such as `OR` have no special meaning. A query without a letter or digit is no query.
- **Cursors** → a cursor belongs to one list and one search, and is refused by any other. A list keeps the order that it began with, also when an import changes the number of matches while a person scrolls. The next part begins after the last item where that stands now, because each change of the library moves all ranks. Only when that item no longer matches does its old place count.
- **Tags** → an asset has its own tags and those of its pack. Tags that differ only in case or spacing are one. `GET /tags?query=` gives up to 20 that begin with a text, with the number of assets that a filter by each finds, the most used first.
- **Several values** → a filter by kind, license state, status, collection, vendor, pack or license can name several, at most 20 ids of each. Several of one are either of them, and different filters are all of them. An asset has the license that applies to it, its own or else that of its pack. An id that nothing has finds nothing, and is no error.
- **Order of shelves** → without a query by the pack's name, and with one by the best match in the pack. Numbers in names sort in natural order, so "Pack 2" comes before "Pack 12". A query with more than 100,000 matches keeps the order of names, because a word that so many assets have does not say which is better.
- **Order in a pack** → the best match first, or by name without a query. The assets on a shelf are the first ones of that list.
- **Facets** → there are lists for kinds, license states, licenses, collections and vendors. Each is counted without its own filter, so a person sees what another choice would give. Assets without a license, a collection or a vendor are in no row of that list.
- **Policy** → a search can name a policy, and then each asset says whether it passes and what blocks it. The results are not filtered by that, unless the search asks for those that pass or those that are blocked. A policy judges only the license. An asset that is set aside can pass one, and is still not offered for a requisition (milestone 4), whatever the policy says. The facets have the number of each, counted like every other choice without its own filter, and so has a shelf the number of its assets that pass. A policy gives the same result for every asset with the same license in the same state, so the one count of the matches is kept by license too, and another policy or an edit of one needs no new count.
- **Index** → it changes in the same transaction as the library, once for each pack that changed. A change of licenses or of what is set aside alone writes only which license applies, its state and the status, and a review only the status. An edit of one asset writes only that asset, and a new name of a collection, vendor or tag only the assets that it reaches, a few hundred in one statement, so that other requests are answered in between (AC-D12). SQLite keeps the words in sorted parts and would join them by itself, for seconds in one statement. So it does not, and each write of words joins a bounded number of pages afterwards. When a newer Satchel indexes differently, it builds the index again at its start. Words are also indexed by their first letter and their first two, because a person who begins to type matches most of the library.
- **Counting** → the shelves and the facets of a search are added up from one count of its matches. It is kept until anything in the library changes, so another kind, license state, license, collection, vendor or page needs no new count. One of other packs does, and reads only what these have.
- **Preview file** → the preview of an asset is made from its primary file if that is a PNG, JPEG, WebP, GIF, SVG, TIFF or AVIF image or a TTF, OTF or WOFF font, otherwise from its first such image by path, otherwise from its first such font. An asset without one has no preview. WOFF2 is not among them, because nothing that Satchel ships can draw it.
- **Pixel art** → an image whose larger side is at most 128 px, and every asset whose style or tags say "pixel art". An asset that is shown by an SVG is never pixel art, because an SVG scales without loss.

| Kind | Preview | Needs |
| --- | --- | --- |
| Images, textures | WebP at 256 and 1024 px. Pixel art is scaled without smoothing | sharp |
| Animation frames | Animated WebP from the ordered frames | sharp |
| Sprite sheets | Animated WebP when frame data exists, otherwise a still | sharp |
| Audio | Duration and in-browser playback; waveform when ffmpeg is present | music-metadata |
| GLB, glTF | Interactive viewer; thumbnail captured in the browser on first view. Rendered on the server when `BLENDER_PATH` is set | none |
| Fonts | A rendered sample line | sharp |
| Other | Kind icon. An asset that also contains an image uses that image | none |

**Making previews.** A preview is made when it is first asked for, not at import, because a person looks at few of a library's assets. It is a WebP file in `<DATA_DIR>`, and it can be deleted at any time, because it is made again. What a stop in the middle of writing left is removed at the next start.

- **Key** → a preview is stored under a key made of the hashes of the files it shows, in their order, the recipe and its version, whether it is pixel art, and the size. Assets with equal files share one, and file names play no part.
- **Size** → the picture fits into a square of 256 or 1024 px. An image is made smaller but never larger, except for an SVG, which is drawn at the size. Pixel art that is smaller is enlarged by the largest whole number that fits, and pixel art that is larger is reduced, both without smoothing.
- **Frames** → files with a frame number play in its order, the first 60 of them, 100 ms each. Frames of different sizes are centered on the size of the largest. An image file that is itself animated plays its own first 60 frames at its own speed, or fewer when those have more than 100 million pixels together.
- **Sprite sheets** → the frame data is a JSON, atlas or XML file beside the image with the same base name. When there are several, they are tried in this order, and the first that can be read, has more than one frame and fits the image is used, because a JSON file beside an atlas can also hold a skeleton or nothing at all. The first 60 frames play in the order of the data, 100 ms each unless the data gives a time. Frames after those are not looked at. Data that Satchel does not understand, that has fewer than two frames, that is larger than 1 MiB, that describes several images or that names a place outside the image gives a still. So does a sheet with more pixels than 8192 × 4096, because unpacking it together with its frames would need too much memory.
- **Fonts** → "AaBbGg 123" in black on white, without the characters that the font lacks. A font with fewer than three of them, such as one of icons, shows its first characters instead. A font that cannot be drawn fails. It is never replaced by another font.
- **Untrusted files** → previews are drawn in processes of their own, which get the content of the files and never their place, so an SVG cannot read another file or an address. An image has at most 100 million pixels, the files of one preview have at most 128 MiB, and drawing takes at most 30 seconds and 1 GB of memory. Beyond either, the process is ended and the preview fails. The limit of memory is what holds back a picture inside an SVG, whose size cannot be seen before. A file that crashes it does not stop Satchel. A process draws several previews, and what one file left in it can harm the next. So when a process that has drawn before needs too much memory or crashes, the file is drawn once more in a new process, with the same limits again, and only that result counts. A file that ran out of time is not drawn again.
- **Failures** → a file that cannot be drawn is recorded with the reason under the key of the preview, and is not tried again until the recipe changes. What says nothing about the file is not recorded, and is tried again when somebody asks: a disk error, a lack of memory on the machine, a file that is missing, is a link, or no longer has the content that was imported, and a request that was given up. Error codes and the fixed wording of the libraries tell which it is, and never text that a file can put into a message.
- **Requests** → requests for the same preview share one drawing, and only a set number are drawn at once. A request that is given up leaves the queue, and a drawing that nobody waits for any more is ended.
- **Captured previews** → for a model, the browser sends a PNG of at most 2 MiB. Satchel draws it again at both sizes and keeps the first one for the same files. The browser names the `revision` of the asset that it showed, and a picture of another revision is refused before it is drawn, because the asset may have other files by then (AC-U147). A model without one is shown by its texture, if it has any.

### 8.1 Acceptance criteria

- **AC-Q1** Filename tokens split on `_`, `-`, `.`, digits and camel case.
- **AC-Q2** Filters combine with AND, except within a multi-value filter set to any.
- **AC-Q3** Paging through results neither repeats nor skips an asset when nothing changes between pages.
- **AC-Q4** With 400,000 synthetic assets, a first page with facets returns in under 500 ms on the development machine. Its statements read indexes and no whole table, and count the matches once.
- **AC-Q5** Ignored assets never appear unless the status filter asks for them.
- **AC-Q6** A preview is generated once and served from the cache. A failed preview falls back to the kind icon and records the reason.
- **AC-Q7** An animated preview plays in the library while the pointer or the focus is on its cell, and on its asset page. Otherwise the cell shows its first frame. When the system asks for less motion, it never plays in a cell.
- **AC-Q8** After an import, a sidecar, a regrouping, a split, a merge, and a change of tags, licenses or names, the index equals one that is built anew. An import indexes its pack once. A library from before the index gets one at the next start, also when that start is interrupted and tried again.
- **AC-Q9** Quotes, stars, brackets and operators in a query are plain text and never cause an error.
- **AC-Q10** A shelf shows the first assets of the list that its pack shows for the same search.

- **AC-Q11** A file of a pack that is broken, lies about its size, takes too long, needs too much memory or crashes the drawing gives a failed preview with a reason, and the server goes on. The result does not depend on what was drawn before: too much memory or a crash counts only when it happens in a process that has drawn nothing else. An SVG reads no other file and no address.
- **AC-Q12** A disk error, a lack of memory, a process that was stopped, a missing or changed file and a request that is given up are never recorded as a failed preview, and the next request tries again.
- **AC-Q13** Pixel art is enlarged only by whole numbers and gets no color that it did not have.
- **AC-Q14** A font's preview is drawn with that font. One that cannot be drawn fails, and no other font is shown.
- **AC-Q15** A preview that the browser captured is taken for models only, as a PNG of at most 2 MiB, and is drawn again before it is stored.
- **AC-Q16** Requests for one preview share one drawing. It ends early only when nobody waits for it any more.
- **AC-Q18** With a policy, a search over 400,000 assets stays within the time of AC-Q4, and the numbers of passing and blocked assets add up to the assets that match the rest of the search.
- **AC-Q19** The facets count the vendors, collections and licenses as if none of their own list were chosen, and each number is that of the assets that a filter by it finds. Several ids of one filter find what either of them does. With any of these filters a search over 400,000 assets stays within the time of AC-Q4 and needs no other count.
- **AC-Q17** After a split or a merge, each asset has the preview of the files that it has now. A picture from a browser is not shown for a model whose files changed, and a new one is asked for.

## 9. MCP Server

Twelve tools. Results are compact by default. Asset bytes never pass through MCP, except preview images.

| Tool | Inputs | Returns |
| --- | --- | --- |
| `search_assets` | query, kinds, tags, collections, vendors, packs, licenses, status, policy, include_blocked, limit, cursor | Compact results, facets, next cursor |
| `get_asset` | asset_id | Files, effective terms, entitlement, tags, provenance, project usage |
| `get_preview` | asset_id, size | The preview as image content |
| `list_library` | what (collections, vendors, packs, tags, policies, licenses), filter | Names, ids, counts |
| `fetch_asset` | asset_id, project, policy | A signed URL per file, or local file paths over stdio. Records the asset under the project |
| `export_credits` | project, format | Attribution lines for assets that require credit |
| `list_unindexed` | pack, kind, limit, cursor | Assets in `imported` status, oldest first |
| `inspect_pack` | pack_id | File tree, groups, group candidates, license evidence, preview URLs |
| `propose_metadata` | asset_id, pack_id or group_proposal_id; fields, tags, confidence, evidence | Proposal id, or applied under auto-accept |
| `group_files` | file_ids, asset name, confidence, evidence | Proposal id, or applied under auto-accept |
| `propose_license` | pack_id, license slug or draft with terms, evidence | Proposal id (§7) |
| `mark_analyzed` | asset_ids or pack_id, notes | New status |

- There is no tool to confirm a license, edit a policy, trust a sidecar or mark an asset `reviewed`.
- `fetch_asset` evaluates the `policy` argument, else the project's policy, else the default policy, and refuses an asset that fails. In the free core an agent may name a different policy, and the event records which one was used. Enforcing the project's policy is a team feature (§12).
- `fetch_asset` creates the project when the name is new, with the default policy.
- Preview URLs in results are signed links under `/files/`, so they work wherever asset downloads work. Over stdio they are local paths.
- Tool descriptions say when to use each tool and what not to do.
- Errors carry a reason the agent can act on, such as `policy_blocked: attribution_required` or `license_unconfirmed`.
- The resource `license://<slug>` returns a license's text and terms.

### 9.1 Acceptance criteria

- **AC-M1** `search_assets` hides blocked assets unless `include_blocked` is set, in which case each shows its blocking terms.
- **AC-M2** `fetch_asset` on a failing asset returns the reason, no URL, and records nothing under the project.
- **AC-M3** A signed URL works until it expires, serves only its file, and fails when altered.
- **AC-M4** Every tool call that changes data writes one event with the client as actor.
- **AC-M5** `propose_license` without evidence is rejected.
- **AC-M6** `export_credits` lists every fetched asset whose `attribution_required` is `yes`, and flags those where it is `unknown`.
- **AC-M7** `propose_license` on a pack whose license is `confirmed` creates a proposal and leaves the confirmed license in force.
- **AC-M8** Over stdio, `fetch_asset` applies the same policy checks and returns absolute paths that exist.

## 10. Agent Indexing & Review

Proposals collect in the Inbox (§11.1), grouped by pack. A person accepts, edits or rejects each field, or accepts a whole pack. Accepting writes `human` provenance for edited fields and keeps the agent's provenance, marked as accepted, for the rest. Both are then protected (§3).

An agent can describe a group before anyone accepts it, by passing the group's proposal id to `propose_metadata`. Accepting the metadata accepts the group first, and rejecting the group rejects the metadata that depends on it. So one review covers both.

A pack that arrived with a sidecar has no proposals. The Inbox lists it as ready for review, and a person can mark one pack or many as reviewed, which marks their fields as accepted. This is optional → `analyzed` assets are already searchable and, once their license is confirmed, usable.

**Reviewing by hand** → marks every asset of the chosen packs that is `imported` or `analyzed` as `reviewed`, and the pack with them, and accepts the values that agents and the importer gave them. Their tags are accepted as a list, so no later sidecar replaces them, and each tag still says who gave it. The main file of each asset is accepted like a value, whoever chose it, also when only the rules did. From then on it is as §3.1 says of an accepted one. Ignored assets stay ignored, and a pack that is set aside as a whole is left as it is. It changes no license and no license state, and accepts no license either, because only a confirmation does that (§7). Sending packs back does the reverse for the status → `analyzed` and `reviewed` assets are `imported` again, and what was accepted or written by a person stays protected. The status counts as given by the person, as when they take an asset back. So an agent or a sidecar may raise it again, and cannot set the asset aside.

A review accepts only what the person could see. So it names each pack with its revision, which the Inbox and the details of the pack show. It is another one after each change of a value or of who gave or accepted it, of a tag, a status, a main file or the assets of the pack. It stays the same when something is written again as it was, as by the same sidecar that is applied once more. It also stays after a change of its license, which a review does not accept, and after a person renamed a tag, or renamed or merged a collection or a vendor. Only a person does that, and it changes no value of an asset. Two tags that became one, and one that was removed, are a change of the tags. When something is left to review in a pack that has another revision by now, the pack is left out, the others are done, and the answer names it.

When one of the chosen packs is still `staged`, has no assets or does not exist, both are refused for all of them. Otherwise each pack is changed in a transaction of its own, so that other requests and imports get their turn while a whole library is marked. When something fails on the way, the answer says how many packs were done, also when it was none. Those stay, and asking again does the rest.

`agent_auto_accept` is off by default. When on, metadata and grouping proposals at or above the confidence threshold (default 0.8) apply at once and mark the asset `reviewed`.

The repo ships `skills/index-asset-pack/SKILL.md`, which teaches any agent this procedure.

1. Call `list_unindexed` and take one pack at a time.
2. Call `inspect_pack` before looking at single assets.
3. When the pack's store page is known and you have web access, read it. Use it for the pack's title, description, vendor and source address, and quote it as license evidence. Never sign in, and never download from it.
4. Fix grouping first, and use the returned proposal id to describe the new group.
5. Propose the pack's own description, collection and tags, then look at each asset's preview. Propose a name, kind, one-sentence description, style and tags from the existing vocabulary. Add a tag only when nothing fits, and say why.
6. Propose a license only from evidence. With none, propose nothing and say the license is unknown.
7. Set confidence honestly. Below 0.6, say what would resolve the doubt.
8. Call `mark_analyzed` with a short summary.

Hard rules → never infer a license from art style, the vendor's usual terms or similar packs; never mark AI training as allowed without a quoted source; never rename or move files.

Starter styles → pixel art, low poly, hand-painted, stylized PBR, realistic PBR, vector, voxel.

### 10.1 Acceptance criteria

- **AC-R1** A proposal changes nothing until accepted, except under auto-accept, and except that `propose_license` moves an `unknown` license state to `proposed`.
- **AC-R2** Auto-accept never applies a license proposal, at any confidence.
- **AC-R3** Accepting a whole pack applies its open metadata proposals and marks it `reviewed`, but leaves its license unconfirmed.
- **AC-R4** A person can send an `analyzed` or `reviewed` pack back to `imported`, so agents are offered it again. A later sidecar can raise its assets, and sets none of them aside.
- **AC-R5** Agent-sourced values carry a marker in the UI until reviewed.
- **AC-R6** An agent can group files and describe the group in one pass, and a person can accept both in one review.
- **AC-R7** Marking many sidecar packs as reviewed confirms no license.
- **AC-R8** Marking packs as reviewed touches no pack that the person did not choose, writes one event for each pack, and changes nothing when it is asked for again. A pack in which a value, a tag, a status, a main file or the assets changed since it was shown is not touched either, and the answer names it. The same sidecar applied again, a tag with another name and a collection or a vendor that was renamed or merged are no such change.
- **AC-R9** While all packs of a large library are marked as reviewed, other requests are answered between two packs. When it stops halfway, each pack is changed wholly or not at all, the answer says how many were, and the same request does the rest.
- **AC-R10** After a review, no sidecar and no agent replaces a value or the tags of the pack or of a reviewed asset, or the main file of a reviewed asset, whether a sidecar or only the rules chose it.

## 11. Web UI & HTTP API

How the pages look and speak is in §11.4.

| Page | What it does |
| --- | --- |
| Library | One shelf per pack: name, vendor, collection and the first assets that match, with "Show All". One pack alone shows all of its assets. Filters at the side, which are always the same. Policy switcher |
| Pack, collection, vendor, license, tag | Their info opens beside the shelves. None of them has a page of its own, apart from the license |
| Asset | Opens beside the shelves: large preview, files, effective terms, provenance markers, projects, split and merge |
| Inbox | Everything that needs a person (§11.1); upload of archives, folders and sidecars; job progress and recent imports; trusted restore |
| Licenses | License catalog, term editor, saved copies, source quotes, link to the original, entitlements, confirmation for all packs; policy editor with a live count of passing assets |
| Projects | Projects, fetched assets, credits export |
| Settings | Paths, detected tools, auto-accept, tag and style vocabulary, export |

| Address | Page |
| --- | --- |
| `/` | Library |
| `/packs/:id` | Library with that pack alone, for old links |
| `/inbox` | Inbox |
| `/licenses`, `/licenses/:id` | Licenses, and one of them |
| `/settings` | Settings |
| `/icons` | Icon Key |

- **Addresses** → the search, the filters and the open asset are in the query of the address, under the names that the API has for them. Packs, collections, vendors and licenses are there by their ids, each up to 20 times, and tags by their names. So is what is open in the side panel: an asset as `asset=<id>`, or an info as `info=<kind>:<value>` with the kinds `pack`, `collection`, `vendor`, `license` and `tag`. So back, a reload and a shared link open the same view. What an address holds that Satchel does not know is left out. `/packs/:id` of an old link becomes the library with that pack, without a step of its own in the history. Its other parameters go along, and its `info=true` becomes the info of the pack. Typing in the search does not fill the history of the browser with every letter. The search starts a moment after the last letter. A filter that is chosen in that moment stays, and a person who opens another page in it stays there.
- **Header** → the logo, the pages with the number of the Inbox (§11.1) and the search, which has a button that clears it while something is in it. "Log Out" is in Settings, and only there when a password is set. It ends the session of this browser and opens Satchel anew, in every tab of this browser, so nothing of the library stays on a screen. A session that was over already is no reason to keep the page. A session that only ended by itself clears nothing (AC-U18).
- **Theme** → System, Light or Dark, chosen in Settings. The browser remembers it. System is the first choice, and it follows the system at once when that changes. A browser that keeps no data for Satchel is on System again at the next load.
- **Fresh data** → an open page asks for the activity every 5 seconds while it can be seen, at once when it can be seen again, and not at all while it is hidden. When the library changed, the number of the Inbox follows at once. A list that a person is reading does not move. The page offers "Show Changes" instead, when something that it shows is older than the change. The Inbox page is the exception. It follows at once, because what it lists is work, and an item that is settled must not wait there to be done again. What counts is the version of the library that the page knew when it asked for the list, and not when the answer came. A change that a person made on the page is shown and not offered. Other pages that were read before are then forgotten, so that none shows for a moment what is no longer true.
- **Login** → when the server asks for a password, the login opens over the page, which stays as it is below. After it the page reads again what it could not read. It never repeats by itself a request that changes something. Only uploads and the review of many packs do that when an answer is missing, and not after a login. That is safe only there: a file that is sent again replaces itself, a commit counts once, however often it is asked for (§11.3), and a review names each pack as it was shown and changes none that is done already (AC-R9). An answer to a question from before the login says nothing about the new session.
- **Times** → are written in the language of the browser, in the same way on every page.
- **Colors** → are the same names in both themes, and text in any of them has a contrast of at least 4.5 to 1 on what it stands on. Nothing is said by color alone.
- **Connection** → while Satchel cannot be reached, one line below the header says so, and the page keeps what it shows. A server that takes a request and does not answer it counts as one that cannot be reached, after 10 seconds for the activity and after a minute for everything else that is read. A request that changes something has no limit, because nobody could tell whether it was done. Uploads are the exception (§11.3). The next answer removes the line, and what could not be read is read again.
- **List of licenses** → one row for each license: its name, the number of its packs, the marks of three terms (§11.4) and the number of its notices. "Add License" takes a name, and maybe a "Source", which is its address, and opens the page of the new license.
- **Page of a license** → its name, its state and a link to the original, its notices (§11.1), then "Terms", "Copy" (§7.1), "Packs", and the confirmation, which stays in view at the bottom.
  - **Terms** → each is a row with its glyph, its answer, its note and its quoted source. "Edit" turns the details of the license and all of its terms into fields, with a group of Yes, No and Not Stated and a note for each term, and "Save" sends all changes together. "Save" and "Cancel" are at the right of the bar at the bottom, so they are in view at every term. They take the place of the confirmation until the editing has ended. An answer or a note that is put back to what is saved is no change any more. For a curated license the page first says that this makes a local copy. It shows that copy afterwards, with what else the person chose or typed. The question that each term answers is its text alternative and its tooltip, and is on the page "Icon Key".
  - **Confirmation** → the button stays in view and has a place of its own, where no other button of the page ever is, so a second click on something else cannot confirm. The second click of a double-click is none either, because the first one may have opened the page. It is not there while the license is edited, because a confirmation is for the answers that are saved, and its place stays free. It is inactive, and says why, while there is unread news. It also waits while a save has no answer, as "Save" and "Cancel" do, whatever page was shown in the meantime, because what is being saved cannot be taken back and a second save of a curated license would make a second copy. What is typed or put back meanwhile is kept for the next save. When the answer is lost, nobody knows whether it was saved. Then the page reads the license again first, as soon as it can. The same holds after a save or a confirmation that was answered, when the page could not read the license after it. The bar then says that the license has to be read again, and not that an answer is missing.
  - **Packs** → in four groups by evidence (§7), each pack with links to its license files and readmes. Only `same` is selected, and only when the page shows the license for the first time. After that only the person selects. A choice is about the evidence that the page showed, so it is gone once that is another one or the pack is confirmed. It is also gone once the person sent a confirmation for it that was done or got no answer, whatever the state of the pack is when the page reads it. While a confirmation has no answer, no other one can be sent. A pack that is confirmed is listed as such and cannot be selected. A license file or readme of text, Markdown or HTML opens below the pack as plain text, when it is at most 1 MiB. Every other one is a download.
  - **A page that is out of date** → after a refusal the page loads the new state and says what changed, by name. What the person typed or chose stays, as long as it applies. A pack whose evidence or assets are no longer what the page showed is not selected any more. Nothing is sent again by itself.
  - **What the person knows** → the page keeps the state of each license that the person knows, together with what they typed and chose, until a logout or a reload. So it is the same after a look at another page. What differs from it is news and stays at the top until "Dismiss", whatever made the page read the license again. What the person saved or confirmed themself becomes part of the state at once and is no news, and what came with it from someone else is. The bar with the confirmation says that there is unread news and leads to it. The confirmation waits until the person dismissed it or selected a pack. "Save" waits for "Dismiss" after a refusal and while there is unread news about a term or a detail of the license, because it could go over something that the person never saw. News about packs or copies alone does not hold it up. When a curated license gets a local copy, what the person knows about the curated one stays, without packs and with nothing typed or selected.
  - **A visit to the original** → while one waits or runs, the page follows the library by itself, because the person waits for the result.

- **Page of settings** → in groups: "Appearance" with the theme, "Folders", "Tools" with each optional tool as found or missing, "Access" with whether a password is set and "Log Out", and "About" with the link to "Icon Key". Each setting is one row with its name, its value and its variable (§2.2), and has no description. Downloads is always a folder of the library, so it names `LIBRARY_ROOT/downloads`. Without a password "Access" has the notice "No Password Set" with the fact "Anyone on the network can change the library." Apart from the theme nothing can be changed there, because Satchel reads these settings when it starts. They do not follow the library, so the page asks for them each time it is opened or can be seen again, and when Satchel answers again after it was gone.
- **Page "Icon Key"** → every glyph with its one meaning, in groups, and the question that each term answers.

**Editing on the pages.** Every view shows its values as text. "Edit", with the glyph of a pencil, is beside the name of an asset, a pack, a collection, a vendor and a tag in its panel, and of a license and a policy on its page, and turns the rows of the same view into fields, with "Save" and "Cancel". Nothing else on the page can be changed by a click on a value.

- A collection, a vendor and a tag are renamed and merged in their panel, and a tag is removed there.
- When the name of a collection, a vendor or a tag is taken, the form says by what and has "Merge With" and that name. The form of a tag has "Remove Tag", and then a second button that says from how many assets. The address goes along to what is left, in the filter and in the panel and without a step of its own in the history, or is without the tag in both.
- A pack that is set aside says "Ignored" in its panel, also in place of its assets.
- Fields offer what the library has: kinds, collections, vendors, styles, tags and licenses. Any other text can be typed where §3.1 allows a new one.
- What was typed stays after a refusal, a login, a look at another page and "Show Changes", until "Save", "Cancel", a logout or a reload. A refusal names the field, and one of a field that nobody typed in is told at "Save". What was refused and is no longer in its field is told no more. When something else changed the same thing meanwhile, the page shows what it is now beside what was typed, and never the person's own save as such a change. A field that has its saved value again counts as not typed in and follows what is saved. A tag that was typed and not added counts as typed, and "Save" adds it.
- "Save" can be pressed again when the answer is there and the page has read the new state, or could not read it. When what was edited has become something else, such as the collection that it was merged with, whatever was typed in the meantime goes along.
- Escape closes no panel in which something is edited. Opening something else in the place of the panel asks first when something was typed in it, also about a purchase, and "Keep Editing" goes back to the field that had the focus.

**Policies on the pages.**

- **Switcher** → "Policy" is the first of the filters, with "No Policy" and every policy. It is in the address, and stays when the library is narrowed. With a policy, the filters have "Allowed" and "Blocked" with their counts, the picture of a blocked cell is dimmed and the cell has the glyph for it, and a shelf says how many of its assets are allowed. A policy hides nothing, so "Clear" keeps it and clears only what was chosen of the two. Another policy shows the same assets, so the list stays at its place. Only what the chosen policy says is ever on the page. Until its answer is there, no cell, shelf, count, pack, asset or term has a result. "Loading…" stands once in the line above the list, and where the pack and the asset will have theirs. When something cannot be read, the page says so there, and shows no older result beside it, also not one of the same policy. Assets that were chosen by the result of one policy are not shown for another one. The tooltip of a blocked cell says what blocks it. A policy that was deleted is left out of the address.
- **Asset and pack** → with a policy, their panels say "Allowed" or "Blocked" with the name of the policy, and the terms that block are marked in the list of terms.
- **Editor** → "Policies" is a part of the page Licenses with one row for each policy: its name, the marks of its rules, "Default", and how many assets pass. A policy opens on a page of its own with its name, one group of Any, Yes, No and "Yes or No" for each term, a switch "Allow Unconfirmed Licenses" and the number of assets that pass, which follows every change at once. It is read before "Edit", like every other view. While it is edited, that number stays in view at every term beside "Save Policy", which sends all of it. The page says so while it is counted, and when it could not be counted. The number leads to the library with that policy.
- **Default and deletion** → a policy that is not the default has "Make Default", and its form has "Delete Policy", which asks once more. The default one has neither, because something always has to decide (§7). Why a policy or a purchase could not be removed stays in its form, also when it can no longer be removed there. What somebody else removed before is gone as the person wanted, and a purchase in which something was typed can be added anew.
- **What a policy blocks** → is also listed there: each reason with the number of assets, the largest first, because a person wants to know which license to look at.

**Purchase** → the entitlement is the part "Purchase" in the panel of the pack, with "Add Purchase" or "Edit", and opens in place. When the pack has another license than the one that was bought, it names that one, and the form has "License" with both, at the one that was bought. Nothing but that choice moves the purchase. A new one is for the license that the panel shows, and is refused when the pack has another one by now. "Remove Purchase" in the form asks once more. A pack without a license has no such part (§7).

**Review** → the notice "Not Reviewed" opens in place and lists the packs, all selected, with "Mark 12 Packs as Reviewed" (§11.1). The panel of a pack has "Mark as Reviewed" at its top while agents or the import wait for a review, and says at its end how far the review is, with "Send Back to Agents" once the pack is analyzed or reviewed. "Mark as Reviewed" is there only once, so it is left out while the notice with it is there. Its room stays free after it was used, until the panel is opened anew. The two are never in the same place, so a second click never does the other one. Neither is there while the pack is edited, is ignored or has no assets. When the pack changed since it was shown, nothing is done, the page shows the new state and says so.

**Backup** → Settings has "Export Sidecars", how many packs the running export is done with, and what became of the last one: when it ended, how many sidecars were written, were the same already and were left out, and how many originals it kept (§6.5). What there is none of is not named, except "0 Written" when there is nothing else. The packs that were left out are listed below each reason, which is there once and short, each pack with a link to it in the library, and with the number of those that the answer does not name. A reason that is a notice has the title of the notice and leads to the Inbox. All of it follows by itself while the page can be seen, also for an export that was started elsewhere. While one runs, the button does nothing. "Saved In" names the folder that the sidecars are in, and "Download Sidecars" gets them as one file (§6.5). Both are there once an export has ended, the second one only when it wrote a sidecar or found one the same. The notice "Sidecar Not Trusted" opens in place, lists the packs and shows for the selected ones what would change, and "Restore 12 Packs" is there only after that (§11.1). The panel of the pack has "Restore from Sidecar" for a pack with an imported archive, which opens the same for that pack alone, also without the notice. It is left out while the notice is on the page.

| Address | Page |
| --- | --- |
| `/policies/new`, `/policies/:id` | A new policy, and one of them |

The API is JSON under `/api/v1`, uses the query layer and zod schemas that MCP uses, and adds the human-only actions: accept and reject proposals, confirm licenses, edit policies, trusted restore.

- **Changes** → the activity has a `libraryVersion`, which is another one after every change that is recorded as an event. So every change that a page can show records one (AC-A24). A preview that failed is recorded too, but changes nothing that a page shows, so it does not count. An open page asks for it every few seconds and offers the new state, so it costs one look at the newest events.
- **Inbox** → the API gives the items of §11.1 in their order, and the activity has their number. A dismissal names the key and the fingerprint of the item that was shown, and gets 409 when the item is something else by now, was settled or cannot be dismissed. Importing or ignoring a held archive, trying an import again and applying a sidecar can name an item in the same way. Then the same check comes first, in the same transaction, and an item that was dismissed counts as settled.
- **Export** → `POST /export/sidecars` takes the ids of packs, or none for all, and answers at once. `GET /export/sidecars` says when the running or last export started and ended, how many packs it is done with, how many sidecars it wrote or found the same, how many originals it kept (§6.5), and which packs were left out and why, at most 500 and the number of the others. `GET /export/sidecars/download` is the ZIP of §6.5, and 404 when there is no sidecar.
- **Restore** → `POST /restore/foretold` takes the ids of at most 20 packs, and gives for each the fingerprint of its sidecar, a `revision`, what would change, which licenses would become confirmed with all of their terms, and what the sidecar says in vain (§6.4), or the problem for which it cannot be restored. Each change names what it is about (the pack, an asset, a license, or a number of assets), the field by its name in a sidecar, both values as text, whether it replaces what a person decided, and whether only the record of who wrote the value changes. `POST /restore` takes the packs with both, and says how many were queued and which changed since. The activity lists the packs whose last restore failed, with the reason.
- **License of packs** → a request that gives packs a license names the one that the person saw on them, or says that there was none. When one of the packs has another by now, none is changed and the answer is 409.
- **Edits** → `PATCH` of an asset, a pack, a collection, a vendor, a tag or a license takes `revision` and only the fields that change or that the person accepts as they are (§3.1), and answers with the id of what has them now. That is another one when a curated license got a local copy, or when a collection, vendor or tag was merged. The `revision` is the `editRevision` of the details, or the only one that a collection, vendor or tag has. A field that is not valid gets 400 with `fields`, which has a sentence for each of them. Another state gets 409, and a name that is taken gets 409 with `taken`, which has the id and the name of what has it. A merge of two collections, vendors or tags sends that id as `mergeInto`, and gets 409 when the one with that id has another name by now. `GET /collections/:id`, `GET /vendors/:id` and `GET /tags/named?name=` tell how many packs and assets a change of it reaches. The first two also name the first 20 packs in the order of their names, as `firstPacks` with the number of their assets. The tag is also found by a former name, and the answer has the present one (§3.1). `GET /suggestions` tells what the library has for a field. For `pack` and `license` each comes with its id.
- **Filters** → `/shelves`, `/facets` and `/packs/:id/assets` take the same ones (§8). `kind`, `licenseState`, `status`, `tag`, `collectionId`, `vendorId`, `packId` and `licenseId` can each be there several times. With a `packId` as a filter, the assets of a pack are only found when it names that pack. A vendor and a collection are given as `{ id, name }`, or null without one, also in the details of a pack and of an asset.
- **License text** → a person gives a text of at most 1 MiB, with the address that it came from if there is one. The answer says whether it is a new copy. Asking for the page again only queues the visit. The license has `isVisitPending` until it ended, and then `lastVisit` with the result (AC-L30). It gets 400 with the reason when no page can be read for the license (AC-L27, AC-L28).
- **Split and merge** → an asset has a `revision`. `POST /assets/:id/split` takes it with the ids of the files and the name, and answers with the id of the new asset and with the name and kind of the one that stays (`remaining`). `POST /assets/:id/split/foretold` takes the same without the name, changes nothing, and answers with that name and kind. `POST /assets/:id/merge` takes it with the id and revision of each other asset, at most 10,000, and answers with the values of a person that were not kept, and with `needsReview` and `needsConfirmation` when a review or a confirmation was taken back (§5.4).
- **Evidence** → a license and a pack name the license files and readmes of each pack with the ids of the files, at most 50 for one pack and how many more there are. Licenses come first, so a person can read them before confirming.
- **Notices** → a pack, an asset and a license have those of §11.1 that their page shows, in the form that the Inbox gives them. Only "No License", "Not Reviewed" and "Sidecar Not Trusted", which can be about every pack of the library, list just the one pack there. The number of all is beside it, and the key and the fingerprint stay those of the whole notice (AC-U189). A shelf and the list of licenses have their number, and a card says whether the asset itself has one. All of them come from the Inbox as it was read last, and that is read again only after the library changed.
- **Copies** → packs and assets say whether the license that applies has a saved copy, or that there is no license.
- **Captures** → an asset says when a picture of it is wanted from the browser, which is when it is a glTF model and no browser has sent one yet (§8). `PUT /assets/:id/preview?revision=` takes it with the `revision` of the asset that was shown, and gets 409 when the asset has another one. The page says nothing about that, and the next one that opens the model sends a picture.
- **Settings** → has the paths, whether a password is set, and each optional tool with the variable that names it and whether it was found as a program.

Without `UI_PASSWORD`, anyone who can reach the port can take human-only actions, including an agent with network access. Settings and the deployment docs say so.

A shelf exists so that a pack with thousands of icons cannot bury a pack with ten. The shelves are the only overview, and there is no view that mixes the assets of all packs.

The library is one page that only gets narrower. Whatever is clicked in it, such as a pack, a collection, a vendor, a license, a tag or a kind, narrows it to that and changes nothing else. A value takes the place of others of its group, because the person asked to see that one. No click leads to another page, and the filters are the same before and after it. What is known about a pack or anything else that has an info is in the side panel.

- **Shelf** → a line with the name, vendor, collection and number of matching assets of the pack and the number of its notices (§11.1), each with its glyph, and below it at most 3 rows of cells. When not all assets fit, "Show All" with their number takes the last two cells and narrows the library to the pack. So does the name. Vendor and collection narrow the library to themselves, and the button "Info" opens the info of the pack. All of them look like the rest of the line until the pointer is over them or they have the focus. An asset that does not fit into the place that is left is skipped, and smaller ones after it fill it. What is still free then is filled with the skipped ones, made smaller, so a shelf has no hole while its pack has more assets.
- **Cells** → squares of one size. An icon, and an asset without a picture, takes one. Another image takes 1 to 4 along its longer side, for up to 64, 192 and 512 px and above, and a background always 4, each in its own proportions. Each asset takes the first free place in the order of the list, so small ones fill the gaps that large ones leave. More assets never move those that are there. A slider sets the size of a cell from 52 to 132 px, and the browser remembers it. As many columns as fit at that size share the whole width of the window, so a cell is a little larger than chosen. An open asset takes whole columns away and changes the size of no cell, so what a person clicked stays where it is and as large as it was. What is left beside the columns is the width of its panel, which is at least 300 px. The page asks for enough assets for the screen or the window, whichever is wider, and asks again when the window gets wider than that. The API gives at most 200 for a shelf. When those do not fill 3 rows, the shelf has fewer.
- **Pictures** → a cell shows the preview (§8). It shows the kind and the file name when there is none, and while one takes longer than a second. At most 4 are asked for at once, and one without an answer after 45 seconds gives its place to the next, because a drawing may take 30 (§8). It is asked for again when the cell comes back into the page. After an outage only those in the page are asked for again. Names, vendors and paths are shown as text, in the direction of their writing, and are cut off where their place ends. The whole name is in the text alternative.
- **Loading** → shelves are read 30 at a time, the next ones before a person reaches the end. Only shelves and cells within 400 px of the view are in the page, and the shelf that has the focus on a cell, on its name or on "Show All" or whose asset is open. The order can change between two parts, for example when a pack gets another name. A pack that the page has already is then not shown again. One that moved before what was read is missing until "Show Changes", which is offered then.
- **Place** → back leads to the same shelves or cells at the same place as before. A change of the window or of the cell size, and "Show Changes", keep the shelf that is at the top of the view. When "Show Changes" finds that shelf gone, the next one takes its place, and no more is read for that. Only for a person who comes back are shelves read again, as far as they were then. A library that was narrowed, a new search and a new filter start at the top, and so does a cleared one. A search that gets no answer keeps what is shown, and the page says so. What is open in the side panel stays when the library is narrowed, also an asset that does not match any more. On a small window it closes, because it would lie over what the person asked to see.
- **One pack alone** → when the filter has exactly one pack, its shelf has no end: below the same line are all of its assets that match, in the same cells, read 200 at a time before a person reaches the end. When something above them opens or closes, what a person looks at stays where it is. When the window or the cells change their size, the open asset stays where it is in the view, and without one the first asset that can be seen whole, however often that happens. After "Show Changes" it stays too, and when it is gone the next one takes its place. A pack without assets says "No Assets", and one that is set aside "Ignored", both below its line.
- **Filters** → are always the same groups in the same order: Policy, Result (only with a policy), Kind, License State, Collection, Vendor, License, Pack and Tags. Their choices are those of the whole library, whatever is set, and only the counts change. Each count is what that choice would give beside the other groups. Several choices of a group are either of them. Several tags are all of them, unless a person chooses any. A choice without a match is dimmed and stays where it is. A long name takes two lines before it is cut off, and its tooltip has all of it. A group that the library has nothing for is left out.
  - Collection, Vendor and License list the 8 with the most assets in the whole library, by name. When there are more, a field finds the others, such as "Add Vendor". It offers those with a word that begins with the typed text, with their number of assets. A library has too many packs for a list, so Pack has only such a field. What was chosen and is not in the list stands above the field, and a press removes it. One that has no assets any more is there as "No Assets".
  - The field for a tag offers the tags that begin with the typed text, and takes any other text too. The status has no choices of its own, but one that a link set, as that of the Inbox does, is shown and can be removed. When something above a field is removed, the focus goes to the next one or to the field.
  - At 900 px and below the filters open as a sheet (§11.4), and its "Clear" keeps the search.
- **Line above the cells** → says how many assets in how many packs match, and then has a chip for each thing that the library is narrowed to, apart from the search and the policy: its glyph, its name and a button that removes it. The name of a pack, a collection, a vendor, a license or a tag in it opens its info. "Clear" after the chips, and "Clear Search and Filters" in place of a list without a match, show all again. The line begins and ends where the cells do and stays in view, so the chips are one row, which is scrolled sideways when they do not fit. Where the line is narrow, that row is below the number. A count that could not be read is told there, with a button to count again.
- **Nothing to show** → a library without assets says how to add the first pack, with the downloads folder and with an upload in the Inbox. A search without a match says that nothing matches.
- **Keyboard** → each shelf is one stop for Tab, and the arrow keys go from cell to cell and on to the next shelf. `/` goes to the search. Escape closes the open asset, but not from a form that a person fills in.
- **Double-clicks** → what a click opens can move other things under the pointer. So the second click of a double-click counts only on what the first one was on, and nothing that opens or changes something answers to it. A request that changes something is sent once, however often its button is pressed.

**The side panels.** An asset, a pack, a collection, a vendor, a tag and a license each have a panel with what is known about it. It opens at the right of the library, and at 900 px and below as a sheet from the bottom (§11.4). Only one is there at a time, and which one is in the address. The panel of an asset opens with its cell. All others open with the small button "Info", which is beside the name on a shelf and in another panel, or with the name in the line above the cells. The same button closes its panel again, and says whether it is open.

- **What can be pressed** → a name in a panel narrows the library to it: the kind of an asset, its pack, vendor, collection, license and tags, and those of a pack, and the packs of a collection or a vendor. So does the number of assets. The panel stays open beside the narrowed list, and on a small window the sheet closes, because it would lie over the list.
- **Pack** → its name, the number of its assets, "Ignored" when it is set aside, and what the policy says about it. Then its notices, "Mark as Reviewed", its vendor, collection, version and license with its state and the marks of its terms (§11.4), and the link "Source" to the page that the pack came from. Below that are the description, every term with its note, the license files and readmes, the archives, the purchase, the tags and the review.
- **Files** → a license file or a readme of text opens in place as plain text, every other one is a download, and none is ever a page (AC-U74).
- **Collection and vendor** → the name, the number of assets and packs, and the first 20 packs by name, each with the number of its assets. With more than 20 packs, "Show All" narrows the library to all of them.
- **Tag** → the name and the number of assets that have it themselves or from their pack.
- **License** → the name, its state, the number of assets and packs that have it, its notices, every term with its note, the link "Source" to the original and "Open License", which leads to its page. Only there it is confirmed, edited and gets copies, so this panel has no "Edit", and its notices lead there too.
- **Form** → "Edit" turns a panel into the form of what it shows. After "Save" or "Cancel" it has the info again. A form is no step in the history, so back never shows one again. The form of a pack waits for what was typed about its purchase, with the question over that, and has not begun when the person turns away from the question.
- **What was typed** → stays when the panel closes, also with another page, and is there again when the panel of the same thing is opened again. A form in which nothing was typed is gone with its panel. What was typed about the purchase of a pack that has no license any more is gone too. Something else does not take the place of what was typed before the person has said what becomes of it. While that question waits, "Info" and "Edit" lead to it, and "Info" says what is really shown.
- **Focus** → goes into a panel that a person opens, and back to what opened it when it closes, or to the page when nobody sees that any more. Escape and a tap beside the sheet close a panel only when no form is open in it. An address that names an asset and something else shows the asset.

**The panel of an asset.** Its notices come first (§11.1). It gets the focus when a person opens it, and gives it back to the cell when it closes. A reload opens it again and leaves the focus alone, except on a small window, where nothing beside the sheet can be used and so the focus is in it.

- **Picture** → on a ground that can be grey, light, dark or checks, which stays for the next asset. Pixel art is enlarged by the largest whole number that fits, also on a screen with several pixels for one of the page, and so each of its pixels is as large as the others. An animation plays and can be paused. When the system asks for less motion it waits for "Play". Without a picture the panel shows the kind and says why there is none.
- **Audio** → plays with the controls of the browser, and its length is shown. When the browser cannot play it, the panel says so. When the file could not be read, it says why, and the sound is there again once that has passed, for example after a login (AC-U144).
- **Models** → a GLB or glTF file opens in a viewer that is loaded only then. It asks for textures and buffers by their paths in the pack, and loads what unpacks Draco, KTX2 and Meshopt from Satchel. When nobody has sent a picture of these files yet, the browser takes one and sends it (§8). The panel says when a model cannot be drawn, for example without WebGL or with a file that is gone, and shows its kind. Then no picture is sent. It is told each time that the model is opened, and what a later try can settle is tried again then. When the browser takes the graphics away while a model is shown, the panel says to open it again. While they are still gone then, it says to reload the page (AC-U140).
- **Limits of a model** → a small file can claim so many points that the page would stand still, so it is checked before the viewer gets it. A model is not opened when one of its accessors claims more than its buffer holds, when it draws more than 10 million points, each repetition counted, or when it unpacks to more than 256 MiB that are not in the file. An accessor without any bytes counts as unpacked. The panel says which of these it is, and the download stays (AC-U141).
- **Order** → name, kind and size, then the pack over the whole width and on two lines before it is cut off, and its vendor and collection, then the notices, the picture, the description, the tags and the facts, the license, and the files. A small "Info" beside the pack and beside the license opens their panel.
- **What cannot be shown** → is told with the glyph and the name of its kind and one sentence.
- **License** → is a card of its own with its name and its terms, so that both are seen as one. What is open about it is told by the notices above and not again in the card, and the notes to the terms are in the panel of the license. Without a license the card says "No License", unless a notice does.
- **Facts** → the path in the pack with "Copy Path". That works without `https` too, because most people open Satchel by an address at home. A name that an agent chose and nobody accepted has the notice "Name Not Checked" with "Accept", which accepts it as it is (§3.1), and "Rename". Only an ignored asset shows its status. The tags of the pack stand apart from those of the asset. Each file has its path below the folder that all files of the asset share, its size and a download. A file that is gone from the disk says "Missing" and has none, and the asset has the notice "File Missing".
- **Split Asset** → a person chooses files and types the name of the new asset. The page says how many files go and how many stay, and that both keep the description, tags, status and license. When the asset that stays gets another name or kind (§5.4), it says that too. Only the server has the rules for it, so the page asks (AC-U142).
- **Merge** → a person finds assets of the same pack by name and chooses them. All chosen ones are listed with their files, and one of them, at first the open one, keeps its name. The page says which are gone afterwards, and at each of those whether it has changes that were not saved, because they are lost with it. A merge names the revision of each asset as the list showed it.
- **Afterwards** → the panel says what was done. After a merge it names the values of a person that were not kept, and says when the asset has to be reviewed or its license confirmed again, with a link to the license. The asset that stays is open then, and the address of one that is gone is not left behind. A refusal is told at the form. What was chosen and typed stays after it, after a login, after "Show Changes" and after a look at another asset or page, also while it is sent, and an answer changes only the form that it belongs to. Escape closes the asset only when no form is open in it. When an answer is lost, the form says that it may have been done and can be tried again (AC-U143). What was done is told until another asset is opened.

A cell has an amber corner only when the asset itself has a notice (§11.1), such as a missing file. What its pack or its license needs is told once, at the shelf and in the info of the pack, and not on each cell.

### 11.1 Inbox

The Inbox is the one place for work that a person has to do. There is no other queue and no separate notification list. What it lists are notices, and the same notice is shown at the top of the page of what it is about. The navigation shows how many there are.

| Notice | Subject | One for each | Fact | Actions | Leaves when |
| --- | --- | --- | --- | --- | --- |
| License Not Confirmed | License | License, whatever the number of packs | Number of packs | Review | It is confirmed for all its packs, or they get another one |
| No License | Pack, or vendor when there are several | Vendor with packs that have none | Number of packs | Choose License | Each pack has one |
| License Copy Missing | License | License with an address and without a copy | Why the page was not saved | Add Copy, Dismiss | A copy exists, or the person dismisses it |
| Possible Update | Pack | Held archive | File name of the archive, and "21 of 23 Files Match" | Import, Ignore | It is imported or ignored |
| Import Failed | Archive | Archive | The reason | Retry, Dismiss | A retry succeeds, or the person dismisses it |
| Sidecar Changed, Sidecar Not Valid, Sidecar Mismatch | Archive | Archive | What is wrong, or "3 Paths" | Apply or Retry, Dismiss | It is applied, or the person dismisses it |
| Sidecar Not Trusted | Pack, or none when there are several | All of them together | Number of packs | Restore, Dismiss | They are restored (§6.4), or the person dismisses it |
| File Missing | Asset, or pack when there are several assets | Pack with files that are gone | Number of files | Open, Dismiss | The files are back, or the person dismisses it |
| Not Reviewed | Pack, or none when there are several | All packs that are ready for review | Number of packs | Review, Dismiss | They are reviewed, or the person dismisses it |

Proposals from agents come with milestone 5.

**A notice** has one form wherever it is shown → the glyph of its type, its title out of the table, its subject as a link, one fact, and at most two actions, the main one first for a reader. The title of a type is always the same words. A fact is a count, a short value, or one sentence, never more. What a person needs to know beyond that is on the page that the main action opens, or opens in place. The file name of an archive is never cut, here and in Recent Activity, because two names can differ at any place. Without room it goes on in the next line, after a hyphen or an underscore where that is possible.

**On the page of its subject** the same notices are in one list below the heading, without the subject when that is the page itself. A pack shows its own first and then those of its license. An asset shows its own first, then those of its pack, and then those of the license that applies to it. The notices of an archive are shown in the panel of the pack that came from it. A license that is not confirmed is shown only on packs in which it is not, and on an asset only when it is not confirmed there. A notice that is about many packs is shown on each of them. There its main action is for that pack, for example "Mark as Reviewed", and it has no "Dismiss", because that would dismiss it for all of them. Only the Inbox has that. The panel of an asset does not show the pack, so its notice "Not Reviewed" has "Open", which leads to the panel of the pack. "Not Reviewed" and "Sidecar Not Trusted" do not say there how many packs the Inbox has, and the panel of an asset names the pack that they are about. Only the page of a license has "Confirm" (§7). There the notice "License Not Confirmed" has no action, because the confirmation is at the bottom of that page, and the line below the heading does not say the same state again. The panel of a license only leads to that page, so its notices have "Review" and "Add Copy" as in the Inbox. "Name Not Checked" is shown only on the page of the asset, and is not in the Inbox, because a library that an agent described has one for each asset. A dismissed notice is gone from every page.

- Items come from the state of the library and are not stored, so one can never be out of date. All of them are read from one moment of the library. Only a dismissal is stored, and it is for one occurrence. A failed import that fails again is a new one, also with the same content and reason, because it failed only after a person, a scan or another file asked for it. So is a sidecar that is listed, refused or applied again, also when its content was dismissed before. A scan that finds nothing new ends no dismissal. That of a license copy lasts until the address changes, or until the page is refused instead of failing or the reverse, because Satchel may try a page again by itself. When new terms give a curated license a local copy (§7), the dismissal holds for that one too, because its address and its last visit are the same.
- The items are in the order of the table, and each counts. Packs ready for review are optional work (§10). They are the packs with the status `analyzed`. A dismissal of them holds until another pack is ready, or one of them is ready anew, and not only until one is reviewed.
- **File Missing** → counts the files and assets of the pack that are gone, without those of ignored assets. Its subject is the asset when it is only one. A dismissal holds until another file is gone, or one that came back is gone again, and not only until one comes back. When an asset stops being ignored, its files that are gone count as gone anew. While it is dismissed, the assets have no corner either.
- A pack in which everything is ignored asks for nothing about its license. None is to be confirmed, chosen or saved for it, and it is not in the number of packs. A problem with its sidecar stays in the Inbox.
- **License Not Confirmed** → counts the packs in which the license is not confirmed everywhere (§7). This is the number to show. The license in the item has numbers of its own, for the catalog, and they include ignored packs.
- **No License** → a pack is listed when it has no license of its own and at least one of its assets, apart from ignored ones, has none either. Packs that are not imported yet are left out. Packs without a vendor are one item together.
- **License Copy Missing** → only for a license that a pack has. While Satchel still waits to read the page, or is reading it, there is nothing for a person to do, so the item appears after that, with the reason that was stored. With `LICENSE_FETCH=false` nothing waits, so it appears at once and without a reason.
- **Possible Update** → names the pack, the file name of the archive, because several can wait for one pack, and how many files of the archive are the same in the pack. When none are, it says "Same Name" instead. Without the numbers (§5.1) the file name stands alone. Where there is no room, the file name is cut off and not the number.
- **Import Failed** → shows the reason, which does not repeat the name of the archive, because that stands beside it (AC-U200). The folders that its imports left alone, because a person may have used them (§5.3), open in place.
- **Sidecar** → one item for each archive, for the first of these that holds: the sidecar changed after it was applied, it cannot be used, or paths in it match no file or could mean several. Only archives that are imported or held have one. An import that is still to come or is tried again reads the sidecar itself, and nothing reads that of an ignored archive.
- Only those that have "Dismiss" in the table can be dismissed, and only by a person. The others stay until they are settled. A dismissal names what the person saw. When that is something else by now, or is settled, the dismissal is refused and nothing is stored. Dismissing the same item twice changes nothing.
- Reasons and paths can come from an untrusted archive or sidecar. They are passed on as plain text and never as markup.

**The page.** One list of all notices, the uploads, and "Recent Activity". Buttons above the list show only the notices about one kind of subject: All, License, Pack, Asset and Archive, each with its number. A kind without any is left out, and the choice is in the address. When the last notice of the chosen kind is settled, all others are shown. The number at All is the one in the navigation. Without any notice the page says "Nothing to Do".

- "Review" of a license and "Add Copy" open the page of the license (§7), and nothing of that page is repeated here. "Open" opens the asset or the pack.
- **Choose License** → opens in the item. It lists the packs, all selected, and takes a license from the catalog or a new one with a name and maybe a "Source", which is its address. Only packs that the person saw and left selected get it, so a pack that arrives meanwhile is listed and not selected. A new license is added first. Then the page asks whether the packs still wait for a license, and the request says that they had none. When one no longer waits, nothing is chosen and the page says so. "Cancel" stops it as long as nothing is being changed. While a change is on its way it cannot be taken back, so "Cancel" does nothing until the answer is there. A new license that was added stays in the catalog, and the page says so. What a person typed or selected stays until they close it, log out or reload, also when the item is settled elsewhere and after a look at another page (AC-U152). What is being sent goes on meanwhile. A new license that was created stays chosen when giving it to the packs fails, so trying again does not create it twice.
- **Review** → opens in the item and lists the packs, all selected, each with a link to it in the library. A pack that becomes ready meanwhile is listed and not selected. One that changed since it was listed is marked "Changed" and is not selected any more, until the person selects it again as it is now. Many packs take a while, so the button says "Marking 1,400 Packs…" until the answer is there, and the list gets shorter meanwhile. When no answer comes, the page asks again by itself once Satchel answers, at most 5 times, and that does the rest. "Cancel" stops it while it waits for that. After that, and after the 5th time, it says that some packs may be marked already. Packs that the answer names as changed stay in the list, and the form stays open and says how many they are.
- **Restore** → opens in the item and lists the packs, of which at most 20 can be selected at once. The first 20 are, and a pack that comes later is not. "Show What Changes" asks for exactly the selected ones. A single pack is asked for right away. For each pack it then says why it cannot be restored, or lists what §6.4 foretells: that the sidecar was made for another archive, how many other packs have a license that changes, every license that becomes confirmed with its whole name and all of its terms, notes and quotes, the values that a person set, the other changes, and what the sidecar says in vain with the reason. A license that several of the packs have is above them, once and with the names of the packs, but only when every word of it is the same. Below that stands how many values that a person set or accepted are replaced, and then "Restore 12 Packs", which counts only those that can be restored. Another selection takes all of that away until it is shown anew, and so does a pack that leaves the list. An answer for an earlier selection is never shown. When Satchel says that a pack changed meanwhile, that one stays selected, is marked "Changed" and has to be shown again. When the answer to the restore is lost, the page says that it may have begun, and shows nothing as it was.
- **Sidecar** → one that changed can be applied, and one that cannot be used can be tried again. While the archive is held, its sidecar cannot be applied, so only the dismissal is offered. So it is for paths that match no file, because applying the same sidecar again changes nothing. The notice then has their number, and "Show Paths" opens their names in place.
- **After an action** → the page says in one line what was done, or what will be done when it waits for its turn, with the word of the button. When the item was settled or is something else by now, it says that nothing was done and shows the new state. Any other refusal is told at the item, which stays.
- **Recent Activity** → what is running and since when, how many jobs wait, and how the last imports ended, with their assets and warnings. A pack whose last restore failed is in the same list, with the reason. The warnings open in place. When there are more than the answer holds, the page says how many and names the command that shows all of them.

### 11.2 Acceptance criteria

- **AC-U1** Shelves over 400,000 synthetic assets, and one pack of 50,000, stay responsive while scrolling, because only visible cells render.
- **AC-U2** Every page can be used by keyboard alone, and images have text alternatives.
- **AC-U3** Upload shows progress per file, and an interrupted upload leaves nothing in `downloads/`.
- **AC-U4** Changing the policy switcher updates pass and fail markers and counts without a page reload.
- **AC-U175** Every field of §3.1 can be changed on the pages, with the keyboard alone and on a small window, and is shown in its new value everywhere without a reload.
- **AC-U176** Nothing is changed before "Save", "Cancel" leaves everything as it was, and no view has a field for a saved value before "Edit" was pressed. The text of a license is none, because a copy is only ever added (AC-L17).
- **AC-U177** What was typed survives a refusal, a login and a look at another page, and an edit that came from somewhere else is shown and not overwritten.
- **AC-U191** A collection, a vendor and a tag can be renamed and merged, and a tag removed, in their panels. Nothing is merged or removed with the first press, each button says what it reaches, and the filter and the panel are then those of what is left, without a step in the history. When more assets have the tag by now than the button said, nothing is removed, the new number is said, and the next press only asks again. A key that is held down is one press. While a tag is removed it cannot be saved, and the other way round. An address with a former name of a tag, in the filter or for the panel, leads to the tag as it is called now.
- **AC-U178** The panel of an asset names its kind, pack, vendor, collection, license and tags, and each of them narrows the library to it. The panels of a pack, a collection and a vendor do the same with what they name. On a small window the narrowed list can be seen then. A long name of a pack, a vendor or a collection that a panel names takes two lines before it is cut off, and its own panel has all of it.
- **AC-U180** The switcher, the marks of blocked cells, the counts and the panel agree with each other, and a reload and back show the same policy.
- **AC-U211** "Allowed", "Blocked", their marks and their counts are on the page only when they are those of the policy in the address, for shelves, cells, filters, a pack, an asset and the terms. Until then, and when the answer fails, none of them is there, and the page says which of the two it is. They also agree with the API after a license, its terms or the license of an asset was changed, on this page or elsewhere.
- **AC-U212** "Info" opens the panel of a pack, a collection, a vendor, a tag or a license, and says whether it is open. A second press, "Close" and Escape close it. A reload opens it again, and back closes it. Only one panel is there: each takes the place of the other, also from inside of it. While something waits for an answer about what was typed, "Info" says that its own panel is closed, and a press leads to the question. An address with an asset and something else shows the asset.
- **AC-U213** "Edit" in a panel shows the form in it, and after "Save" and "Cancel" it has the info again. The form is no step in the history and not in the address, so a reload shows the info, and no press of back does nothing, however many edits there were. What was typed is still there when the panel was closed, after back and after a look at another page, as soon as the panel of the same thing is open again. A form in which nothing was typed is gone with its panel. Nothing takes the place of what was typed, also about a purchase, before the person has answered "Changes Not Saved". The form of a pack does not take the place of what was typed about its purchase either, and has not begun when the person turns away from the question, in whatever way. Escape and a tap beside the sheet do not close a form. That holds for each kind of panel that has a form.
- **AC-U214** Opening a panel moves the focus into it, and "Edit" moves it to the first field. Closing it gives the focus back to the button that opened it, or to the page when that cannot be seen. Both leave the first asset that can be seen whole at its height in the view. Nothing in a panel is wider than it, however long the names and paths are.
- **AC-U215** An address holds several packs, collections, vendors and licenses, and one asset or one info. An info names its kind and its id, or a tag by its name, whatever is in that. With an asset and an info, the asset is shown. An info of an unknown kind or with an id that is none is left out.
- **AC-U216** The name of a pack on its shelf, "Show All", its vendor and its collection narrow the library. The value takes the place of other values of its group. The other groups, the search, the policy and, on a large window, the open panel stay. It is one step in the history, so back undoes it. On a small window the sheet closes.
- **AC-U217** The filters have the same groups and choices in the same order whatever is set, and only the counts change. Several collections, vendors, licenses or packs can be chosen, and a shelf of either of them is then there. A list has at most 8 choices, and a field finds all others with the keyboard alone. A press on what stands above that field removes it. A name of 300 characters takes two lines, with the glyph and the number at the first.
- **AC-U218** Everything that narrows the library has a chip above the cells, with its name and "Remove" and that name for a screen reader. Removing one changes nothing else and leaves the focus near. "Clear" removes all of them and the search. However many there are, they are one row, every one of them can be reached by keyboard, and the line stays as high as with one. A chip has one line and at most 220 px, however long its name is.
- **AC-U219** An address of an old link to a pack shows the library with that pack alone, with its search, filters and open asset, and `info=true` opens its info. Back leaves it with one press.
- **AC-U220** Notices and lists of packs in the Inbox, Recent Activity and the export in Settings lead to the library with that pack alone and its info. The list of packs of a license leads to the pack without its info, and "Show Assets" on the page of a license to the library narrowed to that license.
- **AC-U230** The panel of a pack has at its top its notices, "Ignored" when it is set aside, the result of the policy, "Mark as Reviewed", and its vendor, collection, version, license with state and marks of terms and "Source".
- **AC-U231** The panel of a collection and of a vendor has the number of its assets and packs, and its first 20 packs by name with the number of assets that each has. "Show All" is there with more than 20 and narrows the library to all of them. The panel of a tag has the number of its assets.
- **AC-U232** The panel of a license has its state, its terms with their notes, the number of assets and packs that have it, its notices and "Source", and "Open License" leads to its page. Nothing of the license can be changed in the panel.
- **AC-U192** "Clear" keeps the policy and shows the allowed and the blocked assets again. An address with a policy that was deleted leads to the same list without one. Only the picture of a blocked cell is dimmed, and no text gets pale. A cell in view that has the focus keeps it, and the list its place, when the policy in the address is deleted elsewhere, also when only the allowed or the blocked assets were shown.
- **AC-U181** The editor shows how many assets pass before it is saved, and an answer about older rules never replaces that of newer ones. What was typed stays after a refusal.
- **AC-U193** A policy can be added, edited, made the default and deleted with the keyboard alone, and on a small window. Nothing is deleted with the first press, and the default policy offers no deletion. A policy that was saved or deleted is so in the switcher without a reload. The policies and their numbers follow a change of the library at once, so Licenses offers no "Show Changes" for them. A name that is taken is told at its field. A policy that was deleted elsewhere says so when it is saved, and what was typed stays. Who goes on typing while a new policy is saved keeps the focus and loses nothing.
- **AC-U194** The focus is always on something that a person sees. When a window gets small with the focus in the filters, it goes on at the button that opens them. "Edit" brings the first field into view, also after a form was saved while the list was scrolled far down. What a person looks at on the page of a license or a policy stays where it is when the fields go away, as far as the page is long enough. That is the term whose field has the focus, or else the first line that can be seen whole below the bars. A bar that stays in view never covers what has the focus, however high it is. The focus on a button of a bar that is always in view scrolls nothing.
- **AC-U182** A purchase can be added, changed and removed in the panel of the pack, also with the keyboard alone, and what was typed stays after a refusal. What is wrong with a field is told there. The page names the license that was bought when the pack has another one, and an edit leaves it unless the person chose the license of the pack. Nothing is stored for a license that the page did not show. What was typed also stays when somebody else removes the purchase. Nothing is removed with the first press.
- **AC-U183** Only the packs that the person left selected are marked as reviewed or restored. A pack that becomes ready meanwhile is listed and not selected.
- **AC-U184** Nothing can be restored before the page showed what would change for exactly those packs.
- **AC-U185** An export can be started in Settings, and what it wrote and left out is shown there without a reload, with the folder that it wrote to. Its sidecars can be downloaded there as one file.
- **AC-U5** A search shows only the packs with a match, each with its matching assets and their true number, the best match first.
- **AC-U6** Packs that share an unconfirmed license make one Inbox item, and confirming it removes the item and the notice from the pages of all its packs.
- **AC-U7** The number in the navigation equals the notices in the Inbox, and is absent when there are none.
- **AC-U8** A dismissed failure comes back when the same archive fails again, whether it changed, changed back or stayed the same. A scan that finds nothing new leaves it dismissed.
- **AC-U9** Only a person can dismiss an item. A dismissal of something that changed or was settled since the page was opened is refused, and so is one of an item that has to be settled.
- **AC-U10** A license whose page is still to be read is not in the Inbox. Once the page could not be saved, or when nothing will read it, the Inbox asks for the text.
- **AC-U11** A pack that is not imported yet asks for no license. One that is ignored asks neither for a license nor for a confirmation or a copy, and is not counted. Its sidecar item stays.
- **AC-U12** A held archive shows how many of its files are the same in the pack that it may update.
- **AC-U13** A dismissed sidecar comes back when the sidecar changes again, also when it changes back to what was dismissed, and stays away while it does not change, also when Satchel says the same in other words. The exception is a sidecar that an import refuses again. It comes back unchanged, because the import ran anew.
- **AC-U14** A change that is committed while the Inbox is read hides no work. The list is as the library was at one moment.
- **AC-U15** A dismissed license copy stays dismissed when Satchel tries the page again and it ends in the same way.
- **AC-U16** An address opens the same view again after a reload and with back and forward, with its search, filters and open asset.
- **AC-U17** No page asks any server but Satchel for anything, and the policy that it is sent with forbids it.
- **AC-U18** A session that ends while a person types opens the login over the page. After it, what was typed is still there, and nothing was sent by itself. Nothing on the page ever lies over the login, also when the window changes its size.
- **AC-U19** A change of the library is offered with "Show Changes" and not forced. The list on the page stays as it is until then, and shows the change afterwards.
- **AC-U20** The first visit follows the theme of the system. Light, Dark or System can be chosen in Settings, and the choice is still there after a reload, from the first picture on.
- **AC-U21** A server that cannot be reached is told in one line, once, while the page keeps what it shows. The line goes away by itself when the server answers again.
- **AC-U22** A hidden page asks the server for nothing, and asks again as soon as it can be seen.
- **AC-U23** "Log Out" is shown only when a password is set. After it the login is open, the page holds nothing of the library, and the session of this browser is gone.
- **AC-U24** No two cells overlap, none leaves its columns, and none covers "Show All". A shelf has no free cell while its pack has more assets. More assets move no cell that is there.
- **AC-U25** The arrow keys reach every cell of a shelf and the next shelf. `/` goes to the search, except while a person types, and Escape closes the open asset. The list stays where it is while the keyboard goes through the filters and the bar above it, and a cell with the focus is never below that bar.
- **AC-U26** Back leads to the same shelves at the same place, also when more of them had been read, and from there forward to the same cells of one pack. A new search, a narrowed and a cleared list start at the top.
- **AC-U27** A choice without a match is dimmed and stays, also with the focus on it. Clearing the search and the filters shows all again. An answer to an older search never replaces that of a newer one.
- **AC-U28** A library without any asset says how to add the first pack, and leads to the upload in the Inbox. A search without a match says that nothing matches, and clears with one button.
- **AC-U29** A name that is 300 characters long, looks like HTML or is written from right to left is shown as text and stays inside its box.
- **AC-U30** The list of licenses shows for each one its packs, the marks of its answers on commercial use, attribution and AI training, and the number of its notices. "Add License" opens the page of the new license. When the name is taken it says so and keeps what was typed.
- **AC-U31** Changed terms and details of a license are sent only with "Save", all together, each with its note. While a license is edited, nothing can be confirmed. Saving a curated license is announced as a local copy before, and the page of that copy has the packs that were chosen and the text that was typed. It speaks of packs that moved only when some did.
- **AC-U32** When a change is refused because the page is out of date, the page shows the new state, names what changed, and keeps typed terms, typed text and the choice of packs. A pack that changed is no longer selected. Nothing is sent again until the person asks for it.
- **AC-U33** A license text can be pasted or read from a file, also when there is a copy. A file without plain text or over 1 MiB is refused with the reason before anything is sent. A text that the newest copy has already is answered with that, and adds nothing.
- **AC-U34** The page of a license says when the original was last checked and what came of it, and "Checking…" while a visit waits or runs, all without a reload. When a check brings another text, the page shows the lines that went and came, also when it had no copy at first, and no longer says what was saved before. Every older copy can be chosen and read.
- **AC-U35** The packs of a license are in four groups by evidence, each pack with links to its license files and readmes. The button names the number of packs that it confirms. Confirmed packs cannot be chosen, and without a chosen pack nothing can be confirmed.
- **AC-U36** The Inbox lists its notices in the order of §11.1, each with one main action and at most one other, and shows those about one kind of subject when a person chooses it. A notice that appears or is settled while the page is open is shown or leaves without a reload. Without any the page says "Nothing to Do".
- **AC-U37** "Choose License" gives a license from the catalog or a new one to the packs that were left selected, and to no others. A pack that arrives or gets a license meanwhile is not changed, and what was typed is still there after a refusal.
- **AC-U38** A held archive is shown with its file name and the pack that it may update, so two of them for one pack can be told apart. It shows how many files are the same, "Same Name" when none are, and only the file name when the numbers are missing.
- **AC-U39** An action on an item that was settled or changed elsewhere changes nothing, says so in plain words and shows the new state.
- **AC-U40** "Recent Activity" shows what is running, how many jobs wait, and the last imports with their assets and warnings, which open in place.
- **AC-U41** The Inbox can be used by keyboard alone. When an item leaves, the focus goes on at the next one on the page, also in another group, and what happened is announced.
- **AC-U42** A server that takes the request for the activity and never answers is told as one that cannot be reached, and the page goes on asking. The line goes away with the next answer.
- **AC-U43** "Log Out" also clears the other tabs of the same browser, and clears the page when its session was gone already.
- **AC-U44** A list that was asked for before a change is offered anew, also when it arrives after the page learned of the change. A page asks what Satchel does before it asks for anything else, so that it knows how old the rest is. What it asked for before the question that got the first answer is read again by itself. What a person changed is not offered, also when the page was asking for the activity at that moment.
- **AC-U45** A page that is opened right after typing in the search stays open, and a filter that is chosen then is kept together with the search.
- **AC-U46** An answer that says that the session is over, to a question from before the last login, does not open the login again.
- **AC-U47** A browser that blocks the data of sites shows every page.
- **AC-U91** The open asset is still open after a reload. Opening one moves the focus into its panel, and closing it gives the focus back to its cell. The second click of a double-click does nothing to what came under the pointer with the first one. The words of a checkbox and the checkbox are the same there.
- **AC-U92** A file of a pack opens no page, HTML and SVG neither. It is a download, and a license file or readme of text is also shown as plain text.
- **AC-U93** In the panel, pixel art is enlarged by whole numbers of real pixels, and the ground can be grey, light, dark or checks.
- **AC-U94** A name that an agent chose and nobody accepted has the notice "Name Not Checked" in the panel. "Accept" keeps the name and takes the notice away, and "Rename" leads to its field. "Copy Path" copies the path, also on a page without `https`, and says so.
- **AC-U95** A library narrowed to exactly one pack shows the line of its shelf and all of its assets that match, which are read 200 at a time. Only cells near the view are in the page. When the cells change their size or place, or something above them opens or closes, the open asset stays in view, and without one the first that can be seen whole does. No part of the list is in view without its cells. The keyboard works as in AC-U25. A pack without assets and one that is set aside say so.
- **AC-U96** A glTF model is shown with the textures that lie beside it. One that is packed with Draco, KTX2 or Meshopt gets what unpacks it from Satchel. The viewer is loaded only when a model is opened, and the keyboard reaches nothing in it that cannot be seen.
- **AC-U97** The first view of a model sends a picture, which the cells show from then on. A model that cannot be drawn is told with its kind, and no picture of it is sent.
- **AC-U98** Audio plays with the controls of the browser and shows its length. A file that the browser cannot play is told.
- **AC-U99** What a split and a merge will do is said before, and each is sent once. A refusal is told in place, and what was chosen and typed stays after it, after a login and after "Show Changes". After a merge the page names the values of a person that were not kept, and says when the asset has to be reviewed or its license confirmed again. That is told until another asset is opened.
- **AC-U50** An upload with a name that `downloads/` has already is refused before anything is sent, and again when it is committed, and the answer lists the names. Names that differ only in case or Unicode form are the same. What is there is never changed.
- **AC-U51** A path that climbs out, a hidden or loose file, and two files that would get the same name are refused with the path and the reason. A name that some disk cannot hold is changed, and the answer says into what.
- **AC-U52** A folder arrives in `downloads/` whole or not at all, and a sidecar is there before its archive or folder.
- **AC-U53** After a commit that was killed at any point, every name in `downloads/` is a whole file or folder, and the next start of a command that changes the library adds the rest of the upload or none of it, and removes what was left over. A name that was taken meanwhile is not overwritten, and the command names the file that was not added.
- **AC-U54** When `downloads/` is on another disk than the rest of the library, AC-U52 and AC-U53 hold in the same way.
- **AC-U55** A file with more or fewer bytes than announced is refused and not kept, and an upload of more than `EXTRACT_MAX_BYTES` is refused before anything is sent. A file of more than 2 MiB is taken, and every other request of that size is refused.
- **AC-U56** A full disk, a browser that goes away and a commit during a running file each end in an error with a sentence for a person. Nothing of it is in `downloads/`, and no part of a file is kept. What had arrived whole can still be committed or dropped.
- **AC-U57** An upload that gets nothing for an hour is removed, also in the middle of a file, and so is one that was dropped or not committed before Satchel ended.
- **AC-U58** A request that has not arrived after 60 seconds is ended, also one that logs in, and one that is malformed and was refused at once. A file of an upload goes on.
- **AC-U59** A scan that lists `downloads/` while a folder and its sidecar are added takes the folder as one pack, also inside a folder that only organizes.
- **AC-U60** A decision about an archive that names its Inbox item changes nothing and gets 409 when the item was settled, changed or dismissed meanwhile, or is about another archive. The Inbox always names it, so an archive that was ignored on one page is not imported by another.
- **AC-U61** A license is given to packs only while each of them has the license that the person saw, or none when they saw none. Otherwise no pack changes, also when a license was confirmed in the last moment.
- **AC-U62** For how long a job has been running stays true while the page is open, also when nothing else changes.
- **AC-U63** A choice of a license that is cancelled before the packs get it changes no pack. Once the request is on its way, "Cancel" does nothing, and an error is still told.
- **AC-U64** Two clicks at once on an action of the Inbox send it once.
- **AC-U70** A second click on the place of "Save", "Cancel", "Edit" or a "Confirm" that was refused confirms nothing and saves nothing over the change of someone else, however long after the first one it comes. Neither does the first click on "Save" while there is unread news about a term or a detail. Neither does the second click of a double-click on a link that opened the page. "Confirm" has a place of its own. While the license is edited, the bar has only "Cancel" and "Save", the place of "Confirm" is empty, and "Confirm" is back when the editing has ended.
- **AC-U71** After the first look at a license only the person selects packs. A pack that arrives or gets other evidence is not selected, whatever made the page read again, also after a look at another page. A pack that was deselected stays so. A pack that was confirmed and is not any more is not selected, also when the page never read that it was confirmed, or when the confirmation got no answer. A pack that comes back to a curated license from its local copy is not selected either. While a save has no answer, also after a look at another page, "Save" and "Cancel" are inactive and the bar says why. After an answer that was lost they wait until the license was read again. When a save or a confirmation was answered and the license could not be read after it, nothing can be done until it was read, the bar says that and not that an answer is missing, and what the person did is no news. No end of a save leaves the buttons inactive.
- **AC-U72** What someone else changed is told until it is dismissed, also after a look at another page and after a change of the person's own, which is no news itself, also when the page read it before the answer came, and takes no other news away. News about a term or a detail holds up "Save" until it is dismissed, and the bar says so. News about packs or copies does not. The confirmation says that there is unread news, leads to it, and is inactive until it is dismissed or a pack is selected. A logout clears what was known, typed and chosen.
- **AC-U73** An answer or note that was put back to the saved one is not sent and not kept, so it never undoes what someone else saved later.
- **AC-U74** A license file or readme of text up to 1 MiB opens in place as plain text, and can still be saved. Markup in it stays text. One that holds no plain text says so, and every other kind is only a download.
- **AC-U75** Characters that turn the direction of text are visible in a copy, in a comparison, in a quoted source and in a file of a pack, and turn nothing.
- **AC-U76** The source of a text that was added without an address is "Added by Hand", and the address of the license is not shown as its source.
- **AC-U77** A person who opened another page while a license is added or saved stays there.
- **AC-U78** The question of each term belongs to its answers for a screen reader, and is readable without a pointer on the page "Icon Key".
- **AC-U79** Times are written in the language of the browser, in the same way in the Inbox and on the page of a license.
- **AC-U80** Archives, sidecars and whole folders can be dropped anywhere on the Inbox or chosen with a button. A folder arrives with its structure and all of its files, however many there are, and a sidecar that comes with its archive is applied.
- **AC-U81** Names that cannot be taken are told with the reason before a byte of that archive or folder is sent, and the others go on. The page says how many were there already and names them in the order of the drop, so dropping the same folder again sends only what is missing. It says that only the names were compared, and that what is new in a folder that is there was not added. It never claims that nothing was sent, because a name can be taken while a file is under way. A name that is changed is told with the new one.
- **AC-U82** At most two files are sent at a time, over everything that was dropped. An archive or folder is added with its sidecar as soon as its files are there. One that fails is told with its reason, leaves the others running, and can be sent again alone or with all that failed.
- **AC-U83** An upload goes on while other pages of Satchel are shown. A reload or leaving Satchel asks first while anything is sent or waits for it, and closing the page drops on the server what is not added.
- **AC-U84** "Log Out" cancels an upload without asking, and nothing of it is on the page afterwards.
- **AC-U85** When the session ends during an upload, what has arrived stays. The person can go on with the missing files without choosing anything again, and nothing is sent before they do.
- **AC-U86** A folder that cannot be read is refused by name, and the others go on. Empty folders that are left out are told. A file that cannot be read any more is told as such, and not as a server that is gone.
- **AC-U87** An archive or folder that the server does not have any more, for example after a restart, begins anew by itself, at most 3 times without a file arriving.
- **AC-U88** The page shows how much of a drop was added, the files that are being sent and the first 20 archives or folders that were not added with the number of the others, and no line for each of the rest.
- **AC-U89** What is dropped while an upload runs waits for it and then goes on by itself.
- **AC-U90** An archive or folder that is too large is told with its size, the limit and the setting that raises it, and without the size when both would be written alike, and one with too many files with what to do, as soon as it is dropped and before anything of the drop is sent. When a folder pack holds archives, the page says that they can be dropped on their own. The others go on.
- **AC-U100** When the library changes between two parts of a list, no pack and no asset comes twice, and none is skipped unless its own place or that of the last item changed. A pack that is missing for that reason is there after "Show Changes".
- **AC-U101** A person who scrolls by keyboard from a cell, from anything in the line of a shelf or from "Show All" keeps the focus, however far it goes.
- **AC-U102** When the shelf at the top of the view is gone after "Show Changes", the next one is there, and not more shelves are read than before.
- **AC-U103** No shelf has a hole before "Show All" in a window that is wider than the screen, after the window became wider, or when 200 assets do not fill 3 rows. A window that becomes wider keeps the shelf at the top of the view, however far down it is. This also holds for a place so near the end of a part that the list has to be read further before it can be scrolled there.
- **AC-U104** A preview without an answer shows its kind and file name after a second, and holds up the others for at most 45 seconds.
- **AC-U105** A cleared search starts at the top. A search without an answer keeps the shelves that are shown, and a count that failed is told.
- **AC-U106** After a person changed something, no page shows first what it was before.
- **AC-U107** A status that a link set is shown and can be removed. When a tag, a status or a chosen pack is removed, the focus stays near.
- **AC-U108** After an outage only the previews in the page are asked for again.
- **AC-U109** The field for a tag offers up to 20 tags that begin with the typed text, with the number of assets that each finds, the most used first. The arrow keys, Enter and Escape work in it, and any other tag can still be typed.
- **AC-U110** A file that is sent again while it still arrives takes the place of the first request, which ends. What is there afterwards is the whole new file.
- **AC-U111** A commit that is asked for again, also while it runs, gives the same answer and adds nothing twice.
- **AC-U112** When the answer to a commit is lost, the page asks again by itself and shows the archive as added. When the server was started again in between, the page says that it may have been added, and sends nothing.
- **AC-U113** Without an answer the page tries again by itself after 2, 5, 15 and 30 seconds and then every minute, says so, and ends with the same files as without the interruption.
- **AC-U114** A connection that goes silent in the middle of a file is given up after 2 minutes without progress, or 15 minutes after the last byte, and the file is sent again.
- **AC-U115** The upload stops for the person only when the session ended, the disk is full, or 5 archives or folders failed one after the other.
- **AC-U116** Two clicks in a short time on any button of the upload do no more than one. No button appears where another one was, and a row that was not added keeps its place while another one is sent again and however that ends. "Cancel" asks once something was sent, and the answer is at another place.
- **AC-U117** After "Cancel" the page says how many were added and how many not. What was added stays, and nothing else is in `downloads/`.
- **AC-U118** How an upload ended and which names were changed stays readable until the person closes it, also when another upload ends.
- **AC-U119** A request that is refused before all of its body arrived gets its answer, and ends neither late nor with a lost connection. The rest is thrown away and never kept in memory.
- **AC-U120** Text in each color of the pages has a contrast of at least 4.5 to 1 on each surface that it stands on, in both themes, also on a button that cannot be pressed now.
- **AC-U121** Settings shows the folders, each with the variable that names it, and, for each optional tool, the same and whether it was found. A path without a program is named. It says whether a password is set, and without one that anyone who can reach the port can change the library.
- **AC-U122** Settings shows what Satchel was started with last, without a reload, when the page is opened again and after a restart that it noticed. A change of the library offers nothing there.
- **AC-U123** When the answer about a file is lost, a file that arrived is not sent again, and a refusal is told with its reason. A file that breaks off 5 times while Satchel answers fails.
- **AC-U124** A folder that only organizes is split as the import would, at any depth, also with "Choose Folder": each archive, each folder pack with a sidecar and each sidecar alone is added on its own at the top of `downloads/`, and the page says so once. Junk beside them is left out. A folder with a loose file or a sidecar of its own stays one. Dropping the same folder again sends only what is missing.
- **AC-U125** Of two archives or folders of one drop that would get the same name in `downloads/`, the first is sent. The other one is refused with the paths of both before anything of it is sent, does not count as there already, and has no "Send Again".
- **AC-U126** A person who uses only the keyboard can upload archives, find an asset, open and close it, and confirm a license for its packs. On the way the focus is always on something that can be seen, and never nowhere.
- **AC-U127** A collection of archives with sidecars that is dropped as one folder is in the library afterwards, with the names, collections and licenses of the sidecars. Each license is one item in the Inbox, and one confirmation of it covers all packs with its license file and no pack of another license.
- **AC-U128** Less than 2,000 cells are in the page at any time, however many assets a pack has and however small its cells are. At the end of 5,000 assets too, a change of the size keeps the same asset in view.
- **AC-U129** When Satchel is started anew while a person scrolls through a pack, the page says once that it cannot be reached and keeps its place and its cells. Then it reads on by itself.
- **AC-U130** When a button goes away because it was used, the focus goes on in the nearest part of the page around it, and what is in view does not move. So does a field that went away because Enter in it saved. A button that waits for an answer or was refused keeps the focus. What has the focus is never below the bar at the bottom of a page. Who scrolled away from a form before it closed keeps their place, also while they still scroll. A form that only the bars cover counts as scrolled away. Who is somewhere else on the page by then stays there.
- **AC-U131** Near its end, a list of packs or assets is read on until the view is filled or nothing is left, also when an answer is there before the page was drawn anew.
- **AC-U140** What keeps a model from being drawn is told each time that it is opened, also when a name in it is written wrongly, and then no picture is sent. A failure that has passed is gone when the model is opened again. While the browser gives no graphics context back, each model that is opened says to reload the page, and is no empty box. A model never shows what went wrong with another one.
- **AC-U141** A model that claims more than its file holds, or more than the limits of §11, is told with the reason before the viewer is loaded, and its file can still be saved. A file that is no model is told too, whatever it holds.
- **AC-U142** Before and after a split, the page says the new name and the new kind of the asset that stays, when its files give it another one, and nothing when they do not. What it says before is what the split does.
- **AC-U143** When the answer to a merge is lost, the page says that it may have been done. The same merge asked again is answered with what it did, also the values of a person that were not kept, and changes nothing. Another merge, or one whose asset was split or merged since, is not taken for the same.
- **AC-U144** A sound whose file could not be read says why, and not that the browser cannot play it. After a login it can be played without a reload.
- **AC-U145** Escape does not close the open asset while a split or a merge is filled in, wherever the focus is.
- **AC-U146** A picture that arrives does not make the page look through everything that it keeps, so a pack of 50,000 assets stays quick when all of it was scrolled through.
- **AC-U147** A picture of a model that was split, merged or changed while it was loaded gets 409 and is not stored. The page says nothing about it, a picture is still wanted, and the next one that opens the model sends it.
- **AC-U150** Enter on a checkbox or a radio button in the forms for a split, a merge and "Choose License" does nothing. In a text field and on the button it sends the form, apart from the search for an asset.
- **AC-U151** What is typed while "Save Copy" is under way stays in the field, with its "Source". The fields are emptied only when they still hold what was sent.
- **AC-U152** "Choose License" is still open after a look at another page, with what was typed and which packs were left out, until the person closes it, it is done, or a logout or reload. What is being sent meanwhile is neither sent twice nor cancelled by it, and a failure is told when the person comes back.

### 11.3 Uploads

An upload is a list of files that arrive together: archives, folders and sidecars. It ends in `downloads/`, from where everything goes on as for files that a person copied there (§5.1).

| Request | What it does |
| --- | --- |
| `POST /uploads` | Takes the path and size of every file, checks all names, and gives the upload an id |
| `PUT /uploads/:id/files?path=` | Takes one file as plain bytes. `path` is the one that was announced. Several files can be sent at once, and one that failed, or came already, can be sent again. One that is still arriving is ended, and the new request takes its place |
| `GET /uploads/:id/files?path=` | Says whether the file has arrived, or gives the error with which it ended |
| `POST /uploads/:id/commit` | Adds all of it to `downloads/` and has it scanned. Every file must have arrived. Asked again, also while it is being added, it gives the same answer and adds nothing twice. The server knows the last 1,000 uploads that it added, until it ends |
| `DELETE /uploads/:id` | Drops it, also while files are arriving |

- **What can be uploaded** → archives, sidecars and folders. The first part of a path is the name in `downloads/`. A single file that is neither an archive nor a sidecar is refused, because no import would ever take it (§5.1), and so is a first name that a scan passes over, such as a hidden one. Inside a folder every file is taken, as when the folder is copied.
- **Names** → are made safe for every common file system, as in an archive (§5.3). Two files that would then have the same name are refused, and so are two spellings of one folder, because some disks would mix them. Names are compared without case and Unicode form.
- **Free names** → a name in `downloads/` is taken once, for a folder too. An upload never adds to a folder that is there, because that could not happen all at once and could change a pack. All names are checked when the upload is announced and again when it is committed. The error has a list of at most 50 names, each with the reason, and the number of the others.
- **Limits** → all files together have at most `EXTRACT_MAX_BYTES`. An upload has at most 50,000 files, and the list of them has to fit into a request of 2 MiB. `GET /session` tells these limits, so the page refuses what is beyond them as soon as it is dropped, and not hours later when its turn comes. The server checks them all the same. At most 50 uploads are open at a time.
- **While it arrives** → files are written to `.satchel-tmp/uploads/<id>/`, where no scan looks. An upload that gets nothing for an hour is dropped. Uploads do not outlive the process: a stop drops them, and so does the next start.

**On the page.** The Inbox takes files that are dropped anywhere on it, or chosen with "Choose Files" or "Choose Folder". A person can drop a whole collection of more than a thousand archives, which takes hours. So what matters is that nothing holds up the rest, and that an interruption costs little.

- **Units** → a drop is split into units: an archive with its sidecar, a folder that is one pack with its sidecar, or a sidecar alone. What a folder is, the page decides with the rule of the import (§5.1), and nothing is recorded about what is dropped. So a folder that only organizes is no unit. It is split at any depth, and each unit in it goes to the top of `downloads/`, without the folders that only organized, because an upload never adds to a folder that is there. The page says so once, as "Left Out". Each unit is an upload of its own, with its own names, files and commit. It is added as soon as its files are there. The page shows one block for a drop, with the number of units that were added, the bytes of all, the files that are being sent, and a line with the reason for each of the first 20 units that were not added. It has a name, a state and numbers, such as "2 of 6 Added, 3 Already There, 1 Refused", and a sentence only where a person has to do something or could be misled. A new block is moved into view.
- **The same name twice** → two units of one drop can meet at the top of `downloads/`, such as `north/walls.zip` and `south/walls.zip`, also when only capital letters or the Unicode form differ, or when a sidecar alone has the name of an archive from another folder. The first one is sent. The page refuses each other one before anything of it is sent, with the paths of both. It does not count as there already, and cannot be sent again, because that would not help.
- **What is refused or fails** → holds up no other unit. A name that is in `downloads/` already, a loose file, a unit that is too large and a folder that the browser cannot read are refused. The page says how many were there already, so a person can drop the same folder again after an interruption and only what is missing is sent. Only names are compared, and neither size nor content. The page says so once for each block, and that what is new in a folder whose name is there was not added. "Send Again" begins a unit anew, and "Send All Again" all of them. "Close" lets them go.
- **Folders** → are read to the end before anything is sent. Every file in a folder that is one pack is sent, also what an operating system put there. The import knows that as junk. Junk in a folder that only organizes is left out without a word. When the browser cannot read a part of a folder that is one pack, that whole folder is refused, because a part of it would become a pack to which nothing can be added. An archive that cannot be read is refused alone. When a subfolder without a sidecar cannot be read, nobody can tell whether the folder around it is one pack. Then that folder is refused, as the import leaves it undecided, and the part that could not be read is named. Empty folders cannot be sent, and the page says how many were left out. "Choose Folder" gives a page only the files that the browser could read, and not what it left out. Dropping the folder tells it.
- **Changed names** → the page says into what. A change that nobody can see, as that of the Unicode form, is not told.
- **Sending** → two files at a time over everything that was dropped, without a limit for how long one takes. A file is given up when nothing of it was sent for 2 minutes, or when 15 minutes after its last byte there is still no answer. A proxy can pass it on late.
- **Without an answer** → the page tries again by itself after 2, 5, 15 and 30 seconds and then every minute, as long as it is open, and says so. Before it sends a file again it asks how that ended, because the answer may only have been lost. So a file that arrived is not sent twice, and a refusal is told with its reason. A file that breaks off 5 times while Satchel does answer fails. A commit without an answer within 2 minutes is asked for again.
- **An upload that the server does not have any more** → for example after a restart, begins anew by itself, at most 3 times without a file arriving. If a commit was already asked for, nobody can tell whether it was done. Then the page says "It may have been added. Look under Recent Activity." and sends nothing.
- **Waiting for the person** → everything stops only when the session ended, when the disk is full, and when 5 units failed one after the other. Refused units do not count for that. What has arrived of a unit stays, and "Go On" sends what is missing without choosing anything again.
- **Several drops** → each has a block, and the units of a later one wait for those before.
- **Cancel** → drops what is not added yet. Once something was sent, it asks first. What was added stays, and the page says how many were added and how many not. A unit that is just being added cannot be taken back. "Log Out" cancels everything without asking.
- **Other pages** → the upload goes on while the person looks at other pages of Satchel. Leaving Satchel or a reload asks first, as long as something is being sent or waits for it. Closing the page drops it on the server, as well as the browser allows. If that does not arrive, the server drops it after an hour.
- **Buttons** → each has a place of its own, and none appears where another one was. What was not added is listed above what is being sent, and its rows keep their place while one of them is sent again. The second click of a double-click does nothing.
- **How it ended** → stays in the block until the person closes it.

**Commit.** A commit first does everything that can fail for want of space, and only then gives names. Nothing in `downloads/` is visible before all of it is on its disk.

1. The contents and folders of the upload are flushed, as in an import (§5.3).
2. The folder of the upload is renamed to `downloads/.satchel-upload-<id>`. This one step says that the upload is whole and committed. Scans pass over hidden names.
3. When `downloads/` is another disk or mount, the system refuses that rename. The files are then copied to `downloads/.satchel-copy-<id>` and flushed, and that folder is renamed instead. The hidden name says which of the two it is, so a copy that was cut off is never taken for a whole one.
4. Each file and folder gets its name in `downloads/`, sidecars first. Both are on the same disk by now, so each name appears at once with everything in it. A file gets its name as a hard link, which the system refuses when the name is taken. On a disk without hard links, and for folders, the name is checked and the file or folder is renamed.
5. `downloads/` is flushed, and the hidden folder is removed.

When something fails before step 4, nothing was visible. When it fails in step 4, the names that were given are taken back. The upload stays open in both cases and can be committed again or dropped. When a name cannot be taken back, the hidden folder stays for the next start.

**After a kill.** Every command that changes the library looks for leftovers once it holds the lock and before it scans. `.satchel-tmp/uploads/` and `downloads/.satchel-copy-*` were never committed and are removed. The upload in `downloads/.satchel-upload-*` was committed, so step 4 goes on where it stopped, and the command prints that it did. If a name was taken meanwhile, that archive or folder and its sidecar are left out and named, and the others are added. One case cannot be told on a disk without hard links: when the kill came after a sidecar got its name and before its archive or folder did, and something else took that name since, the sidecar stays beside that and is used for it. It was renamed away from the upload, so nothing says any more that it came from there, and Satchel removes no file that may be a person's. So a person finds all of a committed upload, or is told what is missing. The page that waited for the answer gets none, and its upload is unknown after the start.

### 11.4 Look and Words

**Words.** Every text on a page is one of two things: Title Case, for names of things, such as headings, labels, buttons, values, notices and counts ("4 Packs", "Not Stated"), or a full sentence with a capital letter and a period. A label has no explanation beside it. A sentence is there only when a person would otherwise do the wrong thing, and then it is one. Names and texts from archives, sidecars and licenses are shown as they are. The same thing has the same words everywhere, so the words are in one list in the code. Errors and reasons of the server follow the same rule. Each is one sentence about what happened, and at most one more about what to do.

**Glyphs.** Kinds, subjects, filters, terms, answers, notices and actions have glyphs, and each glyph has one meaning everywhere. They are drawn on a grid of 12 × 12 and shown at 12, 24 or 48 CSS pixels, so that each of their pixels is a whole number of the screen's and has sharp edges. They take the color of the text. A glyph without a text beside it has its meaning as text alternative and as tooltip. "Icon Key" lists all of them.

**Amber.** A notice, its mark and "Not Stated" have the same bright yellow in both themes. Because it cannot be read on a light ground, words and numbers beside it are in the color of the text, and the glyph of a notice stands on a yellow tile in the light theme. So does the mark of a term that is not stated where no word is beside it.

**Marks of terms.** In the list of licenses and at a license in the panel of a pack, three marks stand for its answers on commercial use, attribution and AI training, each the glyph of the term and the glyph of the answer. The color says whether the answer is in favor of the person, and the glyph says it without color.

**Logo.** A pixel backpack, in the header, at the login and as the icon of the page.

**Surfaces.** Panels are tinted glass over a ground with soft fields of color, and what lies below them shines through. Text on them has the contrast of AC-U120 whatever is below. A system that asks for less transparency gets solid surfaces, and one that asks for less motion gets no movement. A picture stands on a ground of its own, between light and dark in each theme, so that light and dark art can be told from it in both.

**Shapes.** A bar and everything that is pressed in it, such as tabs, search fields, buttons, marks and numbers, has round ends. Panels, cards and sheets are rectangles with the corners of a window of macOS, 20 px, and what lies in them follows those corners.

**Links out.** The link from a pack or a license to where it came from is called "Source" and has the glyph of a link that leaves Satchel.

**Type.** Headings, numbers, buttons and labels are in Recursive, which comes with Satchel, and everything else is in the font of the system. A scroll bar is thin, and can be seen while the pointer is over what it scrolls.

**Small windows.** At 900 px and below, the pages are laid out for a hand.

- A floating bar at the bottom has the four pages, each with its glyph and name, and a round button for the search. The search opens in place of the bar, over the keyboard of the device, and closing it clears it and brings the bar back. Enter puts that keyboard away and keeps what was found.
- A floating bar at the top has the logo, and in the library the button for the filters with the number of those that are set.
- The filters, an open asset and the panel of a pack are sheets from the bottom, which stand on the keyboard of the device. A tap beside a sheet closes it. The sheet of the filters has "Clear", "Close" and "Show 24 Assets".
- The two buttons of a notice stand side by side, and one below the other only where the list of notices is narrower than 420 px, also in the panel of an asset on a large window.
- What is pressed is at least 40 px high. Nothing needs a pointer that hovers. The bars keep clear of the edges that the device reserves.

#### Acceptance criteria

- **AC-U160** Each label, button, heading and value of Satchel is in Title Case, and every other text of it is a sentence with a capital letter and a period.
- **AC-U161** A notice has the same glyph, title, fact and form in the Inbox and on the page or in the panel of what it is about. Two archives whose long names differ only in the middle can be told apart on a window of 320 px, also in Recent Activity. Its subject is a link there, and is left out on its own page and in its own panel. While a license has the notice "License Not Confirmed", its page says that state nowhere else. Two actions that stand one below the other end at the same edge.
- **AC-U162** The panel of a pack shows its notices and those of its license, and the panel of an asset also its own. One that is about many packs can be dismissed only in the Inbox. Each leaves all pages when it is settled or dismissed.
- **AC-U163** Each type of notice has its own title and glyph, and no glyph stands for two things.
- **AC-U164** Glyphs are shown only at whole multiples of their grid, and each one that stands alone has a text alternative.
- **AC-U165** Opening and closing an asset changes the size of no cell, and the one that was clicked stays at its place, at any width of the window and any size of the cells. The line above the cells begins and ends where they do.
- **AC-U166** A cell has a corner only when the asset itself has a notice. An unconfirmed license marks no cell.
- **AC-U167** The font of the pages comes from Satchel, with its license.
- **AC-U168** The choice of a kind of subject in the Inbox stays after a reload, and its number at All equals the one in the navigation.
- **AC-U169** At 900 px and below, the pages, the search and the filters are reached in the bars at the bottom and the top, no page is wider than a window of 320 px, the end of each page can be scrolled above the bar at the bottom, and everything that is pressed is at least 40 px high. The line above the cells is as high as its text, also with larger text, and covers nothing that has the focus.
- **AC-U170** On a small window the filters, an open asset and the panel of a pack are sheets that close with a tap beside them, with Escape and with a button, and the focus goes back to what opened them. After the window was large, the filters wait for their button again. One that the browser closes by itself while something is typed in it stays, with what was typed. An open asset is scrolled as far as before when the window becomes small. The keyboard of the device covers no field of a sheet that has the focus.
- **AC-U171** "Show 1 Asset" closes the sheet of the filters and has the number of assets that match. When they could not be counted, it is "Show Assets".
- **AC-U186** Files that are gone are one notice for each pack, about the asset when all of them are of one, without those of ignored assets. A dismissal holds when one of them comes back, and ends when another one is gone or an asset with some stops being ignored.
- **AC-U187** A dismissal of "Not Reviewed" holds when some of its packs are reviewed, and ends when another pack is ready.
- **AC-U188** The number of notices on a shelf and in the list of licenses is the number of those that the info of the pack and the page of the license show. No notice reads every asset or every file of the library.
- **AC-U189** The details of an asset stay below 10 KB however many packs wait for a license, a review or a restore. A notice that is shown there can be dismissed as a whole.
- **AC-U190** The ground of the pictures in the library has a contrast of at least 2 to 1 with white and with black, in both themes.
- **AC-U200** The reason of a failed import never has the name of the archive in it, whatever kind of archive it is.
- **AC-U201** When the answer to a review of many packs is lost, the page asks for the same packs again once Satchel answers, and says the result once. After a login it does not ask again. When it gives up, or the person cancels it after an answer was lost, it says that some packs may be marked.
- **AC-U202** A pack that changed since it was listed for the review is marked and not selected, also when only the answer says so, and it can be selected again as it is now.
- **AC-U203** In the panel of a pack and of an asset, "Not Reviewed" is about that pack alone. "Mark as Reviewed" is only in the panel of the pack, marks no other, and accepts what that panel shows. The panel of an asset only leads there. A second click on the place of "Mark as Reviewed" or "Send Back to Agents" does nothing, however long after the first one it comes. Neither does anything when the pack changed since it was shown.
- **AC-U204** Before a restore, the page shows every license that would become confirmed, with its whole name and all of its terms, notes and quotes, and once for all packs in which every word of it is the same. It also shows what the sidecar says in vain with the reason, and how many values of a person are replaced. A pack that cannot be restored says why and is not in the number on the button.
- **AC-U205** Another selection takes away what was shown and the button, and a late answer for the earlier one does not bring them back. At most 20 packs can be selected. A pack that changed since it was shown is not restored before it was shown again.
- **AC-U206** A pack can be restored from its own panel, without the notice too, and there only that pack is.
- **AC-U207** Recent Activity names a restore and an export while they run, and shows a restore that failed with the pack and the reason.
- **AC-U208** While an export runs, Settings shows how many packs it is done with, and the button starts no second one. An export that was started elsewhere is shown too. A start that is refused is told at the button, and so is one without an answer, unless the export did begin. What is told about one without an answer goes with the next look for news, and an export that the page did not know of before is not taken for the new one. The button waits until the page knows of the export. An error of one answer is shown until the next good one, and does not end the look for news.
- **AC-U172** With less transparency asked for, no surface lets anything shine through. With less motion asked for, nothing moves by itself.
- **AC-U173** The page "Icon Key" has every glyph once with its meaning, and the question of each term.
- **AC-U174** Everything in the header and the bars can be reached by keyboard, also with the search open on a small window. A key that only ends the choice of a letter in an input method does nothing else. A search with something in it has one button that clears it, in every window and every browser.

## 12. Free Core & Team Tier

The whole repo is under the Elastic License 2.0. Anyone may read, use, modify and self-host Satchel, commercially too, but may not offer it as a hosted service or bypass its license key. Team code will live in `ee/`, under the same license, switched on by a key. Outside contributions require a contributor license agreement.

The core defines four interfaces in v1, each with one free implementation.

| Interface | Free implementation |
| --- | --- |
| `IdentityProvider` | Returns the owner. The team tier can read a header that `mcp-auth-proxy` fills from the signed-in user (`--header-mapping`) |
| `EventSink` | Writes the `events` table |
| `PolicyEvaluator` | Evaluates the chosen policy |
| `LicenseCatalogSource` | Reads local rows |

- **AC-T1** The build fails when a core module imports from `ee/`.

## 13. Desktop Constraints

A later Tauri app will run this server as a sidecar process. v1 therefore keeps to one process with SQLite only, binds to localhost by default, treats auth and external tools as optional, and works on Windows, macOS and Linux. Compiling to a single executable is not tested in v1.

## 14. Milestones

Each ends in something usable.

1. **Foundation and import** → config, schema, query layer, job runner, `downloads/` watcher, safe extraction, cataloging, grouping, sidecar import, Docker image. *Done when* a folder of archives with sidecars imports from the command line with a clean report.
2. **Browse and licenses** → search, HTTP API, Library, Pack, Asset, Inbox and Licenses pages, upload, previews, terms, evidence, saved copies and confirmation. *Done when* an imported library is browsable on the LAN, and one person can confirm its licenses from the Inbox.
3. **Policies and backup** → policies and the switcher, entitlements, marking packs reviewed, sidecar export and trusted restore. *Done when* policy filtering works and an export restores into an empty library.
4. **MCP** → discovery and use tools, signed downloads, projects, credits, stdio, auth proxy in compose. *Done when* a remote agent finds an asset, checks its license and downloads it into a project.
5. **Agent indexing** → indexing tools, proposals in the Inbox, the skill. *Done when* a new pack goes from upload to `reviewed` through an agent and one review session.

## Appendix A. Approaches Considered

How an existing library, with metadata from another tool, gets into Satchel.

| Approach | Trade-off | Outcome |
| --- | --- | --- |
| Sidecar files that import and export share | Adds a format to maintain, but it also provides backup and restore | **Chosen** |
| Import archives only, and let agents index them | Simplest, but loses existing links, grouping and descriptions | Rejected |
| A script that drives the API and submits proposals | No new format, but fills the review list with thousands of items | Rejected |
| A built-in importer for one index format | Ties the product to one library | Rejected |

## Appendix B. Resolved Decisions

| Decision | Reason |
| --- | --- |
| TypeScript on Node.js | One language for server, MCP SDK and UI, and a good fit for Tauri later |
| SQLite as the only index | Agents write metadata, so provenance and concurrency need a database |
| MCP over Streamable HTTP in the app process, plus stdio | One database connection and query layer |
| Auth for remote MCP in `mcp-auth-proxy` | OAuth without building it; the app stays auth-agnostic |
| Signed URLs for files | Large binaries never pass through MCP |
| Three-state terms | Most licenses say nothing about AI, and silence is not permission |
| Animation frames become one asset | Single frames otherwise make up a large share of a library and drown search |
| Animation words required for grouping | Without them, numbered icons and tiles would be merged |
| Agents read store pages; Satchel has no scrapers | Works for any store, keeps vendor code out, and everything found still goes through review |
| Sidecars cannot confirm licenses unless a person trusts them | A file anyone can write must not vouch for itself |
| One license per pack, with per-asset override | Dual licensing is recorded by choosing the license in use and noting the other |
| Possible updates import separately or not at all | Replacing files in place needs versioning, which v1 leaves out |
| Downloads bypass the auth proxy | The proxy requires OAuth on every path, and the link already carries a short-lived token |
| Shelves by pack are the only library view | A library has many packs, and one grid lets the largest pack bury the others |
| One Inbox instead of a Review Queue and notifications | A person looks in one place, and nothing is missed or listed twice |
| Values are edited only after "Edit" | A view that a person reads every day must not change by a stray click, and everything that can be wrong can be put right in one place |
| A notice is shown in the Inbox and at its subject, in one form | A person meets the same thing in the same words, wherever they are |
| Only what an asset itself needs marks its cell | With a mark for each unconfirmed license, most of a new library is marked, and the mark says nothing |
| Title Case or a full sentence, nothing between | One rule for people and agents who write texts, and no explanations that pile up beside labels |
| A policy marks, and filters only when asked | A person has to see what is blocked to do something about it. Agents do not see blocked assets unless they ask (AC-M1) |
| A restore never confirms terms that nobody confirmed | A confirmation is a person's word about certain terms, also in a backup |
| Satchel keeps license texts and never refreshes them by itself | The text at the time of import is what a person confirmed, and pages change or vanish |
| No way around sites that refuse automatic reading | It would be dishonest toward the site. Pasting the text takes a minute, once per license |
| rar only through `7zz` | No maintained built-in extractor; zip always works |
| An upload never adds to a folder that exists | Files would appear one by one, and a pack could change under the person's hands. Archives for that folder can be uploaded beside it |
| Elastic License 2.0 | Free to self-host, blocks hosted resale |
