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
-- Manual sources have their own revision history. They do not extend WB API coverage.
CREATE TABLE IF NOT EXISTS mp.market_files (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 kind text NOT NULL CHECK(kind IN ('calendar','priceva')),
 scope text NOT NULL, filename text NOT NULL, checksum text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),
 summary jsonb NOT NULL, active boolean NOT NULL DEFAULT true,
 UNIQUE(kind,scope,checksum)
);
CREATE UNIQUE INDEX IF NOT EXISTS market_active ON mp.market_files(kind,scope) WHERE active;
CREATE TABLE IF NOT EXISTS mp.promo_terms (
 file_id bigint REFERENCES mp.market_files, sheet text, line int, sku text NOT NULL,
 starts date NOT NULL, ends date NOT NULL CHECK(ends>=starts), discount numeric,
 buyer_min numeric, market_min numeric, notes jsonb NOT NULL,
 PRIMARY KEY(file_id,sheet,line)
);
CREATE TABLE IF NOT EXISTS mp.promo_events (
 file_id bigint, sheet text, line int, starts date NOT NULL, ends date NOT NULL CHECK(ends>=starts),
 platform text NOT NULL, kind text NOT NULL, label text NOT NULL, uncertain boolean NOT NULL,
 PRIMARY KEY(file_id,sheet,line,starts,ends,platform,kind,label),
 FOREIGN KEY(file_id,sheet,line) REFERENCES mp.promo_terms
);
CREATE TABLE IF NOT EXISTS mp.priceva_products (
 file_id bigint REFERENCES mp.market_files, sku text, observed_at timestamptz NOT NULL,
 rrp numeric, barcode text, brand text, title text, PRIMARY KEY(file_id,sku)
);
CREATE TABLE IF NOT EXISTS mp.priceva_offers (
 file_id bigint, sku text, platform text, seller text, price numeric NOT NULL CHECK(price>0),
 PRIMARY KEY(file_id,sku,platform,seller), FOREIGN KEY(file_id,sku) REFERENCES mp.priceva_products
);
CREATE OR REPLACE VIEW mp.priceva_current AS
 SELECT p.file_id,p.observed_at,(p.observed_at AT TIME ZONE 'Europe/Moscow')::date AS day,p.sku,
        p.brand,p.title,p.barcode,p.rrp,o.platform,o.seller,o.price,
        o.price<p.rrp AS violation, round(100*(p.rrp-o.price)/nullif(p.rrp,0),2) AS below_pct
 FROM mp.priceva_products p JOIN mp.market_files f ON f.id=p.file_id AND f.active
 JOIN mp.priceva_offers o USING(file_id,sku);
CREATE TABLE IF NOT EXISTS mp.promo_cards (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 file_id bigint, slot int NOT NULL, sheet text, line int, sku text NOT NULL, label text NOT NULL,
 starts date NOT NULL, ends date NOT NULL, base jsonb NOT NULL,
 UNIQUE(file_id,slot), FOREIGN KEY(file_id,sheet,line) REFERENCES mp.promo_terms
);
CREATE TABLE IF NOT EXISTS mp.promo_edits (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, card_id bigint NOT NULL REFERENCES mp.promo_cards,
 patch jsonb NOT NULL, author text NOT NULL, edited_at timestamptz NOT NULL DEFAULT now(),
 note text NOT NULL, origin bigint REFERENCES mp.promo_edits
);
CREATE INDEX IF NOT EXISTS promo_history ON mp.promo_edits(card_id,id DESC);
CREATE OR REPLACE VIEW mp.promo_details AS
 WITH source AS (
   SELECT c.*,f.active,coalesce(h.id,0) revision,coalesce(h.patch,'{}') patch,
     c.base || coalesce(h.patch,'{}') v
   FROM mp.promo_cards c JOIN mp.market_files f ON f.id=c.file_id
   LEFT JOIN (SELECT DISTINCT ON (card_id) card_id,id,patch FROM mp.promo_edits ORDER BY card_id,id DESC) h ON h.card_id=c.id
 )
 SELECT s.*, (v->>'first')::date AS first_day,(v->>'last')::date AS last_day,
   (v->>'discount')::numeric / 100 AS discount,(v->>'market_min')::numeric AS market_min,
   CASE WHEN (v->>'auto')::boolean THEN
      nullif(floor((v->>'market_min')::numeric*(1-(v->>'discount')::numeric / 100)),0)
   ELSE (v->>'buyer_min')::numeric END AS buyer_min
 FROM source s;
