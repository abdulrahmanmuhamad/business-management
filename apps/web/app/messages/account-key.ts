'use client';
import { useCallback, useEffect, useState } from 'react';
import { loadDeviceKey, loadDeviceKeys, type DeviceKey } from '../../lib/message-keys';

/**
 * Whether this person can open private chats here. `setup`: they never made a key. `locked`: they have one, but not on
 * this phone. `older`: this phone holds only an older key, because private chat was started again on another device: the
 * older messages can be read, nothing can be sent.
 */
export type AccountKey = { readonly status: 'loading' | 'setup' | 'locked' } | { readonly status: 'ready' | 'older'; readonly key: DeviceKey };
async function find(userId: string, serverKeyId: string): Promise<AccountKey> {
  const key = await loadDeviceKey(userId, serverKeyId);
  if (key !== null) return { status: 'ready', key };
  const older = [...(await loadDeviceKeys(userId)).keys()].at(-1), held = older === undefined ? null : await loadDeviceKey(userId, older);
  return held === null ? { status: 'locked' } : { status: 'older', key: held };
}
export function useAccountKey(userId: string | null, serverKeyId: string | null | undefined): { readonly account: AccountKey; readonly reload: () => void } {
  const [found, setFound] = useState<{ readonly mark: string; readonly account: AccountKey } | null>(null), [turn, setTurn] = useState(0);
  const mark = `${userId ?? ''}|${serverKeyId ?? ''}|${turn}`;
  useEffect(() => {
    if (userId === null || serverKeyId === undefined || serverKeyId === null) return;
    let live = true;
    void find(userId, serverKeyId).catch((): AccountKey => ({ status: 'locked' })).then(account => { if (live) setFound({ mark, account }); });
    return () => { live = false; };
  }, [userId, serverKeyId, mark]);
  const reload = useCallback(() => setTurn(value => value + 1), []);
  if (userId === null || serverKeyId === undefined) return { account: { status: 'loading' }, reload };
  if (serverKeyId === null) return { account: { status: 'setup' }, reload };
  return { account: found?.mark === mark ? found.account : { status: 'loading' }, reload };
}
