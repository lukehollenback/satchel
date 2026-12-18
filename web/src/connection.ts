export interface ConnectionState {
  /** Whether the last request got no answer from Satchel. */
  readonly isOffline: boolean;
  /** Whether a person has to log in, for the first time on this page or again. */
  readonly login: "none" | "first" | "expired";
}

/** What the answers so far say about the server. `api.ts` writes it, and the page shows it. */
class Connection {
  #state: ConnectionState = { isOffline: false, login: "none" };
  #hadAccess = false;
  readonly #listeners = new Set<() => void>();

  readonly get = (): ConnectionState => this.#state;

  /** Returns what ends it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  gotAccess(): void {
    this.#hadAccess = true;
    this.#set({ isOffline: false, login: "none" });
  }

  needsLogin(): void {
    this.#set({ isOffline: false, login: this.#hadAccess ? "expired" : "first" });
  }

  /** Satchel said no for a reason that has nothing to do with the session. */
  gotRefusal(): void {
    this.#set({ ...this.#state, isOffline: false });
  }

  gotNoAnswer(): void {
    this.#set({ ...this.#state, isOffline: true });
  }

  #set(state: ConnectionState): void {
    const { isOffline, login } = this.#state;
    if (state.isOffline === isOffline && state.login === login) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

export const connection = new Connection();
