import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { writeZip } from "./support/archives.ts";
import type { FakeInternet } from "./support/fake-internet.ts";
import { type AddressType, type NameAnswer, withNameServer } from "./support/name-server.ts";
import { sidecarJson, writeSidecar } from "./support/sidecars.ts";
import { TEST_AUTHORITY } from "./support/test-certificate.ts";
import { licensePage, sendPage, withWebServer } from "./support/web-server.ts";

const CLI = new URL("../src/cli.ts", import.meta.url);
const FAKE_INTERNET = new URL("./support/fake-internet.ts", import.meta.url).href;
/** On the public internet, as far as the address itself tells. */
const ADDRESS = "203.0.114.1";
const READER = new URL("../src/licenses/read-page.ts", import.meta.url);

interface Program {
  readonly output: string;
  readonly code: number | null;
  /** The ports of the connections that were tried. */
  readonly connections: readonly string[];
}

/** Runs Node with these arguments on a library with one pack, whose license has an address. */
async function runWithPack(
  internet: Omit<FakeInternet, "log">,
  args: readonly string[],
  env: (root: string) => Record<string, string> = () => ({}),
): Promise<Program> {
  const root = await mkdtemp(join(tmpdir(), "satchel-reader-"));
  try {
    const log = join(root, "connections.txt");
    await writeFile(log, "");
    await writeFile(join(root, "authority.pem"), TEST_AUTHORITY);
    await mkdir(join(root, "downloads"));
    const inDownloads = async (path: string) => join(root, "downloads", path);
    const license = { name: "Example License", url: "http://license.example/license" };
    await writeZip(await inDownloads("Forest.zip"), { "a.dat": "a" });
    await writeSidecar({ inDownloads }, "Forest.zip", sidecarJson({ license }));
    const { NODE_EXTRA_CA_CERTS: _, NODE_TLS_REJECT_UNAUTHORIZED: __, ...usual } = process.env;
    const child = spawn(process.execPath, args, {
      env: {
        ...usual,
        LIBRARY_ROOT: root,
        DATA_DIR: join(root, "data"),
        LICENSE_FETCH: "true",
        NODE_OPTIONS: `${usual.NODE_OPTIONS ?? ""} --import ${FAKE_INTERNET}`,
        SATCHEL_FAKE_INTERNET: JSON.stringify({ ...internet, log } satisfies FakeInternet),
        ...env(root),
      },
      stdio: ["ignore", "pipe", "pipe"],
      // One that hangs is ended, and its test then fails under its own name.
      timeout: 60_000,
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text: string) => {
        output += text;
      });
    }
    const [code] = (await once(child, "close")) as [number | null];
    const connections = (await readFile(log, "utf8")).split("\n").filter(Boolean);
    return { output, code, connections };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const withAuthority = (root: string) => ({ NODE_EXTRA_CA_CERTS: join(root, "authority.pem") });
const IMPORT = [fileURLToPath(CLI), "import"];

// Each import waits two seconds for new files to settle, so these tests share the wait.
test("the page reader of the real command", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("AC-L11 it reads a page from a server with a valid certificate, on port 443", () =>
      withWebServer(
        (_request, response) => sendPage(response, licensePage("Terms.")),
        async ({ port, requests }) => {
          const run = await runWithPack({ address: ADDRESS, port }, IMPORT, withAuthority);
          assert.equal(run.code, 0, run.output);
          assert.doesNotMatch(run.output, /needs? a person/);
          assert.deepEqual(run.connections, ["443"]);
          assert.equal(requests.length, 1);
        },
      ),
    ),
    t.test("AC-L11 it checks the certificate, whatever the environment says", () =>
      withWebServer(
        (_request, response) => sendPage(response, licensePage("Secret.")),
        async ({ port, requests }) => {
          const run = await runWithPack({ address: ADDRESS, port }, IMPORT, () => ({
            NODE_TLS_REJECT_UNAUTHORIZED: "0",
          }));
          assert.equal(run.code, 0, run.output);
          assert.match(run.output, /1 license needs a person[\s\S]*no valid certificate/);
          assert.deepEqual(run.connections, ["443"]);
          assert.equal(requests.length, 0);
        },
      ),
    ),
    t.test("AC-L11 it does not connect to a network that this machine is in", () =>
      withWebServer(
        (_request, response) => sendPage(response, licensePage("Secret.")),
        async ({ port }) => {
          const internet = { address: ADDRESS, port, network: "203.0.114.5/24" };
          const run = await runWithPack(internet, IMPORT, withAuthority);
          assert.equal(run.code, 0, run.output);
          assert.match(run.output, /not on the public internet/);
          assert.deepEqual(run.connections, []);
        },
      ),
    ),
    ...(
      [
        ["IPv6", { A: { address: ADDRESS } }],
        ["IPv4", { AAAA: { address: "2a02:8071:aa:2::1" } }],
      ] as const
    ).map(([silent, answers]: readonly [string, Partial<Record<AddressType, NameAnswer>>]) =>
      t.test(`a page is read soon when nobody answers for ${silent}`, () =>
        withWebServer(
          (_request, response) => sendPage(response, licensePage("Terms.")),
          async ({ port, requests }) =>
            withNameServer(answers, async (names) => {
              const address = (answers.A ?? answers.AAAA)?.address ?? "";
              const internet = { address, port, nameServerPort: names.port };
              const run = await runWithPack(internet, IMPORT, withAuthority);
              assert.equal(run.code, 0, run.output);
              assert.doesNotMatch(run.output, /needs? a person/);
              assert.equal(requests.length, 1);
              // It went on before it would have asked a second time.
              assert.deepEqual([...names.questions].sort(), ["A", "AAAA"]);
            }),
        ),
      ),
    ),
    t.test("AC-L11 an address that arrives after the other one is checked as well", () =>
      withWebServer(
        (_request, response) => sendPage(response, licensePage("Secret.")),
        async ({ port }) => {
          const answers = { A: { address: ADDRESS }, AAAA: { address: "fd12::1", delayMs: 200 } };
          await withNameServer(answers, async (names) => {
            const internet = { address: ADDRESS, port, nameServerPort: names.port };
            const run = await runWithPack(internet, IMPORT, withAuthority);
            assert.match(run.output, /not on the public internet/);
            assert.deepEqual(run.connections, []);
          });
        },
      ),
    ),
    t.test("a reader that was stopped before asks no name server", () =>
      withNameServer({}, async ({ port, questions }) => {
        const script = `
          import { createPageReader } from ${JSON.stringify(READER.href)};
          const work = createPageReader()("https://license.example/", AbortSignal.abort());
          await work.catch((error) => console.log(error.name));`;
        const args = ["--input-type=module", "--eval", script];
        const run = await runWithPack({ nameServerPort: port }, args);
        assert.equal(run.output, "AbortError\n");
        assert.deepEqual(questions, []);
      }),
    ),
    t.test("AC-L25 import ends when a name server never answers", () =>
      withNameServer({}, async ({ port, questions }) => {
        const script = `
          import { runCli } from ${JSON.stringify(CLI.href)};
          import { createPageReader } from ${JSON.stringify(READER.href)};
          const readPage = createPageReader({ timeoutMs: 500 });
          const write = (text) => process.stdout.write(text);
          const code = await runCli(["import"], process.env, write, { readPage });
          const ended = performance.now();
          process.on("exit", () => {
            console.log("exit", code, performance.now() - ended < 2000 ? "at once" : "late");
          });`;
        const args = ["--input-type=module", "--eval", script];
        const run = await runWithPack({ nameServerPort: port }, args);
        assert.ok(questions.length > 0, "the name server was asked");
        assert.match(run.output, /took longer than 0\.5 seconds/);
        assert.match(run.output, /exit 0 at once\n$/);
      }),
    ),
  ]);
});
