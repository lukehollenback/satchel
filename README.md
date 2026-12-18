# Satchel

A self-hosted game asset library. People browse it in a web UI, agents use it over MCP, and license and AI-training terms are part of the data model.

> **Status** → early development. Milestone 2 (browse) is in progress. There is an HTTP API and the start of the web UI, and no MCP endpoint yet.

## What works today

Satchel imports game asset archives from a folder and keeps a catalog of them in SQLite.

- Copy `.zip`, `.7z` and `.rar` files or folders into `<LIBRARY_ROOT>/downloads/`, and `satchel serve` imports them. Your originals are never changed.
- Packs are unpacked, cataloged and grouped into assets with a name and a kind.
- A possible newer version of a pack is held for you to decide.
- A sidecar (`<archive>.satchel.json`) carries a pack's metadata, and can arrive with its archive or later.
- `satchel serve` also answers an HTTP API: search, previews, files, licenses and the archives that wait for a decision. It listens only to its own computer until you change that, and can ask for a password.
- The web UI opens in a browser, with a search, a login and a light and a dark theme. Its pages only list packs and licenses so far.
- It runs with Node or in a container.

→ [Importing](docs/importing.md) explains how to use it.

## What does not exist yet

- Most of the web UI: pictures of the assets, the Inbox, confirming licenses and settings.
- An MCP endpoint.
- Export of a library, and restoring one.
- Upload through a browser. Archives arrive by copying them in.

## Running it

With Node 24, from a clone of this repository. The second command builds the web UI, and is needed again after each update:

```bash
npm ci
```

```bash
npm run build
```

```bash
mkdir -p ~/satchel/library/downloads ~/satchel/data
```

```bash
LIBRARY_ROOT=~/satchel/library DATA_DIR=~/satchel/data node src/cli.ts serve
```

Open `http://localhost:8480`, and copy archives into `~/satchel/library/downloads/`. With Docker, copy [`compose.example.yaml`](compose.example.yaml) to `compose.yaml`, create the folders it names, and follow the comments in it. [Importing](docs/importing.md) has the steps for both. The image and the compose file have not been run by their author yet, so expect to fix a first mistake.

## Documentation

- [Spec](docs/specs/satchel.md) → what Satchel does, with numbered acceptance criteria.
- [Importing](docs/importing.md) → for the person who runs Satchel.
- [Rules](docs/RULES.md) → how changes are made in this repo.

## Development

Requires Node.js 24. The server runs TypeScript directly, and only the web UI in `web/` has a build.

```bash
npm ci
```

```bash
npm run check
```

```bash
npm run check:web
```

The second one builds the web UI and tests it in Google Chrome, or in the browser that `SATCHEL_TEST_BROWSER` names.

[`.claude/skills/verify/SKILL.md`](.claude/skills/verify/SKILL.md) tells how to check a change by hand.

## License

[Elastic License 2.0](LICENSE) → free to use, modify and self-host, commercially too. It may not be offered as a hosted service.
