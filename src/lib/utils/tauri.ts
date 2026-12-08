/**
 * True inside the desktop app's webview, false in a plain browser (`pnpm dev`)
 * and in unit tests.
 *
 * Decide this once, from the runtime, rather than from whether some Tauri call
 * happened to succeed: a failing plugin call inside the app is an error to
 * report, not a sign that we are running in a browser.
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
