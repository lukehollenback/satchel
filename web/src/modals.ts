/** The login, once it was open. Nothing may lie over it, because nothing works without it. */
let login: HTMLDialogElement | null = null;

/** Opens the login over everything. */
export function openLogin(dialog: HTMLDialogElement): void {
  login = dialog;
  dialog.showModal();
}

export const isInLogin = (element: Element | null): boolean => login?.contains(element) ?? false;

/**
 * Opens a dialog over the page. The browser puts the last one on top, so a login that is open goes
 * there again, with the focus where it was in it (AC-U18).
 */
export function openBelowLogin(dialog: HTMLDialogElement): void {
  const focused = document.activeElement;
  dialog.showModal();
  if (!login?.open) return;
  login.close();
  login.showModal();
  if (focused instanceof HTMLElement && login.contains(focused)) focused.focus();
}
