import { writeFile } from "node:fs/promises";

import { sidecarJsonSchema } from "../src/sidecar/schema.ts";

// Run with `npm run sidecar-schema` after a change to the sidecar format. A test compares the two.
await writeFile(
  new URL("../docs/sidecar.schema.json", import.meta.url),
  `${JSON.stringify(sidecarJsonSchema(), null, 2)}\n`,
);
