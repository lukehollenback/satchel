---
name: verify
description: How to build, test and check a change to Satchel on this machine, including running the watcher by hand and what cannot be checked without Docker or Windows. Use before claiming that a change works.
---

# Verifying a change

## Build

The server has no build. Node.js 24 runs the `.ts` files as they are, so the code must use erasable syntax only (no `enum`, no parameter properties) and relative imports end in `.ts`. Only the pages in `web/` are built, by `npm run build` into `dist/web`. `serve` reads them at its start and refuses to start without them, so build and start again after a change there.

```bash
npm ci
```

Dependencies are exact versions, and `.npmrc` turns install scripts off, so no dependency runs code when it is installed. better-sqlite3 and sharp ship ready-made binaries and need none. Never add or upgrade a dependency without a ruling.

## Check

```bash
npm run check
```

This runs `npm run lint` (Biome), `npm run typecheck` (`tsc --noEmit`) and `npm test`, in that order, and all three must pass with no warnings before a commit. `npm run format` fixes what Biome can. Biome skips `docs/` and `.claude/`, and reads `.gitignore`.

`npm test` runs `scripts/run-tests.ts`, which finds the files itself and fails when it finds none. Do not put a quoted pattern in a script again: `cmd` on Windows keeps the quotes, matches nothing, and `node --test` then passes with no test. To run one file, or one test by name:

```bash
npm test -- test/watcher.test.ts
node --test --test-name-pattern 'AC-A11' test/watch-command.test.ts
```

Gotchas the tests show:

- Every acceptance criterion has a test whose name starts with its id, for example `AC-A11`. A new criterion in `docs/specs/satchel.md` needs one.
- Tests make their own temp folders and remove them, and use no network. Several wait for the 2 second settle time of the scan, so the CLI tests share one wait (`concurrency: true`). Do not add fixed delays. Wait on a promise, and make a time an option that the test sets small.
- `test/support/workspace.ts` points `TMPDIR`, `TEMP` and `TMP` into a folder of the test, to check what extraction leaves in the system's temp folder. `os.tmpdir()` reads the first on macOS and Linux and the others on Windows.
- 7z tests copy the binary of the `7zip-bin` package to a temp folder, with its extension, and make it executable (`prepareSevenZip`). The real tool is `7zz` through `SEVENZIP_PATH`.
- 7-Zip runs in a process group of its own on POSIX and in a hidden console of its own on Windows, so the terminal's Ctrl-C does not kill it while an import runs. `test/archive/seven-zip-process.test.ts` starts real programs and real 7-Zip stand-ins (`test/support/seven-zip-holder.ts`) and signals their groups. On Windows the stand-in and the tool that presses Ctrl-C are small C# programs in `test/support/windows/`, compiled during the test with the `csc.exe` of the .NET Framework that is part of Windows. After SIGKILL of Satchel on POSIX, 7-Zip cannot be stopped, and ends at its next write to the closed pipe. If a test of that kind is stopped halfway, look for `sleep 60` and `seven-zip-holder` processes of your own and stop them.
- `test/watch-command.test.ts` ends one test by calling `process.emit("SIGINT")`, which only runs the listeners of the watch command and does not stop the test process.
- **A test that waits for an event can hang the whole run.** The timeout fails the test, but the function stays suspended, so its `finally` never runs, and an open watcher or process keeps `node --test` alive for ever. Stop every watcher, command and gate in `t.after()`, which does run after a timeout. Write archives outside `downloads/` and rename them in, so a scan never finds half of one.
- The system can drop the events of the first moments after a watch opens (seen on macOS: writing right after `start()` lost 7 of 360 files). The watcher scans a second time after the first, `debounceMs` later. Tests that write soon after startup set a debounce longer than that window (250 ms in the command tests), so the second scan finds what the dropped events did not report. With a 1 ms debounce, 13 of 80 loaded runs timed out. Scheduling is tested with `t.mock.timers` (`setTimeout` and `Date`) and `request()`, so those tests need no event at all.
- Previews are drawn in processes of their own (`src/previews/render-process.ts`). They end with the process that started them, so one that is still there afterwards is a fault. `test/support/stuck-renderer.ts` stands in for one that hangs or crashes. Fonts work only because of the two variables in `src/previews/renderer.ts`. Without them, sharp ignores the font file on macOS and draws a font of the system, with no error.
- When a full run hangs, `ps -eo pid,etime,command | grep "node --test"` shows which file, as the last argument.
- **`t.after()` hooks run in the order in which they were added.** Close a database or server in a hook that comes before the one that removes its folder, or do both in one hook. Windows refuses to remove a folder with an open file (`EBUSY`), and macOS and Linux hide the mistake.
- No test reads the web. A config for a test has `LICENSE_FETCH=false`, or the test passes its own page reader in. `test/support/web-server.ts` is an `https` server on loopback with the options that let the real reader reach and trust it. To test the reader that the real commands use, load `test/support/fake-internet.ts` into a child process, as `test/license-reader-command.test.ts` does.
- While a test file hangs, `node --test` shows none of its tests, not even those that passed. Give tests that wait for a server or a process a `timeout`, so that the one that hangs is named.
- `npm run sidecar-schema` rewrites `docs/sidecar.schema.json`, and a test fails when it is out of date.

