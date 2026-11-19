-- A manager can change and end the assignment of someone who also works at other stores (owner, 18 Nov 2026).
--
-- Until now the Manage access panel's lists for a manager (page_location_access_setup, members and assignments)
-- left out anyone with an active assignment at another store. A person invited to Dolfield and then added to
-- Liberty and Park Circle disappeared from all three lists, so the panel treated each store as "no assignment
-- yet", offered to create one, and the server refused: "This person already works at this location. Change their
-- existing assignment instead." The manager could not end the Dolfield assignment.
--
-- Now a manager sees, at a store they run, every person with an assignment at that store, even when the person
-- also works elsewhere. They see and change only the record at that store; the server checks for the record
-- and the store (changeLocationAssignment) are unchanged, and the other stores' records are untouched.
-- Append-only: the function is patched at its exact anchor, which must occur twice (members and assignments).

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE original text; definition text;
  anchor text := 'NOT EXISTS (
              SELECT 1 FROM bm.employee_location_assignments AS other_assignment
               WHERE other_assignment.tenant_id = membership.tenant_id
                 AND other_assignment.employee_membership_id = membership.id
                 AND other_assignment.location_id <> requested_location_id
                 AND other_assignment.status = ''active''
                 AND other_assignment.active_from <=
                     (statement_timestamp() AT TIME ZONE location_timezone)::date
                 AND (other_assignment.active_until IS NULL OR other_assignment.active_until >=
                     (statement_timestamp() AT TIME ZONE location_timezone)::date)
            )';
BEGIN
  original := pg_get_functiondef('bm.page_location_access_setup(uuid,uuid,text,uuid,integer)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 2 THEN
    RAISE EXCEPTION 'Unexpected page_location_access_setup definition';
  END IF;
  definition := replace(original, anchor, 'TRUE /* 158: people who also work at other stores are listed */');
  EXECUTE definition;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
