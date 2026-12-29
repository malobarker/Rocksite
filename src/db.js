import pg from 'pg';
import { sizeFromText, weightFromText } from './measure.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS specimens (
    id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name            text NOT NULL,
    catalog_no      text NOT NULL DEFAULT '',
    color           text NOT NULL DEFAULT '',
    locality        text NOT NULL DEFAULT '',
    dimensions      text NOT NULL DEFAULT '',
    weight          text NOT NULL DEFAULT '',
    description     text NOT NULL DEFAULT '',
    featured        boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS photos (
    id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    specimen_id  integer NOT NULL REFERENCES specimens(id) ON DELETE CASCADE,
    key          uuid NOT NULL UNIQUE,
    width        integer NOT NULL,
    height       integer NOT NULL,
    is_cover     boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS photos_specimen_idx ON photos (specimen_id);
  CREATE TABLE IF NOT EXISTS videos (
    id           serial PRIMARY KEY,
    specimen_id  integer NOT NULL REFERENCES specimens(id) ON DELETE CASCADE,
    key          uuid NOT NULL,
    name         text NOT NULL,
    status       text NOT NULL DEFAULT 'processing',
    error        text NOT NULL DEFAULT '',
    attempts     integer NOT NULL DEFAULT 0,
    poster_key   uuid,
    width        integer,
    height       integer
  );
  CREATE INDEX IF NOT EXISTS videos_specimen_idx ON videos (specimen_id);

  -- The color tab a specimen appears under. NULL means nobody has chosen yet, so take
  -- the first color named in the free-text description. The admin form always saves a value.
  ALTER TABLE specimens ADD COLUMN IF NOT EXISTS color_group text;
  UPDATE specimens
    SET color_group = initcap(replace(m[1], 'colorless', 'clear'))
    FROM (SELECT id AS match_id,
                 regexp_match(lower(color), '(purple|green|blue|pink|gold|clear|colorless)') AS m
          FROM specimens WHERE color_group IS NULL) found
    WHERE id = match_id AND m IS NOT NULL;

  -- The old size and weight text columns stay for entries that could not be converted.
  ALTER TABLE specimens
    ADD COLUMN IF NOT EXISTS length_in double precision,
    ADD COLUMN IF NOT EXISTS width_in double precision,
    ADD COLUMN IF NOT EXISTS height_in double precision,
    ADD COLUMN IF NOT EXISTS weight_lbs double precision,
    ADD COLUMN IF NOT EXISTS weight_ozs double precision,
    ADD COLUMN IF NOT EXISTS price_cents integer,
    ADD COLUMN IF NOT EXISTS sold boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS checkout_session text,
    ADD COLUMN IF NOT EXISTS packed_lbs double precision,
    ADD COLUMN IF NOT EXISTS packed_ozs double precision,
    ADD COLUMN IF NOT EXISTS box_length_in double precision,
    ADD COLUMN IF NOT EXISTS box_width_in double precision,
    ADD COLUMN IF NOT EXISTS box_height_in double precision;

  -- One row at most.
  CREATE TABLE IF NOT EXISTS settings (
    id              boolean PRIMARY KEY DEFAULT true CHECK (id),
    handling_cents  integer NOT NULL DEFAULT 0,
    ship_from       jsonb
  );

  CREATE TABLE IF NOT EXISTS orders (
    id            serial PRIMARY KEY,
    session_id    text NOT NULL UNIQUE,
    payment_id    text NOT NULL,
    test          boolean NOT NULL,
    created_at    timestamptz NOT NULL,
    site          text NOT NULL,
    email         text NOT NULL,
    phone         text NOT NULL,
    address       jsonb,
    items         jsonb NOT NULL,
    names         text NOT NULL,
    shipping      jsonb NOT NULL,
    total_cents   integer NOT NULL,
    shipped_at    timestamptz,
    announced_at  timestamptz,
    email_error   text NOT NULL DEFAULT ''
  );

  -- A buyer's address and the shipping prices they were shown. Deleted after a day.
  CREATE TABLE IF NOT EXISTS quotes (
    token       text PRIMARY KEY,
    items       json NOT NULL, -- json keeps the order of keys, so it can be compared as text
    address     jsonb NOT NULL,
    parcel      jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
  );

  -- Rock or mineral is no longer asked for. Older databases still have the column, and the
  -- others that were removed from the site, so nothing already typed in is lost.
  DO $$ BEGIN
    IF EXISTS (SELECT FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'specimens'
                 AND column_name = 'kind' AND is_nullable = 'NO') THEN
      ALTER TABLE specimens ALTER COLUMN kind DROP NOT NULL;
    END IF;
  END $$;
`;

export function createPool(databaseUrl) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
  // An idle connection dropping (e.g. a database restart) must not crash the site.
  pool.on('error', (err) => console.error('Idle database connection error:', err.message));
  return pool;
}

/** Moves old free-text sizes and weights into the inch, pound and ounce columns. */
async function convertMeasurements(pool) {
  const { rows } = await pool.query(
    "SELECT id, dimensions, weight FROM specimens WHERE dimensions <> '' OR weight <> ''");
  for (const row of rows) {
    const size = sizeFromText(row.dimensions);
    if (size) {
      await pool.query(`UPDATE specimens SET length_in = $2, width_in = $3, height_in = $4, dimensions = ''
        WHERE id = $1`, [row.id, ...size]);
    }
    const weight = weightFromText(row.weight);
    if (weight) {
      await pool.query(`UPDATE specimens SET weight_lbs = $2, weight_ozs = $3, weight = ''
        WHERE id = $1`, [row.id, ...weight]);
    }
  }
}

/** Creates the tables if needed. Retries because the database may still be starting. */
export async function prepareDatabase(pool, attempts = 10) {
  for (let i = 1; ; i++) {
    try {
      await pool.query(SCHEMA);
      await convertMeasurements(pool);
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      console.log(`Database not ready (${err.message || err.code}), retrying...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
