import path from 'node:path';

/** Reads settings from environment variables, and refuses to start on a bad setup. */
export function loadConfig(env = process.env) {
  const problems = [];
  const onRailway = Boolean(env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT);

  if (!env.DATABASE_URL) {
    problems.push('DATABASE_URL is not set. On Railway, set it to ${{Postgres.DATABASE_URL}}.');
  }
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) {
    problems.push('ADMIN_PASSWORD must be set and at least 12 characters long.');
  }
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    problems.push('SESSION_SECRET must be set and at least 32 characters long.');
  }
  // Without a volume, uploads would appear to work and then vanish on the next deploy.
  if (onRailway && !env.RAILWAY_VOLUME_MOUNT_PATH) {
    problems.push('No volume is attached to this service. Attach one (mount path /data) so photos are kept.');
  }
  if (problems.length) {
    throw new Error(`Cannot start:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    onRailway,
    port: Number(env.PORT) || 3000,
    databaseUrl: env.DATABASE_URL,
    contactEmail: /^[^\s@]+@[^\s@]+$/.test(env.CONTACT_EMAIL?.trim() || '') ? env.CONTACT_EMAIL.trim() : '',
    adminPassword: env.ADMIN_PASSWORD,
    sessionSecret: env.SESSION_SECRET,
    photoDir: path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH || 'data', 'photos'),
  };
}
