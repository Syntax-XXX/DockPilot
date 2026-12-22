import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const DOCKER_DEFAULT_ALLOWLIST = ['/var/run/docker.sock', '/run/docker.sock'];
const DOCKER_REQUEST_TIMEOUT_MS = 5000;
// Deleting layers takes the engine far longer than answering a query.
const DOCKER_REMOVAL_TIMEOUT_MS = 60_000;
const DOCKER_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DOCKER_MAX_LOG_BYTES = 256 * 1024;

export interface DockerEndpoint {
  kind: 'unix';
  socketPath: string;
}

export interface DockerVersion {
  Version: string;
  ApiVersion: string;
  GitCommit: string;
  Os: string;
  Arch: string;
  KernelVersion: string;
  BuildTime: string;
  Experimental: boolean;
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  ImageID: string;
  State: string;
  Status: string;
  Created: number;
  Ports: unknown[];
  Labels: Record<string, string>;
  HostConfig: { AutoRestart: boolean };
  NetworkSettings?: { Networks?: Record<string, { NetworkID?: string } | null> | null };
}

export interface ContainerInspect {
  Id: string;
  Name: string;
  Image: string;
  ImageID: string;
  Created: string;
  State: {
    Status: string;
    Running: boolean;
    Paused: boolean;
    Restarting: boolean;
    OOMKilled: boolean;
    Dead: boolean;
    Pid: number;
    ExitCode: number | null;
    Error: string;
    StartedAt: string;
    FinishedAt: string;
    Health: {
      Status: string;
      FailingStreak: number;
      Log: unknown[];
    } | null;
  };
  Config: {
    Tty: boolean;
    Env: string[];
    Cmd: string[];
    Entrypoint: string[];
    Image: string;
    Labels: Record<string, string>;
  };
  HostConfig: {
    NetworkMode: string;
    PortBindings: Record<string, unknown[]>;
    Binds: string[];
    LogConfig: { Type: string; Config: Record<string, string> };
  };
  NetworkSettings: { Ports: Record<string, unknown[]> };
  Sysctl: Record<string, string>;
  Labels: Record<string, string>;
}

export interface ContainerStats {
  cpuPercent: number;
  memory: {
    usedBytes: number;
    limitBytes: number;
    percent: number;
  };
  network: {
    rxBytes: number;
    txBytes: number;
  };
  blockIo: {
    readBytes: number;
    writeBytes: number;
  };
  pids: number;
}

export interface ContainerStatsSample {
  read: string;
  cpu_stats: {
    cpu_usage: { total_usage: number };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats: {
    cpu_usage: { total_usage: number };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  memory_stats: {
    usage?: number;
    limit?: number;
    stats?: { inactive_file?: number };
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
  blkio_stats?: {
    io_service_bytes_recursive?: { op?: string; value?: number }[] | null;
  };
  pids_stats?: { current?: number };
}

export interface ImageSummary {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Size: number;
  Created: number;
  Containers?: number;
  Labels?: Record<string, string> | null;
}

export interface VolumeSummary {
  Name: string;
  Driver: string;
  Mountpoint: string;
  Scope: string;
  CreatedAt?: string | null;
  Labels?: Record<string, string> | null;
}

export interface NetworkSummary {
  Id: string;
  Name: string;
  Driver: string;
  Scope: string;
  Internal?: boolean;
  Attachable?: boolean;
  Created?: string | null;
  Containers?: Record<string, unknown> | null;
  Labels?: Record<string, string> | null;
}

export type ContainerState =
  'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead' | 'unknown';

export type HostStatus = 'healthy' | 'unhealthy' | 'disabled' | 'error';

const allowedSocketsEnv = process.env.DOCKPILOT_DOCKER_SOCKETS;
const allowedSocketPaths: string[] =
  allowedSocketsEnv
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean) ?? DOCKER_DEFAULT_ALLOWLIST;

let normalizedAllowedPaths: string[] | null = null;

function normalizeAllowedPaths(): string[] {
  if (normalizedAllowedPaths !== null) return normalizedAllowedPaths;
  const resolved = new Set<string>();
  for (const p of allowedSocketPaths) {
    try {
      const r = path.resolve(p);
      resolved.add(r);
      if (fs.existsSync(r) && fs.statSync(r).isDirectory()) {
        for (const entry of fs.readdirSync(r, { withFileTypes: true })) {
          if (entry.isFile()) resolved.add(path.resolve(path.join(r, entry.name)));
        }
      }
    } catch {
      // ignore invalid paths
    }
  }
  normalizedAllowedPaths = [...resolved];
  return normalizedAllowedPaths;
}

const DOCKER_ENDPOINT_PATTERN = /^unix:\/\/(\/[^?#]+)$/u;

export class DockerEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerEndpointError';
  }
}

export class DockerConnectionError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'DockerConnectionError';
    if (cause !== undefined) this.cause = cause;
  }
}

