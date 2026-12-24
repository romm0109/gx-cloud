export type IdKind =
  | 'usr'
  | 'key'
  | 'run'
  | 'q'
  | 'repo'
  | 'ntf'
  | 'esc'
  | 'dec'
  | 'task'
  | 'psub';

export class InvalidIdError extends Error {
  constructor(
    public readonly kind: IdKind,
    public readonly id: string,
  ) {
    super(`Invalid ${kind} id: ${id}`);
    this.name = 'InvalidIdError';
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** `run_` + the uuid without dashes, lowercase. */
export function toApiId(kind: IdKind, uuid: string): string {
  if (!UUID_RE.test(uuid)) throw new InvalidIdError(kind, uuid);
  return `${kind}_${uuid.replace(/-/g, '').toLowerCase()}`;
}

/** Back to the dashed uuid. Throws `InvalidIdError` on a bad prefix or format. */
export function fromApiId(kind: IdKind, id: string): string {
  const prefix = `${kind}_`;
  if (typeof id !== 'string' || !id.startsWith(prefix))
    throw new InvalidIdError(kind, String(id));
  const hex = id.slice(prefix.length);
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new InvalidIdError(kind, id);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
