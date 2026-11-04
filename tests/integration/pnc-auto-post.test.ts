import * as db from '@bm/database';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createLocalPrivateObjectStorage, buildPrivateEvidenceObjectKey } from '@bm/integrations';
import { pncFixture } from '../support/pnc-ingestion-fixture.js';

// D-47 (Phase 2 step 6): the automatic-post rule, from a fixed photo reading.
if (existsSync('.env')) process.loadEnvFile('.env');
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? '');
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
const worker = db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
const storage = createLocalPrivateObjectStorage(resolve('.local/pnc-auto-post-tests', randomUUID()));
afterAll(async () => {
  // Settle this suite's capture jobs so no other suite consumes them as its own image work.
  try { while ((await db.processOnePncFoundationJob(worker)).status !== 'idle') { /* drain */ } }
  finally { await Promise.all([runtime.end(), inspector.end(), worker.end()]); }
});

type Fixture = Awaited<ReturnType<typeof pncFixture>>;
// New York location: the 10 pm window for 13 Oct 2026 runs 02:00Z on the 14th to 02:00Z on the 15th.
const windowStart = '2026-10-14T02:00:00.000Z', windowEnd = '2026-10-15T02:00:00.000Z', inWindow = '2026-10-14T15:00:00Z';

function reading(total: string, overrides: Partial<db.PncFields> = {}, safeSerial: string | null = 'TEST_SERIAL'): db.PncImageExtraction {
  const fields: db.PncFields = {
    report_identifier: 'D000012', machine_identifier: 'TEST_SITE', starts_at: windowStart, ends_at: windowEnd,
    total: { currency: 'USD', minor_units: total },
    coverage_evidence: { claim: 'UNRESOLVED', source_machine_identifiers: ['TEST_SITE'], source_statement: null }, ...overrides
  };
  return { fields, safe_serial: safeSerial, raw_text: 'synthetic', reasons: [],
    field_evidence: ['report_identifier', 'machine_identifier', 'starts_at', 'ends_at', 'total'].map(field => ({ field, page: 1, text: 'synthetic' })) };
}

async function asExecutor<T>(tenant: string, action: (client: db.TenantClient) => Promise<T>): Promise<T> {
  const client = await inspector.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

async function setup(enabled: boolean): Promise<Fixture & { settingVersion: number }> {
  const f = await pncFixture(runtime, inspector, db, { timezone: 'America/New_York' });
  await db.pncSiteSettings(runtime, { ...f.base, command: { expected_version: 1, site_name: 'TEST_SITE', safe_serial: null,
    mapping_evidence_id: await f.evidence(), mapping_evidence_version: 1, approval_note: 'Synthetic source mapping', idempotency_key: randomUUID() } });
  let settingVersion = 0;
  if (enabled) settingVersion = (await db.setPncAutoPost(runtime, { sessionId: f.sessionId, locationId: f.location, enabled: true, expectedVersion: 0 })).version;
  return { ...f, settingVersion };
}

async function photo(f: Fixture): Promise<string> {
  const bytes = Buffer.from(`synthetic-photo-${randomUUID()}`), evidence = randomUUID();
  const key = buildPrivateEvidenceObjectKey({ tenantId: f.tenant, evidenceId: evidence, objectVersion: 1 });
  const sha = createHash('sha256').update(bytes).digest('hex');
  await storage.put({ tenantId: f.tenant, evidenceId: evidence, objectVersion: 1, key, mediaType: 'image/png',
    expectedByteSize: BigInt(bytes.length), expectedSha256: sha, body: (async function* () { yield bytes; })() });
  await asExecutor(f.tenant, async c => {
    await c.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)", [f.tenant, evidence, f.location, f.actor]);
    await c.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)VALUES($1,$2,1,'synthetic.png','image/png',$3,$4,'local-private',$5,$6)", [f.tenant, evidence, bytes.length, sha, key, f.actor]);
  });
  return evidence;
}

/**
 * Captures a photo and records the reading exactly as the photo reader's settlement does (same rows, same
 * service identity), then runs the same automatic check it runs. The shared job queue is left alone so other
 * test files' PNC jobs are never claimed here; the real reader path is covered in pnc-image.test.ts.
 */
