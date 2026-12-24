import { createHmac, timingSafeEqual } from 'node:crypto';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

const COOKIE = 'rm_admin';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export function createAuth({ adminPassword, sessionSecret, onRailway }) {
  const hmac = (text) => createHmac('sha256', sessionSecret).update(text).digest();
  const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);
  // The password is part of the signature, so changing it signs everyone out.
  const sign = (expires) => hmac(`session:${expires}:${adminPassword}`).toString('base64url');

  function isAdmin(req) {
    const cookie = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
    const [expires, signature] = (cookie?.slice(COOKIE.length + 1) || '').split('.');
    return Boolean(signature)
      && same(Buffer.from(signature), Buffer.from(sign(expires)))
      && Number(expires) > Date.now();
  }

  const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });

  return {
    isAdmin,
    passwordMatches: (given) =>
      typeof given === 'string' && same(hmac(`pw:${given}`), hmac(`pw:${adminPassword}`)),

    signIn(req, res) {
      const expires = Date.now() + SESSION_MS;
      res.cookie(COOKIE, `${expires}.${sign(expires)}`, { ...cookieOptions(req), maxAge: SESSION_MS });
    },
    signOut: (req, res) => res.clearCookie(COOKIE, cookieOptions(req)),

    requireAdmin(req, res, next) {
      if (isAdmin(req)) return next();
      res.redirect(303, '/admin/login');
    },

    /** Blocks form posts that other websites try to make using the admin's session. */
    sameOriginOnly(req, res, next) {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      const site = req.get('sec-fetch-site');
      let ok = site === 'same-origin';
      if (!site) {
        try { ok = new URL(req.get('origin')).host === req.host; } catch { ok = false; }
      }
      if (ok) return next();
      res.status(403);
      next(new Error('Cross-site request blocked'));
    },

    /** Ten wrong passwords per address every 15 minutes. */
    loginLimiter: rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 10,
      skipSuccessfulRequests: true,
      standardHeaders: true,
      legacyHeaders: false,
      // Railway's edge puts the visitor's address in X-Real-IP.
      keyGenerator: (req) => ipKeyGenerator((onRailway && req.get('x-real-ip')) || req.ip),
      handler: (req, res) => res.status(429).render('admin/login', {
        title: 'Sign in', error: 'Too many attempts. Try again in 15 minutes.',
      }),
    }),
  };
}
