export class OptimisticConflictError extends Error {
  public readonly code = "OPTIMISTIC_CONFLICT";

  public constructor(
    public readonly expectedVersion: number,
    public readonly actualVersion: number
  ) {
    super(`Expected version ${expectedVersion}, but current version is ${actualVersion}.`);
    this.name = "OptimisticConflictError";
  }
}

export class IdempotencyConflictError extends Error {
  public readonly code = "IDEMPOTENCY_CONFLICT";

  public constructor() {
    super("The idempotency key was already used with a different request.");
    this.name = "IdempotencyConflictError";
  }
}

