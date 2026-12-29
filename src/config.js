import path from 'node:path';

/** The shop is optional, so a wrong key turns part of it off instead of taking the site down. */
function shopKey(env, name, pattern, hint) {
  const key = env[name]?.trim() || '';
  if (!key || pattern.test(key)) return key;
  console.error(`${name} is ignored because it does not start with ${hint}.`);
  return '';
}

function email(value = '') {
  return /^[^\s@]+@[^\s@]+$/.test(value.trim()) ? value.trim() : '';
}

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
    contactEmail: email(env.CONTACT_EMAIL),
    stripeSecretKey: shopKey(env, 'STRIPE_SECRET_KEY', /^(sk|rk)_/, 'sk_ or rk_'),
    stripeWebhookSecret: shopKey(env, 'STRIPE_WEBHOOK_SECRET', /^whsec_/, 'whsec_'),
    shippoApiKey: shopKey(env, 'SHIPPO_API_KEY', /^shippo_(live|test)_/, 'shippo_live_ or shippo_test_'),
    resendApiKey: shopKey(env, 'RESEND_API_KEY', /^re_/, 're_'),
    orderEmail: email(env.ORDER_EMAIL),
    adminPassword: env.ADMIN_PASSWORD,
    sessionSecret: env.SESSION_SECRET,
    videoDir: path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH || 'data', 'videos'),
    photoDir: path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH || 'data', 'photos'),
  };
}
