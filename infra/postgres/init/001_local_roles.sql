SELECT 'CREATE ROLE bm_dev LOGIN PASSWORD ''bm_dev'' CREATEDB CREATEROLE'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_dev')\gexec

SELECT 'CREATE ROLE bm_test LOGIN PASSWORD ''bm_test'' CREATEDB CREATEROLE'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_test')\gexec

SELECT 'CREATE ROLE bm_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_app')\gexec

SELECT 'CREATE ROLE bm_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_worker')\gexec

SELECT 'CREATE ROLE bm_queue_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_queue_executor')\gexec

SELECT 'CREATE ROLE bm_bootstrap_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_bootstrap_owner')\gexec

SELECT 'CREATE ROLE bm_bootstrap_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_bootstrap_executor')\gexec

SELECT 'CREATE ROLE bm_runtime LOGIN PASSWORD ''bm_runtime'' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_runtime')\gexec

SELECT 'CREATE ROLE bm_test_runtime LOGIN PASSWORD ''bm_test_runtime'' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_test_runtime')\gexec

SELECT 'CREATE ROLE bm_worker_runtime LOGIN PASSWORD ''bm_worker_runtime'' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_worker_runtime')\gexec

SELECT 'CREATE ROLE bm_test_worker_runtime LOGIN PASSWORD ''bm_test_worker_runtime'' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_test_worker_runtime')\gexec

SELECT 'CREATE ROLE bm_bootstrap_runtime LOGIN PASSWORD ''bm_bootstrap_runtime'' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_bootstrap_runtime')\gexec

SELECT 'CREATE ROLE bm_test_bootstrap_runtime LOGIN PASSWORD ''bm_test_bootstrap_runtime'' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'bm_test_bootstrap_runtime')\gexec

GRANT bm_app TO bm_runtime, bm_test_runtime;
GRANT bm_worker TO bm_worker_runtime, bm_test_worker_runtime;
GRANT bm_queue_executor TO bm_dev, bm_test;
GRANT bm_bootstrap_owner TO bm_dev, bm_test;
GRANT bm_bootstrap_executor TO bm_bootstrap_runtime, bm_test_bootstrap_runtime;

SELECT 'CREATE DATABASE bm_dev OWNER bm_dev'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'bm_dev')\gexec

SELECT 'CREATE DATABASE bm_test OWNER bm_test'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'bm_test')\gexec

-- Development/isolated CI only. Refuse unexpected privileges or ownership;
-- never silently rotate passwords, demote roles, or transfer database ownership.
DO $bootstrap$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'bm_app', 'bm_worker', 'bm_queue_executor', 'bm_bootstrap_owner', 'bm_bootstrap_executor',
    'bm_runtime', 'bm_test_runtime', 'bm_worker_runtime', 'bm_test_worker_runtime',
    'bm_bootstrap_runtime', 'bm_test_bootstrap_runtime'
  ] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = role_name AND
      (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolinherit OR rolreplication)) THEN
      RAISE EXCEPTION 'Unsafe existing local runtime role; inspect privileges before continuing';
    END IF;
    IF pg_has_role(role_name, 'bm_dev', 'MEMBER') OR pg_has_role(role_name, 'bm_test', 'MEMBER') OR
       pg_has_role(role_name, 'bm_local_admin', 'MEMBER') THEN
      RAISE EXCEPTION 'Runtime must not inherit or assume a local administrative role';
    END IF;
  END LOOP;
  IF pg_has_role('bm_runtime', 'bm_worker', 'MEMBER') OR
     pg_has_role('bm_test_runtime', 'bm_worker', 'MEMBER') OR
     pg_has_role('bm_worker_runtime', 'bm_app', 'MEMBER') OR
     pg_has_role('bm_test_worker_runtime', 'bm_app', 'MEMBER') OR
     pg_has_role('bm_runtime', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_test_runtime', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker_runtime', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_test_worker_runtime', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_app', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_queue_executor', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_runtime', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_test_runtime', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_worker_runtime', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_test_worker_runtime', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_bootstrap_runtime', 'bm_bootstrap_owner', 'MEMBER') OR
     pg_has_role('bm_test_bootstrap_runtime', 'bm_bootstrap_owner', 'MEMBER') OR
     pg_has_role('bm_bootstrap_runtime', 'bm_app', 'MEMBER') OR
     pg_has_role('bm_test_bootstrap_runtime', 'bm_app', 'MEMBER') OR
     pg_has_role('bm_bootstrap_runtime', 'bm_worker', 'MEMBER') OR
     pg_has_role('bm_test_bootstrap_runtime', 'bm_worker', 'MEMBER') OR
     pg_has_role('bm_bootstrap_runtime', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_test_bootstrap_runtime', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'Business and worker database authority must remain structurally separate';
  END IF;
  IF EXISTS (SELECT FROM pg_database WHERE
    (datname = 'bm_dev' AND datdba <> 'bm_dev'::regrole) OR
    (datname = 'bm_test' AND datdba <> 'bm_test'::regrole)) THEN
    RAISE EXCEPTION 'Unexpected local database owner; no automatic ownership transfer';
  END IF;
END
$bootstrap$;
