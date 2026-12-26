import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Database, DatabaseQuery } from './db.js';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const stepMs = 30_000;
const challengePattern = /^[a-f0-9]{64}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const maxFailures = 5;
const limitSeconds = 300;

function base32(bytes: Buffer) {
  let bits = 0;
  let buffer = 0;
  let value = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      value += alphabet[(buffer >>> bits) & 31];
    }
  }
  return bits ? value + alphabet[(buffer << (5 - bits)) & 31] : value;
}

function decodeBase32(value: string) {
  let bits = 0;
  let buffer = 0;
  const bytes: number[] = [];
  for (const char of value) {
    buffer = (buffer << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  return Buffer.from(bytes);
}

// RFC 6238 with the six-digit SHA-1 profile used by authenticator apps.
export function totpCode(secret: string, timestamp = Date.now(), digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / stepMs)));
  const mac = createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const number = mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff;
  return String(number % 10 ** digits).padStart(digits, '0');
}

function verifiedStep(secret: string, code: string, previous: number, now = Date.now()) {
  if (!/^\d{6}$/.test(code)) return;
  const supplied = Buffer.from(code);
  const step = Math.floor(now / stepMs);
  return [step, step - 1, step + 1].find(candidate => candidate >= 0 && candidate > previous &&
    timingSafeEqual(supplied, Buffer.from(totpCode(secret, candidate * stepMs))));
}

type Proof = { id: number; hash: string; token: string };
type Failure = { outcome: 'invalid' | 'expired' | 'limited' | 'required'; retryAfter?: number };
type SecurityUser = {
  id: number;
  username: string;
  password_hash: string;
  role: string;
  totp_secret: string | null;
  totp_step: string;
  totp_pending: string | null;
  pending_valid: boolean;
  totp_failures: number;
  retry_after: number;
  required: boolean;
};
const securityFields = `u.id, u.username, u.password_hash, u.role, u.totp_secret, u.totp_step,
  u.totp_pending, u.totp_pending_until > now() AS pending_valid, u.totp_failures,
  GREATEST(0, ceil(extract(epoch FROM (u.totp_window_until - now()))))::integer AS retry_after,
  (u.role = 'admin' AND s.require_admin_totp) AS required`;

async function failed(tx: DatabaseQuery, user: SecurityUser): Promise<Failure> {
  await tx.query(`UPDATE staff_users SET
    totp_failures = CASE WHEN totp_window_until > now() THEN totp_failures + 1 ELSE 1 END,
    totp_window_until = CASE WHEN totp_window_until > now() THEN totp_window_until
      ELSE now() + make_interval(secs => $2) END WHERE id = $1`, [user.id, limitSeconds]);
  return { outcome: 'invalid' };
}

function rateLimited(user: SecurityUser): Failure | undefined {
  if (user.retry_after && user.totp_failures >= maxFailures) {
    return { outcome: 'limited', retryAfter: user.retry_after };
  }
}

async function clearRateLimit(tx: DatabaseQuery, id: number) {
  await tx.query('UPDATE staff_users SET totp_failures = 0, totp_window_until = NULL WHERE id = $1', [id]);
}

async function activeProof(tx: DatabaseQuery, { id, hash: password, token }: Proof) {
  return (await tx.query<SecurityUser>(
    `SELECT ${securityFields} FROM staff_users u CROSS JOIN desk_settings s
     JOIN staff_sessions l ON l.token_hash = $3 WHERE u.id = $1 AND u.password_hash = $2 AND u.active
       AND u.id = l.user_id AND u.session_version = l.session_version AND l.expires_at > now()
     FOR UPDATE OF u`, [id, password, hash(token)],
  )).rows[0];
}

async function authenticateFactor(tx: DatabaseQuery, user: SecurityUser, raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 32 || !user.totp_secret) return false;
  const code = raw.trim();
  const step = verifiedStep(user.totp_secret, code, Number(user.totp_step));
  if (step !== undefined) {
    await tx.query('UPDATE staff_users SET totp_step = $2 WHERE id = $1', [user.id, step]);
    return true;
  }
  const recovery = code.toLowerCase().replaceAll('-', '');
  if (!/^[a-f0-9]{20}$/.test(recovery)) return false;
  const { rows } = await tx.query('DELETE FROM totp_recovery WHERE user_id = $1 AND code_hash = $2 RETURNING user_id',
    [user.id, hash(recovery)]);
  return rows.length > 0;
}

export const sessionLifetime = 12 * 60 * 60 * 1000;

export async function startSession(tx: DatabaseQuery, id: number, oldToken: string) {
  const token = randomBytes(32).toString('hex');
  await tx.query(
    `WITH cleared AS (DELETE FROM staff_sessions WHERE expires_at <= now() OR token_hash = $3)
     INSERT INTO staff_sessions (token_hash, user_id, expires_at, session_version)
     SELECT $1, id, now() + interval '12 hours', session_version FROM staff_users WHERE id = $2`,
    [hash(token), id, hash(oldToken)],
  );
  await tx.query('UPDATE staff_users SET last_activity_at = now() WHERE id = $1', [id]);
  return { token, lifetime: sessionLifetime };
}

