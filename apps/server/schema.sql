BEGIN;
CREATE SCHEMA IF NOT EXISTS mp;
CREATE TABLE IF NOT EXISTS mp.users (
  login text PRIMARY KEY, salt bytea NOT NULL, verifier bytea NOT NULL
);
CREATE TABLE IF NOT EXISTS mp.devices (
  id uuid PRIMARY KEY, login text NOT NULL REFERENCES mp.users,
  digest text NOT NULL UNIQUE, name text NOT NULL, address inet NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','revoked')),
  requested_at timestamptz NOT NULL DEFAULT now(), changed_at timestamptz, last_seen timestamptz
);
CREATE TABLE IF NOT EXISTS mp.access_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  happened_at timestamptz NOT NULL DEFAULT now(), address inet,
  device_id uuid REFERENCES mp.devices, event text NOT NULL
);
CREATE TABLE IF NOT EXISTS mp.imports (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  generated_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  checksum text NOT NULL, row_count int NOT NULL,
  UNIQUE(generated_at,checksum)
);
CREATE TABLE IF NOT EXISTS mp.funnel_versions (
  day date NOT NULL, nm_id bigint NOT NULL, generated_at timestamptz NOT NULL,
  import_id bigint NOT NULL REFERENCES mp.imports,
  sku text NOT NULL, title text NOT NULL, brand text NOT NULL, metrics jsonb NOT NULL,
  PRIMARY KEY(day,nm_id,generated_at)
);
CREATE OR REPLACE VIEW mp.funnel_current AS
  SELECT DISTINCT ON (day,nm_id) * FROM mp.funnel_versions ORDER BY day,nm_id,generated_at DESC;

ALTER TABLE mp.users ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
ALTER TABLE mp.access_log ADD COLUMN IF NOT EXISTS subject text;
CREATE TABLE IF NOT EXISTS mp.network (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  host inet NOT NULL, port int NOT NULL CHECK (port BETWEEN 1 AND 65535),
  allowed text[] NOT NULL
);
CREATE TABLE IF NOT EXISTS mp.listener (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  host inet NOT NULL, port int NOT NULL, allowed text[] NOT NULL,
  online boolean NOT NULL, seen timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mp.imports ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'funnel';
ALTER TABLE mp.imports ADD COLUMN IF NOT EXISTS filename text;
CREATE TABLE IF NOT EXISTS mp.wb_versions (
  source text NOT NULL CHECK(source IN ('ads','prices','wb','fbs')),
  day date NOT NULL, nm_id bigint NOT NULL, dimensions text NOT NULL,
  generated_at timestamptz NOT NULL, import_id bigint NOT NULL REFERENCES mp.imports,
  payload jsonb NOT NULL,
  PRIMARY KEY(source,day,nm_id,dimensions,generated_at)
);
CREATE OR REPLACE VIEW mp.ad_current AS
  SELECT DISTINCT ON (day,nm_id,dimensions) * FROM mp.wb_versions
  WHERE source='ads' ORDER BY day,nm_id,dimensions,generated_at DESC;
CREATE INDEX IF NOT EXISTS wb_import ON mp.wb_versions(import_id);
CREATE TABLE IF NOT EXISTS mp.connections (
  id text PRIMARY KEY, config jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS mp.templates (
  origin text NOT NULL, id text NOT NULL, connection_id text NOT NULL REFERENCES mp.connections,
  config text NOT NULL, revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(origin,id)
);
CREATE TABLE IF NOT EXISTS mp.credentials (
  connection_id text REFERENCES mp.connections, endpoint text, profile text,
  sealed bytea NOT NULL, changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(connection_id,endpoint,profile)
);
ALTER TABLE mp.credentials ADD COLUMN IF NOT EXISTS expires_on date;
ALTER TABLE mp.credentials ADD COLUMN IF NOT EXISTS perpetual boolean NOT NULL DEFAULT false;
ALTER TABLE mp.credentials ADD COLUMN IF NOT EXISTS rejected_at timestamptz;
CREATE INDEX IF NOT EXISTS funnel_import ON mp.funnel_versions(import_id);
CREATE TABLE IF NOT EXISTS mp.api_runs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 started timestamptz NOT NULL DEFAULT now(), finished timestamptz,
 template text NOT NULL, preview boolean NOT NULL, requests integer NOT NULL DEFAULT 0,
 status integer, message text NOT NULL
);
CREATE TABLE IF NOT EXISTS mp.api_attempts (
 run_id bigint REFERENCES mp.api_runs ON DELETE CASCADE, seq int,
 started timestamptz NOT NULL DEFAULT clock_timestamp(), path text NOT NULL,
 batch int NOT NULL,page int NOT NULL,attempt int NOT NULL,
 status int,elapsed_ms int,retry_ms bigint,network text,received int,
 advert_ids text[],sample text, PRIMARY KEY(run_id,seq)
);
CREATE TABLE IF NOT EXISTS mp.template_history (
 origin text,id text,revision int,config text NOT NULL,updated_at timestamptz,
 PRIMARY KEY(origin,id,revision)
);
CREATE OR REPLACE FUNCTION mp.keep_template() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO mp.template_history VALUES(OLD.origin,OLD.id,OLD.revision,OLD.config,OLD.updated_at);
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER keep_template BEFORE UPDATE ON mp.templates
 FOR EACH ROW EXECUTE FUNCTION mp.keep_template();
CREATE TABLE IF NOT EXISTS mp.jobs(
 id text PRIMARY KEY, name text NOT NULL, definition text NOT NULL,
 enabled boolean NOT NULL DEFAULT false, cursor_at timestamptz NOT NULL DEFAULT now(),
 revision int NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS mp.queue(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, job_id text, name text NOT NULL,
 slot timestamptz, created timestamptz DEFAULT now(), started timestamptz, finished timestamptz,
 state text NOT NULL DEFAULT 'queued', cancel boolean DEFAULT false,
 progress text DEFAULT '', snapshot text NOT NULL, UNIQUE(job_id,slot)
);
CREATE INDEX IF NOT EXISTS queue_pending ON mp.queue(id) WHERE finished IS NULL;
ALTER TABLE mp.api_runs ADD COLUMN IF NOT EXISTS queue_id bigint;
ALTER TABLE mp.api_attempts ADD COLUMN IF NOT EXISTS archive text;
CREATE TABLE IF NOT EXISTS mp.storage(
 id int PRIMARY KEY CHECK(id=1), hours int DEFAULT 48 CHECK(hours BETWEEN 0 AND 720),
 cap int DEFAULT 10 CHECK(cap BETWEEN 1 AND 1000), reserve int DEFAULT 50 CHECK(reserve BETWEEN 0 AND 1000),
 warning text, used bigint DEFAULT 0, heartbeat timestamptz
);
INSERT INTO mp.storage(id) VALUES(1) ON CONFLICT DO NOTHING;
COMMIT;