async function captureAndRead(f: Fixture, extraction: db.PncImageExtraction, replaces?: { id: string; version: number }): Promise<db.PncCandidate> {
  const receipt = await db.capturePncOperation(runtime, { ...f.base, evidenceId: await photo(f), evidenceVersion: 1, shiftAssignmentId: null,
    overrideNote: 'Synthetic owner capture', ...(replaces ? { replacesReportId: replaces.id, expectedReplacedVersion: replaces.version } : {}), idempotencyKey: randomUUID() });
  const id = await asExecutor(f.tenant, async c => {
    await c.query('SET LOCAL ROLE bm_queue_executor');
    const job = await c.query<{ id: string; candidate: string }>("SELECT id, payload->>'candidate_id' AS candidate FROM bm.durable_jobs WHERE tenant_id=$1 AND id=$2", [f.tenant, receipt.operation_id]);
    const found = job.rows[0];
    if (found === undefined) throw new Error('Expected the capture job.');
    const id = found.candidate;
    await c.query('INSERT INTO bm.pnc_image_extractions VALUES($1,$2,$3,$4,clock_timestamp())', [f.tenant, id, found.id, JSON.stringify(extraction)]);
    await c.query(`INSERT INTO bm.pnc_candidate_revisions SELECT r.tenant_id,r.candidate_id,r.version+1,'needs_attention',$3::jsonb,$4::jsonb,ARRAY['source_review_required'],
        md5('bm:pnc:service:test-worker')::uuid,'service',NULL,'pnc-day-report-rapidocr-v1',r.schema_version,gen_random_uuid(),NULL,clock_timestamp()
      FROM bm.pnc_candidate_revisions r WHERE r.tenant_id=$1 AND r.candidate_id=$2 AND r.status='queued'`,
      [f.tenant, id, JSON.stringify(extraction.fields), JSON.stringify(extraction.field_evidence.map(e => ({ field: e.field, page: 1 })))]);
    await c.query('SELECT bm.pnc_auto_post_try($1,$2,$3)', [f.tenant, f.location, id]);
    return id;
  });
  return candidate(f, id);
}

const drop = (f: Fixture, minor: string, at = inWindow) => db.createSafeDrop(runtime, { ...f.base, occurredAt: at, category: 'PNC Safe',
  pncMachineId: null, amount: { currency: 'USD', minorUnits: minor }, idempotencyKey: randomUUID() });
const pncIssues = async (f: Fixture) => (await db.listPersonalNotifications(runtime, { sessionId: f.sessionId })).items.filter(item => item.kind === 'pnc_issue');
const candidate = (f: Fixture, id: string) => db.discoverPnc(runtime, { ...f.base, collection: 'candidate', recordId: id }) as Promise<db.PncCandidate>;
const reports = async (f: Fixture) => (await db.discoverPnc(runtime, { ...f.base, collection: 'reports' }) as db.PncPage).items as unknown as db.PncReport[];
const list = (f: Fixture) => db.listPncAutoPosts(runtime, { sessionId: f.sessionId, locationId: f.location, fromDate: '2026-10-01', toDate: '2026-10-31' });

