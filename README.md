# Satchel

A self-hosted game asset library. People browse it in a web UI, agents use it over MCP, and license and AI-training terms are part of the data model.

> **Status** → early development. Milestone 3 (policies and backup) is done, and milestone 4 (MCP) comes next. People can use the whole library in the web UI, and agents cannot connect yet.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/library-dark.webp">
  <img src="docs/pictures/library-light.webp" width="1280" alt="The library: a shelf of previews for each pack with its vendor and the number of its assets, and filters at the left.">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/pack-dark.webp">
  <img src="docs/pictures/pack-light.webp" width="1280" alt="One pack with all of its assets, and an open animation beside them with its license and what that allows.">
</picture>

The packs in these pictures are made up. [`scripts/make-readme-pictures.ts`](scripts/make-readme-pictures.ts) draws them and takes the pictures.

## What works today

Satchel imports game asset archives from a folder and keeps a catalog of them in SQLite.

- Copy `.zip`, `.7z` and `.rar` files or folders into `<LIBRARY_ROOT>/downloads/`, and `satchel serve` imports them. Your originals are never changed.
- Packs are unpacked, cataloged and grouped into assets with a name and a kind.
- A possible newer version of a pack is held for you to decide.
- A sidecar (`<archive>.satchel.json`) carries a pack's metadata, and can arrive with its archive or later.
- The web UI shows a shelf of real previews for each pack, with search and filters, in a light and a dark theme.
- Everything in the library can be narrowed to: a click on a pack, a vendor, a collection, a license or a tag sets the filter, and nothing else. A pack alone shows all of its assets. An asset opens beside the list, with its picture, sound, font or 3D model, its license and its files. One asset can be split into two, and several can be merged.
- Its Inbox has everything that needs a person: licenses to confirm, possible updates and failed imports. Archives and folders can be uploaded there.
- Each license has a page with what it allows, saved copies of its text and the packs that have it, and one person confirms it for all of them.
- A policy says which license terms a project needs. The library and each pack show which assets it allows, and what it blocks is dimmed.
- The purchase of a pack can be noted with it: the seller, the order, the seats and the license that was bought.
- Packs, assets, collections, vendors, tags and licenses can be edited. What a person wrote is not replaced by a later import.
- A person marks packs as reviewed, one by one or many at once.
- The whole catalog can be exported as a sidecar beside each archive. Archives and sidecars together bring it back in another Satchel, where a person restores what they trust.
- `satchel serve` has these pages and the HTTP API behind them. It listens only to its own computer until you change that, and can ask for a password.
- It runs with Node or in a container.

→ [Importing](docs/importing.md) explains how to use it.

## What does not exist yet

- An MCP endpoint, so no agent can search the library or describe what is in it.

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
- [Importing](docs/importing.md) → for the person who runs Satchel: start it, open it from another device, and get archives in.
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
