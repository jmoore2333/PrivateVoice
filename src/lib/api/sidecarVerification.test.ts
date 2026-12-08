import { describe, it, expect, vi } from 'vitest';
import { SidecarVerification } from './sidecarVerification';

type Handler = (event: { payload: unknown }) => void;

function harness({ verifiedAnswer = false as unknown, invokeError = false } = {}) {
  const handlers: Record<string, Handler[]> = {};
  const order: string[] = [];
  const listenFn = vi.fn(async (event: string, handler: Handler) => {
    order.push(`listen:${event}`);
    (handlers[event] ??= []).push(handler);
    return () => {
      handlers[event] = (handlers[event] ?? []).filter((h) => h !== handler);
    };
  });
  const invokeFn = vi.fn(async (cmd: string) => {
    order.push(`invoke:${cmd}`);
    if (invokeError) throw new Error('no such command');
    return verifiedAnswer;
  });
  const client = { setServerVerified: vi.fn(), setPort: vi.fn() };
  const v = new SidecarVerification(invokeFn, listenFn as never, client as never);
  const emit = (event: string, payload: unknown) => (handlers[event] ?? []).forEach((h) => h({ payload }));
  return { v, client, emit, order, invokeFn, handlers };
}

describe('SidecarVerification (KNOWN-READY)', () => {
  it('starts unverified and withholds the token', () => {
    const { v, client } = harness();
    expect(v.isVerified).toBe(false);
    expect(client.setServerVerified).toHaveBeenCalledWith(false);
  });

  it('is not verified while the shell says false', async () => {
    const { v, client } = harness({ verifiedAnswer: false });
    expect(await v.check()).toBe(false);
    expect(client.setServerVerified).not.toHaveBeenCalledWith(true);
  });

  it('subscribes to sidecar-ready before asking the command (no race)', async () => {
    const { v, order } = harness();
    await v.check();
    expect(order[0]).toBe('listen:sidecar-ready');
    expect(order[1]).toBe('invoke:is_tts_server_verified');
  });

  it('becomes verified when the command returns true', async () => {
    const { v, client } = harness({ verifiedAnswer: true });
    expect(await v.check()).toBe(true);
    expect(client.setServerVerified).toHaveBeenLastCalledWith(true);
  });

  it('becomes verified on the sidecar-ready event and adopts its port', async () => {
    const { v, client, emit, invokeFn } = harness();
    await v.subscribe();
    emit('sidecar-ready', { port: 8767 });

    expect(await v.check()).toBe(true);
    expect(client.setPort).toHaveBeenCalledWith(8767);
    expect(client.setServerVerified).toHaveBeenLastCalledWith(true);
    expect(invokeFn).not.toHaveBeenCalled();
  });

  it('treats only a literal true as verified, and a failing command as not yet', async () => {
    expect(await harness({ verifiedAnswer: 'true' }).v.check()).toBe(false);
    expect(await harness({ verifiedAnswer: 1 }).v.check()).toBe(false);
    expect(await harness({ invokeError: true }).v.check()).toBe(false);
  });

  it('reset() withdraws verification until the next event or answer', async () => {
    const { v, client, emit } = harness();
    await v.subscribe();
    emit('sidecar-ready', { port: 8765 });
    expect(v.isVerified).toBe(true);

    v.reset();
    expect(v.isVerified).toBe(false);
    expect(client.setServerVerified).toHaveBeenLastCalledWith(false);
    expect(await v.check()).toBe(false);
  });

  it('dispose() stops listening', async () => {
    const { v, handlers } = harness();
    await v.subscribe();
    expect(handlers['sidecar-ready']).toHaveLength(1);
    v.dispose();
    expect(handlers['sidecar-ready']).toHaveLength(0);
  });
});
