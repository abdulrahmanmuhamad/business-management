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
        const sessions = await admin.query("SELECT pid, usename, application_name, backend_type, state, wait_event_type, wait_event FROM pg_stat_activity WHERE datname = $1 AND (backend_type = 'client backend' OR usename IS NOT NULL)", [name]);
        if (sessions.rowCount > 0) throw new Error(`Disposable database still has client sessions: ${JSON.stringify(sessions.rows)}`);
        clientsDisconnected = true;
      });
      // The callers await physical client disconnects/process exit. PostgreSQL
      // owns autovacuum; ordinary DROP handles it without caller signaling.
      if (authorityVerified && clientsDisconnected) await attempt(() => admin.query(`DROP DATABASE IF EXISTS "${name}"`));
      await attempt(async () => {
        if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount !== 0) throw new Error("Disposable database remains after cleanup.");
        console.log(`Disposable database removed and absence verified: ${name}`);
      });
    }
  }
  await attempt(() => admin.end());
  if (errors.length > 0) throw new AggregateError(errors, "Disposable database cleanup failed.");
}
