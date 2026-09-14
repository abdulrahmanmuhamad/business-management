-- PostgreSQL regular-expression repetition counts are bounded below the
-- provider-key length cap. Keep length validation separate from character
-- validation so valid private keys above that regex engine bound remain usable.
ALTER TABLE bm.evidence_object_versions
  DROP CONSTRAINT evidence_object_versions_storage_key_check1;

ALTER TABLE bm.evidence_object_versions
  ADD CONSTRAINT evidence_object_versions_storage_key_characters
  CHECK (storage_key ~ '^[A-Za-z0-9][A-Za-z0-9/_=.+-]*$');
