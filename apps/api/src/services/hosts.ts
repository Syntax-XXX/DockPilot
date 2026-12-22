import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { db, type DbExecutor } from '../db/index.js';
import { hosts as hostsTable, containers as containersTable } from '../db/schema.js';
import {
  isSameDockerSocket,
  parseDockerEndpoint,
  verifyDockerSocket,
  listContainers,
  type DockerEndpoint,
} from '../lib/docker.js';
import { keysetAfter, keysetTimestamp } from '../lib/keyset.js';
import { decodeCursor, encodeCursor } from '../lib/pagination.js';
import { conflictError, internalError, notFoundError, validationError } from '../lib/errors.js';
import type { HostView, CreateHostInput, HostStatus, ContainerView } from '@dockpilot/shared';

interface HostRow {
  id: string;
  organizationId: string;
  createdByUserId: string | null;
  name: string;
  description: string | null;
  endpoint: string;
  status: HostStatus;
  lastErrorAt: Date | null;
  lastError: string | null;
  dockerVersion: string | null;
  labels: Record<string, string> | null;
  metadata: Record<string, unknown> | null;
  lastSeenAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const hostColumns = {
  id: hostsTable.id,
  organizationId: hostsTable.organizationId,
  createdByUserId: hostsTable.createdByUserId,
  name: hostsTable.name,
  description: hostsTable.description,
  endpoint: hostsTable.endpoint,
  status: hostsTable.status,
  lastErrorAt: hostsTable.lastErrorAt,
  lastError: hostsTable.lastError,
  dockerVersion: hostsTable.dockerVersion,
  labels: hostsTable.labels,
  metadata: hostsTable.metadata,
  lastSeenAt: hostsTable.lastSeenAt,
  createdAt: hostsTable.createdAt,
  updatedAt: hostsTable.updatedAt,
};

const containerColumns = {
  id: containersTable.id,
  organizationId: containersTable.organizationId,
  hostId: containersTable.hostId,
  containerId: containersTable.containerId,
  shortId: containersTable.shortId,
  name: containersTable.name,
  image: containersTable.image,
  state: containersTable.state,
  status: containersTable.status,
  created: containersTable.created,
  labels: containersTable.labels,
  ports: containersTable.ports,
  syncedAt: containersTable.syncedAt,
};

function toHostView(row: HostRow): HostView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    createdByUserId: row.createdByUserId,
    name: row.name,
    description: row.description,
    endpoint: row.endpoint,
    status: row.status,
    lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
    lastError: row.lastError,
    dockerVersion: row.dockerVersion,
    labels: row.labels,
    metadata: row.metadata,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Serializes every change to which engines an organization may use. Without it, a host could be
 * registered for a socket in the moment between checking for a disabled host and inserting the
 * new one. Take the lock after probing the engine, so a slow engine does not block the others.
 */
async function lockEngineAssignments(executor: DbExecutor, organizationId: string): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dockpilot:hosts:${organizationId}`}, 0))`,
  );
}

export interface CreateHostServiceInput extends CreateHostInput {
  organizationId: string;
  createdByUserId: string | null;
  executor?: DbExecutor;
}

/**
 * Registering a second host for the same socket would hand out exactly the engine access an
 * administrator suspended by disabling the first one.
 */
async function refuseDisabledEngine(
  executor: DbExecutor,
  organizationId: string,
  endpoint: DockerEndpoint,
  exceptHostId?: string,
): Promise<void> {
  const disabled = await executor
    .select({ id: hostsTable.id, name: hostsTable.name, endpoint: hostsTable.endpoint })
    .from(hostsTable)
    .where(and(eq(hostsTable.organizationId, organizationId), eq(hostsTable.status, 'disabled')));
  const match = disabled.find(
    (host) => host.id !== exceptHostId && isSameDockerSocket(endpoint, host.endpoint),
  );
  if (match) {
    throw conflictError(`This Docker endpoint belongs to the disabled host ${match.name}.`);
  }
}

/** Fits the 40 character column; distribution packages can report long version strings. */
function formatEngineVersion(version: { Version: string; Arch: string }): string {
  return `${version.Version}@${version.Arch}`.slice(0, 40);
}

/** Host names are unique per organization; report a clash instead of an internal error. */
function translateHostNameClash(error: unknown): unknown {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const { code, constraint_name: constraint } = cause as {
      code?: unknown;
      constraint_name?: unknown;
    };
    if (code === '23505' && constraint === 'hosts_organization_name_uq') {
      return conflictError('A host with this name already exists.');
    }
  }
  return error;
}

