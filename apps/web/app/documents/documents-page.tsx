'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useConfirm } from '../confirm-dialog';
import { ApiRequestError, apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { KeptNotice, useKeptState } from '../form-session';
import { preparePhotoForUpload } from '../photo-upload';
import { takePhoto } from '../in-page-camera';
import { SmallPhoto } from '../small-photo';
import { PdfPages } from './pdf-pages';
import '../landing/landing.css';
import './documents.css';

/**
 * Documents (owner, 16 Nov 2026), built from the approved canvas "Documents page": every location's files and folders,
 * the Company area, Operations photos by section and day, and the monthly fuel reconciliation. Labels (who can see,
 * locked) show to managers and owners only; an employee sees a locked folder as faded, with no reason.
 */
type Visibility = 'everyone' | 'managers' | 'owners';
interface Item {
  readonly id: string; readonly kind: 'folder' | 'file'; readonly name: string; readonly parent_id: string | null;
  readonly media_type: string | null; readonly byte_size: number | null; readonly created_at: string; readonly updated_at: string;
  readonly created_by: string | null; readonly files: number; readonly folders: number; readonly archived: boolean;
  readonly archived_at: string | null; readonly archived_by: string | null; readonly system: boolean;
  readonly can_rename: boolean; readonly can_move: boolean; readonly can_manage: boolean;
  readonly visibility?: Visibility; readonly effective_visibility?: Visibility; readonly locked?: boolean; readonly frozen?: boolean;
  readonly path?: string; readonly from?: string;
}
interface List {
  readonly area: string; readonly level: 0 | 1 | 2; readonly can_add: boolean; readonly manage: boolean; readonly owner: boolean;
  readonly folder: Item | null; readonly crumbs: readonly { readonly id: string; readonly name: string }[]; readonly items: readonly Item[];
}
interface OpsFolder { readonly key: string; readonly count: number }
interface OpsPhoto { readonly evidence_id: string; readonly name: string; readonly media_type: string; readonly byte_size: number; readonly created_at: string; readonly created_by: string | null }
interface OpsList { readonly level: number; readonly path: readonly string[]; readonly items: readonly (OpsFolder | OpsPhoto)[] }
interface FolderChoice { readonly id: string; readonly parent_id: string | null; readonly name: string; readonly depth: number; readonly frozen: boolean }
type Place = { readonly kind: 'docs'; readonly folder: string | null } | { readonly kind: 'ops'; readonly path: readonly string[] };
type Sort = 'name' | 'name-desc' | 'newest' | 'oldest' | 'largest' | 'smallest' | 'type';
/** Something the viewer can open: a stored document or an Operations photo. */
interface Openable { readonly name: string; readonly media_type: string | null; readonly byte_size: number | null; readonly created_at: string; readonly created_by: string | null;
  readonly url: string; readonly visibility?: Visibility }
type Sheet = { readonly kind: 'upload' } | { readonly kind: 'folder' } | { readonly kind: 'actions'; readonly item: Item } | { readonly kind: 'move'; readonly item: Item }
  | { readonly kind: 'rename'; readonly item: Item } | { readonly kind: 'visibility'; readonly item: Item } | { readonly kind: 'photo'; readonly photo: OpsPhoto } | null;

const API = '/api/v1/documents';
const SECTIONS: Record<string, readonly [string, string]> = {
  cash: ['Safe Drops & Payouts', 'drop slips, receipts'], pos: ['POS & Sales', 'POS report photos'], fuel: ['Fuel', 'delivery invoices'],
  ebt: ['EBT', 'EBT slips'], lottery: ['Lottery', 'machine and register reports'], pnc: ['PNC', 'PNC report photos']
};
const VIS_LABEL: Record<Visibility, string> = { everyone: 'Everyone', managers: 'Managers & owners', owners: 'Owners only' };
const RANK: Record<Visibility, number> = { everyone: 0, managers: 1, owners: 2 };
const SORTS: readonly (readonly [Sort, string])[] = [['name', 'Name A–Z'], ['name-desc', 'Name Z–A'], ['newest', 'Newest'], ['oldest', 'Oldest'],
  ['largest', 'Largest'], ['smallest', 'Smallest'], ['type', 'Type']];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const message = (error: unknown) => error instanceof ApiRequestError ? error.message : 'Something went wrong. Try again.';
const size = (bytes: number | null) => bytes === null ? '' : bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const shortDate = (iso: string | null) => iso === null ? '' : new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
function kindOf(name: string, mediaType: string | null): [string, string] {
  const type = (mediaType ?? '').toLowerCase(), ext = name.toLowerCase().split('.').pop() ?? '';
  if (type === 'application/pdf' || ext === 'pdf') return ['PDF', 'pdf'];
  if (type.startsWith('image/')) return ['IMG', 'img'];
  if (type.startsWith('video/')) return ['VID', 'vid'];
  if (type.includes('spreadsheet') || type.includes('excel') || type === 'text/csv' || ['xls', 'xlsx', 'csv', 'numbers'].includes(ext)) return ['XLS', 'xl'];
  if (type.includes('word') || ['doc', 'docx', 'rtf', 'pages'].includes(ext)) return ['DOC', 'doc'];
  if (type.startsWith('text/') || ext === 'txt') return ['TXT', 'file'];
  return [ext.length > 0 && ext.length <= 4 && ext !== name.toLowerCase() ? ext.toUpperCase() : 'FILE', 'file'];
}
function FolderIcon() {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>;
}
function Icon({ item }: { readonly item: { readonly kind: 'folder' | 'file'; readonly name: string; readonly media_type: string | null } }) {
  if (item.kind === 'folder') return <span className="dc-ic dc-ic--fo"><FolderIcon /></span>;
  const [label, tone] = kindOf(item.name, item.media_type);
  return <span className={`dc-ic dc-ic--${tone}`} aria-hidden="true">{label}</span>;
}
function Tags({ item }: { readonly item: Item }) {
  if (item.visibility === undefined) return null;
  return <>
    <span className={`dc-vis dc-vis--${item.visibility}`}>{VIS_LABEL[item.visibility]}</span>
    {item.locked && <span className="dc-vis dc-vis--lock">Locked</span>}
  </>;
}
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
function itemSub(item: Item): string {
  if (item.archived_at !== null && item.from !== undefined) return `Archived ${shortDate(item.archived_at)}${item.archived_by ? ` by ${item.archived_by}` : ''} · from ${item.from}`;
  if (item.kind === 'folder') {
    const parts = [item.files > 0 || item.folders === 0 ? plural(item.files, 'file') : plural(item.folders, 'folder')];
    return `${item.system ? 'Automatic · ' : ''}${parts.join('')} · updated ${shortDate(item.updated_at)}`;
  }
  return [size(item.byte_size), shortDate(item.created_at), item.system ? 'automatic' : item.created_by].filter(Boolean).join(' · ');
}
function sorted(items: readonly Item[], sort: Sort): Item[] {
  const by = (a: Item, b: Item) => {
    switch (sort) {
      case 'name-desc': return b.name.localeCompare(a.name, 'en', { numeric: true });
      case 'newest': return b.updated_at.localeCompare(a.updated_at);
      case 'oldest': return a.updated_at.localeCompare(b.updated_at);
      case 'largest': return (b.byte_size ?? 0) - (a.byte_size ?? 0);
      case 'smallest': return (a.byte_size ?? 0) - (b.byte_size ?? 0);
      case 'type': return kindOf(a.name, a.media_type)[0].localeCompare(kindOf(b.name, b.media_type)[0]) || a.name.localeCompare(b.name, 'en', { numeric: true });
      default: return a.name.localeCompare(b.name, 'en', { numeric: true });
    }
  };
  return [...items].sort((a, b) => a.kind === b.kind ? by(a, b) : a.kind === 'folder' ? -1 : 1);
}
function readSaved<T extends string>(key: string, allowed: readonly T[]): T | null {
  try { const value = window.localStorage.getItem(key); return allowed.includes(value as T) ? value as T : null; } catch { return null; }
}
function save(key: string, value: string) { try { window.localStorage.setItem(key, value); } catch { /* per-viewer convenience only */ } }

/** A bottom sheet (native modal dialog): closes with Escape or a tap outside the panel. */
function Sheet({ label, onClose, children }: { readonly label: string; readonly onClose: () => void; readonly children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  return <dialog ref={ref} className="dc-sheet" aria-label={label} onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="dc-sheet__panel">{children}</div>
  </dialog>;
}

export function DocumentsPage({ locations, initialLocation }: { readonly locations: readonly { readonly id: string; readonly name: string }[]; readonly initialLocation: string }) {
  const confirm = useConfirm();
  const [location, setLocation] = useState(initialLocation), [company, setCompany] = useState(false);
  const [place, setPlace] = useState<Place>({ kind: 'docs', folder: null });
  const [archived, setArchived] = useState(false), [query, setQuery] = useState(''), [search, setSearch] = useState('');
  const [view, setView] = useState<'list' | 'cards'>('list'), [sort, setSort] = useState<Sort>('name');
  const [data, setData] = useState<List | null>(null), [ops, setOps] = useState<OpsList | null>(null);
  const [problem, setProblem] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null), [open, setOpen] = useState<Openable | null>(null);
  const [picked, setPicked] = useState<readonly string[]>([]);
  const scope = company ? 'company' : location;
  const keptPath = company ? '' : `/api/v1/locations/${location}`; // FX-06 scope of the naming and visibility sheets
  const locationName = locations.find((item) => item.id === location)?.name ?? '';

  useEffect(() => {
    const savedView = readSaved('bm.documents.view', ['list', 'cards'] as const), savedSort = readSaved('bm.documents.sort', SORTS.map(([key]) => key));
    // Restores this viewer's own List/Cards and sort choice after the first paint (browser storage only).
    queueMicrotask(() => { if (savedView) setView(savedView); if (savedSort) setSort(savedSort); });
  }, []);
  useEffect(() => { const timer = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(timer); }, [query]);

  const load = useCallback(async () => {
    try {
      if (place.kind === 'ops') {
        setOps(await apiGet<OpsList>(`${API}/operations?scope=${location}&path=${encodeURIComponent(place.path.join('/'))}`));
      } else {
        const params = new URLSearchParams({ scope });
        if (place.folder) params.set('folder', place.folder);
        if (archived) params.set('archived', '1');
        if (search) params.set('q', search);
        setData(await apiGet<List>(`${API}?${params.toString()}`));
      }
      setProblem(null);
    } catch (error) { setProblem(message(error)); }
  }, [place, scope, archived, search, location]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);

  const go = (next: Place) => { setPlace(next); setPicked([]); setNotice(null); };
  const switchArea = (nextCompany: boolean, nextLocation = location) => {
    setCompany(nextCompany); setLocation(nextLocation); setArchived(false); setQuery(''); setSearch(''); setData(null); setOps(null); go({ kind: 'docs', folder: null });
  };
  const manage = data?.manage ?? false;
  const items = useMemo(() => sorted(data?.items ?? [], sort), [data, sort]);
  const atTop = place.kind === 'docs' && place.folder === null && !archived && search === '';
  const showOps = atTop && !company;
  const folderName = place.kind === 'ops' ? (place.path.length === 0 ? 'Operations' : opsLabel(place.path)) : data?.folder?.name ?? (archived ? 'Archived' : 'Documents');
  const contentUrl = (item: Item) => `${API}/items/${item.id}/content`;

  function openItem(item: Item) {
    if (item.kind === 'folder') { go({ kind: 'docs', folder: item.id }); if (archived && item.archived) setArchived(true); return; }
    setOpen({ name: item.name, media_type: item.media_type, byte_size: item.byte_size, created_at: item.created_at, created_by: item.created_by, url: contentUrl(item),
      ...(item.visibility ? { visibility: item.effective_visibility ?? item.visibility } : {}) });
  }
  function openPhoto(photo: OpsPhoto) {
    setOpen({ name: photo.name, media_type: photo.media_type, byte_size: photo.byte_size, created_at: photo.created_at, created_by: photo.created_by,
      url: `${API}/operations/${photo.evidence_id}/content?scope=${location}` });
  }
  async function act(run: () => Promise<unknown>, done: string): Promise<boolean> {
    try { await run(); setSheet(null); setNotice(done); await load(); return true; } catch (error) { setSheet(null); setProblem(message(error)); return false; }
  }
  const patch = (item: Item, body: Record<string, unknown>) => apiSend(`${API}/items/${item.id}`, 'PATCH', body, idempotencyKey('document'));
  async function remove(item: Item) {
    const answer = await confirm({ title: `Delete ${item.kind === 'folder' ? 'folder' : 'file'}?`, tone: 'danger', confirmLabel: 'Delete',
      message: item.kind === 'folder' ? `"${item.name}" and everything inside it will be deleted.` : `"${item.name}" will be deleted.` });
    if (!answer.confirmed) { setSheet(null); return; }
    await act(() => apiSend(`${API}/items/${item.id}`, 'DELETE', {}, idempotencyKey('document-delete')), `Deleted "${item.name}".`);
  }
  async function unarchivePicked() {
    try {
      for (const id of picked) await apiSend(`${API}/items/${id}`, 'PATCH', { action: 'unarchive' }, idempotencyKey('document'));
      setNotice(picked.length === 1 ? 'Put back where it was.' : `${picked.length} items put back where they were.`); setPicked([]); await load();
    } catch (error) { setProblem(message(error)); }
  }

  const heading = company ? { eyebrow: 'Company (all locations)', title: 'Company documents' } : archived ? { eyebrow: locationName, title: 'Archived' } : { eyebrow: locationName, title: 'Documents' };
  return <div className="ld dc">
    <div className="ld-head"><p className="ld-eyebrow">{heading.eyebrow}</p><h1>{heading.title}</h1></div>
    <div className="dc-seg" role="group" aria-label="Where">
      {locations.length > 1
        ? <span className={`dc-seg__loc${company ? '' : ' is-on'}`}>
            <select aria-label="Location" value={location} onChange={(event) => switchArea(false, event.target.value)} onClick={() => { if (company) switchArea(false); }}>
              {locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></span>
        : <button type="button" aria-pressed={!company} onClick={() => switchArea(false)}>{locationName}</button>}
      <button type="button" aria-pressed={company} onClick={() => switchArea(true)}>Company</button>
    </div>
    {manage && !company && <a className="dc-btn dc-btn--outline" href={`/documents/licenses?location=${location}`}>Licenses &amp; permits →</a>}
    {place.kind === 'docs' && !archived && data?.can_add && <div className="dc-row2">
      <button type="button" className="dc-btn" onClick={() => setSheet({ kind: 'upload' })}>+ Upload</button>
      <button type="button" className="dc-btn dc-btn--outline" onClick={() => setSheet({ kind: 'folder' })}>+ New folder</button>
    </div>}
    {place.kind === 'docs' && !archived && <input className="dc-search" type="search" placeholder="Search files" aria-label="Search files" value={query} onChange={(event) => setQuery(event.target.value)} />}
    <div className="dc-bar">
      <label className="dc-chip">Sort:<select aria-label="Sort" value={sort} onChange={(event) => { setSort(event.target.value as Sort); save('bm.documents.sort', event.target.value); }}>
        {SORTS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <button type="button" className="dc-chip" aria-pressed={view === 'list'} onClick={() => { setView('list'); save('bm.documents.view', 'list'); }}>☰ List</button>
      <button type="button" className="dc-chip" aria-pressed={view === 'cards'} onClick={() => { setView('cards'); save('bm.documents.view', 'cards'); }}>▦ Cards</button>
      {manage && place.kind === 'docs' && <button type="button" className="dc-chip" aria-pressed={archived} onClick={() => { setArchived(!archived); setQuery(''); setSearch(''); go({ kind: 'docs', folder: null }); }}>Archived</button>}
    </div>
    <Crumbs place={place} data={data} archived={archived} search={search} company={company} onGo={go} />
    {notice && <p className="dc-ok" role="status">{notice}</p>}
    {problem && <p className="dc-error" role="alert">{problem}</p>}
    {archived && <p className="dc-note">Only managers and owners see this. Unarchive puts the item back where it was.</p>}

    {place.kind === 'ops'
      ? <OpsView location={location} ops={ops} place={place} view={view} onGo={go} onPhoto={openPhoto} onMore={(photo) => setSheet({ kind: 'photo', photo })} />
      : data === null ? <p className="dc-note" role="status">Loading documents…</p>
      : <>
        {view === 'list'
          ? <section className="dc-card dc-card--list" aria-label="Files and folders"><ul className="dc-list">
              {showOps && <li><button type="button" className="dc-open" onClick={() => go({ kind: 'ops', path: [] })}>
                <span className="dc-ic dc-ic--fo"><FolderIcon /></span>
                <span className="dc-open__text"><span className="dc-open__name"><strong>Operations</strong>{manage && <span className="dc-vis dc-vis--lock">Automatic</span>}</span>
                  <span className="dc-sub">Every entry photo, by section and day</span></span></button></li>}
              {items.map((item) => <li key={item.id} className={item.frozen ? 'dc-frozen' : undefined}>
                {archived && place.folder === null && manage && <input type="checkbox" aria-label={`Pick ${item.name}`} checked={picked.includes(item.id)} style={{ width: 22, height: 22 }}
                  onChange={(event) => setPicked((now) => event.target.checked ? [...now, item.id] : now.filter((id) => id !== item.id))} />}
                <button type="button" className="dc-open" onClick={() => openItem(item)}>
                  <Icon item={item} />
                  <span className="dc-open__text"><span className="dc-open__name"><strong>{item.name}</strong> <Tags item={item} /></span>
                    <span className="dc-sub">{item.path !== undefined && item.path !== '' ? `in ${item.path} · ` : ''}{itemSub(item)}</span></span>
                </button>
                <button type="button" className="dc-more" aria-label={`More for ${item.name}`} onClick={() => setSheet({ kind: 'actions', item })}>⋯</button>
              </li>)}
            </ul>
            {items.length === 0 && !showOps && <p className="dc-empty">{search ? 'Nothing matches.' : archived ? 'Nothing is archived.' : 'Nothing here yet.'}</p>}
          </section>
          : <>
            <div className="dc-grid">
              {showOps && <div className="dc-tile"><button type="button" className="dc-tile__open" onClick={() => go({ kind: 'ops', path: [] })}>
                <span className="dc-thumb dc-thumb--fo"><FolderIcon /></span><strong>Operations</strong><span className="dc-sub">Every entry photo</span></button></div>}
              {items.map((item) => <div key={item.id} className={`dc-tile${item.frozen ? ' dc-frozen' : ''}`}>
                <button type="button" className="dc-tile__open" onClick={() => openItem(item)}>
                  <Thumb item={item} url={contentUrl(item)} />
                  <strong>{item.name}</strong>
                  <span className="dc-sub">{item.kind === 'folder' ? itemSub(item) : [size(item.byte_size), shortDate(item.created_at)].filter(Boolean).join(' · ')}</span>
                </button>
                {item.visibility && <span><Tags item={item} /></span>}
                <button type="button" className="dc-more" aria-label={`More for ${item.name}`} onClick={() => setSheet({ kind: 'actions', item })}>⋯</button>
              </div>)}
            </div>
            {items.length === 0 && !showOps && <p className="dc-empty">{search ? 'Nothing matches.' : archived ? 'Nothing is archived.' : 'Nothing here yet.'}</p>}
          </>}
        {archived && place.folder === null && manage && items.length > 0 && <button type="button" className="dc-btn dc-btn--outline" disabled={picked.length === 0}
          onClick={() => void unarchivePicked()}>Unarchive selected{picked.length > 0 ? ` (${picked.length})` : ''}</button>}
        {!archived && <p className="dc-note">{company
          ? "Company files aren't tied to a location. Owners and partners manage them; Everyone files show to all staff."
          : `Tap a file to open it. ⋯ opens ${data.manage ? 'Rename, Move, Download, Who can see, Lock, Archive and Delete' : 'Download, Rename and Move'}.${data.manage ? ' The coloured labels show to managers and owners only.' : ''}`}</p>}
      </>}

    {sheet?.kind === 'upload' && data && <UploadSheet scope={scope} list={data} areaName={company ? 'Company' : locationName} onClose={() => setSheet(null)}
      onDone={async (count) => { setSheet(null); setNotice(count === 1 ? 'File uploaded.' : `${count} files uploaded.`); await load(); }} />}
    {sheet?.kind === 'folder' && data && <NameSheet keptAs={{ kind: 'documents.folder', path: keptPath, record: data.folder?.id ?? 'top' }} title={`New folder in ${data.folder?.name ?? 'Documents'}`} label="Folder name" initial="" submit="Create folder"
      visibility={data.level >= 1 ? { level: data.level, floor: data.folder?.effective_visibility ?? 'everyone', areaName: company ? 'Company' : locationName } : null}
      onClose={() => setSheet(null)} onSubmit={(name, visibility) => act(() => apiSend(`${API}/folders`, 'POST',
        { scope, parent_id: data.folder?.id ?? null, name, visibility }, idempotencyKey('document-folder')), `Folder "${name}" created.`)} />}
    {sheet?.kind === 'rename' && <NameSheet keptAs={{ kind: 'documents.rename', path: keptPath, record: sheet.item.id }} title={`Rename "${sheet.item.name}"`} label="New name" initial={sheet.item.name} submit="Rename" visibility={null}
      onClose={() => setSheet(null)} onSubmit={(name) => act(() => patch(sheet.item, { action: 'rename', name }), 'Renamed.')} />}
    {sheet?.kind === 'actions' && <ActionsSheet item={sheet.item} url={contentUrl(sheet.item)} archivedView={archived} onClose={() => setSheet(null)}
      onOpen={() => { setSheet(null); openItem(sheet.item); }} onRename={() => setSheet({ kind: 'rename', item: sheet.item })}
      onMove={() => setSheet({ kind: 'move', item: sheet.item })} onVisibility={() => setSheet({ kind: 'visibility', item: sheet.item })}
      onLock={(locked) => act(() => patch(sheet.item, { action: 'lock', locked }), locked ? 'Folder locked.' : 'Folder unlocked.')}
      onArchive={(on) => act(() => patch(sheet.item, { action: on ? 'archive' : 'unarchive' }), on ? 'Archived.' : 'Put back where it was.')}
      onDelete={() => void remove(sheet.item)} />}
    {sheet?.kind === 'move' && <MoveSheet scope={scope} item={sheet.item} onClose={() => setSheet(null)}
      onMove={(target) => act(() => patch(sheet.item, { action: 'move', target_id: target }), 'Moved.')} />}
    {sheet?.kind === 'visibility' && data && <VisibilitySheet keptPath={keptPath} item={sheet.item} level={data.level} areaName={company ? 'Company' : locationName} onClose={() => setSheet(null)}
      onSave={(visibility) => act(() => patch(sheet.item, { action: 'visibility', visibility }), 'Saved who can see it.')} />}
    {sheet?.kind === 'photo' && <Sheet label={sheet.photo.name} onClose={() => setSheet(null)}>
      <div className="dc-sheet__head"><Icon item={{ kind: 'file', name: sheet.photo.name, media_type: sheet.photo.media_type }} />
        <span><strong>{sheet.photo.name}</strong><br /><span className="dc-sub">{[size(sheet.photo.byte_size), shortDate(sheet.photo.created_at), sheet.photo.created_by].filter(Boolean).join(' · ')}</span></span></div>
      <ul className="dc-acts">
        <li><button type="button" className="dc-act" onClick={() => { const photo = sheet.photo; setSheet(null); openPhoto(photo); }}>Open</button></li>
        <li><a className="dc-act" href={`${API}/operations/${sheet.photo.evidence_id}/content?scope=${location}`} download onClick={() => setSheet(null)}>Download</a></li>
      </ul>
      <p className="dc-note">To change or remove this photo, go to its entry.</p>
    </Sheet>}
    {open && <Viewer file={open} back={folderName} onClose={() => setOpen(null)} />}
  </div>;
}

function opsLabel(path: readonly string[]): string {
  const last = path.at(-1) ?? '';
  if (path.length === 1) return SECTIONS[last]?.[0] ?? last;
  if (path.length === 3) return MONTHS[Number(last) - 1] ?? last;
  return last;
}

function Crumbs({ place, data, archived, search, company, onGo }: {
  readonly place: Place; readonly data: List | null; readonly archived: boolean; readonly search: string; readonly company: boolean; readonly onGo: (place: Place) => void;
}) {
  const top = company ? 'Company documents' : archived ? 'Archived' : 'Documents';
  const steps: { label: string; place: Place }[] = [{ label: top, place: { kind: 'docs', folder: null } }];
  if (search) steps.push({ label: `Search “${search}”`, place: { kind: 'docs', folder: null } });
  else if (place.kind === 'ops') {
    steps.push({ label: 'Operations', place: { kind: 'ops', path: [] } });
    place.path.forEach((_, index) => steps.push({ label: opsLabel(place.path.slice(0, index + 1)), place: { kind: 'ops', path: place.path.slice(0, index + 1) } }));
  } else for (const crumb of data?.crumbs ?? []) steps.push({ label: crumb.name, place: { kind: 'docs', folder: crumb.id } });
  return <nav aria-label="Folder path"><ol className="dc-crumbs">
    {steps.map((step, index) => <li key={`${index}-${step.label}`}>{index === steps.length - 1
      ? <span aria-current="page">{step.label}</span>
      : <button type="button" onClick={() => onGo(step.place)}>{step.label}</button>}</li>)}
  </ol></nav>;
}

function Thumb({ item, url }: { readonly item: Item; readonly url: string }) {
  if (item.kind === 'folder') return <span className="dc-thumb dc-thumb--fo"><FolderIcon /></span>;
  const [label, tone] = kindOf(item.name, item.media_type);
  if (tone === 'img') return <SmallPhoto className="dc-thumb dc-thumb--img" src={`${url}?view=1`} alt="" />;
  return <span className={`dc-thumb dc-thumb--${tone}`} aria-hidden="true">{label}</span>;
}

function OpsView({ location, ops, place, view, onGo, onPhoto, onMore }: {
  readonly location: string; readonly ops: OpsList | null; readonly place: Extract<Place, { kind: 'ops' }>; readonly view: 'list' | 'cards';
  readonly onGo: (place: Place) => void; readonly onPhoto: (photo: OpsPhoto) => void; readonly onMore: (photo: OpsPhoto) => void;
}) {
  if (ops === null || ops.path.join('/') !== place.path.join('/')) return <p className="dc-note" role="status">Loading photos…</p>;
  const depth = place.path.length;
  const folders = depth < 4 ? ops.items as readonly OpsFolder[] : [], photos = depth === 4 ? ops.items as readonly OpsPhoto[] : [];
  const folderName = (key: string) => depth === 0 ? SECTIONS[key]?.[0] ?? key : depth === 2 ? MONTHS[Number(key) - 1] ?? key : key;
  const folderSub = (folder: OpsFolder) => `${depth === 0 ? `${SECTIONS[folder.key]?.[1] ?? ''} · ` : ''}${plural(folder.count, 'photo')}`;
  const into = (key: string) => onGo({ kind: 'ops', path: [...place.path, key] });
  return <>
    {view === 'list' || depth < 4
      ? <section className="dc-card dc-card--list" aria-label={depth === 4 ? 'Photos' : 'Folders'}><ul className="dc-list">
          {folders.map((folder) => <li key={folder.key}><button type="button" className="dc-open" onClick={() => into(folder.key)}>
            <span className="dc-ic dc-ic--fo"><FolderIcon /></span>
            <span className="dc-open__text"><strong>{folderName(folder.key)}</strong><span className="dc-sub">{folderSub(folder)}</span></span></button></li>)}
          {photos.map((photo) => <li key={photo.evidence_id}>
            <button type="button" className="dc-open" onClick={() => onPhoto(photo)}><Icon item={{ kind: 'file', name: photo.name, media_type: photo.media_type }} />
              <span className="dc-open__text"><strong>{photo.name}</strong><span className="dc-sub">{[shortDate(photo.created_at), size(photo.byte_size), photo.created_by].filter(Boolean).join(' · ')}</span></span></button>
            <button type="button" className="dc-more" aria-label={`More for ${photo.name}`} onClick={() => onMore(photo)}>⋯</button></li>)}
        </ul>
        {ops.items.length === 0 && <p className="dc-empty">No photos yet.</p>}</section>
      : <div className="dc-grid">{photos.map((photo) => <div key={photo.evidence_id} className="dc-tile">
          <button type="button" className="dc-tile__open" onClick={() => onPhoto(photo)}>
            {photo.media_type.startsWith('image/') ? <SmallPhoto className="dc-thumb dc-thumb--img" src={`${API}/operations/${photo.evidence_id}/content?scope=${location}&view=1`} alt="" /> : <span className="dc-thumb dc-thumb--img">PDF</span>}
            <strong>{photo.name}</strong><span className="dc-sub">{[size(photo.byte_size), photo.created_by].filter(Boolean).join(' · ')}</span></button>
          <button type="button" className="dc-more" aria-label={`More for ${photo.name}`} onClick={() => onMore(photo)}>⋯</button></div>)}</div>}
    {depth === 0 && <section className="dc-card"><h2 style={{ margin: 0, fontSize: 16 }}>Inside Operations</h2>
      <p className="dc-note">Each section › year › month › day. These are the same photos saved with the entries, not copies, so nothing is stored twice.
        Open and download work here; to change or remove one, go to the entry. {ops.level >= 1 ? 'Each person sees only the photos they can already see.' : 'You see the photos you added.'}</p></section>}
  </>;
}

function Visibilities({ name, value, onChange, level, floor, areaName }: {
  readonly name: string; readonly value: Visibility; readonly onChange: (value: Visibility) => void; readonly level: number; readonly floor: Visibility; readonly areaName: string;
}) {
  const options: readonly (readonly [Visibility, string, string])[] = [
    ['everyone', `Everyone at ${areaName}`, 'Employees, managers and owners'], ['managers', 'Managers and owners', 'Hidden from employees'],
    ['owners', 'Owners only', 'Hidden from managers and employees · owners and partners can choose this']];
  return <div role="radiogroup" aria-label="Who can see" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
    {/* Owner, 18 Nov 2026: a choice above the person's own level is not shown at all (managers never see "Owners only"). */}
    {options.filter(([key]) => RANK[key] <= level).map(([key, title, sub]) => <label key={key} className="dc-rad">
      <input type="radio" name={name} value={key} checked={value === key} disabled={RANK[key] > level || RANK[key] < RANK[floor]} onChange={() => onChange(key)} />
      <span className="dc-rad__o" aria-hidden="true" /><span><strong>{title}</strong><br /><span className="dc-sub">{sub}</span></span></label>)}
  </div>;
}

interface Pending { readonly key: string; readonly file: File; status: 'waiting' | 'uploading' | 'done' | 'failed'; progress: number; error?: string }
function UploadSheet({ scope, list, areaName, onClose, onDone }: {
  readonly scope: string; readonly list: List; readonly areaName: string; readonly onClose: () => void; readonly onDone: (count: number) => Promise<void>;
}) {
  const floor = list.folder?.effective_visibility ?? 'everyone';
  const [files, setFiles] = useState<readonly Pending[]>([]), [visibility, setVisibility] = useState<Visibility>(floor), [busy, setBusy] = useState(false);
  const camera = useRef<HTMLInputElement>(null), chooser = useRef<HTMLInputElement>(null), radio = useId();
  const add = async (picked: FileList | readonly File[] | null, photo: boolean) => {
    const chosen = [...(picked ?? [])];
    const ready = photo ? await Promise.all(chosen.map((file) => preparePhotoForUpload(file))) : chosen;
    setFiles((now) => [...now, ...ready.map((file) => ({ key: `${file.name}-${file.size}-${Math.random()}`, file, status: 'waiting' as const, progress: 0,
      ...(file.size > 50 * 1024 * 1024 ? { status: 'failed' as const, error: 'Over 50 MB' } : {}) }))]);
  };
  const update = (key: string, change: Partial<Pending>) => setFiles((now) => now.map((item) => item.key === key ? { ...item, ...change } : item));
  async function send(item: Pending) {
    update(item.key, { status: 'uploading', progress: 0 });
    const started = await apiSend<{ upload_id: string; chunk_size: number; chunks: number }>(`${API}/uploads`, 'POST', { scope, parent_id: list.folder?.id ?? null,
      name: item.file.name.replaceAll('/', '-').slice(0, 200) || 'file', media_type: item.file.type || 'application/octet-stream', byte_size: item.file.size,
      visibility: list.level >= 1 ? visibility : 'everyone' }, idempotencyKey('document-upload'));
    for (let part = 0; part < started.chunks; part += 1) {
      const blob = item.file.slice(part * started.chunk_size, Math.min(item.file.size, (part + 1) * started.chunk_size));
      await new Promise<void>((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('PUT', `${API}/uploads/${started.upload_id}/parts/${part}`);
        request.setRequestHeader('content-type', 'application/octet-stream');
        request.upload.onprogress = (event) => update(item.key, { progress: Math.round(((part + (event.lengthComputable ? event.loaded / event.total : 0)) / started.chunks) * 95) });
        request.onload = () => request.status < 300 ? resolve() : reject(new Error(String((JSON.parse(request.responseText || '{}') as { message?: string }).message ?? 'Upload failed.')));
        request.onerror = () => reject(new Error('The connection dropped. Try again.'));
        request.send(blob);
      });
    }
    await apiSend(`${API}/uploads/${started.upload_id}/finish`, 'POST', {}, idempotencyKey('document-finish'));
    update(item.key, { status: 'done', progress: 100 });
  }
  async function upload() {
    setBusy(true);
    let saved = 0;
    for (const item of files) {
      if (item.status === 'done') { saved += 1; continue; }
      if (item.status === 'failed' && item.error === 'Over 50 MB') continue;
      try { await send(item); saved += 1; } catch (error) { update(item.key, { status: 'failed', error: error instanceof Error ? error.message : 'Upload failed.' }); }
    }
    setBusy(false);
    if (saved > 0 && saved === files.filter((item) => item.error !== 'Over 50 MB').length) await onDone(saved);
  }
  const waiting = files.filter((item) => item.status === 'waiting' || (item.status === 'failed' && item.error !== 'Over 50 MB')).length;
  return <Sheet label="Upload" onClose={() => { if (!busy) onClose(); }}>
    <h2>Upload to {list.folder?.name ?? (scope === 'company' ? 'Company documents' : 'Documents')}</h2>
    <div className="dc-row2">
      <button type="button" className="dc-btn dc-btn--outline" disabled={busy} onClick={() => takePhoto(camera.current, (file) => void add([file], true), { title: 'Document' })}>Take photo</button>
      <button type="button" className="dc-btn dc-btn--outline" disabled={busy} onClick={() => chooser.current?.click()}>Choose files</button>
    </div>
    <input ref={camera} type="file" accept="image/*" capture="environment" hidden aria-label="Take photo" onChange={(event) => { void add(event.target.files, true); event.target.value = ''; }} />
    <input ref={chooser} type="file" multiple hidden aria-label="Choose files" onChange={(event) => { void add(event.target.files, false); event.target.value = ''; }} />
    {files.length > 0 && <ul className="dc-files" aria-label="Files to upload">{files.map((item) => <li key={item.key}>
      <span>{item.file.name}<br /><span className="dc-sub">{size(item.file.size)}{item.status === 'uploading' ? ` · ${item.progress}%` : ''}</span></span>
      {item.status === 'done' ? <span className="dc-ok">✓ Saved</span>
        : item.status === 'uploading' ? <span className="dc-sub" role="status">Uploading…</span>
        : item.status === 'failed' ? <span className="dc-sub" style={{ color: 'var(--ld-miss-ink)' }}>{item.error}</span>
        : <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}><span className="dc-ok">✓ Ready</span>
            <button type="button" aria-label={`Remove ${item.file.name}`} disabled={busy} onClick={() => setFiles((now) => now.filter((other) => other.key !== item.key))}>✕</button></span>}
    </li>)}</ul>}
    {list.level >= 1 && <><p className="dc-label">Who can see</p>
      <Visibilities name={radio} value={visibility} onChange={setVisibility} level={list.level} floor={floor} areaName={areaName} /></>}
    <p className="dc-note">Any file type, up to 50 MB each.{list.level >= 1 ? " A file can't be more open than its folder." : ''}</p>
    <button type="button" className="dc-btn" disabled={busy || waiting === 0} onClick={() => void upload()}>
      {busy ? 'Uploading…' : `Upload ${waiting === 1 ? '1 file' : `${waiting} files`}`}</button>
    {!busy && <button type="button" className="dc-btn dc-btn--outline" onClick={onClose}>Cancel</button>}
  </Sheet>;
}

function NameSheet({ keptAs, title, label, initial, submit, visibility, onClose, onSubmit }: {
  readonly keptAs: { readonly kind: string; readonly path: string; readonly record: string }; readonly title: string; readonly label: string; readonly initial: string; readonly submit: string;
  readonly visibility: { readonly level: number; readonly floor: Visibility; readonly areaName: string } | null;
  readonly onClose: () => void; readonly onSubmit: (name: string, visibility: Visibility) => Promise<boolean>;
}) {
  const [name, setName] = useState(initial), [who, setWho] = useState<Visibility>(visibility?.floor ?? 'everyone'), [busy, setBusy] = useState(false);
  const field = useId(), radio = useId();
  // FX-06: Escape or a tap outside keeps the name (opening the same sheet brings it back; the leave guard asks); Cancel
  // discards it; a confirmed save clears it.
  const [start] = useState(() => ({ name: initial, who: visibility?.floor ?? 'everyone' as Visibility }));
  const kept = useKeptState({ ...keptAs, label: title, value: { name, who }, initial: start, restore: (value) => { setName(value.name); setWho(value.who); } });
  async function send(event: FormEvent) { event.preventDefault(); if (!name.trim()) return; setBusy(true); kept.markSubmitted(); if (await onSubmit(name.trim(), who)) kept.confirmSaved(); setBusy(false); }
  return <Sheet label={title} onClose={onClose}>
    <form style={{ display: 'flex', flexDirection: 'column', gap: 8 }} onSubmit={(event) => void send(event)}>
      <h2>{title}</h2>
      <KeptNotice session={kept} />
      <label className="dc-label" htmlFor={field}>{label}</label>
      <input id={field} className="dc-input" value={name} maxLength={200} autoFocus onChange={(event) => setName(event.target.value)} />
      {visibility && <><p className="dc-label">Who can see</p>
        <Visibilities name={radio} value={who} onChange={setWho} level={visibility.level} floor={visibility.floor} areaName={visibility.areaName} /></>}
      <button type="submit" className="dc-btn" disabled={busy || !name.trim()}>{submit}</button>
      <button type="button" className="dc-btn dc-btn--outline" onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
    </form>
  </Sheet>;
}

function ActionsSheet({ item, url, archivedView, onClose, onOpen, onRename, onMove, onVisibility, onLock, onArchive, onDelete }: {
  readonly item: Item; readonly url: string; readonly archivedView: boolean; readonly onClose: () => void; readonly onOpen: () => void; readonly onRename: () => void;
  readonly onMove: () => void; readonly onVisibility: () => void; readonly onLock: (locked: boolean) => void; readonly onArchive: (on: boolean) => void; readonly onDelete: () => void;
}) {
  return <Sheet label={item.name} onClose={onClose}>
    <div className="dc-sheet__head"><Icon item={item} /><span><strong>{item.name}</strong><br /><span className="dc-sub">{itemSub(item)}</span></span></div>
    <ul className="dc-acts">
      <li><button type="button" className="dc-act" onClick={onOpen}>Open</button></li>
      {item.kind === 'file' && <li><a className="dc-act" href={url} download onClick={onClose}>Download</a></li>}
      {item.can_rename && !item.archived && <li><button type="button" className="dc-act" onClick={onRename}>Rename</button></li>}
      {item.can_move && !item.archived && <li><button type="button" className="dc-act" onClick={onMove}>Move to…</button></li>}
      {item.can_manage && item.visibility && <li><button type="button" className="dc-act" onClick={onVisibility}>Who can see <span className="dc-sub">{VIS_LABEL[item.visibility]} ›</span></button></li>}
      {item.can_manage && item.kind === 'folder' && <li><button type="button" className="dc-act" role="switch" aria-checked={item.locked === true} onClick={() => onLock(!item.locked)}>
        <span>Locked<br /><span className="dc-sub">Only managers and owners can change what&apos;s inside</span></span>
        <span className="dc-switch" aria-hidden="true"><span className={item.locked ? '' : 'is-on'}>Off</span><span className={item.locked ? 'is-on' : ''}>On</span></span></button></li>}
      {item.can_manage && <li><button type="button" className="dc-act" onClick={() => onArchive(!(archivedView || item.archived))}>{archivedView || item.archived ? 'Unarchive' : 'Archive'}</button></li>}
      {item.can_manage && <li><button type="button" className="dc-act dc-act--bad" onClick={onDelete}>Delete</button></li>}
    </ul>
    {item.can_manage && item.kind === 'folder' && <p className="dc-note">Hiding a folder hides everything inside it.</p>}
  </Sheet>;
}

function MoveSheet({ scope, item, onClose, onMove }: { readonly scope: string; readonly item: Item; readonly onClose: () => void; readonly onMove: (target: string | null) => Promise<unknown> }) {
  const [folders, setFolders] = useState<{ can_top: boolean; folders: readonly FolderChoice[] } | null>(null);
  const [target, setTarget] = useState<string | null | undefined>(undefined), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void apiGet<{ can_top: boolean; folders: FolderChoice[] }>(`${API}/folders?scope=${scope}`)
      .then((value) => { if (live) setFolders(value); }).catch((error: unknown) => { if (live) setProblem(message(error)); });
    return () => { live = false; };
  }, [scope]);
  // A folder cannot go into itself or anything inside it.
  const blocked = useMemo(() => {
    const out = new Set<string>(item.kind === 'folder' ? [item.id] : []);
    let grew = true;
    while (grew) { grew = false; for (const folder of folders?.folders ?? []) if (folder.parent_id !== null && out.has(folder.parent_id) && !out.has(folder.id)) { out.add(folder.id); grew = true; } }
    return out;
  }, [folders, item]);
  return <Sheet label={`Move ${item.name}`} onClose={onClose}>
    <h2>Move &ldquo;{item.name}&rdquo;</h2>
    {problem && <p className="dc-error" role="alert">{problem}</p>}
    {folders === null ? <p className="dc-note" role="status">Loading folders…</p>
      : <ul className="dc-tree" aria-label="Folders">
        <li><button type="button" aria-pressed={target === null} disabled={!folders.can_top || item.parent_id === null} onClick={() => setTarget(null)}><FolderIcon /> Documents (top)</button></li>
        {folders.folders.map((folder) => <li key={folder.id}><button type="button" aria-pressed={target === folder.id}
          disabled={folder.frozen || blocked.has(folder.id) || folder.id === item.parent_id} style={{ paddingLeft: 10 + folder.depth * 18 }}
          onClick={() => setTarget(folder.id)}><FolderIcon /> {folder.name}</button></li>)}
      </ul>}
    <button type="button" className="dc-btn" disabled={busy || target === undefined} onClick={() => { setBusy(true); void onMove(target ?? null).finally(() => setBusy(false)); }}>Move here</button>
    <button type="button" className="dc-btn dc-btn--outline" onClick={onClose}>Cancel</button>
  </Sheet>;
}