export class DockerApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'DockerApiError';
  }
}

export function parseDockerEndpoint(input: string): DockerEndpoint {
  const trimmed = input.trim();
  const match = DOCKER_ENDPOINT_PATTERN.exec(trimmed);
  if (!match?.[1]) {
    throw new DockerEndpointError(
      'Only unix:// Docker endpoints are supported for host registration.',
    );
  }
  const socketPath = path.resolve(match[1]);
  const normalized = normalizeAllowedPaths();
  const isAllowed = normalized.some(
    (allowed) => allowed === socketPath || socketPath.startsWith(allowed + '/'),
  );
  if (!isAllowed) {
    throw new DockerEndpointError(
      `Docker socket path is not in the operator allowlist. Allowed paths: ${normalized.join(', ')}`,
    );
  }
  return { kind: 'unix', socketPath };
}

function connectionError(error: Error): DockerConnectionError {
  const code = (error as NodeJS.ErrnoException).code;
  return new DockerConnectionError(
    `The Docker engine could not be reached${code ? ` (${code})` : ''}.`,
    error,
  );
}

function realSocketPath(socketPath: string): string {
  try {
    return fs.realpathSync(socketPath);
  } catch {
    return socketPath;
  }
}

/**
 * Compares resolved paths, because /var/run is usually a symlink to /run, and the file identity,
 * because a hard link or a second bind mount reaches the same engine under another path.
 */
export function isSameDockerSocket(endpoint: DockerEndpoint, storedEndpoint: string): boolean {
  const stored = DOCKER_ENDPOINT_PATTERN.exec(storedEndpoint.trim())?.[1];
  if (stored === undefined) return false;
  const storedPath = path.resolve(stored);
  if (realSocketPath(storedPath) === realSocketPath(endpoint.socketPath)) return true;
  try {
    const first = fs.statSync(storedPath);
    const second = fs.statSync(endpoint.socketPath);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

async function dockerRequest(
  endpoint: DockerEndpoint,
  method: string,
  requestPath: string,
  body?: string,
  timeoutMs = DOCKER_REQUEST_TIMEOUT_MS,
): Promise<{ status: number; body: unknown; rawBody: string; headers: http.IncomingHttpHeaders }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    settleReject(new DockerConnectionError('Docker request timed out.'));
    controller.abort();
  }, timeoutMs);

  let req: http.ClientRequest | null = null;
  let resolvePromise: (value: {
    status: number;
    body: unknown;
    rawBody: string;
    headers: http.IncomingHttpHeaders;
  }) => void;
  let rejectPromise: (reason: Error) => void;
  let settled = false;
  const settleResolve = (value: {
    status: number;
    body: unknown;
    rawBody: string;
    headers: http.IncomingHttpHeaders;
  }): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    resolvePromise(value);
  };
  const settleReject = (reason: Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    rejectPromise(reason);
  };
  const promise = new Promise<{
    status: number;
    body: unknown;
    rawBody: string;
    headers: http.IncomingHttpHeaders;
  }>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  try {
    const options: http.RequestOptions = {
      socketPath: endpoint.socketPath,
      method,
      path: requestPath,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      timeout: timeoutMs,
      signal: controller.signal,
    };

    req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > DOCKER_MAX_RESPONSE_BYTES) {
          res.destroy();
          settleReject(
            new DockerApiError(res.statusCode ?? 500, 'Docker response exceeded the allowed size.'),
          );
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 500;

        if (status >= 400) {
          try {
            const errBody = JSON.parse(rawBody || '{}') as { message?: unknown };
            if (typeof errBody.message === 'string') {
              settleReject(new DockerApiError(status, errBody.message));
            } else {
              settleReject(new DockerApiError(status, 'Unknown Docker error'));
            }
          } catch {
            settleReject(new DockerApiError(status, 'Unknown Docker error'));
          }
          return;
        }

        let parsedBody: unknown;
        if (rawBody.trim() === '') {
          parsedBody = {};
        } else {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            parsedBody = rawBody;
          }
        }

        settleResolve({ status, body: parsedBody, rawBody, headers: res.headers });
      });

      res.on('error', (err) => {
        settleReject(connectionError(err));
      });
    });

    req.on('error', (err) => {
      settleReject(connectionError(err));
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();

    return await promise;
  } finally {
    clearTimeout(timeout);
    if (req && !req.writableEnded) {
      req.destroy();
    }
  }
}

