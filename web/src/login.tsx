import { useMutation } from "@tanstack/react-query";
import { type SubmitEvent, useEffect, useRef, useState } from "react";

import type { LoginRequest } from "../../src/api/contract.ts";
import { sendJson } from "./api.ts";
import { useConnection } from "./live.ts";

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

  // Closing it this way gives the focus back to where the person was typing (AC-U18).
  useEffect(() => {
    if (isNeeded && !dialog.current?.open) dialog.current?.showModal();
    if (!isNeeded) dialog.current?.close();
  }, [isNeeded]);

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    logIn.mutate({ password });
  };

  return (
    <dialog
      ref={dialog}
      className="login"
      closedby="none"
      aria-labelledby="login-title"
      onCancel={(event) => event.preventDefault()}
    >
      <form onSubmit={submit}>
        <h2 id="login-title">Log In</h2>
        <p className="quiet">
          {login === "expired"
            ? "Your session has ended. What you typed is still on the page."
            : "This library asks for a password."}
        </p>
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
        <p id="login-problem" className="bad" role="alert">
          {logIn.error?.message}
        </p>
        <button type="submit" className="act" disabled={logIn.isPending}>
          Log In
        </button>
      </form>
    </dialog>
  );
}
