"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { KeptNotice, useKeptForm } from "../form-session";
import { apiSend, intentFor, idempotencyKey } from "../module-client-utils";
import { errorText, longDate, lotMoney, parseMoney, type LotteryData, type LotteryRow } from "./lottery-days";

/**
 * The scratch-off table (owner, 15 Nov 2026). The opening is the last closing; each day the closing is typed and sold
 * and the total work themselves out. A pack that sells out, is replaced, or whose cell is removed shows as a second,
 * tinted row that day; both count toward the day.
 */
type Mode = "sold_out" | "replaced" | "remove" | "add" | "fix";
const reasonText = { sold_out: "Sold out", replaced: "Replaced", removed: "Cell removed" } as const;
const wholeNumber = (text: string) => /^\d{1,4}$/u.test(text.trim()) ? Number(text.trim()) : undefined;

export function LotteryScratch({ root, data, onSaved }: { readonly root: string; readonly data: LotteryData; readonly onSaved: () => Promise<void> }) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [dialog, setDialog] = useState<{ mode: Mode; row: LotteryRow | null } | null>(null);
  // FX-06: typed closings are kept per location and day in this app session until Save confirms them (they are not saved
  // as typed); the leave guard asks first.
  const closingsForm = useRef<HTMLFormElement>(null);
  const closingsKept = useKeptForm(closingsForm, { kind: "lottery.closings", path: root, date: data.business_date, label: "Scratch-off closings" });
  const rows = data.table;
  const active = rows.filter((row) => row.end_reason === null);
  const valueOf = (row: LotteryRow) => drafts[row.pack_id] ?? (row.closing === null ? "" : String(row.closing));
  const preview = (row: LotteryRow) => {
    const typed = drafts[row.pack_id] === undefined ? row.closing : wholeNumber(drafts[row.pack_id] ?? "") ?? null;
    if (typed === null) return { sold: null, total: null };
    const sold = row.direction === "down" ? row.opening - typed : typed - row.opening;
    return { sold, total: sold * row.ticket_cents };
  };
  const totals = rows.reduce((sum, row) => { const p = preview(row); return { cents: sum.cents + Math.max(0, p.total ?? 0), sold: sum.sold + Math.max(0, p.sold ?? 0),
    missing: sum.missing + (p.sold === null ? 1 : 0) }; }, { cents: 0, sold: 0, missing: 0 });
  const changed = Object.entries(drafts).filter(([id, text]) => { const row = rows.find((item) => item.pack_id === id); return row !== undefined && text.trim() !== "" && wholeNumber(text) !== row.closing; });

  async function save() {
    const items = changed.map(([id, text]) => ({ pack_id: id, closing: wholeNumber(text) }));
    if (items.some((item) => item.closing === undefined)) { setMessage({ ok: false, text: "Closing numbers are whole numbers, like 30." }); return; }
    const wrong = items.find((item) => { const row = rows.find((x) => x.pack_id === item.pack_id) as LotteryRow; const p = preview(row); return (p.sold ?? 0) < 0; });
    if (wrong) { const row = rows.find((x) => x.pack_id === wrong.pack_id) as LotteryRow;
      setMessage({ ok: false, text: `Cell ${row.cell_number}: ${wrong.closing} does not fit. This pack counts ${row.direction}${row.direction === "down" ? " (the closing can't be higher than the opening)" : " (the closing can't be lower than the opening)"}.` }); return; }
    setBusy(true); setMessage(null); closingsKept.session.markSubmitted();
    try { await apiSend(`${root}/closings`, "POST", { business_date: data.business_date, items }, idempotencyKey("lottery-closings"), undefined, undefined, intentFor("lottery.day", root));
      closingsKept.saved(); setDrafts({}); setMessage({ ok: true, text: "Closings saved." }); await onSaved(); }
    catch (error) { setMessage({ ok: false, text: errorText(error) }); } finally { setBusy(false); }
  }

  return <div className="module-stack lottery-scratch">
    <div className="lottery-scratch__stats">
      <div><span>Cells</span><strong>{data.cells}</strong></div>
      <div><span>Closings left</span><strong className={totals.missing > 0 ? "lottery-os--short" : undefined}>{totals.missing}</strong></div>
      <div><span>Tickets sold</span><strong>{totals.sold}</strong></div>
    </div>
    <section className="module-card lottery-scratch__card" aria-label={`Scratch-off table, ${longDate(data.business_date)}`}>
      <div className="section-heading-row"><h2>Scratch-off · {longDate(data.business_date)}</h2>
        {data.can_write && <div className="lottery-scratch__actions">
          {active.length > 0 && <button type="button" className="module-button module-button--secondary" onClick={() => setDialog({ mode: "replaced", row: null })}>Replace a pack</button>}
          <button type="button" className="module-button module-button--secondary" onClick={() => setDialog({ mode: "add", row: null })}>Add a cell</button>
          {active.length > 0 && <button type="button" className="module-button module-button--secondary" onClick={() => setDialog({ mode: "remove", row: null })}>Remove a cell</button>}
        </div>}</div>
      {rows.length === 0 ? <p className="field-note">No cells yet. {data.can_write ? "Press Add a cell for each slot in the ticket case: its ticket value and the number on the first ticket." : ""}</p>
        : <form ref={closingsForm} aria-label="Closings" onSubmit={(event) => { event.preventDefault(); if (changed.length > 0) void save(); }}>
          <KeptNotice session={closingsKept.session} onDiscard={() => { setDrafts({}); setMessage(null); }} />
          <div className="lottery-scratch__scroll"><table className="lottery-table">
          <thead><tr><th scope="col">Cell</th><th scope="col">Game</th><th scope="col">Value</th><th scope="col">Open</th><th scope="col">Close</th><th scope="col">Sold</th><th scope="col">Total</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
          <tbody>{rows.map((row) => {
            const p = preview(row), editable = row.can_close && data.can_write, typed = valueOf(row);
            const rowClass = row.end_reason !== null ? "lottery-table__row--ended" : row.started_today ? "lottery-table__row--new" : "";
            return <tr key={row.pack_id} className={rowClass}>
              <th scope="row">{row.started_today && row.end_reason === null && rows.some((other) => other.cell_id === row.cell_id && other.end_reason !== null) ? <span className="lottery-table__new">New</span> : row.cell_number}</th>
              <td><span className="lottery-table__game">{row.game_name}</span>{row.book_number && <small> · {row.book_number}</small>}
                {row.end_reason !== null && <small className="lottery-table__flag">{reasonText[row.end_reason]}{row.end_reason !== "sold_out" ? ` at ${row.closing}` : ""}</small>}
                {row.started_today && row.end_reason === null && <small className="lottery-table__flag lottery-table__flag--new">New today</small>}</td>
              <td>{lotMoney(row.ticket_cents)}</td>
              <td>{row.opening}{row.direction === "up" && <span title="This pack counts up" aria-label="counts up"> ↑</span>}</td>
              <td>{editable && row.end_reason === null
                ? <input className={`lottery-table__close${typed === "" ? " lottery-table__close--blank" : ""}`} aria-label={`Cell ${row.cell_number} closing`} name={`close_${row.pack_id}`} inputMode="numeric"
                    autoComplete="off" placeholder={String(row.opening)} value={typed} onChange={(event) => setDrafts((current) => ({ ...current, [row.pack_id]: event.target.value }))} />
                : row.closing ?? <span className="lottery-os--short">Missing</span>}</td>
              <td className={p.sold !== null && p.sold < 0 ? "lottery-os--short" : undefined}>{p.sold ?? "—"}</td>
              <td><strong>{p.total === null ? "—" : lotMoney(p.total)}</strong></td>
              <td>{row.end_reason === null && (data.can_write || data.manage) && <button type="button" className="module-button module-button--secondary lottery-table__pack"
                aria-label={`Cell ${row.cell_number} pack options`} onClick={() => setDialog({ mode: data.can_write ? "sold_out" : "fix", row })}>Pack…</button>}</td>
            </tr>;
          })}</tbody>
        </table></div></form>}
      <p className="field-note">Opening = the last closing, filled in for you. Type today&apos;s closing; sold and total work themselves out. Blank closings are marked. ↑ = the pack counts up.</p>
    </section>
    <div className="lottery-scratch__total" aria-live="polite">
      <div><span>Scratch-off sold</span><strong>{lotMoney(totals.cents)}</strong></div>
      {data.can_write && rows.length > 0 && <button type="button" className="module-button" disabled={busy || changed.length === 0} onClick={() => void save()}>
        {changed.length === 0 ? "Closings saved" : `Save ${changed.length} closing${changed.length === 1 ? "" : "s"}`}</button>}
      <small>This total is the scratch-off Actual on Day totals.</small>
    </div>
    {message && <p className={`module-message module-message--${message.ok ? "success" : "error"}`} role={message.ok ? "status" : "alert"}>{message.text}</p>}
    {dialog !== null && <PackDialog root={root} data={data} start={dialog} onClose={() => setDialog(null)}
      onSaved={async (text) => { setDialog(null); setMessage({ ok: true, text }); await onSaved(); }} />}
  </div>;
}

