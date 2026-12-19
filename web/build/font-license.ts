import { readFile } from "node:fs/promises";

import type { Plugin } from "vite";

const LICENSE = new URL(
  "../../node_modules/@fontsource-variable/recursive/LICENSE",
  import.meta.url,
);

/**
 * The font Recursive asks for its license text beside it. Only style sheets use it, so the list that
 * Vite makes of the packages in the build does not have it (AC-U167).
 */
export function fontLicense(): Plugin {
  return {
    name: "satchel-font-license",
    async generateBundle() {
      const source = await readFile(LICENSE, "utf8");
      this.emitFile({ type: "asset", fileName: "font-license.txt", source });
    },
  };
}