export async function dockerVersion(endpoint: DockerEndpoint): Promise<DockerVersion> {
  const { body } = await dockerRequest(endpoint, 'GET', '/version');
  const versionBody = body as {
    Version?: unknown;
    ApiVersion?: unknown;
    GitCommit?: unknown;
    Os?: unknown;
    Arch?: unknown;
    KernelVersion?: unknown;
    BuildTime?: unknown;
    Experimental?: unknown;
  };
  if (typeof versionBody.Version !== 'string' || typeof versionBody.ApiVersion !== 'string') {
    throw new DockerApiError(500, 'Docker /version response was malformed.');
  }
  return {
    Version: versionBody.Version,
    ApiVersion: versionBody.ApiVersion,
    GitCommit: typeof versionBody.GitCommit === 'string' ? versionBody.GitCommit : '',
    Os: typeof versionBody.Os === 'string' ? versionBody.Os : '',
    Arch: typeof versionBody.Arch === 'string' ? versionBody.Arch : '',
    KernelVersion: typeof versionBody.KernelVersion === 'string' ? versionBody.KernelVersion : '',
    BuildTime: typeof versionBody.BuildTime === 'string' ? versionBody.BuildTime : '',
    Experimental: typeof versionBody.Experimental === 'boolean' ? versionBody.Experimental : false,
  };
}

export async function listContainers(
  endpoint: DockerEndpoint,
  all = true,
): Promise<ContainerSummary[]> {
  const { body } = await dockerRequest(
    endpoint,
    'GET',
    `/containers/json?all=${all ? '1' : '0'}&size=0`,
  );
  if (!Array.isArray(body)) return [];
  return body as ContainerSummary[];
}

export async function inspectContainer(
  endpoint: DockerEndpoint,
  containerId: string,
): Promise<ContainerInspect> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const { body } = await dockerRequest(endpoint, 'GET', `/containers/${containerId}/json`);
  return body as ContainerInspect;
}

export async function containerLogs(
  endpoint: DockerEndpoint,
  containerId: string,
  tailLines = 100,
  maxBytes = DOCKER_MAX_LOG_BYTES,
  requestTimeoutMs = DOCKER_REQUEST_TIMEOUT_MS,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const rawBuffer = await fetchContainerLogsRaw(
    endpoint,
    containerId,
    tailLines,
    maxBytes,
    requestTimeoutMs,
  );
  const inspect = await inspectContainer(endpoint, containerId);
  const isTty = inspect.Config.Tty;
  return demuxDockerLogs(rawBuffer, isTty);
}

