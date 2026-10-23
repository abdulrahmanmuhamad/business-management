import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupportAuthority } from '../../apps/web/app/support-authority';
import { apiGet, apiSend } from '../../apps/web/app/module-client-utils';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const time = Date.parse('2026-10-22T12:00:00Z');
function lease(offset = 1000) {
  return new SupportAuthority(new Date(time + offset).toISOString(), new Date(time).toISOString(), vi.fn());
}
describe('BM-025B R1 support lease', () => {
  it('rejects already expired data and uses server time for a slow browser clock', () => {
    vi.useFakeTimers(); vi.setSystemTime(time - 60_000);
    expect(lease(-1).active()).toBe(false);
    expect(lease().remaining()).toBeLessThanOrEqual(1000);
  });
  it('latches expiry, aborts requests and clears only its own uncertain commands', () => {
    vi.useFakeTimers(); vi.setSystemTime(time);
    const old = lease(), unrelated = lease(); old.uncertainCommands.set('draft', 'key');
    vi.setSystemTime(time + 1001); expect(old.active()).toBe(false);
    vi.setSystemTime(time); expect(old.active()).toBe(false);
    expect(old.signal.aborted).toBe(true); expect(old.uncertainCommands.size).toBe(0);
    expect(unrelated.active()).toBe(true); expect(lease().active()).toBe(true);
  });
  it('distinguishes transport/503 and optional-field denial from applicable authority loss', () => {
    vi.useFakeTimers(); vi.setSystemTime(time);
    const valid = lease(); valid.response('/api/v1/locations/a/settings', 503);
    valid.response('/api/v1/locations/a/ebt/settings', 403); expect(valid.active()).toBe(true);
    valid.response('/api/v1/locations/a/dashboard', 403); expect(valid.active()).toBe(true);
    valid.response('/api/v1/locations/a/settings', 200);
    expect(() => valid.response('/api/v1/locations/a/settings', 403)).toThrow();
    expect(valid.active()).toBe(false);
    expect(() => lease().response('/api/v1/evidence/a', 401)).toThrow();
  });
  it('invalidates a replaced view without revoking the parent or another view', () => {
    vi.useFakeTimers(); vi.setSystemTime(time);
    const parent = lease(), old = new SupportAuthority(parent.expiresAt, parent.evaluatedAt, vi.fn(), parent);
    old.dispose(); expect(old.active()).toBe(false); expect(parent.active()).toBe(true);
    expect(() => old.response('/api/v1/locations/old/settings', 401)).toThrow();
    expect(parent.active()).toBe(true);
    const current = new SupportAuthority(parent.expiresAt, parent.evaluatedAt, vi.fn(), parent);
    parent.invalidate(); expect(current.signal.aborted).toBe(true); expect(current.active()).toBe(false);
  });
  it.each(['network', '503'])('retains valid authority after %s and accepts an explicit successful retry', async failure => {
    vi.useFakeTimers(); vi.setSystemTime(time);
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    if (failure === 'network') fetch.mockRejectedValueOnce(new TypeError('Network unavailable'));
    else fetch.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ name: 'current' }), { status: 200 }));
    const authority = lease();
    await expect(apiGet('/api/v1/locations/a/settings', authority)).rejects.toThrow();
    expect(authority.active()).toBe(true);
    await expect(apiGet('/api/v1/locations/a/settings', authority)).resolves.toEqual({ name: 'current' });
  });
  it.each(['read', 'save'])('ignores a delayed successful %s after expiry even if transport ignores abort', async kind => {
    vi.useFakeTimers(); vi.setSystemTime(time);
    let release!: (value: Response) => void;
    const response = new Promise<Response>(resolve => { release = resolve; });
    let sent!: () => void;
    const sending = new Promise<void>(resolve => { sent = resolve; });
    const fetch = vi.fn(() => { sent(); return response; }); vi.stubGlobal('fetch', fetch);
    const authority = lease();
    const result = (kind === 'read' ? apiGet('/api/v1/locations/a/settings', authority) : apiSend('/api/v1/locations/a/settings', 'PATCH', {}, 'key', authority)).catch(error => error);
    await sending; expect(fetch).toHaveBeenCalledOnce();
    vi.setSystemTime(time + 1001); authority.active();
    release(new Response(JSON.stringify({ name: 'obsolete' }), { status: 200 }));
    expect(await result).toMatchObject({ name: 'AbortError' });
  });
});