function PackDialog({ root, data, start, onClose, onSaved }: {
  readonly root: string; readonly data: LotteryData; readonly start: { mode: Mode; row: LotteryRow | null };
  readonly onClose: () => void; readonly onSaved: (text: string) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  // FX-06: Close and Escape keep the typing (opening the same pack action again brings it back); Cancel discards it.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "lottery.pack", path: root, date: data.business_date, record: `${start.mode}-${start.row?.pack_id ?? "new"}`, label: "Lottery pack change" });
  const active = data.table.filter((row) => row.end_reason === null);
  const [mode, setMode] = useState<Mode>(start.mode);
  const [cellId, setCellId] = useState(start.row?.cell_id ?? active[0]?.cell_id ?? "");
  const row = active.find((item) => item.cell_id === cellId) ?? null;
  const nextNumber = Math.max(0, ...data.table.map((item) => item.cell_number)) + 1;
  const [form, setForm] = useState({ cell: String(nextNumber), last: start.mode === "sold_out" ? "0" : "", game: mode === "fix" ? row?.game_name ?? "" : "",
    book: mode === "fix" ? row?.book_number ?? "" : "", value: mode === "fix" && row ? (row.ticket_cents / 100).toFixed(2) : "",
    opening: mode === "fix" && row ? String(row.opening) : "", direction: (mode === "fix" ? row?.direction : "down") ?? "down", closing: "", reason: "" });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const set = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }));
  function pick(next: Mode) {
    setMode(next); setMessage(null);
    if (next === "fix" && row) setForm((current) => ({ ...current, game: row.game_name, book: row.book_number, value: (row.ticket_cents / 100).toFixed(2), opening: String(row.opening), direction: row.direction }));
    if (next === "sold_out") setForm((current) => ({ ...current, last: row?.direction === "down" ? "0" : current.last }));
  }
  const last = wholeNumber(form.last);
  const soldBefore = row === null || last === undefined ? null : row.direction === "down" ? row.opening - last : last - row.opening;
  const needsNewPack = mode === "sold_out" || mode === "replaced" || mode === "add";
  const title = { sold_out: "Pack sold out: new pack", replaced: "Replace a pack", remove: "Remove a cell", add: "Add a cell", fix: "Fix pack details" }[mode];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setMessage(null);
    const value = parseMoney(form.value), opening = wholeNumber(form.opening), closing = form.closing.trim() === "" ? null : wholeNumber(form.closing);
    if ((mode === "sold_out" || mode === "replaced" || mode === "remove" || mode === "fix") && row === null) { setMessage("Choose the cell."); return; }
    if ((mode === "sold_out" || mode === "replaced" || mode === "remove") && (last === undefined || soldBefore === null || soldBefore < 0)) {
      setMessage(`Type the number now in the pack. It counts ${row?.direction ?? "down"} from ${row?.opening ?? ""}.`); return; }
    if ((needsNewPack || mode === "fix") && (form.game.trim() === "" || value === undefined || value === null || value < 1 || opening === undefined || closing === undefined)) {
      setMessage("Enter the game name, the ticket value (like 5.00) and the opening number."); return; }
    if (mode === "add" && wholeNumber(form.cell) === undefined) { setMessage("Enter the cell number."); return; }
    if (mode === "fix" && form.reason.trim() === "") { setMessage("Say why the pack is fixed."); return; }
    const pack = { game_name: form.game.trim(), book_number: form.book.trim(), ticket_cents: value as number, opening: opening as number, direction: form.direction, closing };
    setBusy(true);
    try {
      if (mode === "sold_out" || mode === "replaced") {
        await apiSend(`${root}/packs`, "POST", { business_date: data.business_date, cell_id: row?.cell_id, expected_pack_id: row?.pack_id, last_number: last, reason: mode, ...pack }, idempotencyKey("lottery-pack"), undefined, undefined, intentFor("lottery.day", root));
        kept.saved();
        await onSaved(mode === "sold_out" ? `New pack in cell ${row?.cell_number}. Both packs count toward today.` : `Pack replaced in cell ${row?.cell_number}.`);
      } else if (mode === "add") {
        await apiSend(`${root}/cells`, "POST", { business_date: data.business_date, cell_number: wholeNumber(form.cell), ...pack }, idempotencyKey("lottery-cell"), undefined, undefined, intentFor("lottery.day", root));
        kept.saved();
        await onSaved(`Cell ${wholeNumber(form.cell)} added.`);
      } else if (mode === "remove") {
        await apiSend(`${root}/cells/${row?.cell_id}`, "DELETE", { business_date: data.business_date, expected_pack_id: row?.pack_id, last_number: last }, idempotencyKey("lottery-cell-remove"), undefined, undefined, intentFor("lottery.day", root));
        kept.saved();
        await onSaved(`Cell ${row?.cell_number} removed from ${longDate(data.business_date)} on.`);
      } else {
        await apiSend(`${root}/packs/${row?.pack_id}`, "PATCH", { expected_version: row?.pack_version, game_name: pack.game_name, book_number: pack.book_number,
          ticket_cents: pack.ticket_cents, opening: pack.opening, direction: pack.direction, reason: form.reason.trim() }, idempotencyKey("lottery-pack-fix"), undefined, undefined, intentFor("lottery.day", root));
        kept.saved();
        await onSaved(`Cell ${row?.cell_number} pack fixed.`);
      }
    } catch (error) { setMessage(errorText(error)); } finally { setBusy(false); }
  }
  const modes: Mode[] = start.row !== null ? [...(data.can_write ? ["sold_out", "replaced", "remove"] as Mode[] : []), ...(data.manage ? ["fix"] as Mode[] : [])] : [];
  return <dialog ref={ref} className="fuel-ledger__dialog lottery-dialog" aria-labelledby="lottery-dialog-h" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id="lottery-dialog-h">{title}</h2><p className="field-note">{longDate(data.business_date)}</p></div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    <form ref={formRef} className="module-stack" onSubmit={(event) => void submit(event)}>
      <KeptNotice session={kept.session} />
      <input type="text" name="mode" hidden value={mode} onChange={(event) => pick(event.target.value as Mode)} />
      {modes.length > 1 && <div className="lottery__tabs lottery-dialog__modes" role="group" aria-label="What happened">{modes.map((item) =>
        <button key={item} type="button" className="lottery__tab" aria-pressed={mode === item} onClick={() => pick(item)}>{{ sold_out: "Sold out", replaced: "Replace", remove: "Remove cell", add: "Add", fix: "Fix details" }[item]}</button>)}</div>}
      {mode !== "add" && start.row === null && <label className="form-field"><span>Cell</span>
        <select name="cell" value={cellId} onChange={(event) => setCellId(event.target.value)}>{active.map((item) =>
          <option key={item.cell_id} value={item.cell_id}>Cell {item.cell_number} · {item.game_name} · {lotMoney(item.ticket_cents)} · opened at {item.opening}</option>)}</select></label>}
      {mode !== "add" && start.row !== null && row && <p className="field-note">Cell {row.cell_number} · {row.game_name} · {lotMoney(row.ticket_cents)} · opened today at {row.opening}{row.direction === "up" ? " (counts up)" : ""}</p>}
      {mode === "add" && <label className="form-field"><span>Cell number</span><input name="cell_number" inputMode="numeric" value={form.cell} onChange={(event) => set("cell", event.target.value)} /></label>}
      {(mode === "sold_out" || mode === "replaced" || mode === "remove") && <>
        <label className="form-field"><span>{mode === "sold_out" ? "Last number (0 when the pack counted down to the end)" : "Number now in the pack"}</span>
          <input name="last" inputMode="numeric" value={form.last} onChange={(event) => set("last", event.target.value)} /></label>
        {row && soldBefore !== null && soldBefore >= 0 && <p className="field-note">Sold today from this pack: {soldBefore} ticket{soldBefore === 1 ? "" : "s"} · {lotMoney(soldBefore * row.ticket_cents)}.
          {mode !== "sold_out" ? " The tickets left come out and are not counted as sold." : ""}</p>}
      </>}
      {(needsNewPack || mode === "fix") && <>
        {mode !== "fix" && <h3 className="lottery-dialog__sub">{mode === "add" ? "The pack in it" : "The new pack"}</h3>}
        <label className="form-field"><span>Game name</span><input name="game" value={form.game} maxLength={80} onChange={(event) => set("game", event.target.value)} /></label>
        <label className="form-field"><span>Book number (optional)</span><input name="book" value={form.book} maxLength={40} onChange={(event) => set("book", event.target.value)} /></label>
        <div className="lottery-dialog__pair">
          <label className="form-field"><span>Ticket value</span><input name="value" inputMode="decimal" placeholder="5.00" value={form.value} onChange={(event) => set("value", event.target.value)} /></label>
          <label className="form-field"><span>Opening number</span><input name="opening" inputMode="numeric" value={form.opening} onChange={(event) => set("opening", event.target.value)} /></label>
        </div>
        <fieldset className="lottery-dialog__direction"><legend>The pack counts</legend>
          <label><input type="radio" name="lottery-direction" value="down" checked={form.direction === "down"} onChange={() => set("direction", "down")} /> Down (to 0)</label>
          <label><input type="radio" name="lottery-direction" value="up" checked={form.direction === "up"} onChange={() => set("direction", "up")} /> Up (the pack is flipped)</label>
        </fieldset>
        {mode !== "fix" && <label className="form-field"><span>Closing today (optional, if some already sold)</span><input name="closing" inputMode="numeric" value={form.closing} onChange={(event) => set("closing", event.target.value)} /></label>}
      </>}
      {mode === "fix" && <label className="form-field"><span>Why (kept in the history)</span><input name="reason" value={form.reason} maxLength={500} onChange={(event) => set("reason", event.target.value)} /></label>}
      <div className="fuel-ledger__actions">
        <button type="button" className="module-button module-button--secondary" onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
        <button type="submit" className={`module-button${mode === "remove" ? " module-button--danger" : ""}`} disabled={busy}>
          {{ sold_out: "Confirm new pack", replaced: "Replace pack", remove: "Remove cell", add: "Add cell", fix: "Save fix" }[mode]}</button>
      </div>
      {message && <p className="module-message module-message--error" role="alert">{message}</p>}
    </form>
  </dialog>;
}