export async function createHost(input: CreateHostServiceInput): Promise<{ host: HostView }> {
  const executor = input.executor ?? db;
  const endpoint = parseDockerEndpoint(input.endpoint);
  // Checked first so a disabled engine is not even contacted, and again under the lock.
  await refuseDisabledEngine(executor, input.organizationId, endpoint);
  const version = await verifyDockerSocket(endpoint);

  const inserted = await executor
    .transaction(async (transaction) => {
      await lockEngineAssignments(transaction, input.organizationId);
      await refuseDisabledEngine(transaction, input.organizationId, endpoint);
      return transaction
        .insert(hostsTable)
        .values({
          organizationId: input.organizationId,
          createdByUserId: input.createdByUserId,
          name: input.name,
          description: input.description ?? null,
          endpoint: input.endpoint,
          status: 'healthy',
          dockerVersion: formatEngineVersion(version),
          labels: input.labels ?? null,
          metadata: input.metadata ?? null,
          lastSeenAt: new Date(),
        })
        .returning(hostColumns);
    })
    .catch((error: unknown) => {
      throw translateHostNameClash(error);
    });

  const row = inserted[0];
  if (!row) throw internalError('Host creation failed.');

  return { host: toHostView(row) };
}

export interface ListHostsInput {
  organizationId: string;
  limit: number;
  cursor?: string | undefined;
  executor?: DbExecutor;
}

export async function listHosts(
  input: ListHostsInput,
): Promise<{ hosts: HostView[]; nextCursor: string | null }> {
  const executor = input.executor ?? db;
  const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;
  if (input.cursor && !cursor) throw validationError('The pagination cursor is not valid.');

  const rows = await executor
    .select({ ...hostColumns, cursorKey: keysetTimestamp(hostsTable.createdAt) })
    .from(hostsTable)
    .where(
      and(
        eq(hostsTable.organizationId, input.organizationId),
        keysetAfter(hostsTable.createdAt, hostsTable.id, cursor),
      ),
    )
    .orderBy(desc(hostsTable.createdAt), desc(hostsTable.id))
    .limit(input.limit + 1);

  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  const overflow = rows.length > input.limit;

  return {
    hosts: page.map(toHostView),
    nextCursor: overflow && last ? encodeCursor([last.cursorKey, last.id]) : null,
  };
}

