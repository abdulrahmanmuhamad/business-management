const DAY_MILLISECONDS = 86_400_000;
const MAX_PUBLISHED_ASSIGNMENTS = 1000;

export interface RecurringAssignmentIntent {
  readonly subjectMembershipId: string;
  readonly locationShiftTemplateId: string;
  readonly weekdays: readonly number[];
  readonly template: {
    readonly localStartTime: string;
    readonly localEndTime: string;
    readonly endDayOffset: 0 | 1;
  };
}

export interface ScheduleMaterializationInput {
  readonly fromDate: string;
  readonly throughDate: string;
  readonly timezone: string;
  readonly assignmentIntents: readonly RecurringAssignmentIntent[];
}

export interface MaterializedScheduleAssignment {
  readonly subjectMembershipId: string;
  readonly locationShiftTemplateId: string;
  readonly localDate: string;
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
  readonly overlapApproved: false;
}

export interface MaterializedOverrideInterval {
  readonly localStartAt: string;
  readonly localEndAt: string;
  readonly resolvedStartAt: string;
  readonly resolvedEndAt: string;
  readonly startUtcOffsetSeconds: number;
  readonly endUtcOffsetSeconds: number;
}

interface DateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

interface LocalDateTimeParts extends DateParts {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly millisecond: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (formatter !== undefined) return formatter;
  formatter = new Intl.DateTimeFormat("en-CA-u-ca-iso8601-nu-latn", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    hourCycle: "h23"
  });
  formatterCache.set(timezone, formatter);
  return formatter;
}

function integerPart(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  const value = parts.find((part) => part.type === type)?.value;
  if (value === undefined || !/^\d+$/u.test(value)) throw new TypeError("Timezone produced an invalid local date.");
  return Number(value);
}

function localParts(epochMilliseconds: number, timezone: string): LocalDateTimeParts {
  const parts = dateFormatter(timezone).formatToParts(new Date(epochMilliseconds));
  return {
    year: integerPart(parts, "year"),
    month: integerPart(parts, "month"),
    day: integerPart(parts, "day"),
    hour: integerPart(parts, "hour"),
    minute: integerPart(parts, "minute"),
    second: integerPart(parts, "second"),
    millisecond: integerPart(parts, "fractionalSecond")
  };
}

function utcMilliseconds(parts: LocalDateTimeParts): number {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond);
  return date.getTime();
}

function parseDate(value: string): DateParts & { readonly epochDay: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (match === null) throw new TypeError("Schedule date must use YYYY-MM-DD.");
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year < 1) throw new TypeError("Schedule date is outside the supported calendar.");
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new TypeError("Schedule date is invalid.");
  }
  return { year, month, day, epochDay: Math.trunc(date.getTime() / DAY_MILLISECONDS) };
}

function formatDate(epochDay: number): string {
  const date = new Date(epochDay * DAY_MILLISECONDS);
  const year = date.getUTCFullYear().toString().padStart(4, "0");
  const month = (date.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = date.getUTCDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isoWeekday(localDate: string): number {
  const date = parseDate(localDate);
  const weekday = new Date(date.epochDay * DAY_MILLISECONDS).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function parseLocalTime(value: string): Pick<LocalDateTimeParts, "hour" | "minute" | "second" | "millisecond"> {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,3}))?)?$/u.exec(value);
  if (match === null) throw new TypeError("Shift time is invalid.");
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
    second: Number(match[3] ?? "0"),
    millisecond: Number((match[4] ?? "").padEnd(3, "0"))
  };
}

function sameLocal(left: LocalDateTimeParts, right: LocalDateTimeParts): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day &&
    left.hour === right.hour && left.minute === right.minute && left.second === right.second &&
    left.millisecond === right.millisecond;
}

function resolveLocalDateTime(parts: LocalDateTimeParts, timezone: string): {
  readonly instantMilliseconds: number;
  readonly utcOffsetSeconds: number;
} {
  const requestedAsUtc = utcMilliseconds(parts);
  const offsets = new Set<number>();
  for (let hours = -48; hours <= 48; hours += 6) {
    const sample = requestedAsUtc + hours * 3_600_000;
    offsets.add((utcMilliseconds(localParts(sample, timezone)) - sample) / 1000);
  }
  const candidates = [...offsets].map((offset) => ({
    instantMilliseconds: requestedAsUtc - offset * 1000,
    utcOffsetSeconds: offset
  })).filter((candidate) => sameLocal(localParts(candidate.instantMilliseconds, timezone), parts));
  const unique = new Map(candidates.map((candidate) => [candidate.instantMilliseconds, candidate]));
  if (unique.size !== 1) {
    throw new TypeError(unique.size === 0
      ? "Shift local time does not exist in the selected timezone."
      : "Shift local time is ambiguous in the selected timezone.");
  }
  const candidate = unique.values().next().value as { instantMilliseconds: number; utcOffsetSeconds: number };
  if (!Number.isInteger(candidate.utcOffsetSeconds)) throw new TypeError("Timezone offset is not second-aligned.");
  return candidate;
}

function localDateTimeString(parts: LocalDateTimeParts): string {
  const base = `${parts.year.toString().padStart(4, "0")}-${parts.month.toString().padStart(2, "0")}-${parts.day.toString().padStart(2, "0")}T${parts.hour.toString().padStart(2, "0")}:${parts.minute.toString().padStart(2, "0")}:${parts.second.toString().padStart(2, "0")}`;
  return parts.millisecond === 0 ? base : `${base}.${parts.millisecond.toString().padStart(3, "0")}`;
}

