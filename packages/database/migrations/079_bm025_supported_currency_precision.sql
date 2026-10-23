-- BM-025A R2: the current Operations entry/display path supports only USD/2.
-- Fail closed; no conversion, scale repair or historical rewrite is performed.
LOCK TABLE bm.locations IN ACCESS EXCLUSIVE MODE;
SET LOCAL ROLE bm_queue_executor;
DO $preflight$
BEGIN
 IF EXISTS(SELECT 1 FROM bm.locations WHERE currency <> 'USD' OR currency_precision <> 2)
 OR EXISTS(SELECT 1 FROM bm.idempotency_records WHERE operation IN ('location.create','location.settings') AND response IS NOT NULL
   AND (response->>'currency' IS DISTINCT FROM 'USD'
     OR operation='location.settings' AND response->>'currency_precision' IS DISTINCT FROM '2'))
 OR EXISTS(SELECT 1 FROM bm.business_days WHERE currency_snapshot <> 'USD' OR currency_precision_snapshot <> 2)
 OR EXISTS(SELECT 1 FROM bm.location_settings_revisions WHERE snapshot->>'currency' IS DISTINCT FROM 'USD'
   OR snapshot->>'currency_precision' IS DISTINCT FROM '2') THEN
  RAISE EXCEPTION 'BM-025A R2 upgrade blocked: unsupported current or historical currency/precision configuration'
   USING ERRCODE='BM422', HINT='Inspect bm.locations, bm.business_days, bm.location_settings_revisions and location command replay responses with authorized operator access. Preserve original money and snapshots. Obtain an explicit reviewed remediation plan; do not relabel, rescale, convert or delete history. Supported runtime configuration is USD with precision 2.';
 END IF;
END $preflight$;
RESET ROLE;
-- Bootstrap provenance is private to its separate owner, including old replay input.
SET LOCAL ROLE bm_bootstrap_owner;
DO $bootstrap_preflight$
BEGIN
 IF EXISTS(SELECT 1 FROM bm.first_business_bootstrap_records
   WHERE requested_currency <> 'USD' OR requested_currency_precision <> 2) THEN
  RAISE EXCEPTION 'BM-025A R2 upgrade blocked: unsupported historical bootstrap currency/precision'
   USING ERRCODE='BM422', HINT='Inspect bm.first_business_bootstrap_records with authorized operator access. Preserve original configuration and money. Obtain an explicit reviewed remediation plan; do not relabel, rescale, convert or delete history.';
 END IF;
END $bootstrap_preflight$;
RESET ROLE;
ALTER TABLE bm.locations ADD CONSTRAINT locations_supported_currency_precision CHECK(currency='USD' AND currency_precision=2);
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.enforce_location_money_configuration() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
BEGIN
 IF NEW.currency IS DISTINCT FROM 'USD' OR NEW.currency_precision IS DISTINCT FROM 2 THEN
  RAISE EXCEPTION 'Unsupported location currency/precision; current application requires USD precision 2' USING ERRCODE='BM422';
 END IF;
 RETURN NEW;
END $guard$;
ALTER FUNCTION bm.enforce_location_money_configuration() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.enforce_location_money_configuration() FROM PUBLIC,bm_app,bm_worker;
CREATE TRIGGER locations_supported_money_configuration BEFORE INSERT OR UPDATE OF currency,currency_precision ON bm.locations
 FOR EACH ROW EXECUTE FUNCTION bm.enforce_location_money_configuration();
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
