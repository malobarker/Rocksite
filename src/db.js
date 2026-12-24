import pg from 'pg';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS specimens (
    id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name            text NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('mineral', 'rock')),
    catalog_no      text NOT NULL DEFAULT '',
    classification  text NOT NULL DEFAULT '',
    formula         text NOT NULL DEFAULT '',
    color           text NOT NULL DEFAULT '',
    crystal_system  text NOT NULL DEFAULT '',
    hardness_min    real,
    hardness_max    real,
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

  -- The color button a specimen appears under. NULL means nobody has chosen yet, so take
  -- the first color named in the free-text description. The admin form always saves a value.
  ALTER TABLE specimens ADD COLUMN IF NOT EXISTS color_group text;
  UPDATE specimens
    SET color_group = initcap(replace(m[1], 'colorless', 'clear'))
    FROM (SELECT id AS match_id,
                 regexp_match(lower(color), '(purple|green|blue|pink|gold|clear|colorless)') AS m
          FROM specimens WHERE color_group IS NULL) found
    WHERE id = match_id AND m IS NOT NULL;
`;

export function createPool(databaseUrl) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
  // An idle connection dropping (e.g. a database restart) must not crash the site.
  pool.on('error', (err) => console.error('Idle database connection error:', err.message));
  return pool;
}

/** Creates the tables if needed. Retries because the database may still be starting. */
export async function prepareDatabase(pool, attempts = 10) {
  for (let i = 1; ; i++) {
    try {
      await pool.query(SCHEMA);
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      console.log(`Database not ready (${err.message || err.code}), retrying...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