function VisibilitySheet({ keptPath, item, level, areaName, onClose, onSave }: {
  readonly keptPath: string; readonly item: Item; readonly level: number; readonly areaName: string; readonly onClose: () => void; readonly onSave: (value: Visibility) => Promise<boolean>;
}) {
  const [value, setValue] = useState<Visibility>(item.visibility ?? 'everyone'), [busy, setBusy] = useState(false), radio = useId();
  // FX-06: an unsaved choice survives Escape or a tap outside; Cancel discards it.
  const kept = useKeptState({ kind: 'documents.visibility', path: keptPath, record: item.id, label: `Who can see ${item.name}`, value, initial: item.visibility ?? 'everyone', restore: setValue });
  return <Sheet label="Who can see" onClose={onClose}>
    <h2>Who can see &ldquo;{item.name}&rdquo;</h2>
    <Visibilities name={radio} value={value} onChange={setValue} level={level} floor="everyone" areaName={areaName} />
    {item.kind === 'folder' && <p className="dc-note">Hiding a folder hides everything inside it.</p>}
    {item.effective_visibility && item.visibility && RANK[item.effective_visibility] > RANK[item.visibility] &&
      <p className="dc-note">Its folder already limits it to {VIS_LABEL[item.effective_visibility].toLowerCase()}.</p>}
    <KeptNotice session={kept} />
    <button type="button" className="dc-btn" disabled={busy || value === item.visibility} onClick={() => { setBusy(true); kept.markSubmitted(); void onSave(value).then((ok) => { if (ok) kept.confirmSaved(); }).finally(() => setBusy(false)); }}>Save</button>
    <button type="button" className="dc-btn dc-btn--outline" onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
  </Sheet>;
}

