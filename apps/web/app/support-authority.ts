// A lease belongs to one rendered support context, never to a global session.
export class SupportAuthority {
  private lost = false;
  private readonly controller = new AbortController();
  private readonly started = performance.now();
  readonly signal = this.controller.signal;
  readonly uncertainCommands = new Map<string, string>();
  private readonly projections = new Set<string>();
  private readonly parentAbort = () => this.dispose();
  constructor(readonly expiresAt: string, readonly evaluatedAt: string, private readonly onLoss: () => void, private readonly parent?: SupportAuthority) {
    parent?.signal.addEventListener('abort', this.parentAbort, { once: true });
  }
  remaining(): number {
    // Server time bounds a slow browser clock; monotonic time bounds clock rollback.
    return Date.parse(this.expiresAt) - Math.max(Date.now(), Date.parse(this.evaluatedAt) + performance.now() - this.started);
  }
  active(): boolean {
    if (this.remaining() <= 0) this.invalidate();
    return !this.lost && (this.parent?.active() ?? true);
  }
  assertActive(): void {
    if (!this.active()) throw new DOMException('Support context is no longer active.', 'AbortError');
  }
  invalidate(): void {
    if (this.lost) return;
    this.lost = true;
    this.uncertainCommands.clear();
    this.projections.clear();
    this.controller.abort();
    this.onLoss();
  }
  dispose(): void {
    this.lost = true;
    this.uncertainCommands.clear();
    this.projections.clear();
    this.controller.abort();
    this.parent?.signal.removeEventListener('abort', this.parentAbort);
  }
  response(path: string, status: number): void {
    this.assertActive();
    // A valid About-only grant may never have Operations/dashboard authority.
    // Only loss of a previously authorized core projection closes that view;
    // session denial closes it even before the first successful projection.
    const endpoint = path.split('?')[0] ?? path;
    const core = /\/locations\/[^/]+\/(settings|dashboard)$|\/dashboards\//u.test(endpoint);
    if (status === 401 || ([403, 404].includes(status) && core && this.projections.has(endpoint))) this.invalidate();
    if (status >= 200 && status < 300 && core) this.projections.add(endpoint);
    this.assertActive();
  }
}
