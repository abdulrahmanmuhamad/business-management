import { randomUUID } from "node:crypto";
import {
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction,
  type DatabasePool
} from "@bm/database";

interface PosMigrationTenant {
  readonly tenantId: string;
  readonly locations: readonly [string, string, string];
  readonly owner: { readonly userId: string; readonly sessionId: string };
}

// Keep the populated-075 setup database-only so Vitest resolves source before build.
export async function createPosMigrationTenant(pool: DatabasePool, label: string): Promise<PosMigrationTenant> {
  const tenantId = randomUUID(), legalEntityId = randomUUID();
  const locations = [randomUUID(), randomUUID(), randomUUID()] as const;
  await createTenantFoundation(pool, {
    tenantId, tenantName: `${label} tenant`, legalEntityId, legalEntityName: `${label} entity`,
    locationId: locations[0], locationName: `${label} location A`, locationType: "gas_station",
    timezone: "UTC", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "00:00:00"
  });
  await withTenantTransaction(pool, tenantId, client => client.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$4,$5,'gas_station','UTC','USD',2,'22:00','00:00'),
            ($1,$3,$4,$6,'restaurant','UTC','USD',2,'22:00','00:00')`,
    [tenantId, locations[1], locations[2], legalEntityId, `${label} location B`, `${label} location C`]
  ));
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.invalid`, name: `${label} owner`, emailVerified: true
  });
  await provisionTenantPrimaryOwner(pool, tenantId, userId);
  const sessionId = randomUUID();
  const sessionToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,
        selected_tenant_id,selected_support_grant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',
             'passkey',statement_timestamp(),$4,NULL)`,
    [sessionId, userId, sessionToken, tenantId]
  );
  return { tenantId, locations, owner: { userId, sessionId } };
}

// Match the E2E helper's clean operational POS metadata without loading Playwright.
export async function createPosMigrationEvidence(
  inspector: DatabasePool, target: PosMigrationTenant, locationId: string
): Promise<string> {
  const evidenceId = randomUUID(), client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(
      `INSERT INTO bm.evidence_objects
         (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,
          current_object_version,created_by_actor_id)
       VALUES ($1,$2,$3,'pos_report','manual_upload','operational','clean',1,$4)`,
      [target.tenantId, evidenceId, locationId, target.owner.userId]
    );
    await client.query(
      `INSERT INTO bm.evidence_object_versions
         (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
          checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,1,'evidence.pdf','application/pdf',32,$3,'local_private',$4,$5)`,
      [target.tenantId, evidenceId, "b".repeat(64),
        `tenants/${target.tenantId}/evidence/${evidenceId}/versions/1/original`, target.owner.userId]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return evidenceId;
}