export async function getHost(input: {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}): Promise<HostView> {
  const executor = input.executor ?? db;
  const rows = await executor
    .select(hostColumns)
    .from(hostsTable)
    .where(
      and(eq(hostsTable.id, input.hostId), eq(hostsTable.organizationId, input.organizationId)),
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw notFoundError('The host does not exist.');
  return toHostView(row);
}

export interface UpdateHostInput {
  organizationId: string;
  hostId: string;
  name?: string;
  description?: string | null;
  endpoint?: string;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  executor?: DbExecutor;
}

export async function updateHost(input: UpdateHostInput): Promise<HostView> {
  const executor = input.executor ?? db;
  const patch: Partial<typeof hostsTable.$inferInsert> = { updatedAt: new Date() };

  if (input.name !== undefined) patch.name = input.name;
  if (input.description !== undefined) patch.description = input.description;
  if (input.labels !== undefined) patch.labels = input.labels;
  if (input.metadata !== undefined) patch.metadata = input.metadata;

  let endpoint: DockerEndpoint | null = null;
  if (input.endpoint !== undefined) {
    endpoint = parseDockerEndpoint(input.endpoint);
    await getHost({ ...input, executor });
    await refuseDisabledEngine(executor, input.organizationId, endpoint, input.hostId);
    const version = await verifyDockerSocket(endpoint);
    patch.endpoint = input.endpoint;
    patch.dockerVersion = formatEngineVersion(version);
    patch.lastSeenAt = new Date();
    patch.lastErrorAt = null;
    patch.lastError = null;
  }

  const updated = await executor
    .transaction(async (transaction) => {
      if (endpoint !== null) {
        await lockEngineAssignments(transaction, input.organizationId);
        await refuseDisabledEngine(transaction, input.organizationId, endpoint, input.hostId);
        // Changing the endpoint must not re-enable a host an administrator disabled, so the
        // status is read under the lock and not before the engine was probed.
        const current = await getHost({ ...input, executor: transaction });
        if (current.status !== 'disabled') patch.status = 'healthy';
      }
      return transaction
        .update(hostsTable)
        .set(patch)
        .where(
          and(eq(hostsTable.id, input.hostId), eq(hostsTable.organizationId, input.organizationId)),
        )
        .returning(hostColumns);
    })
    .catch((error: unknown) => {
      throw translateHostNameClash(error);
    });

  const row = updated[0];
  if (!row) throw notFoundError('The host does not exist.');
  return toHostView(row);
}

export interface DisableHostInput {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}

/** Works from every status: an unreachable engine must not keep a host from being suspended. */
export async function disableHost(input: DisableHostInput): Promise<HostView> {
  const executor = input.executor ?? db;
  const updated = await executor.transaction(async (transaction) => {
    await lockEngineAssignments(transaction, input.organizationId);
    return transaction
      .update(hostsTable)
      .set({ status: 'disabled', updatedAt: new Date() })
      .where(
        and(
          eq(hostsTable.id, input.hostId),
          eq(hostsTable.organizationId, input.organizationId),
          ne(hostsTable.status, 'disabled'),
        ),
      )
      .returning(hostColumns);
  });

  const row = updated[0];
  if (row) return toHostView(row);
  const existing = await getHost({ ...input, executor });
  throw conflictError(`Host ${existing.name} is already disabled.`);
}

export interface EnableHostInput {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}

/**
 * Lifts the suspension and reports what the engine answers right now. An engine that does not
 * answer leaves the host enabled in the `error` state instead of claiming it is healthy.
 */
export async function enableHost(input: EnableHostInput): Promise<HostView> {
  const executor = input.executor ?? db;
  const host = await getHost({ ...input, executor });
  const probe = await probeEngine(host.endpoint);
  const updated = await executor.transaction(async (transaction) => {
    await lockEngineAssignments(transaction, input.organizationId);
    return transaction
      .update(hostsTable)
      .set(probe)
      .where(
        and(eq(hostsTable.id, input.hostId), eq(hostsTable.organizationId, input.organizationId)),
      )
      .returning(hostColumns);
  });

  const row = updated[0];
  if (!row) throw notFoundError('The host does not exist.');
  return toHostView(row);
}

/** Contacts the engine and returns the host columns that describe the outcome. */
async function probeEngine(
  storedEndpoint: string,
): Promise<Partial<typeof hostsTable.$inferInsert>> {
  const now = new Date();
  try {
    const version = await verifyDockerSocket(parseDockerEndpoint(storedEndpoint));
    return {
      status: 'healthy',
      dockerVersion: formatEngineVersion(version),
      lastSeenAt: now,
      lastErrorAt: null,
      lastError: null,
      updatedAt: now,
    };
  } catch (error) {
    const lastError = error instanceof Error ? error.message : 'Docker engine unreachable';
    return {
      status: 'error',
      lastErrorAt: now,
      lastError: lastError.slice(0, 500),
      updatedAt: now,
    };
  }
}

export interface RemoveHostInput {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}

export async function removeHost(input: RemoveHostInput): Promise<void> {
  const executor = input.executor ?? db;
  const existing = await executor
    .select({ id: hostsTable.id })
    .from(hostsTable)
    .where(
      and(eq(hostsTable.id, input.hostId), eq(hostsTable.organizationId, input.organizationId)),
    )
    .limit(1);
  if (!existing[0]) throw notFoundError('The host does not exist.');
  await executor
    .delete(hostsTable)
    .where(
      and(eq(hostsTable.id, input.hostId), eq(hostsTable.organizationId, input.organizationId)),
    );
}

/**
 * Loads a host and refuses it when an administrator has disabled it, so disabling a host
 * also suspends every Docker operation that would otherwise reach the engine through it.
 */
export async function getOperableHost(input: {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}): Promise<HostView> {
  const host = await getHost(input);
  if (host.status === 'disabled') {
    throw conflictError(`Host ${host.name} is disabled. Enable it before running Docker actions.`);
  }
  // Two hosts can point at the same socket. Disabling one suspends the engine for both.
  await refuseDisabledEngine(
    input.executor ?? db,
    input.organizationId,
    parseDockerEndpoint(host.endpoint),
    host.id,
  );
  return host;
}

export interface RefreshHostInput {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}

export async function refreshHost(input: RefreshHostInput): Promise<HostView> {
  const executor = input.executor ?? db;
  const host = await getHost({ ...input, executor });

  // A disabled host stays disabled until an administrator explicitly enables it, even if the
  // Docker engine answers a probe.
  if (host.status === 'disabled') return host;

  await executor
    .update(hostsTable)
    .set(await probeEngine(host.endpoint))
    .where(and(eq(hostsTable.id, host.id), ne(hostsTable.status, 'disabled')));

  return await getHost({ ...input, executor });
}

// The stored enum has no 'unknown' member, and the engine reports only a handful of
// values, so normalize anything unexpected to a state the row can actually hold.
const PERSISTED_STATES = [
  'created',
  'running',
  'paused',
  'restarting',
  'removing',
  'exited',
  'dead',
] as const;
type PersistedState = (typeof PERSISTED_STATES)[number];

export function toPersistedState(status: string): PersistedState {
  return (PERSISTED_STATES as readonly string[]).includes(status)
    ? (status as PersistedState)
    : 'exited';
}

export interface SyncHostContainersInput {
  organizationId: string;
  hostId: string;
  executor?: DbExecutor;
}

export async function syncHostContainers(
  input: SyncHostContainersInput,
): Promise<{ synced: number }> {
  const executor = input.executor ?? db;
  const host = await getOperableHost(input);

  const endpoint = parseDockerEndpoint(host.endpoint);
  // Concurrent syncs of one host would both insert the same new container.
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dockpilot:sync:${host.id}`}, 0))`,
  );
  const dockerContainers = await listContainers(endpoint, true);

  const existingContainers = await executor
    .select({ id: containersTable.id, containerId: containersTable.containerId })
    .from(hostsTable)
    .innerJoin(
      containersTable,
      and(
        eq(containersTable.hostId, hostsTable.id),
        eq(containersTable.organizationId, hostsTable.organizationId),
      ),
    )
    .where(eq(hostsTable.id, input.hostId));

  const existingMap = new Map(existingContainers.map((c) => [c.containerId, c.id]));

  const newContainers: (typeof containersTable.$inferInsert)[] = [];
  const now = new Date();

  for (const dc of dockerContainers) {
    // The engine reports no names for a container that is being removed, and image references
    // can be longer than the column. Neither may make the whole sync fail.
    const firstName = (dc.Names as string[] | null)?.[0];
    const fields = {
      name: firstName && firstName !== '/' ? firstName.slice(0, 255) : null,
      image: dc.Image.slice(0, 255),
      state: toPersistedState(dc.State),
      status: dc.Status.slice(0, 120),
      created: dc.Created.toString(),
      labels: dc.Labels,
      ports: dc.Ports,
      syncedAt: now,
      shortId: dc.Id.slice(0, 12),
    };

    const existingId = existingMap.get(dc.Id);
    if (existingId) {
      // Refresh the stored state for a container DockPilot already knows about so a
      // re-sync reports the engine's current state instead of the first-seen state.
      await executor.update(containersTable).set(fields).where(eq(containersTable.id, existingId));
      existingMap.delete(dc.Id);
      continue;
    }

    newContainers.push({
      organizationId: input.organizationId,
      hostId: input.hostId,
      containerId: dc.Id,
      ...fields,
    });
  }

  if (newContainers.length > 0) {
    await executor.insert(containersTable).values(newContainers);
  }

  if (existingMap.size > 0) {
    const deletedIds = Array.from(existingMap.values());
    await executor
      .delete(containersTable)
      .where(
        and(eq(containersTable.hostId, input.hostId), inArray(containersTable.id, deletedIds)),
      );
  }

  return { synced: newContainers.length };
}

