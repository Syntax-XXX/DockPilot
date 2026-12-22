const cursorMaxLength = 256;
// Date.parse accepts far more than PostgreSQL does, such as "1".
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

export function encodeCursor(keys: readonly [string, string]): string {
  return Buffer.from(JSON.stringify([keys[0], keys[1]]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): [string, string] | undefined {
  const keys = parseCursor(cursor);
  return keys && timestampPattern.test(keys[0]) && !Number.isNaN(Date.parse(keys[0]))
    ? keys
    : undefined;
}

function parseCursor(cursor: string): [string, string] | undefined {
  if (cursor.length === 0 || cursor.length > cursorMaxLength) return undefined;
  if (!/^[A-Za-z0-9_-]+$/u.test(cursor)) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    const first: unknown = parsed[0];
    const second: unknown = parsed[1];
    if (typeof first !== 'string' || typeof second !== 'string') return undefined;
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(second)) return undefined;
    return [first, second];
  } catch {
    return undefined;
  }
}

/**
 * Offset cursors page over lists that Docker returns in one response (images, volumes,
 * networks). They have no timestamp, so they must not go through `decodeCursor`.
 */
export function encodeOffsetCursor(offset: number, kind: string): string {
  return encodeCursor([String(offset), kind]);
}

export function decodeOffsetCursor(cursor: string, kind: string): number | undefined {
  const keys = parseCursor(cursor);
  if (keys?.[1] !== kind || !/^\d{1,9}$/u.test(keys[0])) return undefined;
  return Number(keys[0]);
}
