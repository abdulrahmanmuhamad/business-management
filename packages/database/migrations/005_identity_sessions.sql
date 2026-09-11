CREATE SCHEMA bm_auth;

CREATE TABLE bm_auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(btrim(email)) > 3),
  email_verified boolean NOT NULL DEFAULT false,
  image text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE bm_auth.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE CHECK (length(token) >= 32),
  expires_at timestamptz NOT NULL,
  ip_address text,
  user_agent text,
  auth_method text NOT NULL DEFAULT 'unknown' CHECK (auth_method IN ('unknown', 'email_otp', 'passkey')),
  authenticated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  selected_tenant_id uuid REFERENCES bm.tenants(id),
  selected_support_grant_id uuid,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE INDEX sessions_user_id_idx ON bm_auth.sessions(user_id);
CREATE INDEX sessions_expires_at_idx ON bm_auth.sessions(expires_at);

CREATE TABLE bm_auth.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (provider_id, account_id)
);

CREATE INDEX accounts_user_id_idx ON bm_auth.accounts(user_id);

CREATE TABLE bm_auth.verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE INDEX verifications_identifier_idx ON bm_auth.verifications(identifier);

CREATE TABLE bm_auth.passkeys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE CASCADE,
  name text,
  public_key text NOT NULL,
  credential_id text NOT NULL UNIQUE,
  counter integer NOT NULL DEFAULT 0 CHECK (counter >= 0),
  device_type text NOT NULL,
  backed_up boolean NOT NULL,
  transports text,
  aaguid text,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE INDEX passkeys_user_id_idx ON bm_auth.passkeys(user_id);

CREATE TABLE bm_auth.platform_administrators (
  user_id uuid PRIMARY KEY REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE bm_auth.security_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid REFERENCES bm_auth.users(id) ON DELETE SET NULL,
  subject_user_id uuid REFERENCES bm_auth.users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (length(btrim(action)) > 0),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TRIGGER security_events_immutable
BEFORE UPDATE OR DELETE ON bm_auth.security_events
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

GRANT USAGE ON SCHEMA bm_auth TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.users TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.sessions TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.accounts TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.verifications TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.passkeys TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT, UPDATE ON bm_auth.platform_administrators TO bm_runtime, bm_test_runtime;
GRANT SELECT, INSERT ON bm_auth.security_events TO bm_runtime, bm_test_runtime;