function instantString(epochMilliseconds: number): string {
  return new Date(epochMilliseconds).toISOString().replace(/\.000Z$/u, "Z");
}

function partsFor(epochDay: number, time: string): LocalDateTimeParts {
  const date = parseDate(formatDate(epochDay));
  return { year: date.year, month: date.month, day: date.day, ...parseLocalTime(time) };
}

function occurrenceCount(fromEpochDay: number, throughEpochDay: number, weekday: number): number {
  const fromWeekday = isoWeekday(formatDate(fromEpochDay));
  const first = fromEpochDay + ((weekday - fromWeekday + 7) % 7);
  return first > throughEpochDay ? 0 : Math.floor((throughEpochDay - first) / 7) + 1;
}

export function materializeScheduleDraft(input: ScheduleMaterializationInput): readonly MaterializedScheduleAssignment[] {
  dateFormatter(input.timezone);
  const from = parseDate(input.fromDate), through = parseDate(input.throughDate);
  if (through.epochDay < from.epochDay) throw new TypeError("Schedule date range is reversed.");
  let total = 0;
  for (const intent of input.assignmentIntents) {
    if (intent.weekdays.length === 0 || new Set(intent.weekdays).size !== intent.weekdays.length ||
        intent.weekdays.some((weekday) => !Number.isInteger(weekday) || weekday < 1 || weekday > 7)) {
      throw new TypeError("Schedule weekdays must be unique ISO weekdays from 1 through 7.");
    }
    for (const weekday of intent.weekdays) total += occurrenceCount(from.epochDay, through.epochDay, weekday);
    if (total > MAX_PUBLISHED_ASSIGNMENTS) {
      throw new TypeError("Schedule materializes more than 1000 assignments.");
    }
  }
  const assignments: MaterializedScheduleAssignment[] = [];
  const fromWeekday = isoWeekday(input.fromDate);
  for (const intent of input.assignmentIntents) {
    for (const weekday of intent.weekdays) {
      const first = from.epochDay + ((weekday - fromWeekday + 7) % 7);
      for (let epochDay = first; epochDay <= through.epochDay; epochDay += 7) {
        const endEpochDay = epochDay + intent.template.endDayOffset;
        const startParts = partsFor(epochDay, intent.template.localStartTime);
        const endParts = partsFor(endEpochDay, intent.template.localEndTime);
        const start = resolveLocalDateTime(startParts, input.timezone);
        const end = resolveLocalDateTime(endParts, input.timezone);
        if (end.instantMilliseconds <= start.instantMilliseconds) {
          throw new TypeError("Shift end must resolve after shift start.");
        }
        assignments.push({
          subjectMembershipId: intent.subjectMembershipId,
          locationShiftTemplateId: intent.locationShiftTemplateId,
          localDate: formatDate(epochDay),
          localStartAt: localDateTimeString(startParts),
          localEndAt: localDateTimeString(endParts),
          resolvedStartAt: instantString(start.instantMilliseconds),
          resolvedEndAt: instantString(end.instantMilliseconds),
          startUtcOffsetSeconds: start.utcOffsetSeconds,
          endUtcOffsetSeconds: end.utcOffsetSeconds,
          overlapApproved: false
        });
      }
    }
  }
  return assignments.sort((left, right) =>
    left.localStartAt.localeCompare(right.localStartAt) ||
    left.subjectMembershipId.localeCompare(right.subjectMembershipId) ||
    left.locationShiftTemplateId.localeCompare(right.locationShiftTemplateId)
  );
}

function parseInstant(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    throw new TypeError("Schedule override instant must include an explicit UTC offset.");
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError("Schedule override instant is invalid.");
  return parsed;
}

export function materializeOverrideInterval(input: {
  readonly localDate: string;
  readonly timezone: string;
  readonly startsAt: string;
  readonly endsAt: string;
}): MaterializedOverrideInterval {
  const target = parseDate(input.localDate);
  const startMilliseconds = parseInstant(input.startsAt), endMilliseconds = parseInstant(input.endsAt);
  if (endMilliseconds <= startMilliseconds) throw new TypeError("Schedule override end must follow its start.");
  const start = localParts(startMilliseconds, input.timezone);
  const end = localParts(endMilliseconds, input.timezone);
  const startDate = parseDate(localDateTimeString(start).slice(0, 10));
  const endDate = parseDate(localDateTimeString(end).slice(0, 10));
  if (startDate.epochDay !== target.epochDay || endDate.epochDay < target.epochDay ||
      endDate.epochDay > target.epochDay + 1) {
    throw new TypeError("Schedule override must remain on its target local date or end the following day.");
  }
  const startOffset = (utcMilliseconds(start) - startMilliseconds) / 1000;
  const endOffset = (utcMilliseconds(end) - endMilliseconds) / 1000;
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) {
    throw new TypeError("Schedule override timezone offset is invalid.");
  }
  return {
    localStartAt: localDateTimeString(start),
    localEndAt: localDateTimeString(end),
    resolvedStartAt: instantString(startMilliseconds),
    resolvedEndAt: instantString(endMilliseconds),
    startUtcOffsetSeconds: startOffset,
    endUtcOffsetSeconds: endOffset
  };
}
