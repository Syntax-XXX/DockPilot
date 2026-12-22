import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

export function keysetAfter(
  timestampColumn: AnyColumn,
  idColumn: AnyColumn,
  cursor: readonly [string, string] | undefined,
): SQL | undefined {
  if (!cursor) return undefined;
  return sql`(${timestampColumn} < ${cursor[0]}::timestamptz OR (${timestampColumn} = ${cursor[0]}::timestamptz AND ${idColumn}::text < ${cursor[1]}))`;
}

/**
 * Selects a timestamp with the microsecond precision PostgreSQL stores. A JavaScript `Date`
 * only keeps milliseconds, so a cursor built from one skips the remaining rows of that
 * millisecond, such as events written in one transaction.
 */
export function keysetTimestamp(timestampColumn: AnyColumn): SQL<string> {
  return sql<string>`to_char(${timestampColumn} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