function TextFile({ url }: { readonly url: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void fetch(url, { credentials: 'same-origin' }).then((response) => response.text()).then((value) => { if (live) setText(value.slice(0, 200_000)); }).catch(() => { if (live) setText(''); });
    return () => { live = false; };
  }, [url]);
  return text === null ? <p className="dc-note" role="status">Opening…</p> : <pre>{text}</pre>;
}

function Viewer({ file, back, onClose }: { readonly file: Openable; readonly back: string; readonly onClose: () => void }) {
  const type = (file.media_type ?? '').toLowerCase(), view = `${file.url}${file.url.includes('?') ? '&' : '?'}view=1`;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  let body: ReactNode;
  // eslint-disable-next-line @next/next/no-img-element -- a private file streamed by the app
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type)) body = <img src={view} alt={file.name} />;
  else if (['video/mp4', 'video/webm', 'video/quicktime'].includes(type)) body = <video src={view} controls playsInline preload="metadata" aria-label={file.name} />;
  else if (type === 'application/pdf') body = <PdfPages url={view} name={file.name} />;
  else if (type === 'text/plain' || type === 'text/csv') body = <TextFile url={view} />;
  else body = <span className="dc-stage--none">This file type opens after you download it.<br /><a className="dc-btn dc-btn--outline" style={{ marginTop: 12 }} href={file.url} download>Download</a></span>;
  return <div className="ld dc dc-viewer" role="dialog" aria-modal="true" aria-label={file.name} ref={ref} tabIndex={-1}>
    <div className="dc-viewer__in">
      <div className="dc-viewer__bar"><button type="button" className="dc-viewer__back" onClick={onClose}>‹ {back}</button>
        <a className="dc-chip" href={file.url} download>Download</a></div>
      <h2>{file.name}</h2>
      <div className="dc-stage">{body}</div>
      <p className="dc-note">Photos, PDFs, videos and text open here. Excel, Word and other files download.</p>
      <p className="dc-sub" style={{ margin: 0 }}>{[file.created_by ? `Uploaded by ${file.created_by}` : 'Saved automatically', shortDate(file.created_at), size(file.byte_size),
        file.visibility ? VIS_LABEL[file.visibility] : ''].filter(Boolean).join(' · ')}</p>
    </div>
  </div>;
}
