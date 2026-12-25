// Writes deploy/openshift/secrets/{server,postgres}.env with new random keys and a database
// password. Git ignores the folder. Refuses to replace existing files: a new MASTER_KEYS makes
// everything the old one encrypted unreadable. Usage: pnpm openshift:secrets
import {
  createECDH,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(
  process.argv[2] ?? resolve(import.meta.dirname, '../openshift/secrets'),
);
const files = {
  server: resolve(dir, 'server.env'),
  postgres: resolve(dir, 'postgres.env'),
};
for (const file of Object.values(files)) {
  if (existsSync(file)) {
    console.error(`${file} exists already. Nothing was changed.`);
    process.exit(1);
  }
}

const password = randomBytes(24).toString('hex');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const oidc = {
  keys: [
    {
      ...privateKey.export({ format: 'jwk' }),
      kid: randomUUID(),
      alg: 'RS256',
      use: 'sig',
    },
  ],
};
const vapid = createECDH('prime256v1');
vapid.generateKeys();
// 32 bytes, also when the number starts with zeros.
const vapidPrivate = Buffer.concat([
  Buffer.alloc(32),
  vapid.getPrivateKey(),
]).subarray(-32);

const write = (file, values) =>
  writeFileSync(
    file,
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
    { mode: 0o600, flag: 'wx' },
  );

mkdirSync(dir, { recursive: true, mode: 0o700 });
write(files.postgres, {
  POSTGRESQL_USER: 'gx',
  POSTGRESQL_PASSWORD: password,
  POSTGRESQL_DATABASE: 'gx',
});
write(files.server, {
  DATABASE_URL: `postgres://gx:${password}@gx-postgres.gx.svc:5432/gx`,
  JWT_SECRET: randomBytes(48).toString('base64url'),
  MASTER_KEYS: JSON.stringify({ 1: randomBytes(32).toString('base64') }),
  OIDC_JWKS: JSON.stringify(oidc),
  VAPID_PUBLIC_KEY: vapid.getPublicKey('base64url', 'uncompressed'),
  VAPID_PRIVATE_KEY: vapidPrivate.toString('base64url'),
  GITHUB_CLIENT_SECRET: '',
  RESEND_API_KEY: '',
});
console.log(`Wrote ${files.server}\nand ${files.postgres}.`);
console.log(
  'Next: fill in GITHUB_CLIENT_SECRET (or add GITLAB_CLIENT_SECRET), and RESEND_API_KEY if you use Resend.',
);
console.log('Keep a copy of MASTER_KEYS in your password manager.');
