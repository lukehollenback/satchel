---
description: How to run Satchel with Node or Docker, open its pages, get archives in, and read what it tells you. For the person who runs it.
---

# Importing

This page is for the person who runs Satchel. It shows how to start it and open its pages, how to get your archives in, how to read what Satchel tells you, and what to do when something needs you. For the exact rules → see [the spec](specs/satchel.md), sections 4 to 6.

## Where files go

Everything you want in the library goes into one folder, `downloads/`, inside your library folder (the `LIBRARY_ROOT`).

```
<LIBRARY_ROOT>/
  downloads/
    forest-tiles.zip
    forest-tiles.zip.satchel.json     optional, see "Bringing a library in"
    sounds/
      footsteps.7z
```

- Put in `.zip`, `.7z` and `.rar` files, or folders. Subfolders are fine.
- One archive is one pack. A folder is one pack too, unless it only holds archives. Then it only sorts them, and each archive inside is its own pack. One loose file, such as a list of what is in it, is enough to make the folder one pack. The sidecars in it are not used then, and the import warns you about it. Satchel decides this once, when it first imports something from the folder. A file that you add later does not turn a folder of archives into one pack, and Satchel lists it as loose instead. To have a folder decided again, rename it. If a renamed folder holds both archives and loose files, it becomes one pack, and archives in it that were already imported are imported a second time inside that pack. If you copy in a folder that mixes archives with other files, copy it under a name that starts with a dot and rename it when the copy is done, so that Satchel sees all of it at once.
- A file that is still being copied is picked up when it stops growing. Hidden files, `.part`, `.crdownload` and `.tmp` files are skipped.
- A loose file at the top of `downloads/`, such as a text file, is not imported. Satchel lists it so you can see it was left out.
- `.7z` and `.rar` files need the 7-Zip program. The Docker image has it. With Node, set `SEVENZIP_PATH` to the official `7zz` program. The one that comes with Debian cannot read rar.

### From the browser

Drop archives, their sidecars or folders on the Inbox, or choose them with a button. Each archive or folder is uploaded on its own together with its sidecar, and is imported as soon as it is there. So one that is refused holds up no other.

- **After an interruption** → leave the page open, and it goes on by itself. If you closed it, drop the same files again. A name that is in `downloads/` already is left out, and the page says how many that were. It compares only names. To upload a new version, give the archive or folder another name.
- **A collection in a folder** → drop the folder that holds it. When there is nothing in it but archives, their sidecars and more such folders, each archive is uploaded on its own and goes to the top of `downloads/`, without the folders. So two archives with the same name in different folders cannot both go there: the page sends the first one and names the other.
- **A folder that is one pack** → has a sidecar of its own or other files in it. It is uploaded as one piece, so all of it has to arrive before it is imported, and it cannot be larger than `EXTRACT_MAX_BYTES`. If its name is there already, it is not uploaded again, even if something in it is new.
- **Behind a proxy** → it has to let requests through that are as large as your largest archive. Otherwise the page says that the connection broke off 5 times.

## What happens to your originals

Nothing. They stay in `downloads/` with their own names, and Satchel never moves, renames or deletes them. An upload never replaces one of them either. Satchel unpacks a copy into its own folders, `<LIBRARY_ROOT>/<collection>/<pack>/`, and packs with no collection go under `unsorted/`. So a library takes about twice the space of its archives.

## Running it

You can run Satchel with Node or with Docker. Either way, `serve` is the command to leave running. It imports what arrives, and it has the pages that you open in a browser. `watch` does the same without the pages. Both import what is in `downloads/` when they start, and then everything that arrives. They print one line for each archive that is imported, held or failed, and for each sidecar that is applied later. They also tell you once about each loose file, each sidecar without its archive and each folder that they cannot read, and they say when a scan failed or a folder cannot be watched.

### With Node

You need Node.js 24 and a copy of this repository. In its folder, install once, and build the web pages. Do both again after each update, or `serve` uses the old pages:

```bash
npm ci
```

```bash
npm run build
```

Create the folders. Put your archives into `downloads/`, and keep `data/` on a local disk.

```bash
mkdir -p ~/satchel/library/downloads ~/satchel/data
```

