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
  /** How often the login opened or closed. */
  #turn = 0;
  readonly #listeners = new Set<() => void>();

  readonly get = (): ConnectionState => this.#state;

  /** Returns what ends it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  /**
   * To be called before a request, and to be given back with its answer. What an answer says about
   * the session counts only when the login did not open or close in between (AC-U46).
   */
  startRequest(): number {
    return this.#turn;
  }

  gotAccess(turn: number): void {
    this.#hadAccess = true;
    this.#answered(turn, "none");
  }

  needsLogin(turn: number): void {
    this.#answered(turn, this.#hadAccess ? "expired" : "first");
  }

  /** Satchel said no for a reason that has nothing to do with the session. */
  gotRefusal(): void {
    this.#set({ ...this.#state, isOffline: false });
  }

  gotNoAnswer(): void {
    this.#set({ ...this.#state, isOffline: true });
  }

  #answered(turn: number, login: ConnectionState["login"]): void {
    this.#set({ isOffline: false, login: turn === this.#turn ? login : this.#state.login });
  }

  #set(state: ConnectionState): void {
    const { isOffline, login } = this.#state;
    if (state.isOffline === isOffline && state.login === login) return;
    if (state.login !== login) this.#turn += 1;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

export const connection = new Connection();
