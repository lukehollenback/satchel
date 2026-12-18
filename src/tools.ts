import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, extname, join } from "node:path";

import type { Config } from "./config.ts";

/** A program that Satchel can use but does not need (spec §2.2). */
export interface ToolStatus {
  readonly name: string;
  /** The environment variable that says where it is. */
  readonly variable: string;
  readonly path: string | null;
  readonly isFound: boolean;
}

/** Looks for each optional tool now, so installing one shows without a restart (AC-A3). */
export async function findTools(
  config: Pick<Config, "sevenZipPath" | "ffmpegPath" | "blenderPath">,
): Promise<readonly ToolStatus[]> {
  const tools = [
    { name: "7-Zip", variable: "SEVENZIP_PATH", path: config.sevenZipPath },
    { name: "ffmpeg", variable: "FFMPEG_PATH", path: config.ffmpegPath },
    { name: "Blender", variable: "BLENDER_PATH", path: config.blenderPath },
  ];
  return Promise.all(
    tools.map(async (tool) => ({
      ...tool,
      isFound: tool.path !== null && (await isProgram(tool.path)),
    })),
  );
}

/** Whether the system can start this, as a path or as the name of something on the `PATH`. */
async function isProgram(command: string): Promise<boolean> {
  const isWindows = process.platform === "win32";
  const folders = /[/\\]/.test(command) ? [""] : (process.env.PATH ?? "").split(delimiter);
  const endings = isWindows && extname(command) === "" ? [".exe", ".com"] : [""];
  for (const folder of folders) {
    for (const ending of endings) {
      if (await canRun(join(folder, `${command}${ending}`))) return true;
    }
  }
  return false;
}

async function canRun(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    // Absent, out of reach and not allowed all mean that it cannot be used.
    return false;
  }
}
