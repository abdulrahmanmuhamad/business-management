export function isSessionValidAt(expiresAt: Date, now: Date): boolean {
  return Number.isFinite(expiresAt.getTime()) && now.getTime() < expiresAt.getTime();
}
