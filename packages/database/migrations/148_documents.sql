-- Documents (owner, 16 Nov 2026), from the approved canvas "Documents page".
--  * Every location has its own Documents, plus a Company area for files that belong to no location.
--  * Anyone at the location can open, download, upload and make folders. Anyone can rename and move, except inside a
--    locked folder (or the locked folder itself): an employee only sees such items as faded, never the reason.
--  * Managers and owners: lock, who can see, archive, unarchive, delete. "Owners only" can be set by owners and partners.
--  * Who can see: everyone / managers (managers and owners) / owners. A folder's setting covers everything inside it.
--  * Labels (who can see, locked) are sent to managers and owners only.
--  * The Company area: owners and partners manage it; others open what they may see.
--  * Any file type up to 50 MB. A file arrives in 8 MB parts (kept here until the last one) and is then stored once,
--    like evidence, under the private store. Deleting or archiving a file never removes its stored bytes.
--  * Fuel reconciliation: on the 1st of every month (first time 1 Dec 2026 for November) the worker saves last month's
--    fuel table as a PDF and an Excel file under Fuel reconciliation > year. Changed later: a new version is saved.
--  * Operations: every entry photo, by section > year > month > day. The same stored photos, not copies; read only.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.document_objects (
  tenant_id uuid NOT NULL, id uuid NOT NULL,
  storage_key text NOT NULL CHECK (storage_key ~ '^tenants/[0-9a-f-]{36}/evidence/[0-9a-f-]{36}/versions/1/original$'),
  provider_object_version text CHECK (provider_object_version IS NULL OR length(provider_object_version) BETWEEN 1 AND 200),
  byte_size bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 52428800),
  checksum_sha256 text NOT NULL CHECK (checksum_sha256 ~ '^[a-f0-9]{64}$'),
  media_type text NOT NULL CHECK (length(media_type) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id), UNIQUE (storage_key),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id)
);