```bash
LIBRARY_ROOT=~/satchel/library DATA_DIR=~/satchel/data node src/cli.ts serve
```

Nothing installs a `satchel` command. Where this page says `satchel <command>`, run `node src/cli.ts <command>` with the same two settings.

Stop it with Ctrl-C. It finishes the imports that are running, and then ends. Press Ctrl-C a second time to stop at once. That is safe, because an import that was cut off is finished the next time you start. On Windows, closing the window or ending the process in the Task Manager also stops it at once.

To import once and stop, use `import` in place of `serve`.

### With Docker

Copy `compose.example.yaml` to `compose.yaml`. Create the folders yourself, as the user that will own them: the library with a `downloads/` folder in it, and one for Satchel's data. Docker would create them as root, and Satchel could not write to them. Put your own numeric user and group id in a `.env` file next to the compose file (run `id` to see them), and the folders' paths if they are not `./library` and `./data`.

```bash
mkdir -p library/downloads data
```

```
PUID=1000
PGID=1000
LIBRARY_PATH=/mnt/storage/library
DATA_PATH=/srv/satchel
```

```bash
docker compose up -d
```

```bash
docker compose logs -f satchel
```

The container is limited to 2 GB of memory, because 7-Zip can use a lot when it unpacks a big archive. If an archive needs more than that, the system ends Satchel. It starts again and carries on, and after 3 imports of an archive were cut off like this, that archive fails with the reason that it was interrupted 3 times, and the others go on. An archive that was being imported beside it can fail the same way. Raise the memory limit, or set `JOB_CONCURRENCY=1` to find out which one it is, and then use `retry`. The container has a stop time of 10 minutes, so a running import has time to finish when you stop it.

While an archive is imported, Satchel works in the hidden folder `.satchel-tmp` of the library. It needs room there for the unpacked pack, and for an archive inside the archive as well. If an import is cut off, what it left there is removed when the archive is next imported. Files that a browser uploads wait there too, until the whole archive or folder has arrived with its sidecar. Then it goes to `downloads/` at once. If `downloads/` is a mount of its own, they are copied into a hidden folder in it first, named `.satchel-copy-` and an id, so it needs room for them as well. Leave such folders, and those named `.satchel-upload-`, alone. The next start finishes or removes what a crash left.

### Open the pages

Once `serve` runs, with Node or with Docker, open `http://localhost:8480` in a browser on the same computer.

