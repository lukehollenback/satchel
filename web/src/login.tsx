import { useMutation } from "@tanstack/react-query";
import { type SubmitEvent, useEffect, useRef, useState } from "react";

import type { LoginRequest } from "../../src/api/contract.ts";
import { sendJson } from "./api.ts";
import { useConnection } from "./live.ts";
import { Logo } from "./logo.tsx";
import { openLogin } from "./modals.ts";

/** Opens over the page, which stays as it is below, and cannot be closed without logging in. */
export function Login() {
  const { login } = useConnection();
  const isNeeded = login !== "none";
  const dialog = useRef<HTMLDialogElement>(null);
  const [password, setPassword] = useState("");
  const logIn = useMutation({
    mutationFn: (request: LoginRequest) => sendJson("POST", "/login", request),
    onSuccess: () => setPassword(""),
  });

  useEffect(() => {
    if (isNeeded && dialog.current?.open === false) openLogin(dialog.current);
    if (isNeeded || !dialog.current?.open) return;
    // Closing it this way gives the focus back to where the person was typing (AC-U18).
    dialog.current.close();
    // Chromium gives it back without a caret, so that typing does nothing, until it is set anew.
    const field = document.activeElement;
    if (!(field instanceof HTMLElement)) return;
    field.blur();
    field.focus({ preventScroll: true });
  }, [isNeeded]);

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (logIn.isPending) return;
    logIn.mutate({ password });
  };

  return (
    <dialog
      ref={dialog}
      className="login glass"
      closedby="none"
      aria-labelledby="login-title"
      onCancel={(event) => event.preventDefault()}
    >
      <form onSubmit={submit}>
        <div>
          <Logo />
          <h1 id="login-title">Log In</h1>
        </div>
        {login === "expired" && <p>Your session has ended.</p>}
        <label htmlFor="login-password">Password</label>
        <input
          id="login-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          aria-describedby="login-problem"
          aria-invalid={logIn.isError}
        />
        <p id="login-problem" className="no" role="alert">
          {logIn.error?.message}
        </p>
        <button type="submit" className="act" aria-disabled={logIn.isPending}>
          Log In
        </button>
      </form>
    </dialog>
  );
}
