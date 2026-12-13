import { describe, expect, it } from "vitest";
import { readNaxmlJournal } from "@bm/integrations";

// Owner, 13 Dec 2026: the fuel table is filled at the register's day close when it reports one. The names below are
// synthetic; real Passport / Verifone files still need to be checked at a station before relying on the exact names.
const journal = (event: string) => `<NAXML-POSJournal><JournalReport><JournalHeader><BeginDate>2026-12-12</BeginDate></JournalHeader>${event}</JournalReport></NAXML-POSJournal>`;
const at = `<EventSequenceID>77</EventSequenceID><RegisterID>1</RegisterID><EventEndDate>2026-12-12</EventEndDate><EventEndTime>23:58:10</EventEndTime>`;

describe("register day close", () => {
  it.each([
    ["StoreCloseEvent", `<StoreCloseEvent>${at}</StoreCloseEvent>`],
    ["PeriodCloseEvent", `<PeriodCloseEvent>${at}</PeriodCloseEvent>`],
    ["EndOfDayEvent", `<EndOfDayEvent>${at}</EndOfDayEvent>`],
    ["an event with a DayClose child", `<OtherEvent>${at}<DayClose/></OtherEvent>`]
  ])("reads %s as the day close", (_name, event) => {
    const read = readNaxmlJournal(journal(event), "close.xml");
    expect(read.problem).toBeNull();
    expect(read.transactions).toHaveLength(1);
    expect(read.transactions[0]).toMatchObject({ kind: "day_close" });
    expect(read.transactions[0]?.occurred_local).toMatch(/^2026-12-12T23:58/u);
  });

  it("does not mistake other events for a day close", () => {
    const read = readNaxmlJournal(journal(`<CashierCloseEvent>${at}</CashierCloseEvent><ShiftEndEvent>${at}</ShiftEndEvent>`), "other.xml");
    expect(read.transactions.map((t) => t.kind)).toEqual(["other", "other"]);
  });
});
