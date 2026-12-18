import { type Browser, chromium } from "playwright-core";

const BROWSER_VARIABLE = "SATCHEL_TEST_BROWSER";

/**
 * Starts the browser for the tests without a window. It has a new profile in the temp folder, which
 * it removes when it is closed. No browser is ever downloaded.
 */
export async function launchBrowser(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Browser> {
  const executablePath = env[BROWSER_VARIABLE];
  try {
    return await chromium.launch({
      ...(executablePath ? { executablePath } : { channel: "chrome" }),
      // Nothing that a page asks another host for leaves this computer.
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
  } catch (cause) {
    const reason = executablePath
      ? `The browser that ${BROWSER_VARIABLE} names did not start: ${executablePath}.`
      : `No browser for the tests was found. Install Google Chrome, or set ${BROWSER_VARIABLE} to the program of a Chrome or Chromium.`;
    throw new Error(reason, { cause });
  }
}
