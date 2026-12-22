import { and, eq } from 'drizzle-orm';
import type { ContainerView, HostView } from '@dockpilot/shared';
import type { DbExecutor } from '../db/index.js';
import { sessions, users } from '../db/schema.js';
import { listImages, parseDockerEndpoint } from '../lib/docker.js';
import { getHost } from './hosts.js';

/**
 * Approval arguments are built from DockPilot's own records, never from the requesting agent.
 * The administrator otherwise only sees an identifier and the agent's own justification, which
 * can name a different target than the one that would be removed.
 */
export function hostTarget(host: HostView): Record<string, unknown> {
  return {
    hostId: host.id,
    hostName: host.name,
    hostEndpoint: host.endpoint,
    hostStatus: host.status,
  };
}

export async function containerTarget(
  executor: DbExecutor,
  organizationId: string,
  container: ContainerView,
): Promise<Record<string, unknown>> {
  const host = await getHost({ organizationId, hostId: container.hostId, executor });
  return {
    containerId: container.containerId,
    containerName: container.name,
    image: container.image,
    state: container.state,
    ...hostTarget(host),
  };
}

export async function imageTarget(
  host: HostView,
  imageId: string,
): Promise<Record<string, unknown>> {
  return { imageId, imageTags: await imageTags(host, imageId), ...hostTarget(host) };
}

/** Tags are only a label for the administrator, so an unreachable engine is not an error here. */
async function imageTags(host: HostView, imageId: string): Promise<string[] | null> {
  if (host.status === 'disabled') return null;
  try {
    const images = await listImages(parseDockerEndpoint(host.endpoint), true);
    return images.find((image) => image.Id === imageId)?.RepoTags ?? null;
  } catch {
    return null;
  }
}

export async function sessionTarget(
  executor: DbExecutor,
  organizationId: string,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await executor
    .select({ userEmail: users.email, startedAt: sessions.createdAt })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, sessionId), eq(users.organizationId, organizationId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { sessionId, userEmail: row.userEmail, startedAt: row.startedAt.toISOString() };
}
