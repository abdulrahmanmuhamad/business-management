-- A later accountant view gets the earlier closed versions, made from that version's frozen owner copy
-- (post-#240 audit CP15; plan R05).
--
-- The worker copies a closed month for every view that exists when it closes (migration 194), and a view added later
-- gets a copy of the version that is closed now (migration 209). Versions that had already been reopened and closed
-- again were never copied for it, so the new accountant could not download version 1.
--
--   bm.month_copy_project(t, files, areas, rates): the owner copy's files narrowed to one view, by an explicit list of
--     what each area shows (projection 1). Summary blocks per area; payroll payouts and the payroll total only with
--     "pay"; pay rates only with rates; photos only with "receipts" and only those the view may see now
--     (bm.accountant_photo_allows); gas sales only with "sales"; changes after the last download only for the view's
--     areas. Files of areas outside the view are left out.
--   bm.month_copy_derive(): for each closed version that has since been reopened (so cannot be copied as closed any
--     more) and has a frozen owner copy, keeps each current view's missing copy as a frozen copy with
--     provenance = 'derived', the owner copy it came from (source_copy_id) and projection = 1. The worker runs it
--     before taking new copies. A version without a frozen owner copy (closed before copies began) has no source and
--     stays without a copy for that view.
--   Reading a derived copy names its source copy's fingerprint. Who may read it is checked when it is read, as before.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.month_copies DROP CONSTRAINT month_copies_provenance_check;
ALTER TABLE bm.month_copies ADD CONSTRAINT month_copies_provenance_check CHECK (provenance IN ('as_closed', 'captured_later', 'derived'));
ALTER TABLE bm.month_copies ADD COLUMN source_copy_id uuid, ADD COLUMN projection integer;
ALTER TABLE bm.month_copies ADD CONSTRAINT month_copies_derived_check
  CHECK ((provenance = 'derived') = (source_copy_id IS NOT NULL AND projection IS NOT NULL));

CREATE FUNCTION bm.month_copy_project(t uuid, files jsonb, areas text[], rates boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE result jsonb := '{}'::jsonb; s jsonb; per jsonb := '{}'::jsonb; loc text; block jsonb; pay_ok boolean := 'pay' = ANY(areas);
  photos_ok boolean := 'receipts' = ANY(areas); show_rates boolean := rates AND 'pay' = ANY(areas);
BEGIN
  -- Summary (always).
  s := files->'summary';
  IF s IS NOT NULL THEN
    FOR loc, block IN SELECT key, value FROM jsonb_each(COALESCE(s->'by_location', '{}'::jsonb)) LOOP
      block := block - (SELECT COALESCE(array_agg(k), '{}') FROM (VALUES ('sales', 'sales'), ('gallons', 'fuel'), ('fuel', 'fuel'), ('payouts', 'payouts'),
                                                                  ('ebt', 'lottery_ebt'), ('cash', 'cash')) v(k, area) WHERE NOT area = ANY(areas));
      IF block ? 'payouts' AND NOT pay_ok THEN
        block := jsonb_set(block - 'payouts', '{payouts}', ((block->'payouts') - 'pay') || jsonb_build_object('count',
          (SELECT count(*) FROM jsonb_array_elements(COALESCE(files#>'{payouts,items}', '[]'::jsonb)) i
            WHERE i->>'location_id' = loc AND i->>'purpose' <> 'Payroll')));
      END IF;
      per := per || jsonb_build_object(loc, block);
    END LOOP;
    s := jsonb_set(s, '{by_location}', per);
    s := jsonb_set(s, '{areas}', to_jsonb((SELECT array_agg(a ORDER BY a) FROM unnest(areas) a)));
    IF jsonb_typeof(s->'month') = 'object' THEN
      s := jsonb_set(s, '{month,after_download}', COALESCE((SELECT jsonb_agg(i ORDER BY o) FROM jsonb_array_elements(COALESCE(s#>'{month,after_download}', '[]'::jsonb))
        WITH ORDINALITY x(i, o) WHERE i->>'area' = ANY(areas)), '[]'::jsonb));
    END IF;
    result := result || jsonb_build_object('summary', s);
  END IF;
  IF 'sales' = ANY(areas) AND files ? 'sales' THEN result := result || jsonb_build_object('sales', files->'sales'); END IF;
  IF 'fuel' = ANY(areas) AND files ? 'fuel' THEN
    s := files->'fuel' || jsonb_build_object('sales_allowed', 'sales' = ANY(areas), 'photos_allowed', photos_ok);
    s := jsonb_set(s, '{stations}', COALESCE((SELECT jsonb_agg(CASE WHEN 'sales' = ANY(areas) THEN x ELSE jsonb_set(x, '{gas_sales}', 'null') END ORDER BY o)
      FROM jsonb_array_elements(COALESCE(s->'stations', '[]'::jsonb)) WITH ORDINALITY y(x, o)), '[]'::jsonb));
    s := jsonb_set(s, '{deliveries}', COALESCE((SELECT jsonb_agg(jsonb_set(x, '{photos}', CASE WHEN photos_ok THEN COALESCE((SELECT jsonb_agg(p ORDER BY q)
        FROM jsonb_array_elements(COALESCE(x->'photos', '[]'::jsonb)) WITH ORDINALITY z(p, q) WHERE bm.accountant_photo_allows(t, areas, (p #>> '{}')::uuid)), '[]'::jsonb)
        ELSE '[]'::jsonb END) ORDER BY o)
      FROM jsonb_array_elements(COALESCE(s->'deliveries', '[]'::jsonb)) WITH ORDINALITY y(x, o)), '[]'::jsonb));
    result := result || jsonb_build_object('fuel', s);
  END IF;
  IF 'payouts' = ANY(areas) AND files ? 'payouts' THEN
    s := files->'payouts' || jsonb_build_object('photos_allowed', photos_ok, 'pay_allowed', pay_ok);
    s := jsonb_set(s, '{items}', COALESCE((SELECT jsonb_agg(jsonb_set(x, '{photos}', CASE WHEN photos_ok THEN COALESCE((SELECT jsonb_agg(p ORDER BY q)
        FROM jsonb_array_elements(COALESCE(x->'photos', '[]'::jsonb)) WITH ORDINALITY z(p, q) WHERE bm.accountant_photo_allows(t, areas, (p #>> '{}')::uuid)), '[]'::jsonb)
        ELSE '[]'::jsonb END) ORDER BY o)
      FROM jsonb_array_elements(COALESCE(s->'items', '[]'::jsonb)) WITH ORDINALITY y(x, o) WHERE pay_ok OR x->>'purpose' <> 'Payroll'), '[]'::jsonb));
    result := result || jsonb_build_object('payouts', s);
  END IF;
  IF pay_ok AND files ? 'pay' THEN
    s := files->'pay' || jsonb_build_object('show_rates', show_rates);
    s := jsonb_set(s, '{people}', COALESCE((SELECT jsonb_agg(CASE WHEN show_rates THEN x ELSE jsonb_set(x, '{rate}', 'null') END ORDER BY o)
      FROM jsonb_array_elements(COALESCE(s->'people', '[]'::jsonb)) WITH ORDINALITY y(x, o)), '[]'::jsonb));
    result := result || jsonb_build_object('pay', s);
  END IF;
  IF 'cash' = ANY(areas) AND files ? 'cash' THEN result := result || jsonb_build_object('cash', files->'cash'); END IF;
  IF 'lottery_ebt' = ANY(areas) AND files ? 'lottery' THEN result := result || jsonb_build_object('lottery', files->'lottery'); END IF;
  RETURN result;
END $function$;
ALTER FUNCTION bm.month_copy_project(uuid, jsonb, text[], boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_project(uuid, jsonb, text[], boolean) FROM PUBLIC;

CREATE FUNCTION bm.month_copy_derive() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; projected jsonb; n integer := 0; full_key text := bm.month_copy_key(ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt'], true);
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  FOR r IN
    SELECT o.*, p.profile AS view_profile, p.areas AS view_areas, p.show_pay_rates AS view_rates
      FROM bm.month_copies o
     CROSS JOIN LATERAL bm.month_copy_profiles(o.tenant_id, o.location_id) p
     WHERE o.status = 'frozen' AND o.profile = full_key AND p.profile <> full_key
       -- Only versions that have been reopened since: the version closed now is copied as closed by the worker.
       AND o.version <= (SELECT count(*) FROM bm.month_reopenings x WHERE x.tenant_id = o.tenant_id AND x.location_id = o.location_id AND x.month = o.month)
       AND NOT EXISTS (SELECT 1 FROM bm.month_copies k WHERE k.tenant_id = o.tenant_id AND k.location_id = o.location_id AND k.month = o.month
                          AND k.version = o.version AND k.profile = p.profile)
     ORDER BY o.tenant_id, o.location_id, o.month, o.version
     LIMIT 20
  LOOP
    PERFORM set_config('app.tenant_id', r.tenant_id::text, true);
    projected := bm.month_copy_project(r.tenant_id, r.files, r.view_areas, r.view_rates);
    INSERT INTO bm.month_copies (tenant_id, location_id, month, version, reopening_id, profile, areas, show_pay_rates, closed_at, status, files, sha256,
                                 frozen_at, provisional, missing, provenance, source_copy_id, projection)
    VALUES (r.tenant_id, r.location_id, r.month, r.version, r.reopening_id, r.view_profile, r.view_areas, r.view_rates, r.closed_at, 'frozen', projected,
            encode(sha256(convert_to(projected::text, 'UTF8')), 'hex'), clock_timestamp(), r.provisional, r.missing, 'derived', r.id, 1)
    ON CONFLICT (tenant_id, location_id, month, version, profile) DO NOTHING;
    n := n + 1;
  END LOOP;
  RETURN n;
END $function$;
ALTER FUNCTION bm.month_copy_derive() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_derive() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_copy_derive() TO bm_worker;

DO $patch$
DECLARE body text; anchor text := '''provenance'', k.provenance,';
BEGIN
  body := pg_get_functiondef('bm.month_copy_read(uuid,uuid,date,integer)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected month_copy_read definition'; END IF;
  EXECUTE replace(body, anchor, anchor || ' ''projection'', k.projection,
    ''source_sha256'', (SELECT s.sha256 FROM bm.month_copies s WHERE s.tenant_id = k.tenant_id AND s.id = k.source_copy_id),');
  ALTER FUNCTION bm.month_copy_read(uuid, uuid, date, integer) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