async function fetchContainerLogsRaw(
  endpoint: DockerEndpoint,
  containerId: string,
  tailLines: number,
  maxBytes: number,
  requestTimeoutMs: number,
): Promise<Buffer> {
  if (!Number.isSafeInteger(tailLines) || tailLines < 1 || tailLines > 1000) {
    throw new DockerApiError(400, 'Container log tail must be between 1 and 1000 lines.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DOCKER_MAX_LOG_BYTES) {
    throw new DockerApiError(400, 'Container log size limit is invalid.');
  }
  if (
    !Number.isSafeInteger(requestTimeoutMs) ||
    requestTimeoutMs < 1 ||
    requestTimeoutMs > DOCKER_REQUEST_TIMEOUT_MS
  ) {
    throw new DockerApiError(400, 'Container log timeout is invalid.');
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let settled = false;
  const params = new URLSearchParams({
    stdout: '1',
    stderr: '1',
    tail: String(tailLines),
  });

  const options: http.RequestOptions = {
    socketPath: endpoint.socketPath,
    method: 'GET',
    path: `/containers/${containerId}/logs?${params.toString()}`,
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(requestTimeoutMs),
  };

  return await new Promise<Buffer>((resolve, reject) => {
    const finish = (error?: Error, buffer?: Buffer) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(buffer ?? Buffer.alloc(0));
    };
    const req = http.request(options, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        finish(new DockerApiError(res.statusCode ?? 500, 'Unable to retrieve container logs.'));
        return;
      }

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          const error = new DockerApiError(413, 'Container logs exceed the allowed size.');
          finish(error);
          res.destroy(error);
          req.destroy(error);
          return;
        }
        chunks.push(chunk);
      });
      res.on('aborted', () => {
        finish(new DockerConnectionError('Docker log response ended before the stream completed.'));
      });
      res.on('close', () => {
        if (!res.complete) {
          finish(
            new DockerConnectionError('Docker log response ended before the stream completed.'),
          );
        }
      });
      res.on('end', () => {
        if (!settled) finish(undefined, Buffer.concat(chunks));
      });
      res.on('error', (error) => {
        finish(
          new DockerConnectionError(
            'Docker log response failed before the stream completed.',
            error,
          ),
        );
      });
    });

    req.setTimeout(requestTimeoutMs, () => {
      const error = new DockerConnectionError('Docker log request timed out.');
      finish(error);
      req.destroy(error);
    });
    req.on('error', (error) => {
      finish(
        new DockerConnectionError(
          'Docker log request failed before the response completed.',
          error,
        ),
      );
    });
    req.end();
  });
}

export function demuxDockerLogs(buffer: Buffer, isTty: boolean): string {
  if (isTty) {
    return buffer.toString('utf8');
  }

  let offset = 0;
  let outputBytes = 0;
  let outputLines = 1;
  const maxFrames = 10000;
  const chunks: string[] = [];

  while (
    offset + 8 <= buffer.length &&
    outputBytes < DOCKER_MAX_LOG_BYTES &&
    outputLines < maxFrames
  ) {
    const size = buffer.readUInt32BE(offset + 4);
    const streamType = buffer[offset];
    offset += 8;

    if (offset + size > buffer.length) break;

    if (streamType === 1 || streamType === 2) {
      const remainingBytes = DOCKER_MAX_LOG_BYTES - outputBytes;
      const chunk = buffer.toString('utf8', offset, offset + Math.min(size, remainingBytes));
      chunks.push(chunk);
      outputBytes += Buffer.byteLength(chunk, 'utf8');
      outputLines += (chunk.match(/\n/gu) ?? []).length;
    }
    offset += size;
  }

  return chunks.join('');
}

export async function startContainer(endpoint: DockerEndpoint, containerId: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const { status } = await dockerRequest(endpoint, 'POST', `/containers/${containerId}/start`);
  if (status !== 204 && status !== 304) {
    throw new DockerApiError(status, `Failed to start container: ${String(status)}.`);
  }
}

export async function stopContainer(
  endpoint: DockerEndpoint,
  containerId: string,
  timeoutSec = 10,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const { status } = await dockerRequest(
    endpoint,
    'POST',
    `/containers/${containerId}/stop?t=${String(timeoutSec)}`,
    undefined,
    timeoutSec * 1000 + DOCKER_REQUEST_TIMEOUT_MS,
  );
  if (status === 304) throw new DockerApiError(status, 'The container is already stopped.');
  if (status !== 204) {
    throw new DockerApiError(status, `Failed to stop container: ${String(status)}.`);
  }
}

export async function restartContainer(
  endpoint: DockerEndpoint,
  containerId: string,
  timeoutSec = 10,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const { status } = await dockerRequest(
    endpoint,
    'POST',
    `/containers/${containerId}/restart?t=${String(timeoutSec)}`,
    undefined,
    timeoutSec * 1000 + DOCKER_REQUEST_TIMEOUT_MS,
  );
  if (status !== 204) {
    throw new DockerApiError(status, `Failed to restart container: ${String(status)}.`);
  }
}

export async function removeContainer(
  endpoint: DockerEndpoint,
  containerId: string,
  force = false,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const { status } = await dockerRequest(
    endpoint,
    'DELETE',
    `/containers/${containerId}?force=${force ? '1' : '0'}&v=0`,
    undefined,
    DOCKER_REMOVAL_TIMEOUT_MS,
  );
  if (status !== 204) {
    throw new DockerApiError(status, `Failed to remove container: ${String(status)}.`);
  }
}

