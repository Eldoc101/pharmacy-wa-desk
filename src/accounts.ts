import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Database } from './db.js';
import { twoFactor } from './totp.js';
import { online } from './product.js';

const derive = promisify(scrypt);
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const userColumns = 'id, username, display_name, role, active';
const dummyHash = 'scrypt$' + '0'.repeat(32) + '$' + '0'.repeat(128);

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: 'admin' | 'staff';
  active: boolean;
}

export function normalizeUsername(value: unknown) {
  if (typeof value !== 'string') return '';
  const username = value.trim().toLowerCase();
  return /^[\p{L}\p{N}\p{M}_-]{1,40}$/u.test(username) ? username : '';
}

export function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && Boolean(value.trim()) && !value.includes('\0');
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, 64) as Buffer;
  return `scrypt$${salt}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, hash: string) {
  const [algorithm, salt, hex] = hash.split('$');
  if (algorithm !== 'scrypt' || !/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{128}$/.test(hex)) return false;
  const key = await derive(password, salt, 64) as Buffer;
  return timingSafeEqual(key, Buffer.from(hex, 'hex'));
}

export function accounts(db: Database) {
  const security = twoFactor(db);
  async function passwordMatches(username: string, password: unknown) {
    const { rows: [user] } = await db.query<User & { password_hash: string }>(
      `SELECT ${userColumns}, password_hash FROM staff_users WHERE username = $1`, [username],
    );
    const valid = validPassword(password);
    const matches = await verifyPassword(valid ? password : '', user?.password_hash ?? dummyHash);
    return valid && matches && user?.active ? user : undefined;
  }

  return {
    security,
    async bootstrap(env: { ADMIN_USERNAME?: string; ADMIN_PASSWORD?: string }) {
      const admin = await db.query("SELECT id FROM staff_users WHERE role = 'admin'");
      if (admin.rows.length) return false;
      const username = normalizeUsername(env.ADMIN_USERNAME);
      if (!username || !validPassword(env.ADMIN_PASSWORD)) throw new Error('Missing or invalid first admin credentials');
      const result = await db.query(
        `INSERT INTO staff_users (username, display_name, password_hash, role) VALUES ($1, $1, $2, 'admin')
         ON CONFLICT DO NOTHING RETURNING id`, [username, await hashPassword(env.ADMIN_PASSWORD)],
      );
      return result.rows.length > 0;
    },
    async users(activeOnly: boolean) {
      const result = await db.query<User>(
        `SELECT ${userColumns}, (${online('u')}) AS online FROM staff_users u
         WHERE NOT $1 OR active ORDER BY display_name, id`, [activeOnly],
      );
      return result.rows;
    },
    async addStaff(username: string, name: string, password: string) {
      const result = await db.query<User>(
        `INSERT INTO staff_users (username, display_name, password_hash, role) VALUES ($1, $2, $3, 'staff')
         ON CONFLICT (username) DO NOTHING RETURNING ${userColumns}`, [username, name, await hashPassword(password)],
      );
      return result.rows[0];
    },
    async setActive(id: number, active: boolean) {
      const result = await db.query(
        `WITH changed AS (
           UPDATE staff_users SET active = $2, session_version = session_version + (NOT $2)::integer
           WHERE id = $1 AND role = 'staff' RETURNING id
         ), revoked AS (
           DELETE FROM staff_sessions WHERE NOT $2 AND user_id IN (SELECT id FROM changed)
         ) SELECT id FROM changed`, [id, active],
      );
      return result.rows.length > 0;
    },
    async setPassword(id: number, password: string, expectedHash?: string) {
      const result = await db.query(
        `WITH changed AS (
           UPDATE staff_users SET password_hash = $2, session_version = session_version + 1
           WHERE id = $1 AND (($3::text IS NULL AND role = 'staff') OR (active AND password_hash = $3))
           RETURNING id
         ), revoked AS (
           DELETE FROM staff_sessions WHERE user_id IN (SELECT id FROM changed)
         ) SELECT id FROM changed`, [id, await hashPassword(password), expectedHash ?? null],
      );
      return result.rows.length > 0;
    },
    passwordMatches,
    async login(username: string, password: unknown, oldToken: string) {
      const user = await passwordMatches(username, password);
      if (!user) return;
      return security.passwordLogin(user.id, user.password_hash, oldToken);
    },
    async session(token: string) {
      if (!token) return;
      const { rows: [user] } = await db.query<User>(
        `SELECT u.id, u.username, u.display_name, u.role, u.active
         FROM staff_sessions s JOIN staff_users u ON u.id = s.user_id CROSS JOIN desk_settings config
         WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active AND s.session_version = u.session_version
           AND (u.role <> 'admin' OR NOT config.require_admin_totp OR u.totp_secret IS NOT NULL)`,
        [tokenHash(token)],
      );
      return user;
    },
    async logout(token: string) {
      await db.query('DELETE FROM staff_sessions WHERE token_hash = $1', [tokenHash(token)]);
    },
  };
}
