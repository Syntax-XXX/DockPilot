import { describe, expect, it } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { internalError } from '../../src/lib/errors.js';
import { serializeError } from '../../src/lib/log.js';

describe('error logging', () => {
  it('logs the failed statement but none of its values, also as a nested cause', () => {
    const cause = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const failed = new DrizzleQueryError(
      'insert into "users" ("password_hash") values ($1)',
      ['super-secret-hash'],
      cause,
    );
    for (const error of [failed, internalError('The request failed.', failed)]) {
      const logged = JSON.stringify(serializeError(error));
      expect(logged).not.toContain('super-secret-hash');
      expect(logged).toContain('insert into');
      expect(logged).toContain('23505');
      expect(logged).toContain('log.test.ts');
    }
  });

  it('terminates on a cyclic cause and accepts anything that can be thrown', () => {
    const error = new Error('loop');
    error.cause = error;
    expect(serializeError(error).message).toBe('loop');
    expect(serializeError('text')).toMatchObject({ type: 'string' });
  });
});