describe('PNC auto-post when totals match (D-47)', () => {
  it('is wired into the photo reader settlement', async () => {
    const definition = await inspector.query<{ d: string }>("SELECT pg_get_functiondef('bm.pnc_settle_image(uuid,integer,uuid,integer,jsonb)'::regprocedure) d");
    expect(definition.rows[0]?.d).toContain('PERFORM bm.pnc_auto_post_try(c.tenant_id,c.location_id,c.id)');
  });

  it('is off by default: a matching reading still waits for a manager', async () => {
    const f = await setup(false);
    await expect(db.getPncAutoPost(runtime, { sessionId: f.sessionId, locationId: f.location })).resolves.toMatchObject({ enabled: false, version: 0, can_edit: true });
    await drop(f, '123456');
    const read = await captureAndRead(f, reading('123456'));
    expect(read).toMatchObject({ status: 'needs_attention', validation_reasons: ['source_review_required'], posted_automatically: false });
    expect(await reports(f)).toHaveLength(0);
  });

  it('posts automatically when every check passes and the totals match, and says so', async () => {
    const f = await setup(true);
    await drop(f, '100000'); await drop(f, '23456');
    const read = await captureAndRead(f, reading('123456'));
    expect(read).toMatchObject({ status: 'posted', posted_automatically: true, submitted_by_name: 'Synthetic BM-018 owner', replaces_report_id: null,
      processor_actor: { kind: 'service' }, fields: { coverage_evidence: { claim: 'ONE_MACHINE', source_statement: 'Posted automatically: totals matched' } } });
    const [report] = await reports(f);
    expect(report).toMatchObject({ posted_automatically: true, machine_total: { minor_units: '123456' }, report_identifier: 'D000012' });
    expect(await list(f)).toEqual([expect.objectContaining({ report_id: report?.id, local_date: '2026-10-13', still_matches: true, is_current: true,
      report_total: { currency: 'USD', minor_units: '123456' }, safe_drop_total_now: { currency: 'USD', minor_units: '123456' } })]);
    const audit = await asExecutor(f.tenant, c => c.query("SELECT actor_kind, service_principal, actor_id FROM bm.audit_events WHERE tenant_id=$1 AND action='pnc.report.posted_automatically'", [f.tenant]));
    expect(audit.rows).toEqual([{ actor_kind: 'service', service_principal: 'pnc-auto-post', actor_id: null }]);
    // The posted report can be compared like any other.
    const window = await db.readPncComparison<Record<string, unknown>>(runtime, { ...f.base, kind: 'window', recordId: String(report?.window_id) });
    expect(window).toMatchObject({ id: report?.window_id });
  });

  it('holds a mismatch for review, tells the manager and owner, and posts once a corrected drop makes it match', async () => {
    const f = await setup(true);
    await drop(f, '100000');
    const read = await captureAndRead(f, reading('123456'));
    expect(read.status).toBe('needs_attention');
    expect(await reports(f)).toHaveLength(0);
    expect(await pncIssues(f)).toHaveLength(1);
    // The missing drop is entered: the waiting reading is checked again when that entry is saved.
    await drop(f, '23456');
    expect(await candidate(f, read.id)).toMatchObject({ status: 'posted', posted_automatically: true });
    expect(await reports(f)).toHaveLength(1);
  });

  it('keeps an automatic post and alerts when the drops change afterwards', async () => {
    const f = await setup(true);
    await drop(f, '123456');
    await captureAndRead(f, reading('123456'));
    const before = (await pncIssues(f)).length;
    await drop(f, '500');
    expect(await reports(f)).toHaveLength(1);
    expect((await pncIssues(f)).length).toBe(before + 1);
    expect(await list(f)).toEqual([expect.objectContaining({ still_matches: false, safe_drop_total_now: { currency: 'USD', minor_units: '123956' } })]);
  });

  it('lets a replacement of the current report follow the same rule', async () => {
    const f = await setup(true);
    await drop(f, '123456');
    await captureAndRead(f, reading('123456'));
    const [first] = await reports(f);
    if (first === undefined) throw new Error('Expected the first automatic report.');
    const replacement = await captureAndRead(f, reading('123456', { report_identifier: 'D000013' }), { id: first.id, version: first.version });
    expect(replacement).toMatchObject({ status: 'posted', posted_automatically: true, replaces_report_id: first.id });
    expect((await list(f)).map(item => item.is_current)).toEqual([true, false]);
    // A replacement with a different total waits for a manager; the current report stays.
    const current = (await list(f))[0];
    const different = await captureAndRead(f, reading('999999', { report_identifier: 'D000014' }), { id: String(current?.report_id), version: Number(current?.report_version) });
    expect(different.status).toBe('needs_attention');
    expect((await list(f))[0]?.report_id).toBe(current?.report_id);
  });

  it('never posts a reading that fails another check, even with matching totals', async () => {
    const f = await setup(true);
    await drop(f, '123456');
    const wrongSite = await captureAndRead(f, reading('123456', { machine_identifier: 'OTHER_SITE' }));
    expect(wrongSite.status).toBe('needs_attention');
    const badNumber = await captureAndRead(f, reading('123456', { report_identifier: '12345' }));
    expect(badNumber.status).toBe('needs_attention');
    const wrongWindow = await captureAndRead(f, reading('123456', { starts_at: '2026-10-14T03:00:00.000Z' }));
    expect(wrongWindow.status).toBe('needs_attention');
    expect(await reports(f)).toHaveLength(0);
    // These are not total mismatches, so no comparison alert is raised for them.
    expect(await pncIssues(f)).toHaveLength(0);
    const zero = await setup(true);
    const empty = await captureAndRead(zero, reading('0'));
    expect(empty.status).toBe('needs_attention');
  });

  it('lets only owners and partners change the switch, and turning it on checks waiting readings', async () => {
    const f = await setup(false);
    await drop(f, '123456');
    const read = await captureAndRead(f, reading('123456'));
    expect(read.status).toBe('needs_attention');
    const employee = await db.provisionIdentity(runtime, { email: `auto-${randomUUID()}@example.invalid`, name: 'Synthetic employee', emailVerified: true });
    await db.addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: employee, role: 'employee', idempotencyKey: randomUUID() });
    const employeeSession = randomUUID();
    await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)", [employeeSession, employee, randomUUID(), f.tenant]);
    await expect(db.setPncAutoPost(runtime, { sessionId: employeeSession, locationId: f.location, enabled: true, expectedVersion: 0 })).rejects.toMatchObject({ code: '42501' });
    await expect(db.getPncAutoPost(runtime, { sessionId: employeeSession, locationId: f.location })).resolves.toMatchObject({ can_edit: false });
    await db.setPncAutoPost(runtime, { sessionId: f.sessionId, locationId: f.location, enabled: true, expectedVersion: 0 });
    expect(await candidate(f, read.id)).toMatchObject({ status: 'posted', posted_automatically: true });
    await expect(db.setPncAutoPost(runtime, { sessionId: f.sessionId, locationId: f.location, enabled: false, expectedVersion: 0 })).rejects.toMatchObject({ code: 'BM409' });
  });
});