CREATE OR REPLACE VIEW mp.promo_current AS
 SELECT file_id,sheet,line,sku,discount,buyer_min,market_min,
   first_day AS starts,last_day AS ends,coalesce(p,'Уточнить') AS platform,
   v->>'kind' AS kind,label,p IS NULL AS uncertain,
   coalesce(v->'actual'->>p,'unknown') participation,id AS card_id,revision,
   starts AS source_start,ends AS source_end
 FROM mp.promo_details LEFT JOIN LATERAL jsonb_array_elements_text(v->'platforms') a(p) ON true
 WHERE active;
CREATE OR REPLACE VIEW mp.promo_days AS
 WITH periods AS (
    SELECT DISTINCT t.starts,t.ends FROM mp.promo_terms t JOIN mp.market_files f ON f.id=t.file_id AND f.active
 ), boundaries AS (
    SELECT DISTINCT p.ends AS day FROM periods p JOIN periods n ON n.starts=p.ends AND n.ends>p.ends
 ), expanded AS (
    SELECT e.*, e.starts+g AS day FROM mp.promo_current e,generate_series(0,e.ends-e.starts) g
 )
 SELECT day,sku,platform,array_agg(DISTINCT kind ORDER BY kind) AS kinds,
        array_agg(DISTINCT sheet ORDER BY sheet) AS sheets,
        bool_or(uncertain) AS uncertain, day IN (SELECT day FROM boundaries) OR bool_or(day<source_start OR day>source_end) AS transition,
        CASE WHEN count(DISTINCT buyer_min)=1 THEN min(buyer_min) END AS buyer_min,
        CASE WHEN count(DISTINCT market_min)=1 THEN min(market_min) END AS market_min,
        array_agg(DISTINCT kind ORDER BY kind) FILTER(WHERE participation='yes') AS confirmed_kinds,
        array_agg(DISTINCT participation ORDER BY participation) AS participation
 FROM expanded GROUP BY day,sku,platform;
-- Aggregate before joining, so a second seller or campaign cannot multiply orders.
CREATE OR REPLACE VIEW mp.wb_market_days AS
 WITH sales AS (
   SELECT day, btrim(sku) sku, count(*) cards,
     sum((metrics->>'orderCount')::numeric) orders,
     sum((metrics->>'orderSum')::numeric) order_sum,
     sum((metrics->>'buyoutCount')::numeric) buyouts
   FROM mp.funnel_current GROUP BY day, btrim(sku)
 ), observed AS (
   SELECT day,sku,count(*) offers, count(DISTINCT seller) sellers, min(price) min_price,
     bool_or(violation) below_rrp, max(below_pct) max_discount_pct,
     count(DISTINCT seller) FILTER (WHERE violation) sellers_below
   FROM mp.priceva_current WHERE platform='WB' GROUP BY day,sku
 )
 SELECT s.day,s.sku,s.cards,s.orders,s.order_sum,s.buyouts,p.kinds,p.sheets,p.transition,
   p.buyer_min,p.market_min,o.offers,o.sellers,o.min_price,o.below_rrp,o.max_discount_pct,o.sellers_below,p.confirmed_kinds,p.participation
 FROM sales s LEFT JOIN mp.promo_days p ON p.day=s.day AND p.sku=s.sku AND p.platform='WB'
 LEFT JOIN observed o ON o.day=s.day AND o.sku=s.sku;
COMMIT;
