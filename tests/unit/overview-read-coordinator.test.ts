import { afterEach, describe, expect, it, vi } from 'vitest';
import { OverviewReadCoordinator, OverviewRateLimitError, retryAfterTime, readOverviewPeriods, type OverviewBudgetStorage } from '../../apps/web/app/overview-read-coordinator';

function storage(): OverviewBudgetStorage {
  const data = new Map<string, string>(); return { getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('starts the next period when a slot finishes while a different location remains held, with at most three reads and stable result order', async () => {
  const ids = ['A','B','C','D','E'], pending = new Map<string,(value:string)=>void>(), started: string[] = [];
  let active = 0, maximum = 0;
  const result = readOverviewPeriods(ids, id => { started.push(id); active++; maximum = Math.max(maximum,active); return new Promise<string>(resolve => pending.set(id,value => { active--; resolve(value); })); }, () => true, () => {});
  expect(started).toEqual(['A','B','C']);
  pending.get('B')?.('B'); await Promise.resolve();
  expect(started).toEqual(['A','B','C','D']);
  pending.get('C')?.('C'); await Promise.resolve();
  expect(started).toEqual(['A','B','C','D','E']);
  pending.get('E')?.('E'); pending.get('D')?.('D'); pending.get('A')?.('A');
  expect(await result).toEqual(ids); expect(maximum).toBe(3); expect(active).toBe(0);
});

it('does not schedule queued periods after a failure or publish stale context results', async () => {
  const failed = new Error('authorization revoked'), started: string[] = [];
  await expect(readOverviewPeriods(['A','B','C','D'], async id => { started.push(id); if(id==='A')throw failed; return id; }, () => true, () => {})).rejects.toBe(failed);
  expect(started).toEqual(['A','B','C']);
  let current = true;
  const progress = vi.fn(), staleStarted: string[] = [];
  const stale = await readOverviewPeriods(['A','B','C','D'], async id => { staleStarted.push(id); current=false; return id; }, () => current, progress);
  expect(stale).toBeUndefined(); expect(staleStarted).toEqual(['A']); expect(progress).not.toHaveBeenCalled();
});

describe('FE04-QA-02 overview request coordination', () => {
  it('retains consumed capacity across coordinator/document recreation without retaining payloads', async () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000); const data = storage(), first = new OverviewReadCoordinator('actor-tenant-session-A', data), signal = new AbortController().signal;
    for (let index = 0; index < 30; index++) await first.acquire('A', signal, () => {});
    const next = new OverviewReadCoordinator('actor-tenant-session-A', data), wait = vi.fn(); let done = false;
    const pending = next.acquire('A', signal, wait).then(() => { done = true; }); await Promise.resolve(); expect(wait).toHaveBeenCalledOnce(); expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(59_999); expect(done).toBe(false); await vi.advanceTimersByTimeAsync(1); await pending; expect(done).toBe(true);
    expect(data.getItem('bm.overview.read-window:actor-tenant-session-A:A')).not.toContain('business_date');
  });
  it('isolates actor/tenant/session scope and exact locations; cancelled waits reserve no additional read', async () => {
    vi.useFakeTimers(); vi.setSystemTime(200_000); const data = storage(), first = new OverviewReadCoordinator('scope-A', data), controller = new AbortController();
    for (let index = 0; index < 30; index++) await first.acquire('A', controller.signal, () => {});
    const pending = first.acquire('A', controller.signal, () => {}); const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' }); controller.abort(); await rejected;
    const signal = new AbortController().signal;
    expect((await first.acquire('B', signal, () => {})).first).toBe(true); expect((await new OverviewReadCoordinator('scope-B', data).acquire('A', signal, () => {})).first).toBe(true);
    expect(JSON.parse(data.getItem('bm.overview.read-window:scope-A:A') ?? '{}').count).toBe(30); expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps document coordination when browser storage is blocked', async () => {
    const blocked: OverviewBudgetStorage = { getItem: () => { throw Error('blocked'); }, setItem: () => { throw Error('blocked'); } };
    const first = new OverviewReadCoordinator('blocked-storage', blocked), signal = new AbortController().signal;
    expect((await first.acquire('A', signal, () => {})).first).toBe(true);
    expect((await new OverviewReadCoordinator('blocked-storage', blocked).acquire('A', signal, () => {})).first).toBe(false);
  });
  it('coordinates concurrent reservations and does not fetch while capacity is exhausted', async () => {
    vi.useFakeTimers(); vi.setSystemTime(300_000); const data = storage(), first = new OverviewReadCoordinator('concurrent', data), second = new OverviewReadCoordinator('concurrent', data), signal = new AbortController().signal;
    for (let index = 0; index < 29; index++) await first.acquire('A', signal, () => {});
    const controller = new AbortController(), request = vi.fn(); vi.stubGlobal('fetch', request);
    const final = first.acquire('A', signal, () => {}); const queued = second.dashboard('A', '2026-10-01', controller.signal, () => {}); const cancelled = expect(queued).rejects.toMatchObject({ name: 'AbortError' }); await final; expect(request).not.toHaveBeenCalled(); controller.abort(); await cancelled;
  });
  it('reports headerless429 without retrying or inventing a retry time', async () => {
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'RATE_LIMITED' }), { status: 429 })); vi.stubGlobal('fetch', request);
    await expect(new OverviewReadCoordinator('headerless', storage()).dashboard('A', '2026-10-01', new AbortController().signal, () => {})).rejects.toEqual(new OverviewRateLimitError(null)); expect(request).toHaveBeenCalledOnce();
  });
  it('does not overrun a server window when manual headerless429 recovery starts just before the old client deadline', async () => {
    vi.useFakeTimers(); vi.setSystemTime(100_000);
    const counts = new Map<number, number>([[1, 30]]), statuses: number[] = [];
    const request = vi.fn().mockImplementation(async () => {
      const window = Math.floor(Date.now() / 60_000), count = counts.get(window) ?? 0;
      const status = count >= 30 ? 429 : 200; statuses.push(status);
      if (status === 200) counts.set(window, count + 1);
      return new Response('{}', { status });
    });
    vi.stubGlobal('fetch', request);
    const coordinator = new OverviewReadCoordinator('manual-boundary', storage()), signal = new AbortController().signal;
    for (let index = 0; index < 2; index++) await expect(coordinator.dashboard('A', '2026-10-01', signal, () => {})).rejects.toEqual(new OverviewRateLimitError(null));
    vi.setSystemTime(159_999);
    const errors: unknown[] = []; let complete = false;
    const recovery = (async () => { for (let day = 1; day <= 31; day++) await coordinator.dashboard('A', `2026-10-${String(day).padStart(2, '0')}`, signal, () => {}); complete = true; })().catch(error => { errors.push(error); });
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toEqual([]); expect(complete).toBe(false);
    expect(statuses.filter(status => status === 429)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000); await recovery;
    expect(errors).toEqual([]); expect(complete).toBe(true);
    expect(statuses.filter(status => status === 200)).toHaveLength(31);
  });
  it('honors supported Retry-After seconds/date metadata without automatically retrying', async () => {
    vi.useFakeTimers(); vi.setSystemTime(400_000); const request = vi.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '2' } })); vi.stubGlobal('fetch', request);
    const data = storage(), coordinator = new OverviewReadCoordinator('header', data), signal = new AbortController().signal;
    await expect(coordinator.dashboard('A', '2026-10-01', signal, () => {})).rejects.toMatchObject({ retryAt: 402_000 });
    await vi.advanceTimersByTimeAsync(2_000); expect(request).toHaveBeenCalledOnce(); expect(retryAfterTime('Thu, 01 Jan 1970 00:08:20 GMT', 400_000)).toBe(500_000);
    expect(retryAfterTime(null, 0)).toBeNull(); expect(retryAfterTime('invalid', 0)).toBeNull(); expect(retryAfterTime('-1', 0)).toBeNull();
  });
});
