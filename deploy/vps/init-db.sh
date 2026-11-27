#!/usr/bin/env bash
set -euo pipefail

: "${CHINTU_MIGRATOR_PASSWORD:?Set the migrator password in postgres.env}"
: "${CHINTU_RUNTIME_PASSWORD:?Set the runtime password in postgres.env}"

psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv migrator_password CHINTU_MIGRATOR_PASSWORD
\getenv runtime_password CHINTU_RUNTIME_PASSWORD

CREATE ROLE chintu_migrator LOGIN PASSWORD :'migrator_password';
CREATE ROLE chintu_runtime LOGIN PASSWORD :'runtime_password';
CREATE DATABASE chintu OWNER chintu_migrator;
REVOKE ALL ON DATABASE chintu FROM PUBLIC;
GRANT CONNECT ON DATABASE chintu TO chintu_runtime;

\connect chintu
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO chintu_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE chintu_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO chintu_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE chintu_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO chintu_runtime;
SQL
