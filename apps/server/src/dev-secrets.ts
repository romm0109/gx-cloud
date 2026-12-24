import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as webpush from 'web-push';
import { generateMasterKeysJson, generateOidcJwksJson } from './config.js';

/**
 * Dev secrets kept in `<dataDir>/dev-secrets.json`, so sessions and encrypted values survive
 * restarts (`pnpm dev`, and the e2e suite's server).
 */
export function devSecrets(dataDir: string): Record<string, string> {
  const file = resolve(dataDir, 'dev-secrets.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      string
    >;
    // Files written before OAuth existed lack the signing key.
    if (!saved.OIDC_JWKS) {
      saved.OIDC_JWKS = generateOidcJwksJson();
      writeFileSync(file, JSON.stringify(saved, null, 2));
    }
    return saved;
  }
  const vapid = webpush.generateVAPIDKeys();
  const secrets = {
    JWT_SECRET: randomBytes(32).toString('base64url'),
    MASTER_KEYS: generateMasterKeysJson(1),
    OIDC_JWKS: generateOidcJwksJson(),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, JSON.stringify(secrets, null, 2));
  return secrets;
}
