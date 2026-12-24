import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import type { Config } from '../config.js';

const IV_BYTES = 12;
const TAG_BYTES = 16;

export function createCrypto(
  config: Pick<Config, 'MASTER_KEYS' | 'MASTER_KEY_VERSION'>,
) {
  const keyFor = (version: number): Buffer => {
    const key = config.MASTER_KEYS.get(version);
    if (!key) throw new Error(`No master key with version ${version}`);
    return key;
  };

  return {
    /** AES-256-GCM. `ciphertext` is `iv (12) | tag (16) | data`. */
    encrypt(plaintext: string): { ciphertext: Buffer; keyVersion: number } {
      const keyVersion = config.MASTER_KEY_VERSION;
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', keyFor(keyVersion), iv);
      const data = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final(),
      ]);
      return {
        ciphertext: Buffer.concat([iv, cipher.getAuthTag(), data]),
        keyVersion,
      };
    },

    decrypt(ciphertext: Buffer, keyVersion: number): string {
      if (ciphertext.length < IV_BYTES + TAG_BYTES)
        throw new Error('Ciphertext is too short');
      const iv = ciphertext.subarray(0, IV_BYTES);
      const tag = ciphertext.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const data = ciphertext.subarray(IV_BYTES + TAG_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', keyFor(keyVersion), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString(
        'utf8',
      );
    },
  };
}

export type Crypto = ReturnType<typeof createCrypto>;

let processCrypto: Crypto | null = null;

/** Set by `createDeps`, for helpers whose callers only hold a `db` (e.g. `getGitHubToken(db, userId)`). */
export function setProcessCrypto(crypto: Crypto): void {
  processCrypto = crypto;
}

export function getProcessCrypto(): Crypto {
  if (!processCrypto)
    throw new Error('No crypto configured: call createDeps() first');
  return processCrypto;
}

export function sha256(input: string): Buffer {
  return createHash('sha256').update(input, 'utf8').digest();
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** `bytes` random bytes, encoded in base62. */
export function randomToken(bytes = 32): string {
  let n = BigInt(`0x${randomBytes(bytes).toString('hex')}`);
  const length = Math.ceil((bytes * 8) / Math.log2(62));
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(length, '0');
}
