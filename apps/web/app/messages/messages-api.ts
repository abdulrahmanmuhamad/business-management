'use client';
import { ApiRequestError, apiGet, attemptId } from '../module-client-utils';

/**
 * Requests of the Messages screens. Reads use the shared apiGet. Sends have their own small path: the shared one tells
 * every open view that business records changed, which a chat message is not. Nothing here is written to a log, an
 * address or an error text: a failure carries a status and a fixed code only.
 */
export const API = '/api/v1/messages';
export { ApiRequestError, apiGet };

export async function send<T>(path: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body?: unknown, key: string = attemptId()): Promise<T> {
  return await request<T>(path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }), 'idempotency-key': key },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
export async function sendPhoto(target: { readonly location: string } | { readonly chat: string }, id: string, type: string, bytes: Blob): Promise<void> {
  await request(`${API}/photos?${new URLSearchParams({ ...target }).toString()}`, { method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-photo-id': id, 'x-photo-type': type, 'idempotency-key': id }, body: bytes });
}
export async function photoBytes(id: string): Promise<Uint8Array> {
  const response = await fetch(`${API}/photos/${id}`, { cache: 'no-store', headers: { 'x-bm-request-id': attemptId() } });
  if (!response.ok) throw new ApiRequestError('The photo could not be loaded.', response.status);
  return new Uint8Array(await response.arrayBuffer());
}

async function request<T>(path: string, init: RequestInit & { headers: Record<string, string> }): Promise<T> {
  let response: Response;
  try { response = await fetch(path, { ...init, headers: { ...init.headers, 'x-bm-request-id': attemptId() } }); }
  catch { throw new ApiRequestError('No connection.', 0); }
  const payload = await response.json().catch(() => ({})) as { code?: unknown; message?: unknown };
  if (response.status === 401) window.dispatchEvent(new Event('bm:signed-out'));
  if (!response.ok) throw new ApiRequestError(typeof payload.message === 'string' ? payload.message : 'Not done.', response.status,
    { code: typeof payload.code === 'string' ? payload.code : undefined, method: init.method });
  return payload as T;
}

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;
export const isStatus = (error: unknown, ...statuses: readonly number[]) => statuses.includes(statusOf(error) as number);
/** Nobody can tell whether the server got it: no answer, or the server failed. */
export const uncertain = (error: unknown) => { const status = statusOf(error); return typeof status === 'number' && (status === 0 || status >= 500); };
export function sendProblem(error: unknown): string {
  if (error instanceof ApiRequestError && ['BUSY', 'OWN_KEY_CHANGED', 'ID_USED', 'CANNOT_SEND'].includes(error.code ?? '')) return `Not sent. ${error.message}`;
  if (uncertain(error)) return "Not sent yet. Check your connection, then press Try again. It won't be sent twice.";
  if (isStatus(error, 401)) return 'You were signed out. Sign in again, then send it.';
  if (isStatus(error, 403, 404)) return "Not sent. You can't write here any more.";
  if (isStatus(error, 429)) return `Not sent. ${(error as Error).message}`;
  if (isStatus(error, 413)) return 'Not sent. This photo is too large. Try another one.';
  if (error instanceof ApiRequestError) return `Not sent. ${error.message}`;
  return error instanceof PlainProblem ? error.message : 'Not sent. Try again.';
}
export function readProblem(error: unknown): string {
  if (isStatus(error, 403, 404)) return 'This is not available to you, or it is gone.';
  if (isStatus(error, 429)) return 'Too many requests at once. Wait a moment, then try again.';
  return 'This could not be loaded. Check your connection, then try again.';
}
/** A problem already written for the person. */
export class PlainProblem extends Error { constructor(message: string) { super(message); this.name = 'PlainProblem'; } }
