// The program that draws previews, but each drawing leaves 150 MB behind. How much a real one
// leaves depends on the system and on the libraries.
import "../../src/previews/render-process.ts";

const kept: Buffer[] = [];
const send = process.send?.bind(process) as (...message: readonly unknown[]) => boolean;
process.send = (...message: readonly unknown[]) => {
  const isSent = send(...message);
  // Filled, because memory that nobody has written to is not counted.
  kept.push(Buffer.alloc(150_000_000, 1));
  return isSent;
};
