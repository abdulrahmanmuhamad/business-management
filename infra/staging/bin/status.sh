#!/usr/bin/env bash
# TEMPORARY read-only diagnosis (17 Nov 2026, owner approved): why manager access disappears. Not for merge.
set -Eeuo pipefail
export BM_RELEASE_FILE=/opt/laila26/releases/candidate-e68c6e885a374227891da15a93542e5b57a0e488.env
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
compose exec -T postgres sh -c 'psql -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -P pager=off' <<'SQL'
BEGIN READ ONLY;
\echo === memberships (non-owner)
SELECT left(m.id::text,8) AS mid, split_part(u.name,' ',1) AS first_name, m.role, m.status, m.version, to_char(m.updated_at,'MM-DD HH24:MI:SS.US') AS updated
  FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id=m.user_id WHERE m.role <> 'primary_owner' ORDER BY m.role, u.name;
\echo === assignments of managers and people whose role changed
SELECT left(a.employee_membership_id::text,8) AS mid, left(a.location_id::text,8) AS loc, a.location_role, a.status, a.active_from, a.active_until, a.version, to_char(a.updated_at,'MM-DD HH24:MI:SS.US') AS updated
  FROM bm.employee_location_assignments a JOIN bm.tenant_memberships m ON m.id=a.employee_membership_id
 WHERE m.role IN ('manager','partner') OR a.location_role='manager' ORDER BY 1,2,a.updated_at;
\echo === grants of managers (active and revoked, newest first)
SELECT left(g.membership_id::text,8) AS mid, left(g.location_id::text,8) AS loc, g.feature, array_to_string(g.actions,',') AS actions, g.grant_source, g.operations_preset AS preset, g.assignment_default AS dflt,
       to_char(g.created_at,'MM-DD HH24:MI:SS') AS created, to_char(g.revoked_at,'MM-DD HH24:MI:SS') AS revoked, g.starts_at, g.ends_at
  FROM bm.permission_grants g JOIN bm.tenant_memberships m ON m.id=g.membership_id
 WHERE m.role = 'manager' ORDER BY 1, g.created_at DESC LIMIT 120;
\echo === audit trail for managers (last 60)
SELECT to_char(e.recorded_at,'MM-DD HH24:MI:SS') AS at, e.action, e.record_type, e.actor_kind, coalesce(e.service_principal,'') AS svc, left(e.record_id::text,8) AS rec, left(coalesce(e.details::text,''),140) AS details
  FROM bm.audit_events e
 WHERE e.record_type IN ('access','membership','location_assignment','permission_grant','permission')
    OR e.action LIKE 'membership.%' OR e.action LIKE 'permission.%' OR e.action LIKE 'location_assignment.%'
 ORDER BY e.recorded_at DESC LIMIT 60;
\echo === migrations
SELECT name FROM bm.schema_migrations ORDER BY name DESC LIMIT 3;
ROLLBACK;
SQL
echo "Diagnosis done."