export interface ListHostContainersInput {
  organizationId: string;
  hostId: string;
  limit: number;
  cursor?: string | undefined;
  executor?: DbExecutor;
}

export async function listHostContainers(
  input: ListHostContainersInput,
): Promise<{ containers: ContainerView[]; nextCursor: string | null }> {
  const executor = input.executor ?? db;
  const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;
  if (input.cursor && !cursor) throw validationError('The pagination cursor is not valid.');

  const rows = await executor
    .select(containerColumns)
    .from(containersTable)
    .where(
      and(
        eq(containersTable.hostId, input.hostId),
        eq(containersTable.organizationId, input.organizationId),
        keysetAfter(containersTable.syncedAt, containersTable.id, cursor),
      ),
    )
    .orderBy(desc(containersTable.syncedAt), desc(containersTable.id))
    .limit(input.limit + 1);

  const page = rows.slice(0, input.limit);
  const overflow = rows.length > input.limit;
  const last = overflow ? page[page.length - 1] : null;

  return {
    containers: page.map(toContainerView),
    nextCursor: last ? encodeCursor([last.syncedAt.toISOString(), last.id]) : null,
  };
}

function toContainerView(row: typeof containersTable.$inferSelect): ContainerView {
  return {
    id: row.id,
    hostId: row.hostId,
    containerId: row.containerId,
    shortId: row.shortId,
    name: row.name,
    image: row.image,
    state: row.state,
    status: row.status ?? 'unknown',
    created: row.created ?? '',
    labels: row.labels,
    ports: row.ports,
    syncedAt: row.syncedAt.toISOString(),
  };
}
