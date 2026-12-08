/**
 * Knowing that the server on the sidecar port is really our own sidecar.
 *
 * Inside Tauri the shell checks that the process listening on the port is the
 * child it spawned, then emits `sidecar-ready` ({ port }) and answers true to
 * `is_tts_server_verified`. Until then, /health answering 200 proves nothing
 * (another program may hold the port), so the app must not treat the server
 * as ready, and the client must not send it the access token.
 *
 * The event can fire before the page subscribes, so `check()` also asks the
 * command. Call `subscribe()` first and `check()` after it, and nothing is
 * missed.
 */

import { ttsClient } from "./ttsClient";

type InvokeFn = (cmd: string) => Promise<unknown>;
type ListenFn = <T>(
  event: string,
  handler: (event: { payload: T }) => void
) => Promise<() => void>;

export const SIDECAR_READY_EVENT = "sidecar-ready";
export const VERIFIED_COMMAND = "is_tts_server_verified";

export interface SidecarReadyPayload {
  port?: number;
}

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export class SidecarVerification {
  private verified = false;
  private unlisten: (() => void) | null = null;
  private subscribed: Promise<void> | null = null;

  constructor(
    private readonly invokeFn: InvokeFn,
    private readonly listenFn: ListenFn,
    private readonly client: Pick<typeof ttsClient, "setServerVerified" | "setPort"> = ttsClient
  ) {
    // Until verified, never send the access token.
    this.client.setServerVerified(false);
  }

  get isVerified(): boolean {
    return this.verified;
  }

  /** Listen for `sidecar-ready`. Resolves once the listener is registered. */
  subscribe(): Promise<void> {
    this.subscribed ??= this.listenFn<SidecarReadyPayload>(SIDECAR_READY_EVENT, (event) => {
      this.markVerified(event.payload?.port);
    }).then(
      (unlisten) => {
        this.unlisten = unlisten;
      },
      (e) => {
        // The command check still works without the event.
        console.warn("[sidecar] could not listen for sidecar-ready:", e);
      }
    );
    return this.subscribed;
  }

  /** A new sidecar is starting, or the old one went away: not verified any more. */
  reset(): void {
    this.verified = false;
    this.client.setServerVerified(false);
  }

  /**
   * True once the shell has verified the listener. Asks the shell when the
   * event has not arrived yet; a failing command counts as "not yet".
   */
  async check(): Promise<boolean> {
    await this.subscribe();
    if (this.verified) return true;
    try {
      if ((await this.invokeFn(VERIFIED_COMMAND)) === true) this.markVerified();
    } catch {
      // Not verified (yet).
    }
    return this.verified;
  }

  dispose(): void {
    this.unlisten?.();
    this.unlisten = null;
  }

  private markVerified(port?: unknown): void {
    if (isValidPort(port)) this.client.setPort(port);
    this.verified = true;
    this.client.setServerVerified(true);
  }
}
