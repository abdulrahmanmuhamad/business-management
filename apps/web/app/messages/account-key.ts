'use client';
import { useCallback, useEffect, useState } from 'react';
import { loadDeviceKey, type DeviceKey } from '../../lib/message-keys';

/**
 * Whether this person can open private chats here. `setup`: they never made a key. `locked`: they have one, but not on
 * this phone (or they started again somewhere else, so the copy here is an old one).
 */
export type AccountKey = { readonly status: 'loading' | 'setup' | 'locked' } | { readonly status: 'ready'; readonly key: DeviceKey };
export function useAccountKey(userId: string | null, serverKeyId: string | null | undefined): { readonly account: AccountKey; readonly reload: () => void } {
  const [found, setFound] = useState<{ readonly mark: string; readonly key: DeviceKey | null } | null>(null), [turn, setTurn] = useState(0);
  const mark = `${userId ?? ''}|${serverKeyId ?? ''}|${turn}`;
  useEffect(() => {
    if (userId === null || serverKeyId === undefined || serverKeyId === null) return;
    let live = true;
    void loadDeviceKey(userId, serverKeyId).catch(() => null).then(key => { if (live) setFound({ mark, key }); });
    return () => { live = false; };
  }, [userId, serverKeyId, mark]);
  const reload = useCallback(() => setTurn(value => value + 1), []);
  let account: AccountKey = { status: 'loading' };
  if (userId !== null && serverKeyId !== undefined) {
    if (serverKeyId === null) account = { status: 'setup' };
    else if (found?.mark === mark) account = found.key !== null && found.key.keyId === serverKeyId ? { status: 'ready', key: found.key } : { status: 'locked' };
  }
  return { account, reload };
}
