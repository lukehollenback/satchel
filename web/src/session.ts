import { ApiError, sendJson } from "./api.ts";

/** Reaches the other tabs that this browser has open at this address. */
const logOuts = new BroadcastChannel("satchel.log-out");
logOuts.addEventListener("message", startAnew);

/** Ends the session of this browser, and clears all of its tabs (AC-U23, AC-U43). */
export async function logOut(): Promise<void> {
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
  location.assign("/");
}