- **Library** → a shelf for each pack, with search and filters. The name of a pack, a vendor or a collection narrows the library to it, and a pack alone shows all of its assets. What the library is narrowed to stands above the list, where each is taken away again. An asset opens beside the list. The arrow keys, Enter and Escape work there too. With a policy chosen in the filters, each shelf says how many assets it allows, and what it blocks is dimmed. "Info" beside the name of a pack shows its license terms, files and tags, and you can note its purchase there. Above the list, the name of a vendor, a collection, a license or a tag opens what is known about it. A vendor, a collection and a tag can be renamed there or merged with another one.
- **Inbox** → everything that needs you, such as a license to confirm or an archive that may be an update, and what was imported lately. You can decide there while Satchel runs, without the commands below.
- **Licenses** → what each license allows, the saved copies of its text, and the packs that have it. Your policies are there too, each with the license terms that it asks for.
- **Settings** → the folders, the optional tools, and whether a password is set. It only shows them. To change one, see [Settings](#settings). "Export Sidecars" is there too, see [Backing up](#backing-up).

You can upload on the Inbox too. What you drop there goes to `downloads/` and is imported from there, as if you had copied it in yourself. See [From the browser](#from-the-browser).

### Open the pages from another device

Satchel listens only to the computer that it runs on, until you change that. Set a password at the same time. Without one, everybody who can reach the port can look at the library, change it and confirm licenses as you, and so can a program on your network.

With Node, start it with two more settings:

```bash
BIND=0.0.0.0:8480 UI_PASSWORD='choose your own' LIBRARY_ROOT=~/satchel/library DATA_DIR=~/satchel/data node src/cli.ts serve
```

With Docker, add two lines to the `.env` file, and run `docker compose up -d` again:

```
SATCHEL_LISTEN=0.0.0.0:8480
UI_PASSWORD='choose your own'
```

Then open `http://<address of that computer>:8480` on the other device, for example `http://192.168.1.20:8480`. If nothing answers, a firewall on the computer that runs Satchel may be in the way.

- **Password** → each browser asks for it once, and again after 30 days or when you change it. After 5 wrong passwords in a minute, Satchel makes that device wait. "Log Out" in Settings ends the session of that browser.
- **By name** → Satchel answers at an IP address and at `localhost`. If you open it by another name, such as `http://nas.local:8480`, set `PUBLIC_BASE_URL` to exactly that address. Otherwise it answers that it does not know the name. This keeps a site on the internet from reaching your library through your own browser.
- **Not on the internet** → Satchel speaks plain HTTP, so a password can be read on the way. Keep the port inside your network, or put a proxy with `https` in front and set `PUBLIC_BASE_URL` to its address. The proxy has to pass on the `Host` of the request as it is, or Satchel answers that it does not know the name. Behind a proxy all people come from one address for Satchel, so 5 wrong passwords of one of them make everybody wait for up to a minute.

If the port is taken, Satchel says so and stops without importing anything. Choose another one with `BIND`.

## Commands

| Command | What it does |
| --- | --- |
| `serve` | Answers over HTTP and keeps importing what arrives, until you stop it. |
| `watch` | Keeps importing what arrives, without the server. |
| `import` | Imports what is new once, then ends. |
| `status` | Shows counts, the archives that are held, ignored or failed, the sidecars that wait for you or for their archive, and the loose files and unreadable folders in `downloads/`. |
| `status <id>` | Shows one archive: its path, state and pack, why it failed, and all warnings of its import. |
| `held import <id…>` | Imports archives that were held or ignored, as packs of their own. |
| `held ignore <id…>` | Leaves held archives out. |
| `retry <id…>` | Tries failed archives again. `retry --all` tries every one of them. |
| `apply-sidecar <id…>` | Applies a sidecar that changed after its pack was imported. |
| `export` | Writes the sidecar of every pack beside its archive, see [Backing up](#backing-up). Ends with exit code 1 when a pack was left out, and says why. |

In the examples, `satchel <command>` stands for `node src/cli.ts <command>` with Node, and for `docker compose run --rm satchel <command>` with Docker.

Only one program at a time may change a library. While `serve` or `watch` runs, every command except `status` stops with a message that another process is using the library. With `serve`, the Inbox does the same as `held`, `retry` and `apply-sidecar` without a stop. To use a command, stop Satchel first, run it, and start Satchel again. `status` works at any time. Only after an update of Satchel it may ask you to run `serve`, `import` or `watch` once first, because that brings the library up to date.

With Docker, that looks like this:

```bash
docker compose stop satchel
docker compose run --rm satchel retry 01JABCDEFGHJKMNPQRSTVWXYZ0
docker compose start satchel
```

and for `status` alone:

```bash
docker compose run --rm satchel status
```

## Bringing a library in

If another tool has described your packs, it can write a sidecar for each one. A sidecar is a small JSON file with a pack's name, tags, license and the groups of its files. Copy each sidecar into `downloads/` beside its archive, named like the archive with `.satchel.json` added: `forest-tiles.zip` has `forest-tiles.zip.satchel.json`. A folder pack has its sidecar beside the folder.

- While `serve` runs, you can drop the folder that holds the archives and their sidecars on the Inbox, see [From the browser](#from-the-browser). Each license is then one thing to do in the Inbox. "Review" shows its packs, and one confirmation covers all that you select. Those with its license file in them are selected already.
- Copy the sidecars in before the archives, or together with them, and the packs are imported with their data already in place. A pack with a collection in its sidecar is unpacked into that collection's folder.
- A sidecar that arrives later is applied to the pack the first time. After that, if the sidecar changes, Satchel lists it, and you apply the change with `apply-sidecar`.
- A sidecar that cannot be used is listed with the reason, and is tried again after you change it.
- A sidecar cannot give itself a person's approval. A license it calls confirmed is kept as proposed, until you confirm it. For a sidecar that Satchel exported for you, see [Backing up](#backing-up).

How to write one → [the spec, section 6](specs/satchel.md), and the [JSON Schema](sidecar.schema.json), which an editor can use to check your file as you write.

## What Satchel tells you

This is what the commands print. While `serve` runs, the Inbox shows everything of it that needs you, with a button for each thing that you can do.

### Imported

The archive was unpacked and its files were cataloged. `serve` and `watch` print `Imported → forest-tiles.zip (24 files, 6 assets)`. Nothing for you to do.

An import can have warnings, for example about an image that is damaged or an archive inside the archive that could not be unpacked. The pack is there all the same. `watch` prints how many there are, `import` prints the first 20 of each archive, and `satchel status <id>` prints all of them.

### Held

Satchel thinks the archive may be a newer version of a pack you already have: it has the same name, or a name that differs by a version or a date, or most of its files have the same names and sizes. It waits for you, because it cannot know whether you want both. `status` lists held archives with their ids, and each with the pack that it may update and how many of its files are the same there.

- Want both? `satchel held import <id>`. The archive becomes a pack of its own.
- Want only the one you have? `satchel held ignore <id>`. The archive stays in `downloads/`, and Satchel stops asking. If you change your mind, `status` still lists it, and `held import <id>` imports it.

Several ids work in one command. Giving a held archive its own sidecar also imports it.

### Failed

The import stopped, and the message after the arrow says why. Common reasons: the file is not a real archive, it is empty, it needs a password, it is bigger than a limit (`EXTRACT_MAX_BYTES` and `EXTRACT_MAX_FILES`), or the disk is full. Nothing half-finished is left behind. A failed archive is not tried again by itself.

- If you fixed the cause, for example freed disk space, run `satchel retry <id>`, or `satchel retry --all` for everything that failed.
- If it says that the import was interrupted 3 times, something ended Satchel each time while this archive was being imported, most often a lack of memory. Fix that first, and then run `satchel retry <id>`.
- If the archive itself is broken, copy a good one into `downloads/`. A new file with different content at the same path is imported by itself.
- If it failed only because the file was missing or changed during the import, Satchel tries again by itself when it finds the file.

### Ignored

The word appears in two places, and in both of them nothing is lost.

- **Files** → inside a pack, files that are not assets, such as `Thumbs.db`, shortcut files and notes like a readme, are cataloged but hidden from search. Junk that macOS leaves in archives, like `__MACOSX`, is not unpacked at all. The count appears in the import summary.
- **Archives** → an archive that you chose to leave out with `held ignore`.

### Loose file, waiting sidecar, or could not be read

A loose file in `downloads/` is not an archive and not part of a folder pack, so it is not imported. Put it into a folder of its own if it should be a pack. A sidecar whose archive has not arrived yet is listed under "Sidecars that wait for their archive". That is nothing to worry about: it is used as soon as its archive is there. If the archive is there already, check that the sidecar has its exact name with `.satchel.json` added. Something that could not be read is skipped, most often because Satchel has no permission for it, and is tried again at every scan. A pack folder in the library that could not be read keeps its files in the catalog, and Satchel only cannot tell whether some are gone.

`serve` and `watch` print each of these once. `status` shows those in `downloads/` at any time.

### License text needed

Satchel keeps a copy of the text of each license that your packs have, because a web page can change or vanish. It takes the text from the pack's own license file, or reads the page at the license's address once. `serve` and `watch` print `License text saved → Forest License`, or `License text needed` with the reason when the site refuses or the page cannot be read. `import` prints what it imported first. Then it waits up to 2 minutes for the pages, and ends with a list of the licenses that still need a person. The next start reads the pages that were left. The packs are imported all the same. Satchel does not ask a site that refused again on its own, and tries a page that failed again at a start more than a day later.

Satchel reads a page only over `https`, from a site with a valid certificate, which keeps the links in packs away from your router and most other devices at home. An `http` address is tried as `https`. A page that exists only over `http`, or under a name that only your own network knows, needs a person. You can paste the text on the page of the license.

Reading a page tells its site that someone at your internet address asked for it. Set `LICENSE_FETCH=false` if you do not want that. Once you turn it on again, the pages that are still missing are read at the next start of `serve`, `import` or `watch`.

### Scan failed

Satchel could not look at `downloads/`, for example because the disk is not mounted yet or the folder is missing. Nothing was changed. It tries again on its own, at least every minute, and carries on as soon as the folder is back. Check that the folder exists and is mounted, and that `LIBRARY_ROOT` is right.

## Settings

Satchel is set up with environment variables, which it reads when it starts. The page "Settings" shows the folders, the password and the tools as Satchel has them now. The full list, with defaults → [the spec, section 2.2](specs/satchel.md). Today these do something: `LIBRARY_ROOT` (required), `DATA_DIR`, `JOB_CONCURRENCY`, `EXTRACT_MAX_BYTES`, `EXTRACT_MAX_FILES`, `SEVENZIP_PATH`, `LICENSE_FETCH`, `BIND`, `PUBLIC_BASE_URL`, `SIGNING_SECRET` and `UI_PASSWORD`. The others in that table are for parts that do not exist yet.

Two rules matter more than the rest:

- **Always use a library with the same `DATA_DIR`.** The database in it knows which archives were imported and where their files are. With a fresh `DATA_DIR`, Satchel has forgotten everything and imports it all again as new packs beside the old ones. With one `DATA_DIR` for two libraries, Satchel believes that the files of the other library are missing. The lock that keeps two programs apart is in `DATA_DIR` too, so two different folders for one library are not protected from each other.
- **Keep `DATA_DIR` on a local disk**, never on a network share. SQLite cannot lock files reliably over a network, and a broken lock can damage the database. The library itself can be on a network drive.

A `downloads/` folder that is itself a link gets no events from the system, so there only the rescan every 10 minutes finds new files. Links inside `downloads/` are not followed.

On a network drive, the system may not report new files. Satchel therefore scans everything again every 10 minutes. If you want new files noticed sooner, set `CHOKIDAR_USEPOLLING=1`, which is a setting of the file watching library it uses. It checks the folder over and over, and costs some processor time.

On Linux, a very large folder pack can run into the limit of watched folders, with the error `ENOSPC`. Raise `fs.inotify.max_user_watches`, or keep very large folders out of `downloads/` as archives.

## Backing up

1. Stop Satchel (`docker compose stop satchel`, or Ctrl-C).
2. Copy the whole `DATA_DIR` folder, which holds the database and its side files, and the whole library folder, including `downloads/`.
3. Start Satchel again.

Do not copy the database while Satchel runs, because the copy can be missing the latest changes, and it can be broken. Keep the `DATA_DIR` copy and the library copy from the same moment, and restore them together.

### Sidecars as a second backup

An export writes what you and your agents added to a pack into its sidecar, beside the archive in `downloads/`. So a copy of `downloads/` is enough to set up the library again. Stop Satchel and run `satchel export`, or use "Export Sidecars" in Settings while it runs. "Download Sidecars" beside it then gets all of them as one ZIP, for example when Satchel runs on another computer. Unpack it before you use it, because Satchel takes a ZIP in `downloads/` for a pack.

- **What it holds** → names, descriptions, tags, groups, reviews, licenses with their terms, texts and confirmations, what you bought, and who wrote each value when. Policies, projects and dismissed notices are only in the database, so keep copying `DATA_DIR` too.
- **What it leaves alone** → a sidecar that changed and was not applied, that cannot be used, or that claims something only you can say. The export names each pack that it left out, with the reason.
- **What it keeps** → when it replaces a sidecar that you or another tool wrote, the old file stays beside it as `forest-tiles.zip.satchel.original.json`, and another one later as `forest-tiles.zip.satchel.original-2.json`. Satchel never reads or changes these files. Delete them when you do not need them.

To restore, copy the archives with their sidecars into the `downloads/` of an empty library and let them import. A normal import trusts no sidecar with your word, so reviews and confirmations are not there yet. The Inbox shows "Sidecar Not Trusted" for those packs. Select them, look at what would change, which terms would be confirmed and what fits no file, and restore them. Only restore sidecars that you wrote yourself, because a restore takes over confirmations, and it replaces newer edits.
