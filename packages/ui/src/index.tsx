export interface HealthBadgeProps {
  readonly label: string;
  readonly ready: boolean;
}

export function HealthBadge({ label, ready }: HealthBadgeProps) {
  return (
    <span aria-label={`${label}: ${ready ? "ready" : "unavailable"}`}>
      {label}: {ready ? "ready" : "unavailable"}
    </span>
  );
}