CREATE TABLE bm.document_items (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid, parent_id uuid,
  kind text NOT NULL CHECK (kind IN ('folder', 'file')),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200 AND name !~ '[\x01-\x1f\x7f/\\]' AND name NOT IN ('.', '..')),
  object_id uuid,
  visibility text NOT NULL DEFAULT 'everyone' CHECK (visibility IN ('everyone', 'managers', 'owners')),
  locked boolean NOT NULL DEFAULT false,
  system text CHECK (system IN ('fuel', 'fuel_year', 'fuel_file')),
  system_key text,
  created_by uuid REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  archived_by uuid REFERENCES bm_auth.users(id), archived_at timestamptz,
  deleted_by uuid REFERENCES bm_auth.users(id), deleted_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES bm.document_items(tenant_id, id),
  FOREIGN KEY (tenant_id, object_id) REFERENCES bm.document_objects(tenant_id, id),
  CHECK ((kind = 'file') = (object_id IS NOT NULL)),
  CHECK (kind = 'folder' OR NOT locked)
);
CREATE UNIQUE INDEX document_items_name ON bm.document_items
  (tenant_id, COALESCE(location_id, '00000000-0000-0000-0000-000000000000'::uuid),
   COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX document_items_parent ON bm.document_items (tenant_id, location_id, parent_id) WHERE deleted_at IS NULL;

CREATE TABLE bm.document_uploads (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid, parent_id uuid,
  name text NOT NULL, media_type text NOT NULL, byte_size bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 52428800),
  visibility text NOT NULL CHECK (visibility IN ('everyone', 'managers', 'owners')),
  chunk_size integer NOT NULL CHECK (chunk_size > 0), chunks integer NOT NULL CHECK (chunks BETWEEN 1 AND 64),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  item_id uuid,
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE bm.document_upload_chunks (
  tenant_id uuid NOT NULL, upload_id uuid NOT NULL, part integer NOT NULL CHECK (part >= 0),
  bytes bytea NOT NULL,
  PRIMARY KEY (tenant_id, upload_id, part),
  FOREIGN KEY (tenant_id, upload_id) REFERENCES bm.document_uploads(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE bm.document_fuel_snapshots (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, month text NOT NULL CHECK (month ~ '^\d{4}-\d{2}$'),
  version integer NOT NULL CHECK (version > 0), content_hash text NOT NULL,
  pdf_item uuid, xlsx_item uuid, saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, month, version),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

DO $rls$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['document_objects', 'document_items', 'document_uploads', 'document_upload_chunks', 'document_fuel_snapshots'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON bm.%I TO bm_queue_executor', t);
  END LOOP;
END $rls$;
GRANT SELECT ON bm.evidence_objects, bm.evidence_object_versions, bm.operation_revision_evidence, bm.operation_record_revisions,
  bm.business_days, bm.pos_reports, bm.pnc_candidates, bm.fuel_ledger_delivery_photos, bm.fuel_ledger_deliveries,
  bm.ebt_entry_photos, bm.ebt_entries, bm.lottery_day_photos, bm.lottery_days, bm.fuel_ledger_starts, bm.fuel_ledger_settings,
  bm.fuel_ledger_days, bm.fuel_ledger_months, bm.locations, bm.tenant_memberships, bm.employee_location_assignments TO bm_queue_executor;
GRANT SELECT ON bm_auth.users, bm_auth.sessions TO bm_queue_executor;
GRANT INSERT ON bm.audit_events TO bm_queue_executor;

CREATE FUNCTION bm.doc_rank(v text) RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE v WHEN 'everyone' THEN 0 WHEN 'managers' THEN 1 WHEN 'owners' THEN 2 END;
$function$;

-- Who is asking, where. loc NULL = the Company area. level: 2 owner or partner, 1 manager here, 0 employee here.
-- can_write: may add to this area at all (the Company area: owners and partners only).
CREATE FUNCTION bm.doc_ctx(session_id uuid, loc uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, level integer, can_write boolean, area_name text, tz text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; r text; l record;
BEGIN
  SELECT s.selected_tenant_id AS t, s.user_id AS a, m.id AS m, m.role AS role INTO c
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id AND m.status = 'active'
   WHERE s.id = session_id AND s.selected_support_grant_id IS NULL AND s.selected_tenant_id IS NOT NULL
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Documents unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_access'; END IF;
  PERFORM set_config('app.tenant_id', c.t::text, true);
  IF loc IS NULL THEN
    RETURN QUERY SELECT c.t, c.a, CASE WHEN c.role IN ('primary_owner', 'partner') THEN 2 WHEN c.role = 'manager' THEN 1 ELSE 0 END,
      c.role IN ('primary_owner', 'partner'), 'Company'::text, 'UTC'::text;
    RETURN;
  END IF;
  SELECT x.name, x.timezone INTO l FROM bm.locations x WHERE x.tenant_id = c.t AND x.id = loc;
  IF NOT FOUND OR NOT bm.location_active_at(c.t, loc, statement_timestamp()) THEN
    RAISE EXCEPTION 'Documents unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_access';
  END IF;
  IF c.role IN ('primary_owner', 'partner') THEN r := 'owner';
  ELSE
    SELECT a.location_role INTO r FROM bm.employee_location_assignments a
     WHERE a.tenant_id = c.t AND a.employee_membership_id = c.m AND a.location_id = loc AND a.status = 'active'
       AND a.active_from <= (clock_timestamp() AT TIME ZONE l.timezone)::date
       AND (a.active_until IS NULL OR a.active_until >= (clock_timestamp() AT TIME ZONE l.timezone)::date)
     ORDER BY (a.location_role = 'manager') DESC LIMIT 1;
    IF r IS NULL THEN RAISE EXCEPTION 'Documents unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_access'; END IF;
  END IF;
  RETURN QUERY SELECT c.t, c.a, CASE WHEN r = 'owner' THEN 2 WHEN r = 'manager' AND c.role = 'manager' THEN 1 ELSE 0 END, true, l.name::text, l.timezone::text;
END $function$;

-- Every item of one area with what it inherits from the folders above it. Deleted items (and what is inside them)
-- are left out.
CREATE FUNCTION bm.doc_tree(t uuid, loc uuid)
RETURNS TABLE (id uuid, parent_id uuid, vis integer, locked_above boolean, archived boolean, archived_above boolean, depth integer, path uuid[], names text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH RECURSIVE tr AS (
    SELECT i.id, i.parent_id, bm.doc_rank(i.visibility) AS vis, false AS locked_above, i.locked AS self_locked,
           i.archived_at IS NOT NULL AS archived, false AS archived_above, 0 AS depth, ARRAY[i.id] AS path, ARRAY[i.name] AS names
      FROM bm.document_items i
     WHERE i.tenant_id = t AND i.location_id IS NOT DISTINCT FROM loc AND i.parent_id IS NULL AND i.deleted_at IS NULL
    UNION ALL
    SELECT c.id, c.parent_id, greatest(tr.vis, bm.doc_rank(c.visibility)), tr.locked_above OR tr.self_locked, c.locked,
           tr.archived OR c.archived_at IS NOT NULL, tr.archived, tr.depth + 1, tr.path || c.id, tr.names || c.name
      FROM bm.document_items c JOIN tr ON c.parent_id = tr.id
     WHERE c.tenant_id = t AND c.deleted_at IS NULL AND tr.depth < 40
  )
  SELECT tr.id, tr.parent_id, tr.vis, tr.locked_above, tr.archived, tr.archived_above, tr.depth, tr.path, tr.names FROM tr;
$function$;

CREATE FUNCTION bm.doc_audit(t uuid, loc uuid, actor uuid, action text, item uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'user', 'document.' || action, 'document_item', item, 1, COALESCE(details, '{}'::jsonb));
$function$;

-- One item as the viewer sees it. Labels only for managers and owners; employees get "frozen" instead.
CREATE FUNCTION bm.doc_json(i bm.document_items, s record, level integer, write boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE o bm.document_objects%ROWTYPE; base jsonb; kids record; frozen boolean;
BEGIN
  SELECT 0::bigint AS files, 0::bigint AS folders, NULL::timestamptz AS updated INTO kids;
  IF i.object_id IS NOT NULL THEN SELECT * INTO o FROM bm.document_objects x WHERE x.tenant_id = i.tenant_id AND x.id = i.object_id; END IF;
  IF i.kind = 'folder' THEN
    SELECT count(*) FILTER (WHERE c.kind = 'file') AS files, count(*) FILTER (WHERE c.kind = 'folder') AS folders, max(c.updated_at) AS updated
      INTO kids FROM bm.document_items c
     WHERE c.tenant_id = i.tenant_id AND c.parent_id = i.id AND c.deleted_at IS NULL AND c.archived_at IS NULL
       AND greatest(s.vis, bm.doc_rank(c.visibility)) <= level;
  END IF;
  frozen := s.locked_above OR i.locked;
  base := jsonb_build_object('id', i.id, 'kind', i.kind, 'name', i.name, 'parent_id', i.parent_id,
    'media_type', o.media_type, 'byte_size', o.byte_size,
    'created_at', bm.operations_utc_text(i.created_at), 'updated_at', bm.operations_utc_text(GREATEST(i.updated_at, COALESCE(kids.updated, i.updated_at))),
    'created_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = i.created_by),
    'files', COALESCE(kids.files, 0), 'folders', COALESCE(kids.folders, 0),
    'archived', i.archived_at IS NOT NULL, 'archived_at', bm.operations_utc_text(i.archived_at),
    'archived_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = i.archived_by),
    'system', i.system IS NOT NULL,
    'can_rename', write AND (level >= 1 OR NOT frozen), 'can_move', write AND (level >= 1 OR NOT frozen),
    'can_manage', write AND level >= 1, 'version', i.version);
  IF level >= 1 THEN
    RETURN base || jsonb_build_object('visibility', i.visibility, 'effective_visibility', (ARRAY['everyone', 'managers', 'owners'])[s.vis + 1],
      'locked', i.locked, 'in_locked', s.locked_above);
  END IF;
  RETURN base || jsonb_build_object('frozen', frozen);
END $function$;

-- A folder's contents (folder NULL = the top). archived: the archived view (managers and owners). q: search the area.
CREATE FUNCTION bm.doc_list(session_id uuid, loc uuid, folder uuid, show_archived boolean, q text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; f record; fi bm.document_items%ROWTYPE; items jsonb; crumbs jsonb := '[]'::jsonb; k integer; can_add boolean;
BEGIN
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, loc);
  IF show_archived AND ctx.level < 1 THEN RAISE EXCEPTION 'Documents unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_access'; END IF;
  can_add := ctx.can_write;
  IF folder IS NOT NULL THEN
    SELECT * INTO f FROM bm.doc_tree(ctx.tenant_id, loc) x WHERE x.id = folder;
    SELECT * INTO fi FROM bm.document_items x WHERE x.tenant_id = ctx.tenant_id AND x.id = folder;
    IF f.id IS NULL OR fi.kind <> 'folder' OR f.vis > ctx.level OR (f.archived AND NOT show_archived) THEN
      RAISE EXCEPTION 'Folder unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing';
    END IF;
    FOR k IN 1 .. cardinality(f.path) LOOP
      crumbs := crumbs || jsonb_build_object('id', f.path[k], 'name', f.names[k]);
    END LOOP;
    can_add := ctx.can_write AND NOT f.archived AND (ctx.level >= 1 OR NOT (f.locked_above OR fi.locked));
  END IF;
  IF q IS NOT NULL AND btrim(q) <> '' THEN
    SELECT COALESCE(jsonb_agg(bm.doc_json(i, s, ctx.level, ctx.can_write) || jsonb_build_object('path', array_to_string(s.names[1:cardinality(s.names) - 1], ' › '))
             ORDER BY i.kind DESC, lower(i.name)), '[]'::jsonb) INTO items
      FROM bm.doc_tree(ctx.tenant_id, loc) s JOIN bm.document_items i ON i.tenant_id = ctx.tenant_id AND i.id = s.id
     WHERE s.vis <= ctx.level AND NOT s.archived AND strpos(lower(i.name), lower(btrim(q))) > 0;
  ELSIF show_archived AND folder IS NULL THEN
    -- The archived view: the top-most archived items, with the folder they came from.
    SELECT COALESCE(jsonb_agg(bm.doc_json(i, s, ctx.level, ctx.can_write) || jsonb_build_object('from', COALESCE(s.names[cardinality(s.names) - 1], 'Documents'))
             ORDER BY i.archived_at DESC), '[]'::jsonb) INTO items
      FROM bm.doc_tree(ctx.tenant_id, loc) s JOIN bm.document_items i ON i.tenant_id = ctx.tenant_id AND i.id = s.id
     WHERE s.vis <= ctx.level AND s.archived AND NOT s.archived_above;
  ELSE
    SELECT COALESCE(jsonb_agg(bm.doc_json(i, s, ctx.level, ctx.can_write) ORDER BY i.kind DESC, lower(i.name)), '[]'::jsonb) INTO items
      FROM bm.doc_tree(ctx.tenant_id, loc) s JOIN bm.document_items i ON i.tenant_id = ctx.tenant_id AND i.id = s.id
     WHERE s.parent_id IS NOT DISTINCT FROM folder AND s.vis <= ctx.level AND (show_archived OR NOT s.archived);
  END IF;
  RETURN jsonb_build_object('area', ctx.area_name, 'level', ctx.level, 'can_add', can_add, 'manage', ctx.can_write AND ctx.level >= 1,
    'owner', ctx.level = 2, 'timezone', ctx.tz,
    'folder', CASE WHEN folder IS NULL THEN NULL ELSE bm.doc_json(fi, f, ctx.level, ctx.can_write) END,
    'crumbs', crumbs, 'items', items);
END $function$;

-- Every folder the viewer may move into (for the Move sheet). frozen: an employee cannot pick it.
CREATE FUNCTION bm.doc_folders(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; out jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, loc);
  WITH RECURSIVE ordered AS (
    SELECT s.*, i.name, i.locked, ARRAY[lower(i.name) || '/' || i.id::text] AS sort_key
      FROM bm.doc_tree(ctx.tenant_id, loc) s JOIN bm.document_items i ON i.tenant_id = ctx.tenant_id AND i.id = s.id
     WHERE i.kind = 'folder'
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', o.id, 'parent_id', o.parent_id, 'name', o.name, 'depth', o.depth,
      'frozen', ctx.level < 1 AND (o.locked_above OR o.locked)) ORDER BY o.names), '[]'::jsonb) INTO out
    FROM ordered o WHERE o.vis <= ctx.level AND NOT o.archived;
  RETURN jsonb_build_object('can_top', ctx.can_write, 'folders', out);
END $function$;

-- A name that is free in a folder: "Report.pdf", then "Report (2).pdf", "Report (3).pdf" ...
CREATE FUNCTION bm.doc_free_name(t uuid, loc uuid, parent uuid, wanted text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE stem text; ext text; candidate text := wanted; n integer := 1;
BEGIN
  stem := regexp_replace(wanted, '(\.[^.]{1,10})$', ''); ext := substr(wanted, length(stem) + 1);
  IF stem = '' THEN stem := wanted; ext := ''; END IF;
  WHILE EXISTS (SELECT 1 FROM bm.document_items i WHERE i.tenant_id = t AND i.location_id IS NOT DISTINCT FROM loc
                  AND i.parent_id IS NOT DISTINCT FROM parent AND i.deleted_at IS NULL AND lower(i.name) = lower(candidate)) LOOP
    n := n + 1; candidate := stem || ' (' || n || ')' || ext;
  END LOOP;
  RETURN candidate;
END $function$;

-- May this person put something into this folder (NULL = the top)? Returns the folder's effective visibility rank.
CREATE FUNCTION bm.doc_check_target(ctx record, loc uuid, parent uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; p bm.document_items%ROWTYPE;
BEGIN
  IF NOT ctx.can_write THEN RAISE EXCEPTION 'Only the owner adds files here' USING ERRCODE = 'BM403', CONSTRAINT = 'doc_company'; END IF;
  IF parent IS NULL THEN RETURN 0; END IF;
  SELECT * INTO p FROM bm.document_items x WHERE x.tenant_id = ctx.tenant_id AND x.id = parent;
  SELECT * INTO s FROM bm.doc_tree(ctx.tenant_id, loc) x WHERE x.id = parent;
  IF s.id IS NULL OR p.kind <> 'folder' OR s.vis > ctx.level OR s.archived THEN
    RAISE EXCEPTION 'Folder unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing';
  END IF;
  IF ctx.level < 1 AND (s.locked_above OR p.locked) THEN
    RAISE EXCEPTION 'This folder cannot take files' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_frozen';
  END IF;
  RETURN s.vis;
END $function$;

CREATE FUNCTION bm.doc_check_visibility(ctx record, v text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
BEGIN
  IF v IS NULL OR bm.doc_rank(v) IS NULL THEN RAISE EXCEPTION 'invalid' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_visibility'; END IF;
  IF bm.doc_rank(v) > 0 AND ctx.level < 1 OR bm.doc_rank(v) > ctx.level THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'doc_visibility_owner';
  END IF;
END $function$;

CREATE FUNCTION bm.doc_clean_name(n text) RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
DECLARE v text := btrim(regexp_replace(COALESCE(n, ''), '\s+', ' ', 'g'));
BEGIN
  IF length(v) NOT BETWEEN 1 AND 200 OR v ~ '[\x01-\x1f\x7f/\\]' OR v IN ('.', '..') THEN
    RAISE EXCEPTION 'invalid name' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_name';
  END IF;
  RETURN v;
END $function$;

CREATE FUNCTION bm.doc_new_folder(session_id uuid, loc uuid, parent uuid, folder_name text, visibility text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; v text := COALESCE(visibility, 'everyone'); n text := bm.doc_clean_name(folder_name); new_id uuid;
BEGIN
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, loc);
  PERFORM bm.doc_check_target(ctx, loc, parent);
  PERFORM bm.doc_check_visibility(ctx, v);
  IF EXISTS (SELECT 1 FROM bm.document_items i WHERE i.tenant_id = ctx.tenant_id AND i.location_id IS NOT DISTINCT FROM loc
               AND i.parent_id IS NOT DISTINCT FROM parent AND i.deleted_at IS NULL AND lower(i.name) = lower(n)) THEN
    RAISE EXCEPTION 'taken' USING ERRCODE = 'BM409', CONSTRAINT = 'doc_name_taken';
  END IF;
  INSERT INTO bm.document_items (tenant_id, location_id, parent_id, kind, name, visibility, created_by, updated_by)
  VALUES (ctx.tenant_id, loc, parent, 'folder', n, v, ctx.actor_id, ctx.actor_id) RETURNING document_items.id INTO new_id;
  PERFORM bm.doc_audit(ctx.tenant_id, loc, ctx.actor_id, 'folder_created', new_id, jsonb_build_object('name', n, 'visibility', v));
  RETURN jsonb_build_object('id', new_id, 'name', n);
END $function$;

-- Uploads: start, send the parts, finish (the app stores the file, then calls doc_upload_finish).
CREATE FUNCTION bm.doc_upload_start(session_id uuid, loc uuid, parent uuid, file_name text, media_type text, byte_size bigint, visibility text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; v text := COALESCE(visibility, 'everyone'); n text := bm.doc_clean_name(file_name); new_id uuid; size integer := 8388608;
  mt text := lower(btrim(COALESCE(media_type, '')));
BEGIN
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, loc);
  PERFORM bm.doc_check_target(ctx, loc, parent);
  PERFORM bm.doc_check_visibility(ctx, v);
  IF byte_size IS NULL OR byte_size < 1 OR byte_size > 52428800 THEN RAISE EXCEPTION 'too big' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_size'; END IF;
  IF mt !~ '^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$' THEN mt := 'application/octet-stream'; END IF;
  DELETE FROM bm.document_uploads u WHERE u.tenant_id = ctx.tenant_id AND u.status = 'open' AND u.created_at < clock_timestamp() - interval '1 day';
  INSERT INTO bm.document_uploads (tenant_id, location_id, parent_id, name, media_type, byte_size, visibility, chunk_size, chunks, created_by)
  VALUES (ctx.tenant_id, loc, parent, n, mt, byte_size, v, size, ((byte_size + size - 1) / size)::integer, ctx.actor_id)
  RETURNING document_uploads.id INTO new_id;
  RETURN jsonb_build_object('upload_id', new_id, 'chunk_size', size, 'chunks', ((byte_size + size - 1) / size)::integer);
END $function$;

CREATE FUNCTION bm.doc_upload_mine(session_id uuid, upload uuid) RETURNS bm.document_uploads
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE u bm.document_uploads%ROWTYPE; who record;
BEGIN
  SELECT s.selected_tenant_id AS t, s.user_id AS a INTO who FROM bm_auth.sessions s
   WHERE s.id = session_id AND s.selected_support_grant_id IS NULL AND statement_timestamp() < s.expires_at;
  IF who.t IS NULL THEN RAISE EXCEPTION 'Upload unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_upload'; END IF;
  PERFORM set_config('app.tenant_id', who.t::text, true);
  SELECT * INTO u FROM bm.document_uploads x WHERE x.tenant_id = who.t AND x.id = upload AND x.created_by = who.a;
  IF NOT FOUND THEN RAISE EXCEPTION 'Upload unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_upload'; END IF;
  RETURN u;
END $function$;

CREATE FUNCTION bm.doc_upload_part(session_id uuid, upload uuid, part_no integer, content bytea) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE u bm.document_uploads%ROWTYPE := bm.doc_upload_mine(session_id, upload); expected bigint;
BEGIN
  IF u.status <> 'open' THEN RAISE EXCEPTION 'done' USING ERRCODE = 'BM409', CONSTRAINT = 'doc_upload_done'; END IF;
  IF part_no IS NULL OR part_no < 0 OR part_no >= u.chunks THEN RAISE EXCEPTION 'part' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;
  expected := CASE WHEN part_no = u.chunks - 1 THEN u.byte_size - part_no::bigint * u.chunk_size ELSE u.chunk_size END;
  IF content IS NULL OR length(content) <> expected THEN RAISE EXCEPTION 'part' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;
  INSERT INTO bm.document_upload_chunks (tenant_id, upload_id, part, bytes) VALUES (u.tenant_id, u.id, part_no, content)
  ON CONFLICT ON CONSTRAINT document_upload_chunks_pkey DO UPDATE SET bytes = EXCLUDED.bytes;
  RETURN jsonb_build_object('status', 'received', 'part', part_no);
END $function$;

-- What the app needs to store the file: the parts must all be here. Returns tenant, size, parts.
CREATE FUNCTION bm.doc_upload_ready(session_id uuid, upload uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE u bm.document_uploads%ROWTYPE := bm.doc_upload_mine(session_id, upload); have integer;
BEGIN
  IF u.status = 'done' THEN RETURN jsonb_build_object('status', 'done', 'item_id', u.item_id); END IF;
  SELECT count(*) INTO have FROM bm.document_upload_chunks c WHERE c.tenant_id = u.tenant_id AND c.upload_id = u.id;
  IF have <> u.chunks THEN RAISE EXCEPTION 'missing parts' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;
  RETURN jsonb_build_object('status', 'ready', 'tenant_id', u.tenant_id, 'byte_size', u.byte_size, 'chunks', u.chunks, 'media_type', u.media_type);
END $function$;

CREATE FUNCTION bm.doc_upload_read(session_id uuid, upload uuid, part_no integer) RETURNS bytea
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE u bm.document_uploads%ROWTYPE := bm.doc_upload_mine(session_id, upload); b bytea;
BEGIN
  SELECT c.bytes INTO b FROM bm.document_upload_chunks c WHERE c.tenant_id = u.tenant_id AND c.upload_id = u.id AND c.part = part_no;
  IF b IS NULL THEN RAISE EXCEPTION 'missing parts' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;
  RETURN b;
END $function$;

CREATE FUNCTION bm.doc_upload_finish(session_id uuid, upload uuid, object_id uuid, storage_key text, provider_version text,
  byte_size bigint, sha256 text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE u bm.document_uploads%ROWTYPE := bm.doc_upload_mine(session_id, upload); ctx record; n text; new_id uuid;
BEGIN
  IF u.status = 'done' THEN RETURN jsonb_build_object('id', u.item_id, 'status', 'done'); END IF;
  PERFORM 1 FROM bm.document_uploads x WHERE x.tenant_id = u.tenant_id AND x.id = u.id FOR UPDATE;
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, u.location_id);
  PERFORM bm.doc_check_target(ctx, u.location_id, u.parent_id);
  IF byte_size <> u.byte_size THEN RAISE EXCEPTION 'size' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;
  INSERT INTO bm.document_objects (tenant_id, id, storage_key, provider_object_version, byte_size, checksum_sha256, media_type)
  VALUES (u.tenant_id, object_id, storage_key, provider_version, byte_size, sha256, u.media_type);
  n := bm.doc_free_name(u.tenant_id, u.location_id, u.parent_id, u.name);
  INSERT INTO bm.document_items (tenant_id, location_id, parent_id, kind, name, object_id, visibility, created_by, updated_by)
  VALUES (u.tenant_id, u.location_id, u.parent_id, 'file', n, object_id, u.visibility, ctx.actor_id, ctx.actor_id) RETURNING document_items.id INTO new_id;
  UPDATE bm.document_uploads SET status = 'done', item_id = new_id WHERE tenant_id = u.tenant_id AND document_uploads.id = u.id;
  DELETE FROM bm.document_upload_chunks c WHERE c.tenant_id = u.tenant_id AND c.upload_id = u.id;
  PERFORM bm.doc_audit(u.tenant_id, u.location_id, ctx.actor_id, 'uploaded', new_id, jsonb_build_object('name', n, 'byte_size', byte_size, 'visibility', u.visibility));
  RETURN jsonb_build_object('id', new_id, 'name', n, 'status', 'saved');
END $function$;

-- One item the viewer may change. Returns the row and its tree state.
CREATE FUNCTION bm.doc_item_for(session_id uuid, item uuid, OUT ctx_tenant uuid, OUT ctx_actor uuid, OUT ctx_level integer, OUT ctx_write boolean,
  OUT i bm.document_items, OUT s_vis integer, OUT s_locked_above boolean, OUT s_archived boolean, OUT s_archived_above boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE t uuid; ctx record; s record;
BEGIN
  SELECT x.selected_tenant_id INTO t FROM bm_auth.sessions x WHERE x.id = session_id;
  IF t IS NULL THEN RAISE EXCEPTION 'Item unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing'; END IF;
  PERFORM set_config('app.tenant_id', t::text, true);
  SELECT * INTO i FROM bm.document_items x WHERE x.tenant_id = t AND x.id = item AND x.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing'; END IF;
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, i.location_id);
  SELECT * INTO s FROM bm.doc_tree(t, i.location_id) x WHERE x.id = item;
  IF s.id IS NULL OR s.vis > ctx.level OR (s.archived AND ctx.level < 1) THEN
    RAISE EXCEPTION 'Item unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing';
  END IF;
  ctx_tenant := ctx.tenant_id; ctx_actor := ctx.actor_id; ctx_level := ctx.level; ctx_write := ctx.can_write;
  s_vis := s.vis; s_locked_above := s.locked_above; s_archived := s.archived; s_archived_above := s.archived_above;
END $function$;

CREATE FUNCTION bm.doc_rename(session_id uuid, item uuid, new_name text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; n text := bm.doc_clean_name(new_name);
BEGIN
  SELECT * INTO r FROM bm.doc_item_for(session_id, item);
  IF NOT r.ctx_write OR (r.ctx_level < 1 AND (r.s_locked_above OR (r.i).locked)) OR r.s_archived AND r.ctx_level < 1 THEN
    RAISE EXCEPTION 'frozen' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_frozen';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.document_items x WHERE x.tenant_id = r.ctx_tenant AND x.location_id IS NOT DISTINCT FROM (r.i).location_id
               AND x.parent_id IS NOT DISTINCT FROM (r.i).parent_id AND x.deleted_at IS NULL AND lower(x.name) = lower(n) AND x.id <> item) THEN
    RAISE EXCEPTION 'taken' USING ERRCODE = 'BM409', CONSTRAINT = 'doc_name_taken';
  END IF;
  UPDATE bm.document_items SET name = n, updated_by = r.ctx_actor, updated_at = clock_timestamp(), version = version + 1
   WHERE tenant_id = r.ctx_tenant AND id = item;
  PERFORM bm.doc_audit(r.ctx_tenant, (r.i).location_id, r.ctx_actor, 'renamed', item, jsonb_build_object('from', (r.i).name, 'to', n));
  RETURN jsonb_build_object('status', 'saved', 'name', n);
END $function$;

CREATE FUNCTION bm.doc_move(session_id uuid, item uuid, target uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; ctx record; s record;
BEGIN
  SELECT * INTO r FROM bm.doc_item_for(session_id, item);
  IF NOT r.ctx_write OR r.s_archived OR (r.ctx_level < 1 AND (r.s_locked_above OR (r.i).locked)) THEN
    RAISE EXCEPTION 'frozen' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_frozen';
  END IF;
  IF target IS NOT DISTINCT FROM (r.i).parent_id THEN RETURN jsonb_build_object('status', 'saved'); END IF;
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, (r.i).location_id);
  PERFORM bm.doc_check_target(ctx, (r.i).location_id, target);
  IF target IS NOT NULL THEN
    SELECT * INTO s FROM bm.doc_tree(r.ctx_tenant, (r.i).location_id) x WHERE x.id = target;
    IF item = ANY(s.path) THEN RAISE EXCEPTION 'into itself' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_move_loop'; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM bm.document_items x WHERE x.tenant_id = r.ctx_tenant AND x.location_id IS NOT DISTINCT FROM (r.i).location_id
               AND x.parent_id IS NOT DISTINCT FROM target AND x.deleted_at IS NULL AND lower(x.name) = lower((r.i).name)) THEN
    RAISE EXCEPTION 'taken' USING ERRCODE = 'BM409', CONSTRAINT = 'doc_name_taken';
  END IF;
  UPDATE bm.document_items SET parent_id = target, updated_by = r.ctx_actor, updated_at = clock_timestamp(), version = version + 1
   WHERE tenant_id = r.ctx_tenant AND id = item;
  PERFORM bm.doc_audit(r.ctx_tenant, (r.i).location_id, r.ctx_actor, 'moved', item, jsonb_build_object('from', (r.i).parent_id, 'to', target));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- Managers and owners: who can see, lock (folders), archive, unarchive, delete.
CREATE FUNCTION bm.doc_manage(session_id uuid, item uuid, action text, visibility text, locked boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; ctx record;
BEGIN
  SELECT * INTO r FROM bm.doc_item_for(session_id, item);
  IF NOT r.ctx_write OR r.ctx_level < 1 THEN RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'doc_manage'; END IF;
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, (r.i).location_id);
  IF action = 'visibility' THEN
    PERFORM bm.doc_check_visibility(ctx, visibility);
    IF bm.doc_rank((r.i).visibility) > r.ctx_level THEN RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'doc_visibility_owner'; END IF;
    UPDATE bm.document_items SET visibility = doc_manage.visibility, updated_by = r.ctx_actor, updated_at = clock_timestamp(), version = version + 1
     WHERE tenant_id = r.ctx_tenant AND id = item;
  ELSIF action = 'lock' THEN
    IF (r.i).kind <> 'folder' OR locked IS NULL THEN RAISE EXCEPTION 'invalid' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_lock'; END IF;
    UPDATE bm.document_items SET locked = doc_manage.locked, updated_by = r.ctx_actor, updated_at = clock_timestamp(), version = version + 1
     WHERE tenant_id = r.ctx_tenant AND id = item;
  ELSIF action = 'archive' THEN
    IF (r.i).archived_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'saved'); END IF;
    UPDATE bm.document_items SET archived_at = clock_timestamp(), archived_by = r.ctx_actor, version = version + 1
     WHERE tenant_id = r.ctx_tenant AND id = item;
  ELSIF action = 'unarchive' THEN
    UPDATE bm.document_items SET archived_at = NULL, archived_by = NULL, version = version + 1, updated_at = clock_timestamp()
     WHERE tenant_id = r.ctx_tenant AND id = item;
  ELSIF action = 'delete' THEN
    UPDATE bm.document_items SET deleted_at = clock_timestamp(), deleted_by = r.ctx_actor, version = version + 1
     WHERE tenant_id = r.ctx_tenant AND id = item;
  ELSE
    RAISE EXCEPTION 'invalid' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_action';
  END IF;
  PERFORM bm.doc_audit(r.ctx_tenant, (r.i).location_id, r.ctx_actor, action, item,
    jsonb_build_object('name', (r.i).name, 'visibility', visibility, 'locked', locked));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- Where a file's bytes are, for someone who may open it.
CREATE FUNCTION bm.doc_file(session_id uuid, item uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; o bm.document_objects%ROWTYPE;
BEGIN
  SELECT * INTO r FROM bm.doc_item_for(session_id, item);
  IF (r.i).kind <> 'file' THEN RAISE EXCEPTION 'Item unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing'; END IF;
  SELECT * INTO o FROM bm.document_objects x WHERE x.tenant_id = r.ctx_tenant AND x.id = (r.i).object_id;
  RETURN jsonb_build_object('tenant_id', r.ctx_tenant, 'object_id', o.id, 'object_version', 1, 'storage_key', o.storage_key,
    'provider_object_version', o.provider_object_version, 'byte_size', o.byte_size, 'sha256', o.checksum_sha256,
    'media_type', o.media_type, 'name', (r.i).name);
END $function$;

-- Operations: the photos saved with entries, by section and business date. Employees see the ones they added.
CREATE FUNCTION bm.doc_ops_photos(t uuid, loc uuid, tz text)
RETURNS TABLE (section text, business_date date, evidence_id uuid, added_by uuid, added_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT DISTINCT ON (x.section, x.evidence_id) x.section, x.business_date, x.evidence_id, e.created_by_actor_id, e.created_at
    FROM (
      SELECT 'cash'::text AS section, d.business_date, l.evidence_id
        FROM bm.operation_revision_evidence l
        JOIN bm.operation_record_revisions r ON r.tenant_id = l.tenant_id AND r.location_id = l.location_id AND r.id = l.operation_revision_id
        JOIN bm.business_days d ON d.tenant_id = r.tenant_id AND d.location_id = r.location_id AND d.id = r.business_day_id
       WHERE l.tenant_id = t AND l.location_id = loc
      UNION ALL
      SELECT 'pos', p.business_date, p.evidence_id FROM bm.pos_reports p WHERE p.tenant_id = t AND p.location_id = loc
      UNION ALL
      SELECT 'pnc', (c.submitted_at AT TIME ZONE tz)::date, c.evidence_id FROM bm.pnc_candidates c WHERE c.tenant_id = t AND c.location_id = loc
      UNION ALL
      SELECT 'fuel', min(d.business_date), p.evidence_id
        FROM bm.fuel_ledger_delivery_photos p
        JOIN bm.fuel_ledger_deliveries d ON d.tenant_id = p.tenant_id AND d.location_id = p.location_id AND d.record_id = p.record_id AND d.status = 'active'
       WHERE p.tenant_id = t AND p.location_id = loc AND p.status = 'active' GROUP BY p.evidence_id
      UNION ALL
      SELECT 'ebt', e.business_date, p.evidence_id FROM bm.ebt_entry_photos p
        JOIN bm.ebt_entries e ON e.tenant_id = p.tenant_id AND e.id = p.entry_id AND e.status = 'active'
       WHERE p.tenant_id = t AND p.location_id = loc AND p.status = 'active'
      UNION ALL
      SELECT 'lottery', d.business_date, p.evidence_id FROM bm.lottery_day_photos p
        JOIN bm.lottery_days d ON d.tenant_id = p.tenant_id AND d.id = p.day_id
       WHERE p.tenant_id = t AND p.location_id = loc AND p.status = 'active'
    ) x
    JOIN bm.evidence_objects e ON e.tenant_id = t AND e.id = x.evidence_id AND e.current_object_version IS NOT NULL
   ORDER BY x.section, x.evidence_id, x.business_date;
$function$;

-- path: '' (the sections), 'lottery', 'lottery/2026', 'lottery/2026/11', 'lottery/2026/11/14' (the photos).
CREATE FUNCTION bm.doc_ops_list(session_id uuid, loc uuid, path text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; parts text[] := CASE WHEN COALESCE(path, '') = '' THEN ARRAY[]::text[] ELSE string_to_array(path, '/') END;
  sections text[] := ARRAY['cash', 'pos', 'fuel', 'ebt', 'lottery', 'pnc']; out jsonb; y integer; m integer; d integer;
BEGIN
  IF loc IS NULL THEN RAISE EXCEPTION 'Documents unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_access'; END IF;
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, loc);
  IF cardinality(parts) > 4 OR (cardinality(parts) >= 1 AND NOT parts[1] = ANY(sections))
     OR (cardinality(parts) >= 2 AND parts[2] !~ '^\d{4}$') OR (cardinality(parts) >= 3 AND parts[3] !~ '^\d{1,2}$')
     OR (cardinality(parts) >= 4 AND parts[4] !~ '^\d{1,2}$') THEN
    RAISE EXCEPTION 'Folder unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing';
  END IF;
  y := parts[2]::integer; m := parts[3]::integer; d := parts[4]::integer;
  IF cardinality(parts) = 0 THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', s.k, 'count', s.n, 'updated', s.last) ORDER BY array_position(sections, s.k)), '[]'::jsonb) INTO out
      FROM (SELECT p.section AS k, count(*) AS n, max(p.business_date) AS last FROM bm.doc_ops_photos(ctx.tenant_id, loc, ctx.tz) p WHERE ctx.level >= 1 OR p.added_by = ctx.actor_id GROUP BY p.section) s;
  ELSIF cardinality(parts) = 1 THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', s.k::text, 'count', s.n) ORDER BY s.k DESC), '[]'::jsonb) INTO out
      FROM (SELECT extract(year FROM p.business_date)::integer AS k, count(*) AS n FROM bm.doc_ops_photos(ctx.tenant_id, loc, ctx.tz) p WHERE (ctx.level >= 1 OR p.added_by = ctx.actor_id) AND p.section = parts[1] GROUP BY 1) s;
  ELSIF cardinality(parts) = 2 THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', s.k::text, 'count', s.n) ORDER BY s.k DESC), '[]'::jsonb) INTO out
      FROM (SELECT extract(month FROM p.business_date)::integer AS k, count(*) AS n FROM bm.doc_ops_photos(ctx.tenant_id, loc, ctx.tz) p
             WHERE (ctx.level >= 1 OR p.added_by = ctx.actor_id) AND p.section = parts[1] AND extract(year FROM p.business_date) = y GROUP BY 1) s;
  ELSIF cardinality(parts) = 3 THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', s.k::text, 'count', s.n) ORDER BY s.k DESC), '[]'::jsonb) INTO out
      FROM (SELECT extract(day FROM p.business_date)::integer AS k, count(*) AS n FROM bm.doc_ops_photos(ctx.tenant_id, loc, ctx.tz) p
             WHERE (ctx.level >= 1 OR p.added_by = ctx.actor_id) AND p.section = parts[1] AND extract(year FROM p.business_date) = y AND extract(month FROM p.business_date) = m GROUP BY 1) s;
  ELSE
    SELECT COALESCE(jsonb_agg(jsonb_build_object('evidence_id', p.evidence_id, 'name', v.original_filename, 'media_type', v.media_type,
        'byte_size', v.byte_size, 'business_date', p.business_date, 'created_at', bm.operations_utc_text(p.added_at),
        'created_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = p.added_by)) ORDER BY p.added_at, p.evidence_id), '[]'::jsonb) INTO out
      FROM bm.doc_ops_photos(ctx.tenant_id, loc, ctx.tz) p
      JOIN bm.evidence_objects e ON e.tenant_id = ctx.tenant_id AND e.id = p.evidence_id
      JOIN bm.evidence_object_versions v ON v.tenant_id = e.tenant_id AND v.evidence_id = e.id AND v.object_version = e.current_object_version
     WHERE (ctx.level >= 1 OR p.added_by = ctx.actor_id) AND p.section = parts[1] AND p.business_date = make_date(y, m, d);
  END IF;
  RETURN jsonb_build_object('area', ctx.area_name, 'level', ctx.level, 'path', to_jsonb(parts), 'items', out);
END $function$;

CREATE FUNCTION bm.doc_ops_file(session_id uuid, loc uuid, evidence uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p record; v bm.evidence_object_versions%ROWTYPE;
BEGIN
  IF loc IS NULL THEN RAISE EXCEPTION 'Documents unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_access'; END IF;
  SELECT * INTO ctx FROM bm.doc_ctx(session_id, loc);
  SELECT * INTO p FROM bm.doc_ops_photos(ctx.tenant_id, loc, ctx.tz) x WHERE x.evidence_id = evidence AND (ctx.level >= 1 OR x.added_by = ctx.actor_id) LIMIT 1;
  IF p.evidence_id IS NULL THEN RAISE EXCEPTION 'Item unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'doc_missing'; END IF;
  SELECT v2.* INTO v FROM bm.evidence_objects e JOIN bm.evidence_object_versions v2 ON v2.tenant_id = e.tenant_id AND v2.evidence_id = e.id
     AND v2.object_version = e.current_object_version WHERE e.tenant_id = ctx.tenant_id AND e.id = evidence;
  RETURN jsonb_build_object('tenant_id', ctx.tenant_id, 'object_id', v.evidence_id, 'object_version', v.object_version, 'storage_key', v.storage_key,
    'provider_object_version', v.provider_object_version, 'byte_size', v.byte_size, 'sha256', v.checksum_sha256,
    'media_type', v.media_type, 'name', v.original_filename);
END $function$;

-- Worker: the fuel tables to save. One entry per location and finished month from November 2026 on that has no saved
-- copy yet, or (the last 3 months) may have changed since. as_of lets tests pick the day.
CREATE FUNCTION bm.doc_fuel_due(as_of timestamptz DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE l record; now_at timestamptz := COALESCE(as_of, clock_timestamp()); this_month date; first_month date; m date;
  out jsonb := '[]'::jsonb; last record; loc record;
BEGIN
  FOR l IN SELECT s.tenant_id, s.location_id, min(s.start_date) AS start_date FROM bm.fuel_ledger_starts s GROUP BY s.tenant_id, s.location_id LOOP
    PERFORM set_config('app.tenant_id', l.tenant_id::text, true);
    SELECT x.name, x.timezone INTO loc FROM bm.locations x WHERE x.tenant_id = l.tenant_id AND x.id = l.location_id;
    CONTINUE WHEN loc.name IS NULL OR NOT bm.location_active_at(l.tenant_id, l.location_id, now_at);
    this_month := date_trunc('month', (now_at AT TIME ZONE loc.timezone)::date)::date;
    first_month := greatest(date '2026-11-01', date_trunc('month', l.start_date)::date);
    m := first_month;
    WHILE m < this_month LOOP
      SELECT f.version, f.content_hash INTO last FROM bm.document_fuel_snapshots f
       WHERE f.tenant_id = l.tenant_id AND f.location_id = l.location_id AND f.month = to_char(m, 'YYYY-MM') ORDER BY f.version DESC LIMIT 1;
      IF last.version IS NULL OR m >= (this_month - interval '3 months')::date THEN
        out := out || jsonb_build_object('tenant_id', l.tenant_id, 'location_id', l.location_id, 'location_name', loc.name,
          'month', to_char(m, 'YYYY-MM'), 'last_version', last.version, 'last_hash', last.content_hash,
          'input', jsonb_build_object(
            'today', to_char((m + interval '1 month - 1 day')::date, 'YYYY-MM-DD'),
            'settings', jsonb_build_object('mid_mode', COALESCE((SELECT x.mid_mode FROM bm.fuel_ledger_settings x WHERE x.tenant_id = l.tenant_id AND x.location_id = l.location_id), 'none')),
            'tank_products', to_jsonb(bm.fuel_ledger_tank_products(l.tenant_id, l.location_id)),
            'starts', COALESCE((SELECT jsonb_agg(jsonb_build_object('product', x.product, 'start_date', x.start_date, 'opening', x.opening))
              FROM bm.fuel_ledger_starts x WHERE x.tenant_id = l.tenant_id AND x.location_id = l.location_id), '[]'::jsonb),
            'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('business_date', x.business_date, 'product', x.product, 'sold', x.sold,
                'closing', x.closing, 'water', x.water, 'opening_override', x.opening_override, 'delivered_override', x.delivered_override,
                'sold_override', x.sold_override) ORDER BY x.business_date, x.product)
              FROM bm.fuel_ledger_days x WHERE x.tenant_id = l.tenant_id AND x.location_id = l.location_id
               AND x.business_date < (m + interval '1 month')::date), '[]'::jsonb),
            'deliveries', COALESCE((SELECT jsonb_agg(jsonb_build_object('business_date', x.business_date, 'product', x.product, 'net', x.net)
                ORDER BY x.business_date, x.created_at, x.id)
              FROM bm.fuel_ledger_deliveries x WHERE x.tenant_id = l.tenant_id AND x.location_id = l.location_id AND x.status = 'active'
               AND x.business_date < (m + interval '1 month')::date), '[]'::jsonb),
            'explanations', COALESCE((SELECT jsonb_object_agg(x.product, x.explanation)
              FROM bm.fuel_ledger_months x WHERE x.tenant_id = l.tenant_id AND x.location_id = l.location_id AND x.month = m), '{}'::jsonb)));
      END IF;
      m := (m + interval '1 month')::date;
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('items', out);
END $function$;

-- Worker: keep a month's fuel table. files: [{object_id, storage_key, provider_object_version, byte_size, sha256, media_type, extension}].
-- Folders "Fuel reconciliation" (managers and owners) and the year are made when missing. A changed month gets "(v2)" and so on.
CREATE FUNCTION bm.doc_fuel_save(t uuid, loc uuid, month text, content_hash text, files jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE loc_name text; root uuid; yr uuid; v integer; f jsonb; title text; n text; item uuid; pdf uuid; xlsx uuid; last record;
BEGIN
  PERFORM set_config('app.tenant_id', t::text, true);
  PERFORM pg_advisory_xact_lock(hashtextextended(t::text || ':doc-fuel:' || loc::text, 148));
  SELECT x.version, x.content_hash INTO last FROM bm.document_fuel_snapshots x
   WHERE x.tenant_id = t AND x.location_id = loc AND x.month = doc_fuel_save.month ORDER BY x.version DESC LIMIT 1;
  IF last.content_hash IS NOT DISTINCT FROM content_hash THEN RETURN jsonb_build_object('status', 'unchanged'); END IF;
  v := COALESCE(last.version, 0) + 1;
  SELECT x.name INTO loc_name FROM bm.locations x WHERE x.tenant_id = t AND x.id = loc;
  SELECT i.id INTO root FROM bm.document_items i WHERE i.tenant_id = t AND i.location_id = loc AND i.system = 'fuel' AND i.deleted_at IS NULL
   ORDER BY i.created_at LIMIT 1;
  IF root IS NULL THEN
    INSERT INTO bm.document_items (tenant_id, location_id, parent_id, kind, name, visibility, system)
    VALUES (t, loc, NULL, 'folder', bm.doc_free_name(t, loc, NULL, 'Fuel reconciliation'), 'managers', 'fuel') RETURNING id INTO root;
  END IF;
  SELECT i.id INTO yr FROM bm.document_items i WHERE i.tenant_id = t AND i.location_id = loc AND i.system = 'fuel_year'
     AND i.system_key = left(doc_fuel_save.month, 4) AND i.deleted_at IS NULL ORDER BY (i.parent_id = root) DESC, i.created_at LIMIT 1;
  IF yr IS NULL THEN
    INSERT INTO bm.document_items (tenant_id, location_id, parent_id, kind, name, visibility, system, system_key)
    VALUES (t, loc, root, 'folder', bm.doc_free_name(t, loc, root, left(doc_fuel_save.month, 4)), 'everyone', 'fuel_year', left(doc_fuel_save.month, 4))
    RETURNING id INTO yr;
  END IF;
  title := loc_name || ' – Fuel reconciliation – ' || to_char(to_date(doc_fuel_save.month || '-01', 'YYYY-MM-DD'), 'FMMonth YYYY')
    || CASE WHEN v > 1 THEN ' (v' || v || ')' ELSE '' END;
  FOR f IN SELECT value FROM jsonb_array_elements(files) LOOP
    INSERT INTO bm.document_objects (tenant_id, id, storage_key, provider_object_version, byte_size, checksum_sha256, media_type)
    VALUES (t, (f->>'object_id')::uuid, f->>'storage_key', f->>'provider_object_version', (f->>'byte_size')::bigint, f->>'sha256', f->>'media_type');
    n := bm.doc_free_name(t, loc, yr, title || '.' || (f->>'extension'));
    INSERT INTO bm.document_items (tenant_id, location_id, parent_id, kind, name, object_id, visibility, system, system_key)
    VALUES (t, loc, yr, 'file', n, (f->>'object_id')::uuid, 'everyone', 'fuel_file', doc_fuel_save.month) RETURNING id INTO item;
    IF f->>'extension' = 'pdf' THEN pdf := item; ELSE xlsx := item; END IF;
  END LOOP;
  INSERT INTO bm.document_fuel_snapshots (tenant_id, location_id, month, version, content_hash, pdf_item, xlsx_item)
  VALUES (t, loc, doc_fuel_save.month, v, content_hash, pdf, xlsx);
  RETURN jsonb_build_object('status', 'saved', 'version', v);
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.doc_rank(text)', 'bm.doc_ctx(uuid,uuid)', 'bm.doc_tree(uuid,uuid)', 'bm.doc_audit(uuid,uuid,uuid,text,uuid,jsonb)',
    'bm.doc_json(bm.document_items,record,integer,boolean)', 'bm.doc_free_name(uuid,uuid,uuid,text)', 'bm.doc_check_target(record,uuid,uuid)',
    'bm.doc_check_visibility(record,text)', 'bm.doc_clean_name(text)', 'bm.doc_upload_mine(uuid,uuid)', 'bm.doc_item_for(uuid,uuid)',
    'bm.doc_ops_photos(uuid,uuid,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.doc_list(uuid,uuid,uuid,boolean,text)', 'bm.doc_folders(uuid,uuid)', 'bm.doc_new_folder(uuid,uuid,uuid,text,text)',
    'bm.doc_upload_start(uuid,uuid,uuid,text,text,bigint,text)', 'bm.doc_upload_part(uuid,uuid,integer,bytea)', 'bm.doc_upload_ready(uuid,uuid)',
    'bm.doc_upload_read(uuid,uuid,integer)', 'bm.doc_upload_finish(uuid,uuid,uuid,text,text,bigint,text)', 'bm.doc_rename(uuid,uuid,text)',
    'bm.doc_move(uuid,uuid,uuid)', 'bm.doc_manage(uuid,uuid,text,text,boolean)', 'bm.doc_file(uuid,uuid)', 'bm.doc_ops_list(uuid,uuid,text)',
    'bm.doc_ops_file(uuid,uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.doc_fuel_due(timestamptz)', 'bm.doc_fuel_save(uuid,uuid,text,text,jsonb)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_worker', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
