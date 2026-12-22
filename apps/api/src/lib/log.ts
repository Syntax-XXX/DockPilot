export interface LoggedError {
  [key: string]: unknown;
  type: string;
  message: string;
  code?: string;
  stack: string;
  query?: string;
  cause?: LoggedError;
}

const maxCauses = 5;

/**
 * Database errors carry the values of the failed statement in their message and as properties:
 * password hashes, session digests and e-mail addresses. Only the statement itself is logged.
 */
export function serializeError(error: unknown, depth = 0): LoggedError {
  if (!(error instanceof Error))
    return { type: typeof error, message: 'A non-error was thrown.', stack: '' };
  const { code, query, params } = error as { code?: unknown; query?: unknown; params?: unknown };
  const isFailedQuery = typeof query === 'string' && params !== undefined;
  const frames = (error.stack ?? '').split('\n').filter((line) => /^\s+at /u.test(line));
  return {
    type: error.name,
    message: isFailedQuery ? 'The database query failed.' : error.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(isFailedQuery ? { query } : {}),
    stack: frames.join('\n'),
    ...(error.cause === undefined || depth >= maxCauses
      ? {}
      : { cause: serializeError(error.cause, depth + 1) }),
  };
}
