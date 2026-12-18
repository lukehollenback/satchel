import { ApiError, sendJson } from "./api.ts";
import { uploads } from "./inbox/page-uploads.ts";

/** Reaches the other tabs that this browser has open at this address. */
const logOuts = new BroadcastChannel("satchel.log-out");
logOuts.addEventListener("message", startAnew);

/** Ends the session of this browser, and clears all of its tabs (AC-U23, AC-U43, AC-U84). */
export async function logOut(): Promise<void> {
  // First, because the server drops them only for somebody who is logged in.
  await uploads.cancelAll();
  try {
    await sendJson("POST", "/logout", {});
  } catch (error) {
    // The session was over already, so all that is left to do is to clear the pages.
    if (!(error instanceof ApiError && error.code === "login_required")) throw error;
  }
  logOuts.postMessage(null);
  startAnew();
}

/** Loads the page again, so that nothing of the library stays in it. */
function startAnew(): void {
  // In another tab they run until now, and the browser would ask before it leaves them.
  void uploads.cancelAll();
  location.assign("/");
}
