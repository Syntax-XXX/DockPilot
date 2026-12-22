import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql as client } from '../../src/db/index.js';
import { buildLocalSession } from '../../src/mcp/session.js';
import { executeToolCall } from '../../src/mcp/dispatch.js';
import {
  authenticateAiToken,
  authenticateAiTokenResult,
} from '../../src/services/ai-credentials.js';
import { fixtureContainer, startDockerFixture } from '../helpers/docker-fixture.js';
import {
  bootstrapOwner,
  callTool,
  connectMcp,
  createCredential,
  mcpEndpoint,
  originHeaders,
  ownerAccount,
  resetDatabase,
  resetRateLimiters,
  startTestApp,
  type TestApp,
} from '../helpers/control-harness.js';

let app: TestApp;
let cookie: string;

beforeEach(async () => {
  await resetDatabase();
  resetRateLimiters();
  app = await startTestApp();
  cookie = (await bootstrapOwner(app)).cookie;
});

afterEach(async () => {
  await app.close();
});

afterAll(async () => {
  await client.end({ timeout: 5 });
});

function send(method: 'GET' | 'POST', url: string, payload?: object, extra = {}) {
  return app.inject({
    method,
    url: `/api/v1${url}`,
    headers: originHeaders({ cookie, 'content-type': 'application/json', ...extra }),
    ...(payload === undefined ? {} : { payload }),
  });
}

describe('long-lived stdio sessions', () => {
  it('stops with the next call once the credential is revoked, disabled or rotated', async () => {
    for (const action of ['revoke', 'disable', 'rotate']) {
      const credential = await createCredential(app, cookie, {
        name: `stdio-${action}`,
        permissionLevel: 'read',
      });
      const session = buildLocalSession(await authenticateAiToken(credential.token), 'stdio', {
        reauthenticate: () => authenticateAiTokenResult(credential.token),
      });
      expect((await executeToolCall(session, 'dockpilot_health', {})).isError).toBeUndefined();

      await send('POST', `/admin/ai-credentials/${credential.id}/${action}`, {});
      const refused = await executeToolCall(session, 'dockpilot_health', {});
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain('authentication');
      expect(
        await client`SELECT id FROM audit_logs
          WHERE action = 'mcp.authentication_denied' AND ai_credential_id = ${credential.id}`,
      ).toHaveLength(1);
    }
  }, 30_000);
});

