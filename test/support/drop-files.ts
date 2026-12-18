import type { Page } from "playwright-core";

type DragStep = "dragEnter" | "dragOver" | "drop" | "dragCancel";

/** Drags files and folders of this computer over the page. Nothing happens until `drop`. */
export async function dragOver(page: Page, paths: readonly string[]): Promise<void> {
  await drag(page, paths, ["dragEnter", "dragOver"]);
}

/** Lets go of files and folders over the page, as a person does with those of a file manager. */
export async function dropOn(page: Page, paths: readonly string[]): Promise<void> {
  await drag(page, paths, ["dragEnter", "dragOver", "drop"]);
}

async function drag(
  page: Page,
  paths: readonly string[],
  steps: readonly DragStep[],
): Promise<void> {
  const session = await page.context().newCDPSession(page);
  const data = { items: [], files: [...paths], dragOperationsMask: 1 };
  try {
    for (const type of steps) {
      // The lower part of the page, where nothing else takes files.
      await session.send("Input.dispatchDragEvent", { type, x: 200, y: 500, data });
    }
  } finally {
    await session.detach();
  }
}
