// Administrative deletion only. Callers establish fixture ownership and close
// their clients first; this helper independently validates identity and leaks.
export async function dropDisposableDatabase(admin, name) {
  if (!/^(?:bm005|mg05|bm_outage|bm020(?:r1)?|bm021|bm022|bm051)_[a-f0-9]{32}_test$/u.test(name) &&
      !/^bm015_(?:bridge|employee_location)_[a-f0-9]{16}$/u.test(name)) {
    throw new Error("Unsafe disposable database name.");
  }
  const client = await admin.connect();
  const ended = new Promise(resolve => { client.once("end", resolve); });
  const errors = [];
  try {
    const identity = await client.query(
      "SELECT pg_get_userbyid(datdba)=current_user AS owns, current_database() AS source FROM pg_database WHERE datname=$1", [name]);
    if (identity.rows[0]?.owns !== true || identity.rows[0]?.source === name) {
      throw new Error("Disposable database identity/ownership is not valid for administrative deletion.");
    }
    const clients = await client.query(
      "SELECT pid,usename,application_name,backend_type,state,wait_event_type,wait_event FROM pg_stat_activity WHERE datname=$1 AND (backend_type='client backend' OR usename IS NOT NULL)", [name]);
    if (clients.rowCount !== 0) throw new Error(`Disposable database still has client sessions: ${JSON.stringify(clients.rows)}`);
    // Destroy this checkout below so its administrative settings never reach
    // ordinary queries. pg 8 supports query_timeout on this operation config.
    await client.query("SET statement_timeout='30s'; SET lock_timeout='30s'");
    await client.query({ text: `DROP DATABASE "${name}"`, query_timeout: 30_000 });
    if ((await client.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount !== 0) {
      throw new Error("Disposable database remains after administrative deletion.");
    }
  } catch (error) { errors.push(error); }
  try { client.release(true); }
  catch (error) { errors.push(error); await client.end().catch(closeError => { errors.push(closeError); }); }
  await ended;
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Disposable administrative deletion failed.");
}

// Only explicitly owned local migration/outage fixture namespaces are accepted.
export async function cleanupDisposableDatabase({ admin, name, owned, closeClients }) {
  const errors = [];
  async function attempt(action) { try { await action(); } catch (error) { errors.push(error); } }
  await attempt(closeClients);
  if (owned) {
    const safe = /^mg05_[a-f0-9]{32}_test$/u.test(name) || /^bm_outage_[a-f0-9]{32}_test$/u.test(name) ||
      /^bm020(?:r1)?_[a-f0-9]{32}_test$/u.test(name) || /^bm021_[a-f0-9]{32}_test$/u.test(name) || /^bm022_[a-f0-9]{32}_test$/u.test(name);
    if (!safe) errors.push(new Error("Unsafe disposable database name."));
    if (safe) {
      let clientsDisconnected = false;
      let authorityVerified = false;
      await attempt(async () => {
        const owner = await admin.query("SELECT pg_get_userbyid(datdba) = current_user AS owns FROM pg_database WHERE datname = $1", [name]);
        if (owner.rowCount !== 0 && owner.rows[0]?.owns !== true) throw new Error("Disposable database is not owned by the test-admin role.");
        authorityVerified = true;
      });
      await attempt(async () => {
        // backend_type can be NULL for another login without pg_read_all_stats.
        // Public login attribution still identifies its user-owned session;
        // autovacuum has no login. Never grant stats/signal privileges here.
        // A client that has just closed its socket can still be listed for a moment while the
        // server ends its backend, so wait briefly (at most 5 s) for closing sessions to go; a
        // session that is really still connected is still reported.
        const listSessions = () => admin.query("SELECT pid, usename, application_name, backend_type, state, wait_event_type, wait_event FROM pg_stat_activity WHERE datname = $1 AND (backend_type = 'client backend' OR usename IS NOT NULL)", [name]);
        let sessions = await listSessions();
        for (let waited = 0; sessions.rowCount > 0 && waited < 5000; waited += 100) {
          await new Promise((done) => setTimeout(done, 100));
          sessions = await listSessions();
        }
        if (sessions.rowCount > 0) throw new Error(`Disposable database still has client sessions: ${JSON.stringify(sessions.rows)}`);
        clientsDisconnected = true;
      });
      // The callers await physical client disconnects/process exit. PostgreSQL
      // owns autovacuum; ordinary DROP handles it without caller signaling.
      if (authorityVerified && clientsDisconnected) await attempt(() => dropDisposableDatabase(admin, name));
      await attempt(async () => {
        if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount !== 0) throw new Error("Disposable database remains after cleanup.");
        console.log(`Disposable database removed and absence verified: ${name}`);
      });
    }
  }
  await attempt(() => admin.end());
  if (errors.length > 0) throw new AggregateError(errors, "Disposable database cleanup failed.");
}
