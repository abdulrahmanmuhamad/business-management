-- MG-02 R4 security remediation. Migrations 001-017 remain immutable.
-- Delivery claim state is an internal worker capability boundary; the business
-- runtime only creates deliveries and has no production delivery-read caller.

REVOKE SELECT ON bm.outbox_deliveries FROM bm_app, PUBLIC;

-- Remove any explicit per-column read ACL that could survive the table-level
-- revoke in a drifted 001-017 database. Future columns remain unreadable
-- because bm_app has no table-wide SELECT grant.
REVOKE SELECT (
  tenant_id,
  event_id,
  consumer,
  status,
  attempt_count,
  available_at,
  locked_at,
  processed_at,
  last_error,
  max_attempts,
  failed_at,
  quarantined_at,
  lease_token,
  lease_expires_at,
  claimed_by_service
) ON bm.outbox_deliveries FROM bm_app, PUBLIC;