## Check the pages

```bash
npm run check:web
```

This checks the types of `web/`, builds it and runs `test/browser/` in a real browser. It must pass before a commit too. It uses the installed Google Chrome, or the program that `SATCHEL_TEST_BROWSER` names, and without one it fails and says so. It never downloads a browser. After a build, `npm run test:web -- test/browser/start.test.ts` runs one file.

- `openSite` in `test/support/browser.ts` runs `serve` with the built pages and a library of its own, and `site.open("/inbox")` opens a page. A test fails by itself when a page writes an error to the console or asks another host for something. An answer such as 401 is an error in the console too, so a test that causes one names it in `expected`.
- The clock of a page goes on as usual, and `page.clock.fastForward(5000)` moves it. Use that for the activity, which a page asks for every 5 seconds, and never wait for it.
- All pages of one `site.open` share one clock. So moving it also makes a second tab ask for the activity.
- The tests do not know `document`. Use locators, or give `page.evaluate` a text. `page.waitForFunction` does not work with a text, because the policy of the pages forbids it.
- `openBadConnection` in `test/support/bad-connection.ts` stands between the browser and the server, and goes silent in a request or loses its answers. One lost answer is not enough for a test: Chrome sends a request again by itself when a connection that it used before breaks without an answer, also a `POST`.
- Two files of one drop are sent in no fixed order. A test that holds requests back has to hold or wait for each by its name, and should be run a few times at once before it counts as stable.
- Playwright's `click` scrolls like the focus does, and a real mouse does not. The focus on a button of a sticky bar scrolls the page when the bar lies in its `scroll-padding`, unless the button has a `scroll-margin` (`web/src/licenses/licenses.css`).
- What needs no browser is in `test/web/`, and belongs to `npm run check`.
- `page.evaluate` with a text gives what the text is, so a function in it is never called. Write `document.querySelector("input").focus()` and not `(input) => input.focus()`.
- `page.waitForLoadState("networkidle")` does not tell that a list has read all parts it wants. `openPack` in `test/browser/pack.test.ts` counts the requests and waits until the page asks for no more.
- The clock of the tests also replaces `requestAnimationFrame` by a timer, so it does not tell when something is drawn. A `ResizeObserver` is called in a real frame (`drawn` in `test/support/library-page.ts`). The page hears of a scroll by a script only with that frame, and what changes the list before finds the old place. This failed in one of ten runs.
- A button that goes away when it is used takes the focus with it, and one that is `disabled` loses it with the next frame. Use `useFocusHandedOn` of `web/src/hand-on-focus.ts`, and `aria-disabled` while something waits for an answer. A test that presses such a button holds the answer back until the page is drawn (`answerLate` in `test/browser/focus.test.ts`), or it passes without the rule.
- Models are drawn without a graphics card there, which takes seconds. Wait for the color in the middle of the picture (`waitForColor` in `test/browser/model.test.ts`). Never `await` the module of the Draco encoder: it is a thenable that gives itself, so the test never ends.
- `web/build/model-parts.ts` changes two files of the packages for models during the build, and stops the build when their text is another one. It compares the hash of each whole file and prints the new one. Compare what is replaced before you write it down. After an upgrade of `@google/model-viewer` or `three`, run `test/web/transcoder.test.ts` and `test/browser/model.test.ts` first.
- A new page needs a line in `VIEWS` of `test/browser/names.test.ts`, which finds controls and images without a name, and the types say so. A new style sheet needs a line in `PAGES` of `test/web/styles.test.ts`. The build makes one style sheet of all, so that test refuses a class that two pages style, and a rule that counts on every page. What two pages need belongs to `web/src/styles/base.css`.

## Run it by hand

Use a new temp library, never a real one. Only one process may change a library at a time, so a stuck run shows as "Another Satchel process is using this library."

```bash
S=$(mktemp -d)
mkdir -p "$S/library/downloads" "$S/data"
LIBRARY_ROOT="$S/library" DATA_DIR="$S/data" node src/cli.ts watch &
WATCH=$!
```

