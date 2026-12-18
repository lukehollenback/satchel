import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type ProgramName = "console-tool" | "fake-seven-zip";

const built = new Map<ProgramName, Promise<Buffer>>();

/** The bytes of a program from `windows/`, which is compiled once for each test file. */
export function windowsProgram(name: ProgramName): Promise<Buffer> {
  const program = built.get(name) ?? compile(name);
  built.set(name, program);
  return program;
}

/** The compiler is a part of every Windows, so the tests need nothing that is not there. */
async function compile(name: ProgramName): Promise<Buffer> {
  const { SystemRoot } = process.env;
  if (SystemRoot === undefined) throw new Error("SystemRoot is not set.");
  const compiler = join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const folder = await mkdtemp(join(tmpdir(), "satchel-csc-"));
  try {
    const program = join(folder, `${name}.exe`);
    const source = join(import.meta.dirname, "windows", `${name}.cs`);
    await execFileAsync(compiler, ["/nologo", "/target:exe", `/out:${program}`, source]);
    return await readFile(program);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
