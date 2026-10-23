import { dropDisposableDatabase } from "../support/disposable-database.mjs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Socket } from "node:net";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { awaitOwnedPoolDisconnects, createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool";
import {
  bootstrapFirstBusiness,
  createEnrollmentInvitation,
  createDatabasePool,
  enrollFirstOwner,
  enrollmentEmailEligible,
  enrollmentInvitationStatus,
  newEnrollmentSecret,
  redeemEnrollmentInvitation,
  revokeEnrollmentInvitation,
  rotateEnrollmentInvitation,
  provisionIdentity,
  withApplicationTransaction,
  type DatabasePool,
  type TenantClient,
  type FirstBusinessBootstrapInput
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (migrationUrl === undefined || runtimeUrl === undefined || workerUrl === undefined) {
  throw new Error("TEST_MIGRATION_DATABASE_URL, TEST_DATABASE_URL and TEST_WORKER_DATABASE_URL are required.");
}
const migrationBase = new URL(migrationUrl);
const runtimeBase = new URL(runtimeUrl);
const workerBase = new URL(workerUrl);
const derivedBootstrapBase = new URL(runtimeBase.toString());
derivedBootstrapBase.username = "bm_test_bootstrap_runtime";
derivedBootstrapBase.password = "bm_test_bootstrap_runtime";
const bootstrapBase = new URL(process.env.TEST_BOOTSTRAP_DATABASE_URL ?? derivedBootstrapBase.toString());
const adminPool = createDatabasePool(migrationUrl);
mkdirSync(resolve(".local/test-evidence"), { recursive: true });
const cleanupEvidenceDirectory = mkdtempSync(resolve(".local/test-evidence/bootstrap-cleanup-"));

afterAll(async () => {
  await adminPool.end();
});

describe("V1 disposable bootstrap fixture cleanup", () => {
  it("awaits the real restricted client disconnect after pg-pool has emptied its client list", async () => {
    const name = `bm051_${randomUUID().replaceAll("-", "")}_test`;
    const pool = createOwnedDatabasePool(databaseUrlFor(runtimeBase, name));
    let client: TenantClient | undefined;
    let stream: Socket | undefined;
    let ended = false;
    let finished = false;
    await adminPool.query(`CREATE DATABASE "${name}"`);
    try {
      client = await pool.connect();
      const backend = (await client.query<{ pid: number; usename: string; backend_type: string }>(
        "SELECT pid,usename,backend_type FROM pg_stat_activity WHERE pid=pg_backend_pid()"
      )).rows[0];
      expect(backend).toMatchObject({ usename: runtimeBase.username, backend_type: "client backend" });
      stream = (client as typeof client & { connection: { stream: Socket } }).connection.stream;
      stream.cork();
      client.release(); client = undefined;
      await pool.end(); ended = true;
      expect(pool.totalCount).toBe(0);
      const disconnected = awaitOwnedPoolDisconnects(pool).then(() => { finished = true; });
      expect((await adminPool.query("SELECT pid FROM pg_stat_activity WHERE datname=$1 AND pid=$2", [name, backend?.pid])).rows)
        .toEqual([{ pid: backend?.pid }]);
      expect(finished).toBe(false);
      writeFileSync(resolve(cleanupEvidenceDirectory, "physical-disconnect-proof.json"), JSON.stringify({
        database: name, backend, poolCount: pool.totalCount, fixtureFinished: finished
      }, null, 2));
      stream.uncork();
      await disconnected;
      expect(finished).toBe(true);
    } finally {
      stream?.uncork();
      client?.release();
      try { if (ended) await awaitOwnedPoolDisconnects(pool); else await endOwnedDatabasePool(pool); }
      finally { onTestFinished(async () => {
        await dropDisposableDatabase(adminPool, name);
        expect((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(0);
      }, 60_000); }
    }
  });

  it("removes the disposable database when the test body fails", async () => {
    let name = "";
    const failure = new Error("Synthetic bootstrap body failure");
    await expect(disposableDatabase(async ({ urls }) => {
      name = new URL(urls.migration).pathname.slice(1);
      throw failure;
    }, undefined, async cleanupFailure => {
      expect(cleanupFailure).toBeUndefined();
      expect(name).toMatch(/^bm051_[a-f0-9]{32}_test$/u);
      expect((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(0);
      expect((await adminPool.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1", [name])).rowCount).toBe(0);
    })).rejects.toBe(failure);
  });

  it("fails the zero-connection gate and retains session evidence while removing owned residue", async () => {
    let name = "";
    let leaked: DatabasePool | undefined;
    let pid: number | undefined;
    let disconnected = false;
    await disposableDatabase(async ({ urls }) => {
      name = new URL(urls.migration).pathname.slice(1);
      leaked = createOwnedDatabasePool(urls.runtime);
      pid = (await leaked.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
    }, async () => {
      if (leaked) await endOwnedDatabasePool(leaked);
      disconnected = true;
    }, async failure => {
      try {
        expect(failure).toMatchObject({ message: "Disposable bootstrap cleanup failed.",
          errors: [expect.objectContaining({ message: "Disposable bootstrap database retained 1 connection(s)." })] });
        const evidence = JSON.parse(readFileSync(resolve(cleanupEvidenceDirectory, `${name}.json`), "utf8"));
        expect(evidence.activeConnections).toBe(1);
        expect(evidence.connections.filter((connection: { usename: string | null }) => connection.usename !== null))
          .toEqual([expect.objectContaining({ pid, usename: runtimeBase.username, backend_type: null })]);
        expect(disconnected).toBe(true);
        expect((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(0);
        expect((await adminPool.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1", [name])).rowCount).toBe(0);
      } finally { if (leaked && !disconnected) await endOwnedDatabasePool(leaked); }
    });
  });

  it("retains diagnostics and propagates an owned teardown failure even when DROP succeeds", async () => {
    let name = "";
    const original = new Error("Synthetic owned resource teardown failure");
    await disposableDatabase(async ({ urls }) => {
      name = new URL(urls.migration).pathname.slice(1);
    }, async () => { throw original; }, async failure => {
      expect(failure).toMatchObject({ message: "Disposable bootstrap cleanup failed.", errors: [original] });
      const evidence = JSON.parse(readFileSync(resolve(cleanupEvidenceDirectory, `${name}.json`), "utf8"));
      expect(evidence.cleanupErrors).toEqual([String(original)]);
      expect((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(0);
      expect((await adminPool.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1", [name])).rowCount).toBe(0);
    });
  });

  it("retains the database and diagnostics when an unmanaged client cannot be closed", async () => {
    let name = "";
    let leaked: DatabasePool | undefined;
    let client: TenantClient | undefined;
    let pid: number | undefined;
    await disposableDatabase(async ({ urls }) => {
      name = new URL(urls.migration).pathname.slice(1);
      leaked = createOwnedDatabasePool(urls.runtime);
      client = await leaked.connect();
      pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
    }, undefined, async failure => {
      try {
        expect(failure).toMatchObject({ message: "Disposable bootstrap cleanup failed.", errors: [
          { message: "Disposable bootstrap database retained 1 connection(s)." },
          { message: "Disposable bootstrap database still has client sessions." },
          { message: "Disposable bootstrap database remains after cleanup." }
        ] });
        const evidence = JSON.parse(readFileSync(resolve(cleanupEvidenceDirectory, `${name}.json`), "utf8"));
        expect(evidence.activeConnections).toBe(1);
        expect(evidence.connections).toContainEqual(expect.objectContaining({ pid, usename: runtimeBase.username }));
        expect(evidence.cleanupErrors).toHaveLength(3);
        expect((await client?.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))?.rows[0]?.pid).toBe(pid);
        expect((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(1);
      } finally {
        client?.release();
        if (leaked) await endOwnedDatabasePool(leaked);
        if (name) await dropDisposableDatabase(adminPool, name);
      }
      expect((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(0);
      expect((await adminPool.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1", [name])).rowCount).toBe(0);
    });
  });
});

describe("V1 controlled user enrollment", () => {
  it("cancels eligibility-class database work at its transaction-local statement budget", () =>
    disposableDatabase(async ({ runtime }) => {
      // Establish the disposable pool connection before measuring the database-work
      // budget so this assertion exercises PostgreSQL statement_timeout, not a cold
      // connection handshake competing for the same 100 ms absolute deadline.
      await runtime.query("SELECT 1");
      await expect(withApplicationTransaction(runtime, async (client) => {
        await client.query("SELECT pg_sleep(1)");
      }, 100)).rejects.toMatchObject({ code: "57014" });
    }));

  it("pre-enrolls exactly one normalized unverified first owner with deterministic replay", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector, urls }) => {
      await Promise.all(Array.from({ length: 4 }, () => enrollFirstOwner(bootstrap, "  FIRST.Owner@Example.Invalid  ")));
      const identity = await inspector.query<{ email: string; email_verified: boolean; name: string }>(
        `SELECT identity.email,identity.email_verified,identity.name FROM bm_auth.users identity
         JOIN bm.first_owner_enrollment_records enrollment ON enrollment.user_id=identity.id`
      );
      expect(identity.rows).toEqual([{ email: "first.owner@example.invalid", email_verified: false, name: "Pending first owner" }]);
      expect(await enrollmentEmailEligible(runtime, "first.owner@example.invalid")).toBe(true);
      await expect(enrollFirstOwner(bootstrap, "different@example.invalid")).rejects.toMatchObject({ code: "BM409" });
      await expect(enrollFirstOwner(bootstrap, "bad\n@example.invalid")).rejects.toMatchObject({ code: "BM422" });
      await expect(enrollFirstOwner(bootstrap, " ")).rejects.toMatchObject({ code: "BM422" });
      await expect(enrollFirstOwner(bootstrap, `${"a".repeat(250)}@example.invalid`)).rejects.toMatchObject({ code: "BM422" });
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenants")).rows[0]).toEqual({ count: 0 });

      const completed = spawnSync(process.execPath, [resolve("scripts/enroll-first-owner.mjs")], {
        cwd: process.cwd(), encoding: "utf8", timeout: 10_000,
        env: { ...process.env, BM_BOOTSTRAP_DATABASE_URL: urls.bootstrap,
          BM_FIRST_OWNER_EMAIL: "FIRST.Owner@Example.Invalid" }
      });
      expect(completed.status, completed.stderr).toBe(0);
      expect(completed.stdout).toBe("First-owner enrollment completed.\n");
      expect(completed.stderr).toBe("");
      const failed = spawnSync(process.execPath, [resolve("scripts/enroll-first-owner.mjs")], {
        cwd: process.cwd(), encoding: "utf8", timeout: 10_000,
        env: { ...process.env, BM_BOOTSTRAP_DATABASE_URL: urls.bootstrap,
          BM_FIRST_OWNER_EMAIL: "must-not-leak@example.invalid" }
      });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toBe("");
      expect(failed.stderr).toMatch(/^\{"status":"failed","code":"BM409","message":"First-owner enrollment failed\."\}\r?\n$/u);
      expect(failed.stderr).not.toMatch(/must-not-leak|postgresql:|bm_test_bootstrap_runtime|[0-9a-f]{8}-[0-9a-f-]{27,}/ui);
    }));

  it("keeps first-owner execution and storage behind the temporary executor boundary", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      const acl = await inspector.query<{
        public_execute: boolean; app_execute: boolean; worker_execute: boolean; queue_execute: boolean;
        observer_execute: boolean; executor_execute: boolean; executor_table_insert: boolean;
      }>(`SELECT
        has_function_privilege('public','bm.enroll_first_owner(text)','EXECUTE') AS public_execute,
        has_function_privilege('bm_app','bm.enroll_first_owner(text)','EXECUTE') AS app_execute,
        has_function_privilege('bm_worker','bm.enroll_first_owner(text)','EXECUTE') AS worker_execute,
        has_function_privilege('bm_queue_executor','bm.enroll_first_owner(text)','EXECUTE') AS queue_execute,
        COALESCE((SELECT has_function_privilege(role.oid,'bm.enroll_first_owner(text)','EXECUTE')
          FROM pg_roles role WHERE role.rolname='bm_observer'),false) AS observer_execute,
        has_function_privilege('bm_bootstrap_executor','bm.enroll_first_owner(text)','EXECUTE') AS executor_execute,
        has_table_privilege('bm_bootstrap_executor','bm.first_owner_enrollment_records','INSERT') AS executor_table_insert`);
      expect(acl.rows[0]).toEqual({ public_execute: false, app_execute: false, worker_execute: false,
        queue_execute: false, observer_execute: false, executor_execute: true, executor_table_insert: false });
      await expect(runtime.query("SELECT bm.enroll_first_owner('denied@example.invalid')")).rejects.toMatchObject({ code: "42501" });
      await expect(bootstrap.query(
        "INSERT INTO bm.first_owner_enrollment_records(id,user_id,normalized_email) VALUES('v1',gen_random_uuid(),'denied@example.invalid')"
      )).rejects.toMatchObject({ code: "42501" });
      await enrollFirstOwner(bootstrap, "allowed@example.invalid");
    }));

  it("serializes different first-owner emails and rejects incompatible or post-tenant state", () =>
    disposableDatabase(async ({ bootstrap, inspector }) => {
      const competing = await Promise.allSettled([
        enrollFirstOwner(bootstrap, "owner-a@example.invalid"),
        enrollFirstOwner(bootstrap, "owner-b@example.invalid")
      ]);
      expect(competing.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(competing.filter(result => result.status === "rejected")).toHaveLength(1);
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.first_owner_enrollment_records")).rows[0]).toEqual({ count: 1 });
    }));

  it("rejects an existing identity and any database that already has a tenant", () =>
    disposableDatabase(async ({ bootstrap, inspector }) => {
      await inspector.query(`INSERT INTO bm_auth.users(id,name,email,email_verified,status,created_at,updated_at)
        VALUES(gen_random_uuid(),'Existing','existing@example.invalid',false,'active',transaction_timestamp(),transaction_timestamp())`);
      await expect(enrollFirstOwner(bootstrap, "existing@example.invalid")).rejects.toMatchObject({ code: "BM409" });
      await inspector.query("INSERT INTO bm.tenants(id,name) VALUES(gen_random_uuid(),'Existing tenant')");
      await expect(enrollFirstOwner(bootstrap, "owner@example.invalid")).rejects.toMatchObject({ code: "BM409" });
    }));

  it("serializes first-owner enrollment against first-business bootstrap", () =>
    disposableDatabase(async ({bootstrap,inspector}) => {
      const raced=await Promise.allSettled([
        enrollFirstOwner(bootstrap,approvedInput.ownerEmail),
        bootstrapFirstBusiness(bootstrap,approvedInput)
      ]);
      expect(raced.filter(result=>result.status==="fulfilled")).toHaveLength(1);
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.first_owner_enrollment_records")).rows[0])
        .toEqual({count:1});
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenants")).rows[0]).toEqual({count:0});
    }));

  it("creates no authority before verification and atomically redeems one recipient-bound membership", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      await enrollFirstOwner(bootstrap, approvedInput.ownerEmail);
      await inspector.query("UPDATE bm_auth.users SET email_verified=true WHERE email=$1", [approvedInput.ownerEmail]);
      const business = await bootstrapFirstBusiness(bootstrap, approvedInput);
      const owner = await inspector.query<{ id: string }>("SELECT id FROM bm_auth.users WHERE email=$1", [approvedInput.ownerEmail]);
      const ownerSession = randomUUID();
      await runtime.query(
        `INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
         VALUES($1,$2,$3,transaction_timestamp()+interval '1 hour','email_otp',transaction_timestamp(),$4)`,
        [ownerSession, owner.rows[0]?.id, `owner-${randomUUID()}-synthetic-session-token`, business.tenant_id]
      );
      process.env.BETTER_AUTH_SECRET = "bm-local-synthetic-secret-change-me-0000000000000000";
      const invitation = await createEnrollmentInvitation(runtime, { sessionId: ownerSession,
        email: "NEW.User@Example.Invalid", role: "manager", expiresInHours: 1,
        idempotencyKey: "controlled-invitation-001" });
      const replay = await createEnrollmentInvitation(runtime, { sessionId: ownerSession,
        email: "NEW.User@Example.Invalid", role: "manager", expiresInHours: 1,
        idempotencyKey: "controlled-invitation-001" });
      expect(replay).toEqual(invitation);
      await expect(createEnrollmentInvitation(runtime, { sessionId: ownerSession,
        email: "NEW.User@Example.Invalid", role: "employee", expiresInHours: 1,
        idempotencyKey: "controlled-invitation-001" })).rejects.toMatchObject({ code: "BM409" });
      expect(JSON.stringify(invitation)).not.toContain("new.user@example.invalid");
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenant_memberships")).rows[0]).toEqual({ count: 1 });
      expect(await enrollmentInvitationStatus(runtime, invitation.secret)).toMatchObject({ available: true, state: "pending", intended_role: "manager" });
      expect(await enrollmentInvitationStatus(runtime, "malformed")).toEqual({ available: false, state: "unavailable" });
      const persisted = await inspector.query<{ recipient_email: string; token_hash: string }>(
        "SELECT recipient_email,token_hash FROM bm.user_enrollment_invitations WHERE id=$1", [invitation.id]
      );
      expect(persisted.rows[0]?.recipient_email).toBe("new.user@example.invalid");
      expect(persisted.rows[0]?.token_hash).not.toContain(invitation.secret);
      expect(JSON.stringify((await inspector.query(
        "SELECT details FROM bm.audit_events WHERE record_type='enrollment_invitation'"
      )).rows)).not.toMatch(/new\.user|example\.invalid|token|secret|hash/ui);
      expect(await redeemEnrollmentInvitation(runtime, ownerSession, invitation.secret, "redeem-wrong-owner-001")).toEqual({ state: "unavailable" });
      const invited = await inspector.query<{ id: string }>("SELECT id FROM bm_auth.users WHERE email='new.user@example.invalid'");
      const recipientSession = randomUUID();
      await runtime.query(
        `INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
         VALUES($1,$2,$3,transaction_timestamp()+interval '1 hour','email_otp',transaction_timestamp())`,
        [recipientSession, invited.rows[0]?.id, `recipient-${randomUUID()}-synthetic-session-token`]
      );
      expect(await redeemEnrollmentInvitation(runtime, recipientSession, invitation.secret, "redeem-unverified-001")).toEqual({ state: "unavailable" });
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenant_memberships")).rows[0]).toEqual({ count: 1 });
      await inspector.query("UPDATE bm_auth.users SET email_verified=true WHERE id=$1", [invited.rows[0]?.id]);
      const results = await Promise.all(Array.from({ length: 4 }, () => redeemEnrollmentInvitation(runtime, recipientSession, invitation.secret, "redeem-same-key-001")));
      expect(results.every(result => result.state === "redeemed")).toBe(true);
      const membership = await inspector.query<{ role: string; protected_primary: boolean }>(
        "SELECT role,protected_primary FROM bm.tenant_memberships WHERE user_id=$1", [invited.rows[0]?.id]
      );
      expect(membership.rows).toEqual([{ role: "manager", protected_primary: false }]);
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.employee_location_assignments")).rows[0]).toEqual({ count: 0 });
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.permission_grants WHERE membership_id=(SELECT id FROM bm.tenant_memberships WHERE user_id=$1)", [invited.rows[0]?.id])).rows[0]).toEqual({ count: 0 });
    }));

  it("requires the exact delegated membership-management grant rather than a role label", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      await enrollFirstOwner(bootstrap, approvedInput.ownerEmail);
      await inspector.query("UPDATE bm_auth.users SET email_verified=true WHERE email=$1",[approvedInput.ownerEmail]);
      const business=await bootstrapFirstBusiness(bootstrap,approvedInput);
      const ownerMembership=(await inspector.query<{id:string}>(
        "SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND protected_primary",[business.tenant_id]
      )).rows[0]?.id;
      expect(ownerMembership).toBeDefined();
      process.env.BETTER_AUTH_SECRET="bm-local-synthetic-secret-change-me-0000000000000000";

      for (const role of ["employee","manager","partner"] as const) {
        const userId=randomUUID(),membershipId=randomUUID(),sessionId=randomUUID();
        await inspector.query(`INSERT INTO bm_auth.users(id,name,email,email_verified,status,created_at,updated_at)
          VALUES($1,$2,$3,true,'active',transaction_timestamp(),transaction_timestamp())`,
        [userId,`Role only ${role}`,`role-only-${role}@example.invalid`]);
        await inspector.query(`INSERT INTO bm.tenant_memberships
          (tenant_id,id,user_id,role,status,protected_primary,activated_at)
          VALUES($1,$2,$3,$4,'active',false,transaction_timestamp())`,[business.tenant_id,membershipId,userId,role]);
        await runtime.query(`INSERT INTO bm_auth.sessions
          (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
          VALUES($1,$2,$3,transaction_timestamp()+interval '1 hour','email_otp',transaction_timestamp(),$4)`,
        [sessionId,userId,`role-only-${role}-${randomUUID()}`,business.tenant_id]);
        await expect(createEnrollmentInvitation(runtime,{sessionId,email:`denied-${role}@example.invalid`,role:"employee",
          expiresInHours:1,idempotencyKey:`role-only-${role}-denied`})).rejects.toMatchObject({code:"BM403"});
        if(role==="partner"||role==="manager") {
          await inspector.query(`INSERT INTO bm.permission_grants
            (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
             granted_by_membership_id,grant_source)
            VALUES($1,$2,$3,NULL,'memberships',ARRAY['manage_assignments'],ARRAY['enrollment_invitation'],false,$4,'owner_delegation')`,
          [business.tenant_id,randomUUID(),membershipId,ownerMembership]);
          await expect(createEnrollmentInvitation(runtime,{sessionId,email:`delegated-${role}@example.invalid`,role:"employee",
            expiresInHours:1,idempotencyKey:`delegated-${role}-allowed`})).resolves.toMatchObject({version:1});
        }
      }
    }));

  it("serializes revoke and rotate races against redemption without partial authority", () =>
    disposableDatabase(async ({runtime,bootstrap,inspector}) => {
      await enrollFirstOwner(bootstrap,approvedInput.ownerEmail);
      await inspector.query("UPDATE bm_auth.users SET email_verified=true WHERE email=$1",[approvedInput.ownerEmail]);
      const business=await bootstrapFirstBusiness(bootstrap,approvedInput);
      const owner=(await inspector.query<{id:string}>("SELECT id FROM bm_auth.users WHERE email=$1",[approvedInput.ownerEmail])).rows[0]?.id;
      const ownerSession=randomUUID();
      await runtime.query(`INSERT INTO bm_auth.sessions
        (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
        VALUES($1,$2,$3,transaction_timestamp()+interval '1 hour','email_otp',transaction_timestamp(),$4)`,
      [ownerSession,owner,`race-owner-${randomUUID()}`,business.tenant_id]);
      process.env.BETTER_AUTH_SECRET="bm-local-synthetic-secret-change-me-0000000000000000";

      const prepare=async(label:string) => {
        const invitation=await createEnrollmentInvitation(runtime,{sessionId:ownerSession,
          email:`race-${label}@example.invalid`,role:"employee",expiresInHours:1,idempotencyKey:`race-${label}-invitation`});
        const user=(await inspector.query<{id:string}>(
          "UPDATE bm_auth.users SET email_verified=true WHERE email=$1 RETURNING id",[`race-${label}@example.invalid`]
        )).rows[0]?.id;
        const session=randomUUID();
        await runtime.query(`INSERT INTO bm_auth.sessions
          (id,user_id,token,expires_at,auth_method,authenticated_at)
          VALUES($1,$2,$3,transaction_timestamp()+interval '1 hour','email_otp',transaction_timestamp())`,
        [session,user,`race-${label}-${randomUUID()}`]);
        return {invitation,session,user};
      };

      const revokeRace=await prepare("revoke");
      await Promise.allSettled([
        revokeEnrollmentInvitation(runtime,ownerSession,revokeRace.invitation.id,revokeRace.invitation.version,"revoke-race-key-001"),
        redeemEnrollmentInvitation(runtime,revokeRace.session,revokeRace.invitation.secret,"redeem-revoke-race-001")
      ]);
      const revokeState=(await inspector.query<{revoked:boolean;redeemed:boolean}>(`SELECT
        revoked_at IS NOT NULL AS revoked,redeemed_at IS NOT NULL AS redeemed
        FROM bm.user_enrollment_invitations WHERE id=$1`,[revokeRace.invitation.id])).rows[0];
      expect(Number(revokeState?.revoked)+Number(revokeState?.redeemed)).toBe(1);
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenant_memberships WHERE user_id=$1",[revokeRace.user])).rows[0])
        .toEqual({count:revokeState?.redeemed?1:0});

      const rotateRace=await prepare("rotate");
      await Promise.allSettled([
        rotateEnrollmentInvitation(runtime,{sessionId:ownerSession,id:rotateRace.invitation.id,
          version:rotateRace.invitation.version,expiresInHours:1,replacementSecret:newEnrollmentSecret(),idempotencyKey:"rotate-race-key-001"}),
        redeemEnrollmentInvitation(runtime,rotateRace.session,rotateRace.invitation.secret,"redeem-rotate-race-001")
      ]);
      const rotateState=(await inspector.query<{version:number;redeemed:boolean}>(`SELECT version,
        redeemed_at IS NOT NULL AS redeemed FROM bm.user_enrollment_invitations WHERE id=$1`,[rotateRace.invitation.id])).rows[0];
      expect(rotateState?.version).toBe(2);
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenant_memberships WHERE user_id=$1",[rotateRace.user])).rows[0])
        .toEqual({count:rotateState?.redeemed?1:0});

      const revokeSame=await prepare("revoke-same");
      const revokeResults=await Promise.all(Array.from({length:4},()=>revokeEnrollmentInvitation(runtime,ownerSession,
        revokeSame.invitation.id,revokeSame.invitation.version,"revoke-parallel-same-key")));
      expect(new Set(revokeResults.map(result=>JSON.stringify(result))).size).toBe(1);
      expect((await inspector.query("SELECT count(*)::int AS count FROM bm.audit_events WHERE action='enrollment.invitation.revoked' AND record_id=$1",[revokeSame.invitation.id])).rows[0]).toEqual({count:1});

      const rotateSame=await prepare("rotate-same"),replacementSecret=newEnrollmentSecret();
      const rotateInput={sessionId:ownerSession,id:rotateSame.invitation.id,version:rotateSame.invitation.version,
        expiresInHours:1,replacementSecret,idempotencyKey:"rotate-parallel-same-key"};
      const rotateResults=await Promise.all(Array.from({length:4},()=>rotateEnrollmentInvitation(runtime,rotateInput)));
      expect(new Set(rotateResults.map(result=>JSON.stringify(result))).size).toBe(1);
      expect((await enrollmentInvitationStatus(runtime,rotateSame.invitation.secret)).available).toBe(false);
      expect((await enrollmentInvitationStatus(runtime,replacementSecret)).available).toBe(true);
      await expect(rotateEnrollmentInvitation(runtime,{...rotateInput,expiresInHours:2})).rejects.toMatchObject({code:"BM409",constraint:"user_enrollment_idempotency_conflict"});

      const rotateCompeting=await prepare("rotate-competing");
      const rotateCompetition=await Promise.allSettled(["a","b"].map(label=>rotateEnrollmentInvitation(runtime,{
        sessionId:ownerSession,id:rotateCompeting.invitation.id,version:1,expiresInHours:1,
        replacementSecret:newEnrollmentSecret(),idempotencyKey:`rotate-competing-${label}`})));
      expect(rotateCompetition.filter(result=>result.status==="fulfilled")).toHaveLength(1);

      const revokeCompeting=await prepare("revoke-competing");
      const revokeCompetition=await Promise.allSettled(["a","b"].map(label=>revokeEnrollmentInvitation(runtime,
        ownerSession,revokeCompeting.invitation.id,1,`revoke-competing-${label}`)));
      expect(revokeCompetition.filter(result=>result.status==="fulfilled")).toHaveLength(1);

      const redeemCompeting=await prepare("redeem-competing");
      const redeemCompetition=await Promise.all(["a","b"].map(label=>redeemEnrollmentInvitation(runtime,
        redeemCompeting.session,redeemCompeting.invitation.secret,`redeem-competing-${label}`)));
      expect(redeemCompetition[0]).toEqual(redeemCompetition[1]);
    }));
});

const approvedInput: FirstBusinessBootstrapInput = {
  ownerEmail: "elghanaminc@gmail.com",
  legalName: "Elghanam INC.",
  displayName: "Elghanam INC.",
  locationName: "Crown Belair",
  addressText: "5901 Belair Rd, Baltimore, MD 21206",
  timezone: "America/New_York",
  currency: "USD",
  locationType: "gas_station",
  businessDayCutoff: "00:00",
  pncWindowCutoff: "22:00"
};

function databaseUrlFor(base: URL, name: string): string {
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  return url.toString();
}

async function disposableDatabase<T>(runTest: (pools: {
  readonly runtime: DatabasePool;
  readonly bootstrap: DatabasePool;
  readonly inspector: DatabasePool;
  readonly urls: {
    readonly migration: string;
    readonly runtime: string;
    readonly worker: string;
    readonly bootstrap: string;
  };
}) => Promise<T>, closeOwnedResources: () => Promise<void> = async () => {},
  verifyCleanup?: (failure: unknown) => Promise<void>): Promise<T> {
  const name = `bm051_${randomUUID().replaceAll("-", "")}_test`;
  if (!/^bm051_[a-f0-9]{32}_test$/u.test(name)) throw new Error("Unsafe disposable database name.");
  const disposableMigrationUrl = databaseUrlFor(migrationBase, name);
  const disposableRuntimeUrl = databaseUrlFor(runtimeBase, name);
  const disposableWorkerUrl = databaseUrlFor(workerBase, name);
  const disposableBootstrapUrl = databaseUrlFor(bootstrapBase, name);
  await adminPool.query(`CREATE DATABASE "${name}"`);
  const pools: DatabasePool[] = [];
  let bodyError: unknown;
  try {
    // Migration failures also own a created database and must reach cleanup.
    const migrated = spawnSync(process.execPath, [resolve("packages/database/scripts/migrate.mjs")], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, MIGRATION_DATABASE_URL: disposableMigrationUrl }
    });
    expect(migrated.status, `${migrated.stdout}\n${migrated.stderr}`).toBe(0);
    const runtime = createOwnedDatabasePool(disposableRuntimeUrl); pools.push(runtime);
    const bootstrap = createOwnedDatabasePool(disposableBootstrapUrl); pools.push(bootstrap);
    const inspector = createOwnedDatabasePool(disposableMigrationUrl); pools.push(inspector);
    return await runTest({
      runtime, bootstrap, inspector,
      urls: {
        migration: disposableMigrationUrl,
        runtime: disposableRuntimeUrl,
        worker: disposableWorkerUrl,
        bootstrap: disposableBootstrapUrl
      }
    });
  } catch (error) {
    bodyError = error;
    throw error;
  } finally {
    onTestFinished(async () => {
      const ended = await Promise.allSettled(pools.map(endOwnedDatabasePool));
      const cleanupErrors: unknown[] = ended.filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map(result => result.reason);
      let activeConnections = 0;
      let connections: unknown[] = [];
      try {
        const snapshot = await adminPool.query<{ usename: string | null; backend_type: string | null }>(
          `SELECT pid,usename,application_name,state,wait_event_type,wait_event,backend_type,backend_start,xact_start
           FROM pg_stat_activity WHERE datname=$1 ORDER BY pid`, [name]
        );
        connections = snapshot.rows;
        // Another login's backend_type is hidden without pg_read_all_stats, but
        // its public login attribution still identifies a client. Autovacuum has
        // no login and must never be classified as a leaked application client.
        activeConnections = snapshot.rows.filter(connection =>
          connection.backend_type === "client backend" || connection.usename !== null).length;
        if (activeConnections !== 0) {
          cleanupErrors.push(new Error(`Disposable bootstrap database retained ${activeConnections} connection(s).`));
        }
      } catch (error) { cleanupErrors.push(error); }
      // Preserve the failed gate snapshot before closing explicitly test-owned
      // resources omitted from the normal pool list. Never signal arbitrary PIDs.
      try { await closeOwnedResources(); } catch (error) { cleanupErrors.push(error); }
      try {
        // Match the established disposable helper: a remaining client is a real
        // cleanup failure. Retain its database rather than attempting to evict it.
        const remaining = await adminPool.query(
          `SELECT pid FROM pg_stat_activity WHERE datname=$1
           AND (backend_type='client backend' OR usename IS NOT NULL)`, [name]
        );
        if (remaining.rowCount !== 0) throw new Error("Disposable bootstrap database still has client sessions.");
        // Ordinary DROP lets PostgreSQL handle its own background workers. FORCE
        // tries to signal them and can fail with 42501 under the CI migrator role.
        await dropDisposableDatabase(adminPool, name);
      } catch (error) { cleanupErrors.push(error); }
      try {
        if ((await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount !== 0) {
          throw new Error("Disposable bootstrap database remains after cleanup.");
        }
      } catch (error) { cleanupErrors.push(error); }
      let failure: unknown;
      if (cleanupErrors.length > 0) {
        try {
          writeFileSync(resolve(cleanupEvidenceDirectory, `${name}.json`), JSON.stringify({
            database: name, activeConnections, connections, bodyError: bodyError === undefined ? null : String(bodyError),
            cleanupErrors: cleanupErrors.map(error => String(error))
          }, null, 2));
        } catch (error) { cleanupErrors.push(error); }
        failure = new AggregateError(bodyError === undefined ? cleanupErrors : [bodyError, ...cleanupErrors], "Disposable bootstrap cleanup failed.");
      }
      if (verifyCleanup) await verifyCleanup(failure);
      else if (failure !== undefined) throw failure;
    }, 60_000);
  }
}

async function counts(pool: DatabasePool): Promise<Record<string, number>> {
  const result = await pool.query<Record<string, number>>(
    `SELECT
      (SELECT count(*)::int FROM bm.tenants) AS tenants,
      (SELECT count(*)::int FROM bm.legal_entities) AS legal_entities,
      (SELECT count(*)::int FROM bm.locations) AS locations,
      (SELECT count(*)::int FROM bm.tenant_memberships) AS memberships,
      (SELECT count(*)::int FROM bm.audit_events) AS audit_events,
      (SELECT count(*)::int FROM bm.outbox_events) AS outbox_events,
      (SELECT count(*)::int FROM bm.permission_grants) AS permission_grants,
      (SELECT count(*)::int FROM bm.first_business_bootstrap_records) AS bootstrap_records`
  );
  return result.rows[0] ?? {};
}

describe("V1 first-business bootstrap", () => {
  it("keeps bootstrap authority behind the dedicated role and connection boundary", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      const acl = await inspector.query<{
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        app_select: boolean;
        app_insert: boolean;
        worker_select: boolean;
        queue_select: boolean;
        bootstrap_owner_select: boolean;
        bootstrap_owner_insert: boolean;
        bootstrap_executor_select: boolean;
        bootstrap_executor_insert: boolean;
        function_owner: string;
        public_execute: boolean;
        app_execute: boolean;
        worker_execute: boolean;
        queue_execute: boolean;
        bootstrap_execute: boolean;
        app_member: boolean;
        runtime_member: boolean;
        worker_runtime_member: boolean;
        queue_member: boolean;
        bootstrap_runtime_member: boolean;
        bootstrap_runtime_owner_member: boolean;
        app_bypassrls: boolean;
        worker_bypassrls: boolean;
      }>(
        `SELECT
          cls.relrowsecurity,
          cls.relforcerowsecurity,
          has_table_privilege('bm_app','bm.first_business_bootstrap_records','SELECT') AS app_select,
          has_table_privilege('bm_app','bm.first_business_bootstrap_records','INSERT') AS app_insert,
          has_table_privilege('bm_worker','bm.first_business_bootstrap_records','SELECT') AS worker_select,
          has_table_privilege('bm_queue_executor','bm.first_business_bootstrap_records','SELECT') AS queue_select,
          has_table_privilege('bm_bootstrap_owner','bm.first_business_bootstrap_records','SELECT') AS bootstrap_owner_select,
          has_table_privilege('bm_bootstrap_owner','bm.first_business_bootstrap_records','INSERT') AS bootstrap_owner_insert,
          has_table_privilege('bm_bootstrap_executor','bm.first_business_bootstrap_records','SELECT') AS bootstrap_executor_select,
          has_table_privilege('bm_bootstrap_executor','bm.first_business_bootstrap_records','INSERT') AS bootstrap_executor_insert,
          pg_get_userbyid(proc.proowner) AS function_owner,
          EXISTS(SELECT 1 FROM aclexplode(proc.proacl) acl WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') AS public_execute,
          has_function_privilege('bm_app','bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)','EXECUTE') AS app_execute,
          has_function_privilege('bm_worker','bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)','EXECUTE') AS worker_execute,
          has_function_privilege('bm_queue_executor','bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)','EXECUTE') AS queue_execute,
          has_function_privilege('bm_bootstrap_executor','bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)','EXECUTE') AS bootstrap_execute,
          pg_has_role('bm_app','bm_bootstrap_executor','MEMBER') AS app_member,
          pg_has_role('bm_test_runtime','bm_bootstrap_executor','MEMBER') AS runtime_member,
          pg_has_role('bm_test_worker_runtime','bm_bootstrap_executor','MEMBER') AS worker_runtime_member,
          pg_has_role('bm_queue_executor','bm_bootstrap_executor','MEMBER') AS queue_member,
          pg_has_role('bm_test_bootstrap_runtime','bm_bootstrap_executor','MEMBER') AS bootstrap_runtime_member,
          pg_has_role('bm_test_bootstrap_runtime','bm_bootstrap_owner','MEMBER') AS bootstrap_runtime_owner_member,
          app.rolbypassrls AS app_bypassrls,
          worker.rolbypassrls AS worker_bypassrls
         FROM pg_class AS cls
         JOIN pg_namespace AS ns ON ns.oid = cls.relnamespace
         JOIN pg_proc AS proc
           ON proc.oid = 'bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)'::regprocedure
         JOIN pg_roles AS app ON app.rolname = 'bm_app'
         JOIN pg_roles AS worker ON worker.rolname = 'bm_worker'
         WHERE ns.nspname = 'bm' AND cls.relname = 'first_business_bootstrap_records'`
      );
      expect(acl.rows).toEqual([{
        relrowsecurity: true,
        relforcerowsecurity: true,
        app_select: false,
        app_insert: false,
        worker_select: false,
        queue_select: false,
        bootstrap_owner_select: true,
        bootstrap_owner_insert: true,
        bootstrap_executor_select: false,
        bootstrap_executor_insert: false,
        function_owner: "bm_bootstrap_owner",
        public_execute: false,
        app_execute: false,
        worker_execute: false,
        queue_execute: false,
        bootstrap_execute: true,
        app_member: false,
        runtime_member: false,
        worker_runtime_member: false,
        queue_member: false,
        bootstrap_runtime_member: true,
        bootstrap_runtime_owner_member: false,
        app_bypassrls: false,
        worker_bypassrls: false
      }]);
      await expect(runtime.query("SELECT count(*) FROM bm.first_business_bootstrap_records"))
        .rejects.toThrow(/permission denied/u);
      const appClient = await runtime.connect();
      try {
        await appClient.query("BEGIN");
        await appClient.query("SET LOCAL ROLE bm_app");
        await expect(appClient.query(
          `SELECT bm.bootstrap_first_business(
            $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::time,$10::time
          )`,
          [
            approvedInput.ownerEmail, approvedInput.legalName, approvedInput.displayName,
            approvedInput.locationName, approvedInput.addressText, approvedInput.timezone,
            approvedInput.currency, approvedInput.locationType, approvedInput.businessDayCutoff,
            approvedInput.pncWindowCutoff
          ]
        )).rejects.toMatchObject({ code: "42501" });
      } finally {
        await appClient.query("ROLLBACK").catch(() => undefined);
        appClient.release();
      }
      expect(await counts(inspector)).toMatchObject({ tenants: 0, bootstrap_records: 0 });
      const runtimeClient = await runtime.connect();
      try {
        await runtimeClient.query("BEGIN");
        await expect(runtimeClient.query("SET LOCAL ROLE bm_bootstrap_executor"))
          .rejects.toMatchObject({ code: "42501" });
      } finally {
        await runtimeClient.query("ROLLBACK").catch(() => undefined);
        runtimeClient.release();
      }
      const bootstrapClient = await bootstrap.connect();
      try {
        await bootstrapClient.query("BEGIN");
        await bootstrapClient.query("SET LOCAL ROLE bm_bootstrap_executor");
        await expect(bootstrapClient.query(
          "INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic forbidden direct write')",
          [randomUUID()]
        )).rejects.toMatchObject({ code: "42501" });
      } finally {
        await bootstrapClient.query("ROLLBACK").catch(() => undefined);
        bootstrapClient.release();
      }
    }));

  it("rejects a temporary pg_timezone_names shadow without bootstrap effects", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail,
        name: "Elghanam Owner",
        emailVerified: true
      });

      const bootstrapClient = await bootstrap.connect();
      try {
        await bootstrapClient.query("CREATE TEMPORARY TABLE pg_timezone_names (name text)");
        await bootstrapClient.query("INSERT INTO pg_temp.pg_timezone_names (name) VALUES ('Fake/Zone')");
        await bootstrapClient.query("GRANT SELECT ON pg_temp.pg_timezone_names TO bm_bootstrap_owner");
        await bootstrapClient.query("BEGIN");
        await bootstrapClient.query("SET LOCAL ROLE bm_bootstrap_executor");
        await expect(bootstrapClient.query(
          `SELECT bm.bootstrap_first_business(
            $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::time,$10::time
          )`,
          [
            approvedInput.ownerEmail, approvedInput.legalName, approvedInput.displayName,
            approvedInput.locationName, approvedInput.addressText, "Fake/Zone",
            approvedInput.currency, approvedInput.locationType, approvedInput.businessDayCutoff,
            approvedInput.pncWindowCutoff
          ]
        )).rejects.toMatchObject({ code: "BM422" });
        await bootstrapClient.query("ROLLBACK");
        expect(await counts(inspector)).toMatchObject({
          tenants: 0,
          legal_entities: 0,
          locations: 0,
          memberships: 0,
          audit_events: 0,
          outbox_events: 0,
          bootstrap_records: 0
        });
      } finally {
        await bootstrapClient.query("ROLLBACK").catch(() => undefined);
        await bootstrapClient.query("DROP TABLE IF EXISTS pg_temp.pg_timezone_names").catch(() => undefined);
        bootstrapClient.release();
      }

      const created = await bootstrapFirstBusiness(bootstrap, approvedInput);
      expect(created.timezone).toBe("America/New_York");
      expect(await counts(inspector)).toMatchObject({
        tenants: 1,
        legal_entities: 1,
        locations: 1,
        memberships: 1,
        audit_events: 1,
        outbox_events: 1,
        bootstrap_records: 1
      });
    }));

  it("creates the approved first business once and returns the existing result for identical reruns", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      await provisionIdentity(runtime, {
        email: "unverified-owner@example.invalid",
        name: "Unverified Owner",
        emailVerified: false
      });
      await expect(bootstrapFirstBusiness(bootstrap, {
        ...approvedInput,
        ownerEmail: "unverified-owner@example.invalid"
      })).rejects.toMatchObject({ code: "BM403" });
      expect(await counts(inspector)).toMatchObject({ tenants: 0, bootstrap_records: 0 });

      const ownerId = await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail.toUpperCase(),
        name: "Elghanam Owner",
        emailVerified: true
      });
      const created = await bootstrapFirstBusiness(bootstrap, approvedInput);
      expect(created).toMatchObject({
        owner_user_id: ownerId,
        display_name: "Elghanam INC.",
        legal_name: "Elghanam INC.",
        location_name: "Crown Belair",
        location_type: "gas_station",
        timezone: "America/New_York",
        currency: "USD",
        address_recorded_as_bootstrap_metadata: "5901 Belair Rd, Baltimore, MD 21206"
      });
      const afterCreate = await counts(inspector);
      expect(afterCreate).toMatchObject({
        tenants: 1,
        legal_entities: 1,
        locations: 1,
        memberships: 1,
        audit_events: 1,
        outbox_events: 1,
        bootstrap_records: 1
      });
      const outboxEvent = await inspector.query<{
        event_type: string;
        schema_version: number;
        payload: Record<string, unknown>;
      }>(
        "SELECT event_type, schema_version, payload FROM bm.outbox_events WHERE aggregate_id = $1",
        [created.tenant_id]
      );
      expect(outboxEvent.rows).toHaveLength(1);
      expect(outboxEvent.rows[0]).toMatchObject({
        event_type: "business.bootstrap.completed.v1",
        schema_version: 1
      });
      expect(Object.keys(outboxEvent.rows[0]?.payload ?? {}).sort()).toEqual([
        "legal_entity_id",
        "location_id",
        "owner_membership_id",
        "owner_user_id",
        "tenant_id"
      ]);
      expect(outboxEvent.rows[0]?.payload).toMatchObject({
        tenant_id: created.tenant_id,
        legal_entity_id: created.legal_entity_id,
        location_id: created.location_id,
        owner_user_id: created.owner_user_id,
        owner_membership_id: created.owner_membership_id
      });
      expect(JSON.stringify(outboxEvent.rows[0]?.payload)).not.toMatch(/email|address|Elghanam|Belair/u);

      const replayed = await bootstrapFirstBusiness(bootstrap, approvedInput);
      expect(replayed).toEqual(created);
      expect(await counts(inspector)).toEqual(afterCreate);

      const ownerMembership = await inspector.query<{ role: string; protected_primary: boolean }>(
        "SELECT role, protected_primary FROM bm.tenant_memberships WHERE user_id = $1",
        [ownerId]
      );
      expect(ownerMembership.rows).toEqual([{ role: "primary_owner", protected_primary: true }]);
    }));

  it("rejects changed input and nonmatching verified users after completion without duplicating effects", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail,
        name: "Elghanam Owner",
        emailVerified: true
      });
      const created = await bootstrapFirstBusiness(bootstrap, approvedInput);
      const afterCreate = await counts(inspector);
      await expect(bootstrapFirstBusiness(bootstrap, {
        ...approvedInput,
        locationName: "Changed Crown Belair"
      })).rejects.toMatchObject({ code: "BM409" });

      await provisionIdentity(runtime, {
        email: "other-owner@example.invalid",
        name: "Other Owner",
        emailVerified: true
      });
      await expect(bootstrapFirstBusiness(bootstrap, {
        ...approvedInput,
        ownerEmail: "other-owner@example.invalid"
      })).rejects.toMatchObject({ code: "BM403" });

      expect(await bootstrapFirstBusiness(bootstrap, approvedInput)).toEqual(created);
      expect(await counts(inspector)).toEqual(afterCreate);
    }));

  it("serializes concurrent identical bootstrap attempts into one business", () =>
    disposableDatabase(async ({ runtime, bootstrap, inspector }) => {
      await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail,
        name: "Elghanam Owner",
        emailVerified: true
      });
      const results = await Promise.all(Array.from({ length: 6 }, () => bootstrapFirstBusiness(bootstrap, approvedInput)));
      expect(new Set(results.map((result) => result.tenant_id)).size).toBe(1);
      expect(new Set(results.map((result) => result.location_id)).size).toBe(1);
      expect(await counts(inspector)).toMatchObject({
        tenants: 1,
        legal_entities: 1,
        locations: 1,
        memberships: 1,
        audit_events: 1,
        outbox_events: 1,
        bootstrap_records: 1
      });
    }));

  it("prints bounded CLI success and failure output without private bootstrap identifiers", () =>
    disposableDatabase(async ({ runtime, inspector, urls }) => {
      await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail,
        name: "Elghanam Owner",
        emailVerified: true
      });
      const strongSecret = "Q6T9x2pL8vR4mN7cS3zY5wK1aD0fG2hJ9qU8rE6tP4sA1bC";
      const cliEnv = {
        Path: process.env.Path ?? process.env.PATH ?? "",
        PATH: process.env.PATH ?? process.env.Path ?? "",
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        TEMP: process.env.TEMP ?? "C:\\Windows\\Temp",
        TMP: process.env.TMP ?? "C:\\Windows\\Temp",
        BM_ENV: "staging",
        MIGRATION_DATABASE_URL: urls.migration,
        DATABASE_URL: urls.runtime,
        WORKER_DATABASE_URL: urls.worker,
        BM_BOOTSTRAP_DATABASE_URL: urls.bootstrap,
        WEB_PORT: "3000",
        WORKER_PORT: "3001",
        WORKER_POLL_INTERVAL_MS: "250",
        WORKER_ENABLED: "false",
        BETTER_AUTH_SECRET: strongSecret,
        BETTER_AUTH_URL: "https://staging.example.invalid",
        AUTH_RP_ID: "staging.example.invalid",
        AUTH_RP_ORIGIN: "https://staging.example.invalid",
        AUTH_MAIL_MODE: "external",
        AUTH_MAIL_FROM: "Laila 26 - Business Management <login@auth.laila26.com>",
        RESEND_API_KEY: "re_synthetic_test_key",
        FIRST_BUSINESS_OWNER_EMAIL: approvedInput.ownerEmail,
        FIRST_BUSINESS_LEGAL_NAME: approvedInput.legalName,
        FIRST_BUSINESS_DISPLAY_NAME: approvedInput.displayName,
        FIRST_BUSINESS_LOCATION_NAME: approvedInput.locationName,
        FIRST_BUSINESS_ADDRESS: approvedInput.addressText,
        FIRST_BUSINESS_TIMEZONE: approvedInput.timezone,
        FIRST_BUSINESS_CURRENCY: approvedInput.currency,
        FIRST_BUSINESS_LOCATION_TYPE: approvedInput.locationType,
        FIRST_BUSINESS_BUSINESS_DAY_CUTOFF: approvedInput.businessDayCutoff,
        FIRST_BUSINESS_PNC_WINDOW_CUTOFF: approvedInput.pncWindowCutoff
      };
      const completed = spawnSync(process.execPath, [resolve("scripts/bootstrap-first-business.mjs")], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 15_000,
        env: cliEnv
      });
      expect(completed.status, `${completed.stdout}\n${completed.stderr}`).toBe(0);
      expect(completed.stdout.trim()).toBe("First-business bootstrap completed.");
      expect(completed.stderr).toBe("");
      expect(completed.stdout).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|owner_user_id|owner_membership_id|tenant_id|legal_entity_id|location_id|elghanaminc|postgresql:|bm_test_bootstrap_runtime/ui);
      expect(await counts(inspector)).toMatchObject({ tenants: 1, bootstrap_records: 1 });

      const replay = spawnSync(process.execPath, [resolve("scripts/bootstrap-first-business.mjs")], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 15_000,
        env: cliEnv
      });
      expect(replay.status, `${replay.stdout}\n${replay.stderr}`).toBe(0);
      expect(replay.stdout.trim()).toBe("First-business bootstrap completed.");
      expect(await counts(inspector)).toMatchObject({ tenants: 1, bootstrap_records: 1 });

      const failed = spawnSync(process.execPath, [resolve("scripts/bootstrap-first-business.mjs")], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 15_000,
        env: { ...cliEnv, BM_BOOTSTRAP_DATABASE_URL: "" }
      });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toBe("");
      expect(failed.stderr.trim()).toBe(JSON.stringify({
        status: "failed",
        code: "BMBOOTSTRAP_CONFIG",
        message: "BM_BOOTSTRAP_DATABASE_URL is required for first-business bootstrap."
      }));
      expect(failed.stderr).not.toMatch(/postgresql:|bm_test_bootstrap_runtime|owner_user_id|owner_membership_id|tenant_id|legal_entity_id|location_id/ui);
    }));
});

it('R2 first-business bootstrap cannot bypass supported currency and rolls back every business effect',()=>
 disposableDatabase(async({bootstrap,inspector})=>{
  await enrollFirstOwner(bootstrap,approvedInput.ownerEmail);
  await inspector.query('UPDATE bm_auth.users SET email_verified=true WHERE email=$1',[approvedInput.ownerEmail]);
  const before=await counts(inspector);
  await expect(bootstrapFirstBusiness(bootstrap,{...approvedInput,currency:'EUR'})).rejects.toMatchObject({code:'BM422'});
  expect(await counts(inspector)).toEqual(before);
  expect((await inspector.query('SELECT count(*)::int n FROM bm.first_business_bootstrap_records')).rows[0]).toEqual({n:0});
 }));
