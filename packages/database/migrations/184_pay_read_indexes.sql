-- Station fixes PR 8 (owner, 24 Nov 2026): Home speed.
--
--   Measured on staging (24 Nov 2026): the team Pay read took 150–470 ms per store for only 2–5 people, while every
--   other Home read took about 100 ms (mostly the network). Pay works one person at a time, and for each person it
--   looks up their clock records, their payments and their advances by person. None of those tables had an index by
--   person, so each look-up read the whole business's rows. These indexes let each look-up go straight to the
--   person's rows. Nothing is calculated differently: the same rows are found, only faster.

CREATE INDEX IF NOT EXISTS time_logs_by_person ON bm.time_logs (tenant_id, employee_location_assignment_id);
CREATE INDEX IF NOT EXISTS payroll_payment_allocations_by_person
  ON bm.payroll_payment_allocations (tenant_id, employee_location_assignment_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS payroll_advances_by_person ON bm.payroll_advances (tenant_id, employee_location_assignment_id);
