'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiGet, apiSend, ApiRequestError, sha256Hex, idempotencyKey, type ApiRecord } from '../module-client-utils';
import { authorityLost, useAuthorizedRead } from '../use-authorized-read';
import { useConfigurationCommand } from '../settings/operational-configuration';
import { useSupportAuthority } from '../support-context';

export function PncSettingsClient({ locationId }: { readonly locationId: string }) {
  const authority = useSupportAuthority();
  const url = `/api/v1/locations/${locationId}/pnc-settings`, read = useAuthorizedRead<ApiRecord>(url);
  const command = useConfigurationCommand(read.refresh, 'PUT');
  const [uploadBusy, setUploadBusy] = useState(false), [uploadMessage, setUploadMessage] = useState(''), [denied, setDenied] = useState(false);
  const [draft, setDraft] = useState<{ site: string; serial: string; evidence: string; evidenceVersion: number; note: string; version: number } | null>(null);
  const uploadCommand = useRef<{ signature: string; key: string; contentKey: string; id?: string } | null>(null), uploadLock = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const settings = read.data;
  const proposal = draft ?? { site: String(settings?.site_name ?? ''), serial: String(settings?.safe_serial ?? ''), evidence: '', evidenceVersion: 1, note: '', version: Number(settings?.version ?? 0) };
  function edit(patch: Partial<typeof proposal>) { if (alive.current) setDraft(previous => ({ ...(previous ?? proposal), ...patch })); }
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (uploadLock.current) return;
    const file = new FormData(event.currentTarget).get('original'); if (!(file instanceof File) || !file.size) return;
    uploadLock.current = true; setUploadBusy(true);
    try {
      const checksum = await sha256Hex(file), signature = JSON.stringify([file.name, file.type, file.size, checksum]);
      if (!alive.current) return;
      if (uploadCommand.current?.signature !== signature) uploadCommand.current = { signature, key: idempotencyKey('pnc-mapping-original'), contentKey: idempotencyKey('pnc-mapping-content') };
      const c = uploadCommand.current;
      if (!c.id) { const result = await apiSend<ApiRecord>(`/api/v1/locations/${locationId}/evidence`, 'POST', { filename: file.name, media_type: file.type, byte_size: file.size, sha256: checksum, purpose: 'pnc_report' }, c.key, authority); c.id = String(result.id); }
      if (!alive.current) return;
      authority?.assertActive();
      const response = await fetch(`/api/v1/evidence/${c.id}/content`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'idempotency-key': c.contentKey }, body: file, ...(authority ? { signal: authority.signal } : {}) });
      authority?.response(`/api/v1/evidence/${c.id}/content`, response.status);
      if (!response.ok) throw new ApiRequestError('Mapping original upload failed. Retry the same file.', response.status);
      edit({ evidence: c.id }); setUploadMessage('Mapping original uploaded privately. Check verification before saving.');
    } catch (error) { if (alive.current) { if (authorityLost(error)) setDenied(true); setUploadMessage('Mapping original could not be uploaded. Retry the same file after checking current access.'); } }
    finally { uploadLock.current = false; if (alive.current) setUploadBusy(false); }
  }
  async function verify() { try { const result = await apiGet<ApiRecord>(`/api/v1/evidence/${proposal.evidence}`, authority); if (result.status === 'clean') edit({ evidenceVersion: Number(result.version ?? 1) }); setUploadMessage(result.status === 'clean' ? 'Mapping evidence verified. Read the printed code before saving.' : `Mapping evidence is ${String(result.status)}.`); } catch (error) { if (authorityLost(error)) setDenied(true); setUploadMessage('Mapping verification is unavailable. Retry verification.'); } }
  async function save(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!settings || uploadBusy) return; await command.save(url, { expected_version: proposal.version, site_name: proposal.site, safe_serial: proposal.serial.trim() || null, mapping_evidence_id: proposal.evidence, mapping_evidence_version: proposal.evidenceVersion, approval_note: proposal.note }); }
  const busy = uploadBusy || command.busy;
  return <section className="module-card"><h2>PNC location settings</h2><p>Map the printed Site Name to this location’s single PNC Safe using a verified private original. No sample code is mapped to a real location. Codes are trimmed and uppercased; internal characters are preserved.</p>
    {read.loading && <p role="status">Loading PNC settings…</p>}{(read.error || command.message || uploadMessage) && <p role="status">{read.error || command.message || uploadMessage}</p>}
    <button className="module-button module-button--secondary" disabled={busy || read.loading || command.uncertain} onClick={() => { void command.reload().then(value => { if (value) setDraft({ ...proposal, version: Number((value as ApiRecord).version) }); }); }}>Reload PNC settings</button>
    {settings && !read.denied && !command.denied && !denied && <>
      <form className="module-form" onSubmit={event => void upload(event)}><label className="form-field">Mapping original<input required name="original" type="file" accept="image/jpeg,image/png" disabled={busy || command.uncertain} /></label><button className="module-button module-button--secondary" disabled={busy || command.uncertain}>Upload mapping original</button></form>
      {proposal.evidence && <button className="module-button module-button--secondary" disabled={busy} onClick={() => void verify()}>Check mapping verification</button>}
      <form className="module-form" onSubmit={event => void save(event)}><fieldset disabled={busy || command.uncertain}><legend>Printed source mapping</legend>
        <label className="form-field">PNC Site Name<input required maxLength={200} value={proposal.site} onChange={e => edit({ site: e.target.value })} /></label>
        <label className="form-field">Expected safe serial (optional)<input maxLength={200} value={proposal.serial} onChange={e => edit({ serial: e.target.value })} /></label>
        <details><summary>Use an existing verified mapping original</summary><label className="form-field">Mapping evidence ID<input value={proposal.evidence} onChange={e => edit({ evidence: e.target.value })} /></label><label className="form-field">Mapping evidence version<input type="number" min="1" value={proposal.evidenceVersion} onChange={e => edit({ evidenceVersion: Number(e.target.value) })} /></label></details>
        <label className="form-field">Mapping approval note<textarea required maxLength={2000} value={proposal.note} onChange={e => edit({ note: e.target.value })} /></label>
      </fieldset><button className="module-button" disabled={busy || command.conflict || read.loading || Boolean(read.error) || !proposal.evidence}>{command.uncertain ? 'Retry same PNC save' : 'Save PNC Site Name'}</button></form>
    </>}
  </section>;
}
