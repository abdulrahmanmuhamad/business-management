export const dailyModules = ["cash", "pos", "fuel", "ebt", "lottery", "pnc"] as const;
export type DailyModule = typeof dailyModules[number];
export function dailyDate(value: unknown, fallback: string): string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value ? value : fallback;
}
export function dailyModule(value: unknown): DailyModule {
  return dailyModules.includes(value as DailyModule) ? value as DailyModule : "cash";
}
