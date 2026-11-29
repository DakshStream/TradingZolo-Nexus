import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config, MAX_USERS } from './config.js';

const scrypt = promisify(crypto.scrypt);
const TTL_MS = 7 * 24 * 3600 * 1000;

/** username -> { salt, hash }. Filled once by initUsers(); env is the only source of truth. */
const users = new Map();
const DUMMY = { salt: crypto.randomBytes(16), hash: crypto.randomBytes(64) };

export async function initUsers() {
  if (config.prod && config.authSecret.length < 16) throw new Error('AUTH_SECRET (>=16 chars) is required in production');
  const list = config.appUsers
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(':');
      return { username: s.slice(0, i).trim().toLowerCase(), password: s.slice(i + 1) };
    });
  if (!list.length) throw new Error('APP_USERS is empty (format: "user:password,user2:password2")');
  if (list.length > MAX_USERS) throw new Error(`APP_USERS: max ${MAX_USERS} users`);
  for (const u of list) {
    if (!/^[a-z0-9_.-]{2,32}$/.test(u.username)) throw new Error(`APP_USERS: bad username "${u.username}"`);
    if (u.password.length < (config.prod ? 8 : 4)) throw new Error(`APP_USERS: password too short for "${u.username}"`);
    if (users.has(u.username)) throw new Error('APP_USERS: duplicate username');
    const salt = crypto.randomBytes(16);
    users.set(u.username, { salt, hash: await scrypt(u.password, salt, 64) });
  }
  console.log(config.prod ? `[auth] ${users.size} user(s) active` : `[auth] dev logins -> ${config.appUsers}`);
}

/** Constant-work check: unknown users still cost one scrypt. Returns the canonical username or null. */
export async function checkLogin(username, password) {
  const name = String(username ?? '').trim().toLowerCase();
  const rec = users.get(name) ?? DUMMY;
  const got = await scrypt(String(password ?? ''), rec.salt, 64);
  const ok = crypto.timingSafeEqual(got, rec.hash) && users.has(name);
  return ok ? name : null;
}

const sign = (body) => crypto.createHmac('sha256', config.authSecret).update(body).digest('base64url');

export function signToken(username) {
  const body = Buffer.from(JSON.stringify({ name: username, exp: Date.now() + TTL_MS })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.exp < Date.now() || !users.has(p.name)) return null; // removed users lose access at once
    return { username: p.name };
  } catch {
    return null;
  }
}

export function requireAuth(req, res, next) {
  const h = req.headers.authorization ?? '';
  const user = h.startsWith('Bearer ') ? verifyToken(h.slice(7)) : null;
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  req.user = user;
  next();
}

/** Tiny in-memory limiter: max `limit` hits per `windowMs` per client IP. */
export function rateLimiter(limit, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const e = hits.get(req.ip);
    if (!e || e.reset < now) hits.set(req.ip, { n: 1, reset: now + windowMs });
    else if (++e.n > limit) return res.status(429).json({ error: 'too many requests, slow down' });
    if (hits.size > 1000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}
