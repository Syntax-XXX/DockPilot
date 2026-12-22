import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { auditSource, writeAuditEvent } from '../lib/audit.js';

/**
 * Successful changes write their own audit event. This records the attempts that were refused or
 * failed, including an engine action that broke off half way through.
 */
export function auditFailedMutations(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    const user = request.dockpilotUser;
    if (user === null || reply.statusCode < 400) return payload;
    if (request.method === 'GET' || request.method === 'HEAD') return payload;

    const params = request.params as { id?: unknown; containerId?: unknown } | undefined;
    const targetId = params?.id ?? params?.containerId;
    try {
      await writeAuditEvent(db, {
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'api.request_failed',
        resourceType: 'api',
        resourceId: typeof targetId === 'string' ? targetId.slice(0, 255) : null,
        outcome: reply.statusCode === 403 ? 'denied' : 'failure',
        errorCategory: errorCategory(reply.statusCode),
        ...auditSource(request),
        metadata: {
          method: request.method,
          route: request.routeOptions.url ?? null,
          statusCode: reply.statusCode,
        },
      });
    } catch (error) {
      request.log.error({ err: error }, 'Failed to audit a refused request');
    }
    return payload;
  });
}

function errorCategory(statusCode: number): string {
  if (statusCode === 400 || statusCode === 413) return 'validation';
  if (statusCode === 401) return 'authentication';
  if (statusCode === 403) return 'authorization';
  if (statusCode === 404) return 'not_found';
  if (statusCode === 409) return 'conflict';
  if (statusCode === 429) return 'rate_limited';
  return 'internal';
}
