import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { fontLicense } from "./build/font-license.ts";
import { modelParts } from "./build/model-parts.ts";

// Vite takes its configuration from a default export.
export default defineConfig({
  plugins: [react(), modelParts(), fontLicense()],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    // The oldest browsers that know every feature that the pages use, such as `light-dark()`.
    target: ["chrome123", "firefox128", "safari17.5"],
    // Every file has an address of its own, so the policy of the pages needs no exception for them.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // The viewer of models is larger, in KB, and is only loaded with the first model.
    chunkSizeWarningLimit: 1100,
    // The packages in the build ask for their license texts to come with them.
    license: { fileName: "licenses.txt" },
  },
});