export function socketExists(socketPath: string): boolean {
  try {
    return fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

export function verifyDockerSocket(endpoint: DockerEndpoint): Promise<DockerVersion> {
  return dockerVersion(endpoint);
}

export function systemInfo(endpoint: DockerEndpoint): Promise<Record<string, unknown>> {
  return dockerRequest(endpoint, 'GET', '/info').then(
    ({ body }) => body as Record<string, unknown>,
  );
}

export async function listImages(endpoint: DockerEndpoint, all = true): Promise<ImageSummary[]> {
  const { body } = await dockerRequest(endpoint, 'GET', `/images/json?all=${all ? '1' : '0'}`);
  if (!Array.isArray(body)) return [];
  return body as ImageSummary[];
}

export async function listVolumes(endpoint: DockerEndpoint): Promise<VolumeSummary[]> {
  const { body } = await dockerRequest(endpoint, 'GET', '/volumes');
  const volumes = (body as { Volumes?: VolumeSummary[] | null }).Volumes;
  return Array.isArray(volumes) ? volumes : [];
}

export async function listNetworks(endpoint: DockerEndpoint): Promise<NetworkSummary[]> {
  const { body } = await dockerRequest(endpoint, 'GET', '/networks');
  if (!Array.isArray(body)) return [];
  return body as NetworkSummary[];
}

export async function removeImage(
  endpoint: DockerEndpoint,
  imageId: string,
  force = false,
): Promise<void> {
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) {
    throw new DockerApiError(400, 'Invalid image reference format.');
  }
  const { status } = await dockerRequest(
    endpoint,
    'DELETE',
    `/images/${encodeURIComponent(imageId)}?force=${force ? '1' : '0'}&noprune=0`,
    undefined,
    DOCKER_REMOVAL_TIMEOUT_MS,
  );
  if (status !== 200 && status !== 204) {
    throw new DockerApiError(status, `Failed to remove image: ${String(status)}.`);
  }
}

export async function containerStats(
  endpoint: DockerEndpoint,
  containerId: string,
): Promise<ContainerStats> {
  if (!/^[a-f0-9]{64}$/u.test(containerId)) {
    throw new DockerApiError(400, 'Invalid container ID format.');
  }
  const { body } = await dockerRequest(
    endpoint,
    'GET',
    `/containers/${containerId}/stats?stream=0`,
  );
  return normalizeContainerStats(body as ContainerStatsSample);
}

export function normalizeContainerStats(sample: ContainerStatsSample): ContainerStats {
  const cpuDelta =
    sample.cpu_stats.cpu_usage.total_usage - sample.precpu_stats.cpu_usage.total_usage;
  const systemDelta =
    (sample.cpu_stats.system_cpu_usage ?? 0) - (sample.precpu_stats.system_cpu_usage ?? 0);
  const onlineCpus = sample.cpu_stats.online_cpus ?? sample.precpu_stats.online_cpus ?? 1;
  const cpuPercent =
    systemDelta > 0 && cpuDelta > 0
      ? Number(((cpuDelta / systemDelta) * onlineCpus * 100).toFixed(2))
      : 0;

  const rawUsage = sample.memory_stats.usage ?? 0;
  const inactiveFile = sample.memory_stats.stats?.inactive_file ?? 0;
  const usedBytes = Math.max(0, rawUsage - inactiveFile);
  const limitBytes = sample.memory_stats.limit ?? 0;
  const memoryPercent = limitBytes > 0 ? Number(((usedBytes / limitBytes) * 100).toFixed(2)) : 0;

  let rxBytes = 0;
  let txBytes = 0;
  for (const iface of Object.values(sample.networks ?? {})) {
    rxBytes += iface.rx_bytes ?? 0;
    txBytes += iface.tx_bytes ?? 0;
  }

  let readBytes = 0;
  let writeBytes = 0;
  for (const entry of sample.blkio_stats?.io_service_bytes_recursive ?? []) {
    const op = entry.op?.toLowerCase();
    if (op === 'read') readBytes += entry.value ?? 0;
    if (op === 'write') writeBytes += entry.value ?? 0;
  }

  return {
    cpuPercent,
    memory: { usedBytes, limitBytes, percent: memoryPercent },
    network: { rxBytes, txBytes },
    blockIo: { readBytes, writeBytes },
    pids: sample.pids_stats?.current ?? 0,
  };
}
