-- PR #59: tenant/location/schedule values are correlated. Independent estimates
-- selected a bitmap + sort that read 2,000 rows for a 100-row first page on
-- PostgreSQL 18.6. Teach ANALYZE that correlation; keep all keyset indexes and
-- queries unchanged. Migrations 001-073 remain immutable.
CREATE STATISTICS bm.shift_assignments_scope_statistics (dependencies, mcv)
  ON tenant_id, location_id, schedule_version_id, state
  FROM bm.shift_assignments;

-- Populate the new object for existing installations immediately. Subsequent
-- automatic/manual ANALYZE maintains it along with ordinary table statistics.
ANALYZE bm.shift_assignments;