describe('MCP transport', () => {
  it('offers no event stream that would outlive the credential', async () => {
    const credential = await createCredential(app, cookie, {
      name: 'streaming',
      permissionLevel: 'read',
    });
    const response = await fetch(mcpEndpoint(app), {
      headers: { authorization: `Bearer ${credential.token}`, accept: 'text/event-stream' },
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, DELETE');
  });
});

describe('audit completeness', () => {
  it('records failed logins with their origin but not the typed address', async () => {
    for (const email of [ownerAccount.email, 'my-password-by-mistake@typo.example']) {
      const response = await send('POST', '/auth/login', { email, password: 'wrong' });
      expect(response.statusCode).toBe(401);
    }
    const events = await client<{ metadata: unknown; source_ip: string; outcome: string }[]>`
      SELECT metadata, source_ip, outcome FROM audit_logs
      WHERE action = 'auth.login_failed' ORDER BY occurred_at`;
    expect(events).toEqual([
      { metadata: { reason: 'wrong_password' }, source_ip: '127.0.0.1', outcome: 'denied' },
      { metadata: { reason: 'unknown_account' }, source_ip: '127.0.0.1', outcome: 'denied' },
    ]);
  });

  it('records refused and failed administrator requests', async () => {
    const containerId = 'e'.repeat(64);
    expect((await send('POST', `/admin/containers/${containerId}/stop`, {})).statusCode).toBe(404);
    const [event] = await client<{ outcome: string; resource_id: string; metadata: unknown }[]>`
      SELECT outcome, resource_id, metadata FROM audit_logs WHERE action = 'api.request_failed'`;
    expect(event).toEqual({
      outcome: 'failure',
      resource_id: containerId,
      metadata: {
        method: 'POST',
        route: '/api/v1/admin/containers/:containerId/stop',
        statusCode: 404,
      },
    });
  });

  it('does not copy container output into the audit log', async () => {
    const id = 'c'.repeat(64);
    const fixture = await startDockerFixture([fixtureContainer({ id })]);
    const credential = await createCredential(app, cookie, {
      name: 'log-reader',
      permissionLevel: 'read',
    });
    const mcpClient = await connectMcp(mcpEndpoint(app), credential.token);
    try {
      const host = await send('POST', '/admin/hosts', { name: 'h', endpoint: fixture.endpoint });
      const hostId = host.json<{ host: { id: string } }>().host.id;
      await send('POST', `/admin/hosts/${hostId}/sync`, {});
      const outcome = await callTool(mcpClient, 'dockpilot_get_container_logs', {
        containerId: id,
      });
      const { log } = (outcome.structuredContent as { log: { log: string } }).log;
      expect(log.length).toBeGreaterThan(0);
      const [event] = await client<{ result_summary: unknown }[]>`
        SELECT result_summary FROM audit_logs WHERE tool_name = 'dockpilot_get_container_logs'`;
      expect(event?.result_summary).toEqual({ characters: log.length, tail: 100 });
    } finally {
      await mcpClient.close();
      await fixture.stop();
    }
  });
});

describe('input that PostgreSQL rejects', () => {
  it('answers 400 for NUL characters and for cursors that only JavaScript accepts', async () => {
    const nul = await send('POST', '/admin/ai-credentials', {
      name: 'nul\u0000',
      permissionLevel: 'read',
      metadata: { note: 'a\u0000b' },
    });
    expect(nul.statusCode).toBe(400);
    for (const cursor of [
      ['1', 'x'],
      ['2026-01-01T00:00:00.000Z', 'a\u0000'],
    ]) {
      const encoded = Buffer.from(JSON.stringify(cursor)).toString('base64url');
      const page = await send('GET', `/admin/audit-events?cursor=${encoded}`);
      expect(page.statusCode).toBe(400);
    }
  });
});

describe('client addresses behind a proxy', () => {
  it('ignores addresses a client adds itself, so login limits cannot be dodged', async () => {
    vi.resetModules();
    vi.stubEnv('TRUSTED_PROXY', 'true');
    const { buildApp } = await import('../../src/app.js');
    const { closeDatabase } = await import('../../src/db/index.js');
    const proxied = await buildApp();
    try {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const response = await proxied.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          headers: originHeaders({
            'content-type': 'application/json',
            'x-forwarded-for': `198.51.100.${String(attempt)}, 192.0.2.7`,
          }),
          payload: { email: 'nobody@example.com', password: 'wrong' },
        });
        statuses.push(response.statusCode);
      }
      expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 401));
      expect(statuses.slice(10)).toEqual([429, 429]);
      const addresses = await client<{ source_ip: string }[]>`
        SELECT DISTINCT source_ip FROM audit_logs WHERE action = 'auth.login_failed'`;
      expect(addresses).toEqual([{ source_ip: '192.0.2.7' }]);
    } finally {
      await proxied.close();
      await closeDatabase();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }, 30_000);
});

describe('audit log protection', () => {
  it('refuses to be truncated', async () => {
    await expect(client`TRUNCATE audit_logs`).rejects.toThrow('append-only');
    await expect(client`TRUNCATE organizations CASCADE`).rejects.toThrow('append-only');
    expect((await client`SELECT id FROM audit_logs`).length).toBeGreaterThan(0);
  });
});

describe('production start', () => {
  it('needs the logged setup code for the first account and reports readiness', async () => {
    await resetDatabase();
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('WEB_ORIGIN', 'https://dockpilot.example.com');
    vi.stubEnv('MCP_TOKEN_SECRET', 'integration-token-key-with-enough-length');
    const written: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const { buildApp } = await import('../../src/app.js');
    const { closeDatabase } = await import('../../src/db/index.js');
    const production = await buildApp();
    try {
      const setup = (setupCode?: string) =>
        production.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          headers: { origin: 'https://dockpilot.example.com', 'content-type': 'application/json' },
          payload: { ...ownerAccount, ...(setupCode === undefined ? {} : { setupCode }) },
        });
      await production.ready();
      expect((await production.inject('/api/v1/ready')).statusCode).toBe(200);
      expect((await production.inject('/api/v1/auth/setup-status')).json()).toEqual({
        setupRequired: true,
        setupCodeRequired: true,
      });
      expect((await setup()).statusCode).toBe(403);
      expect((await setup('0'.repeat(24))).statusCode).toBe(403);
      const code = /"setupCode":"([a-f0-9]{24})"/u.exec(written.join(''))?.[1];
      expect((await setup(code)).statusCode).toBe(201);
      expect((await setup(code)).json()).toMatchObject({ error: 'SETUP_COMPLETE' });
      expect((await production.inject('/api/v1/auth/setup-status')).json()).toEqual({
        setupRequired: false,
      });
    } finally {
      stdout.mockRestore();
      await production.close();
      await closeDatabase();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }, 30_000);
});
