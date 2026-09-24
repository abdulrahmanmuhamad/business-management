-- BM-015 employee-location creation capability repair. Forward-only; 001-040 remain unchanged.
-- The SECURITY DEFINER command is owned by bm_queue_executor, which already has
-- the matching forced-RLS policy. It needs INSERT only for its fixed assignment
-- statement; application, worker, login, and PUBLIC roles receive no new access.
GRANT INSERT ON bm.employee_location_assignments TO bm_queue_executor;