Start `node` itself, not `npm run`, so that the signal reaches it. Copy a zip into `$S/library/downloads/`, then its `.satchel.json` sidecar, and look at the lines the watcher prints. For a stop in the middle of an import, use an archive of a few hundred megabytes stored without compression (`zip -0`). Then:

```bash
kill -INT $WATCH   # or -TERM. The watcher finishes the running import, then exits 0.
wait $WATCH; echo $?
```

While it runs, `import` must be refused with exit 1, and `status` must work. A second signal during a stop exits at once with 1, and the next start finishes the interrupted import. A stop also aborts a scan that is hashing, so SIGTERM during a first scan of a large library does not wait for it. Afterwards check that no `node` process of yours is left (`ps aux | grep "cli.ts"`), and remove `$S`.

`serve` does the same and answers over HTTP, after `npm run build`. Give it a free port, and take the address from its output:

```bash
LIBRARY_ROOT="$S/library" DATA_DIR="$S/data" BIND=127.0.0.1:0 node src/cli.ts serve &
curl -s http://127.0.0.1:<port>/api/v1/shelves
curl -s --json '{}' -H 'Sec-Fetch-Site: same-origin' http://127.0.0.1:<port>/api/v1/archives/<id>/retry
```

A request that changes something needs `Sec-Fetch-Site: same-origin` or the right `Origin`, and gets 403 without. After a change to `src/api/guard.ts`, break each of its rules once and see a test of `test/api/guard.test.ts` fail. Each route checks the type of its body again, so only an address without a route shows whether the guard does.

`node scripts/bench-serve.ts` measures AC-A18 with the real program and a pack of 20,000 files, in about 15 seconds. Run nothing else meanwhile. It starts requests at a fixed rate, because one that asks again only after an answer counts a long block once and shows nothing. For comparison, on an M-series Mac the 95th percentile is about 30 ms, and about 830 ms when `src/db/immediate-dialect.ts` does not give way.

`node scripts/bench-edits.ts <folder>` measures AC-D12 on a new library of `node scripts/make-synthetic-library.ts <folder> 100000 600`, which it changes: a collection and a tag that every asset has are renamed, merged and removed while requests are asked for. For comparison, on an M-series Mac each takes 14 to 18 seconds, an edit that comes meanwhile waits as long, and the longest block is 280 to 430 ms, and 1.2 to 2 seconds when SQLite joins the parts of its index of words by itself.

`node scripts/bench-pages.ts <folder>` measures AC-U1 with the real program and the browser of the tests, on a library that `node scripts/make-synthetic-library.ts <folder>` made. It scrolls the library and the largest pack to the end, moves the slider for the size, and prints how long the frames took and how many cells were in the page. Run nothing else meanwhile. The files of that library do not exist, so generated pictures stand for the previews.

macOS itself can spoil that measurement. `mediaanalysisd` takes one or two processors for minutes, and the pack of 50,000 assets then has a frame of 130 to 230 ms among 11,400. Compare its processor time before and after with `ps -Ao time,comm | grep mediaanalysisd`. A trace of the browser tells whose fault a long frame is: each step has its time (`dur`) and its processor time (`tdur`). When the first is far larger, the browser waited for a processor. When both are large, it worked, and what the page does has to get faster. For comparison, on an M-series Mac the longest frames with real work are the browser's own full memory cleanups, 50 to 67 ms. Early in the large pack, after the whole library was scrolled, one timer of the page takes 170 to 180 ms. That is a single call of `URL.createObjectURL` in `Picture` (`web/src/library/preview.tsx`), which hardly uses the processor and waits for the browser, so there is nothing in it to divide.

`node scripts/make-readme-pictures.ts` makes the pictures of the README anew, after `npm run build`. Run it when the library, a pack or the asset panel looks different, and look at the pictures before the commit. It also imports, confirms and browses with the real program, so it fails when one of these is broken.

## What this machine cannot check

- **Docker** → `Dockerfile`, `compose.example.yaml` and the `image` job in `.github/workflows/check.yml` need a Docker engine. With one, `docker build -t satchel:local .` and then the same `docker run` options as the job, with a user id such as 12345, a read-only root file system and a `tmpfs` on `/tmp`. Every pin in the `Dockerfile` and the workflow has a comment naming its source. When one is upgraded, check the base image's digest on the registry and each 7-Zip asset's `digest` on its release page.
- **Windows** → only the `test` job on `windows-2025` can tell. Fix the cause of a failure, never skip a test. Compare paths with `withSlashes` or `join`, deny reading with `test/support/access.ts` and not with `chmod`, and set the temp folder with `tempEnvironment`. A process that is killed reports a signal there only when its own parent killed it. Names cannot hold `< > : " | ? *` or control characters, but names inside an archive can.
- **Other CPUs** → the image has not been built for `linux/arm64`.