export function twoFactor(db: Database) {
  return {
    async passwordLogin(id: number, passwordHash: string, oldToken: string) {
      return db.transaction(async tx => {
        const { rows: [user] } = await tx.query<SecurityUser>(
          `SELECT ${securityFields} FROM staff_users u CROSS JOIN desk_settings s
           WHERE u.id = $1 AND active AND password_hash = $2 FOR UPDATE OF u`, [id, passwordHash],
        );
        if (!user) return;
        if (!user.totp_secret) {
          if (!user.required) return { session: await startSession(tx, id, oldToken) };
          return;
        }
        const challenge = randomBytes(32).toString('hex');
        await tx.query('DELETE FROM login_challenges WHERE expires_at <= now()');
        await tx.query(
          `INSERT INTO login_challenges (token_hash, user_id, session_version, expires_at)
           SELECT $1, id, session_version, now() + interval '5 minutes' FROM staff_users WHERE id = $2`,
          [hash(challenge), id],
        );
        return { challenge };
      });
    },
    async completeLogin(challenge: unknown, code: unknown, oldToken: string) {
      if (typeof challenge !== 'string' || !challengePattern.test(challenge)) return { outcome: 'expired' } as Failure;
      return db.transaction(async tx => {
        const key = hash(challenge);
        const { rows: [user] } = await tx.query<SecurityUser>(
          `SELECT ${securityFields} FROM login_challenges l JOIN staff_users u ON u.id = l.user_id CROSS JOIN desk_settings s
           WHERE l.token_hash = $1 AND l.expires_at > now() AND l.session_version = u.session_version AND u.active
           FOR UPDATE OF u`, [key],
        );
        if (!user?.totp_secret || !(await tx.query('SELECT 1 FROM login_challenges WHERE token_hash = $1', [key])).rows.length) {
          return { outcome: 'expired' } as Failure;
        }
        const cooldown = rateLimited(user);
        if (cooldown) return cooldown;
        if (!await authenticateFactor(tx, user, code)) return failed(tx, user);
        await tx.query('DELETE FROM login_challenges WHERE token_hash = $1', [key]);
        await clearRateLimit(tx, user.id);
        return { outcome: 'ok' as const, session: await startSession(tx, user.id, oldToken) };
      });
    },
    async begin(proof: Proof) {
      return db.transaction(async tx => {
        const user = await activeProof(tx, proof);
        if (!user || user.totp_secret) return;
        const secret = base32(randomBytes(20));
        await tx.query(`UPDATE staff_users SET totp_pending = $2, totp_pending_until = now() + interval '10 minutes'
                       WHERE id = $1`, [user.id, secret]);
        const issuer = 'Pharmacy Desk';
        const uri = 'otpauth://totp/' + encodeURIComponent(issuer) + ':' + encodeURIComponent(user.username) +
          '?' + new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
        return { secret, uri };
      });
    },
    async activate(id: number, token: string, raw: unknown) {
      return db.transaction(async tx => {
        const { rows: [user] } = await tx.query<SecurityUser>(
          `SELECT ${securityFields} FROM staff_users u JOIN staff_sessions l ON l.user_id = u.id
           CROSS JOIN desk_settings s WHERE u.id = $1 AND u.active AND l.token_hash = $2
           AND l.session_version = u.session_version AND l.expires_at > now() FOR UPDATE OF u`, [id, hash(token)],
        );
        if (!user?.totp_pending || !user.pending_valid || user.totp_secret) return { outcome: 'expired' } as Failure;
        const cooldown = rateLimited(user);
        if (cooldown) return cooldown;
        const step = verifiedStep(user.totp_pending, typeof raw === 'string' ? raw.trim() : '', -1);
        if (step === undefined) return failed(tx, user);
        const codes = Array.from({ length: 8 }, () => randomBytes(10).toString('hex'));
        await tx.query('DELETE FROM totp_recovery WHERE user_id = $1', [id]);
        await tx.query('INSERT INTO totp_recovery (user_id, code_hash) SELECT $1, unnest($2::text[])',
          [id, codes.map(hash)]);
        await tx.query(`UPDATE staff_users SET totp_secret = totp_pending, totp_step = $2,
          totp_pending = NULL, totp_pending_until = NULL, session_version = session_version + 1 WHERE id = $1`, [id, step]);
        await tx.query(`WITH revoked AS (DELETE FROM staff_sessions WHERE user_id = $1 AND token_hash <> $2)
          UPDATE staff_sessions SET session_version = session_version + 1 WHERE token_hash = $2`, [id, hash(token)]);
        await clearRateLimit(tx, id);
        return { outcome: 'ok' as const, codes: codes.map(code => code.match(/.{5}/g)!.join('-')) };
      });
    },
    async disable(proof: Proof, code: unknown) {
      return db.transaction(async tx => {
        const user = await activeProof(tx, proof);
        if (!user?.totp_secret) return { outcome: 'expired' } as Failure;
        if (user.required) return { outcome: 'required' } as Failure;
        const cooldown = rateLimited(user);
        if (cooldown) return cooldown;
        if (!await authenticateFactor(tx, user, code)) return failed(tx, user);
        await tx.query(`UPDATE staff_users SET totp_secret = NULL, totp_step = -1,
          session_version = session_version + 1 WHERE id = $1`, [user.id]);
        await tx.query('DELETE FROM totp_recovery WHERE user_id = $1', [user.id]);
        await tx.query(`WITH revoked AS (DELETE FROM staff_sessions WHERE user_id = $1 AND token_hash <> $2)
          UPDATE staff_sessions SET session_version = session_version + 1 WHERE token_hash = $2`, [user.id, hash(proof.token)]);
        await clearRateLimit(tx, user.id);
        return { outcome: 'ok' as const };
      });
    },
    async requireAdmins(required: boolean, actor: number) {
      return db.transaction(async tx => {
        const { rows } = await tx.query<{ totp_secret: string | null }>(
          "SELECT totp_secret FROM staff_users WHERE id = $1 AND role = 'admin' AND active FOR UPDATE", [actor],
        );
        if (!rows.length || (required && !rows[0].totp_secret)) return false;
        await tx.query('UPDATE desk_settings SET require_admin_totp = $1', [required]);
        return true;
      });
    },
  };
}
