import { createHash, timingSafeEqual } from 'crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import type { Account, Project, Task, TaskArtifact } from '@doubao-studio/contracts';
import type { ControlCommandResult, ControlTaskAction } from './controlTypes';

import type { CsvBatches } from './CsvBatches';

const API_VERSION = 'v1';
const UNBATCHED = '_unbatched';
const MAX_BODY_BYTES = 16 * 1024;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,160}$/;

export interface LocalControlDependencies {
  token: string;
  expiresAtMs: number;
  batches?: CsvBatches;
  changed?: (ids: string[], schedule: boolean) => void;
  listProjects: () => Project[];
  listTasks: () => Task[];
  listAccounts: () => Account[];
  isRendererReady: () => boolean;
  dispatch: (command: {
    requestId: string;
    action: ControlTaskAction;
    runId?: string;
    projectId: string;
    batchId: string;
    taskId: string;
  }) => Promise<ControlCommandResult>;
  assign: (command: {
    projectId: string;
    batchId: string;
    taskId: string;
    accountId: string;
  }) => Promise<{ success: boolean; code: string }>;
  downloadArtifact: (command: {
    projectId: string;
    batchId: string;
    taskId: string;
    artifactId: string;
  }) => Promise<{ success: boolean; code: string; jobId?: string; bytes?: number }>;
  now?: () => string;
  nowMs?: () => number;
}

interface CachedResponse {
  fingerprint: string;
  status: number;
  body: Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function authorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(token, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function isAllowedHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}


function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function sanitizeProject(project: Project, tasks: Task[]): Record<string, unknown> {
  return {
    id: project.id,
    name: project.name,
    archived: project.archived,
    taskCount: tasks.filter((task) => (task.projectId || 'default-project') === project.id).length,
  };
}

function sanitizeTask(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    projectId: task.projectId || 'default-project',
    batchId: task.batchId || UNBATCHED,
    status: task.status,
    mode: task.mode,
    assignedAccountId: task.assignedAccountId,
    executionIntent: task.executionIntent || 'hold',
    runId: task.runtime?.runId,
    stage: task.runtime?.stage,
    attempt: task.runtime?.attempt,
    estimatedQuotaUnits: task.runtime?.estimatedQuotaUnits,
    attachmentCount: task.attachments?.length ?? 0,
    runAttachmentCount: task.runtime?.input?.attachments?.length,
    generationReply: task.runtime?.generationReplyObservedAt ? 'observed' :
      task.runtime?.generationReplyIntentAt ? 'intent_recorded' : undefined,
    errorCode: task.errorInfo?.code,
    entryTrace: /^composer:[a-z_]+:\d+(?::(?:entry|promo|trigger|option))*$/.test(task.runtime?.controlReadiness?.entryTrace || '')
      ? task.runtime?.controlReadiness?.entryTrace : undefined,
    outputCount: task.outputs.length + (task.artifacts || []).filter((item) => item.localDownloadId).length,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function sanitizeAccount(account: Account, tasks: Task[]): Record<string, unknown> {
  const quota = account.seedanceQuota;
  const remainingUnits = quota ? Math.max(0, quota.estimatedTotalUnits - quota.usedUnits) : null;
  const availability = account.health?.availability?.state || 'unknown';
  return {
    id: account.id,
    displayName: account.name,
    platform: account.platform || 'doubao',
    health: account.health?.loginState || 'unknown',
    availability,
    ...(account.platform === 'dola' ? { videoAutomation: {
      access: 'enabled_for_account',
      model: 'seedance-2.0-fast', minimumSeconds: 4, maximumSeconds: 10, quota: 'live_readback_required',
      input: 'text',
    } } : {}),
    predictedQuota: quota ? { date: quota.date, remainingUnits, exhausted: quota.exhausted, updatedAt: quota.updatedAt } : null,
    busy: account.status === 'busy' || tasks.some((task) => task.assignedAccountId === account.id && ['executing', 'generating'].includes(task.status)),
    actionRequired: availability === 'action_required'
      || availability === 'login_required'
      || account.health?.verificationRequired === true
      || account.health?.loginState === 'expired',
  };
}

function artifactDownloadAvailable(artifact: TaskArtifact): boolean {
  if (artifact.validation?.state === 'expired' || artifact.validation?.state === 'invalid') return false;
  try {
    return ['http:', 'https:'].includes(new URL(artifact.url).protocol);
  } catch {
    return false;
  }
}

function sanitizeArtifact(artifact: TaskArtifact, task: Task, accounts: Account[]): Record<string, unknown> {
  const account = accounts.find((item) => item.id === task.assignedAccountId);
  return {
    id: artifact.id,
    type: artifact.kind,
    discoveredAt: artifact.discoveredAt,
    validationState: artifact.validation?.state || 'unknown',
    ...(artifact.localDownloadId ? { locallySaved: true, durationSeconds: artifact.durationSeconds } : {}),
    downloadAvailable: !!artifact.localDownloadId ||
      (artifactDownloadAvailable(artifact) && !!account && (account.platform || 'doubao') === 'doubao'),
  };
}

async function readJson(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('BODY_TOO_LARGE');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('INVALID_JSON');
  return parsed as Record<string, unknown>;
}

export class LocalControlServer {
  private server: Server | null = null;
  private port = 0;
  private readonly replay = new Map<string, CachedResponse>();
  private readonly inFlight = new Map<string, { fingerprint: string; response: Promise<CachedResponse> }>();
  private readonly now: () => string;
  private readonly nowMs: () => number;

  constructor(private readonly deps: LocalControlDependencies) {
    this.now = deps.now || (() => new Date().toISOString());
    this.nowMs = deps.nowMs || (() => Date.now());
  }

  async start(requestedPort = 0): Promise<number> {
    if (this.server) throw new Error('CONTROL_SERVER_ALREADY_STARTED');
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new Error('INVALID_CONTROL_PORT');
    }
    const server = createServer((req, res) => void this.handle(req, res));
    server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    this.replay.clear();
    this.inFlight.clear();
    if (!server) return;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  private async executeIdempotent(
    requestId: string,
    fingerprint: string,
    operation: () => Promise<CachedResponse>,
  ): Promise<CachedResponse> {
    const prior = this.replay.get(requestId);
    if (prior) {
      return prior.fingerprint === fingerprint
        ? prior
        : { fingerprint, status: 409, body: { ok: false, code: 'REQUEST_ID_CONFLICT', requestId } };
    }
    const pending = this.inFlight.get(requestId);
    if (pending) {
      return pending.fingerprint === fingerprint
        ? pending.response
        : { fingerprint, status: 409, body: { ok: false, code: 'REQUEST_ID_CONFLICT', requestId } };
    }
    const responsePromise = Promise.resolve()
      .then(operation)
      .catch(() => ({
        fingerprint,
        status: 503,
        body: { ok: false, code: 'CONTROL_OPERATION_FAILED', requestId },
      }));
    this.inFlight.set(requestId, { fingerprint, response: responsePromise });
    const completed = await responsePromise.finally(() => this.inFlight.delete(requestId));
    this.replay.set(requestId, completed);
    if (this.replay.size > 1000) {
      const oldest = this.replay.keys().next().value;
      if (oldest) this.replay.delete(oldest);
    }
    return completed;
  }

  // 单一封闭路由表刻意集中安全门禁，便于审计每条路径均经过 Host/Origin/Auth 校验。
  // eslint-disable-next-line complexity
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const port = this.port || (this.server?.address() as AddressInfo | null)?.port || 0;
    if (!isAllowedHost(req.headers.host, port) || !isAllowedOrigin(req.headers.origin, port)) {
      send(res, 403, { ok: false, code: 'LOCAL_ORIGIN_REQUIRED' });
      return;
    }
    if (!authorized(req.headers.authorization, this.deps.token)) {
      send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
      return;
    }
    if (this.nowMs() >= this.deps.expiresAtMs) {
      send(res, 401, { ok: false, code: 'TOKEN_EXPIRED' });
      return;
    }

    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== API_VERSION) {
        send(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      if (req.method === 'GET' && parts[1] === 'health' && parts.length === 2) {
        const rendererReady = this.deps.isRendererReady();
        send(res, 200, { ok: true, ready: rendererReady, rendererReady, protocolVersion: API_VERSION, pid: process.pid, time: this.now() });
        return;
      }
      const projects = this.deps.listProjects();
      const tasks = this.deps.listTasks();
      if (req.method === 'GET' && parts[1] === 'projects' && parts.length === 2) {
        send(res, 200, { ok: true, projects: projects.map((project) => sanitizeProject(project, tasks)) });
        return;
      }
      if (req.method === 'GET' && parts[1] === 'accounts' && parts.length === 2) {
        send(res, 200, { ok: true, accounts: this.deps.listAccounts().map((account) => sanitizeAccount(account, tasks)) });
        return;
      }
      const projectId = parts[2];
      if (parts[1] !== 'projects' || !SAFE_ID.test(projectId || '')) {
        send(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      const project = projects.find((item) => item.id === projectId);
      if (!project) {
        send(res, 404, { ok: false, code: 'PROJECT_NOT_FOUND' });
        return;
      }
      const projectTasks = tasks.filter((task) => (task.projectId || 'default-project') === projectId);
      if (req.method === 'GET' && parts.length === 3) {
        send(res, 200, { ok: true, project: sanitizeProject(project, tasks) });
        return;
      }
      const importing = parts.length === 5 && parts[3] === 'imports' && parts[4] === 'csv';
      const arming = parts.length === 6 && parts[3] === 'batches' && SAFE_ID.test(parts[4]) && parts[5] === 'arm';
      if (req.method === 'POST' && (importing || arming)) {
        const batches = this.deps.batches;
        if (project.archived || !batches || !this.deps.isRendererReady()) {
          send(res, 409, { ok:false, code:project.archived ? 'PROJECT_ARCHIVED' : 'RENDERER_NOT_READY' });
          return;
        }
        const body = await readJson(req, importing ? 1450000 : MAX_BODY_BYTES);
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        if (!SAFE_ID.test(requestId) || requestId.length < 8 || (arming && Object.keys(body).some(k => !['requestId','expectedCount'].includes(k)))) {
          send(res, 400, {ok:false, code:'INVALID_REQUEST'});
          return;
        }
        if (!this.deps.isRendererReady() || !this.deps.listProjects().some(p => p.id === projectId && !p.archived)) {
          send(res,409,{ok:false,code:'TARGET_UNAVAILABLE'});
          return;
        }
        if (importing && body.dryRun !== false) {
          const result = batches.import(projectId,body);
          send(res,result.ok ? 200 : 409,result);
          return;
        }
        const fingerprint = createHash('sha256').update(JSON.stringify([parts, Object.entries(body).sort(([a],[b]) => a.localeCompare(b))])).digest('hex');
        const completed = await this.executeIdempotent(requestId, fingerprint, async () => {
          const result = importing ? batches.import(projectId,body) : batches.arm(projectId,parts[4],body);
          if (result.ok) this.deps.changed?.((result.rows || []).map(r => String(r.taskId)), arming && !!result.armedCount);
          return { fingerprint, status:result.ok ? 200 : 409, body:result };
        });
        send(res,completed.status,completed.body);
        return;
      }
      if (parts[3] !== 'batches') {
        send(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      if (req.method === 'GET' && parts.length === 4) {
        const batches = [...new Set(projectTasks.map((task) => task.batchId || UNBATCHED))];
        send(res, 200, { ok: true, batches: batches.map((batchId) => ({
          id: batchId,
          taskCount: projectTasks.filter((task) => (task.batchId || UNBATCHED) === batchId).length,
        })) });
        return;
      }
      const batchId = parts[4];
      if (!SAFE_ID.test(batchId || '') || parts[5] !== 'tasks') {
        send(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      const batchTasks = projectTasks.filter((task) => (task.batchId || UNBATCHED) === batchId);
      if (req.method === 'GET' && parts.length === 6) {
        send(res, 200, { ok: true, tasks: batchTasks.map(sanitizeTask) });
        return;
      }
      const taskId = parts[6];
      if (!SAFE_ID.test(taskId || '')) {
        send(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      const task = batchTasks.find((item) => item.id === taskId);
      if (!task) {
        const sameProject = projectTasks.some((item) => item.id === taskId);
        send(res, 404, { ok: false, code: sameProject ? 'BATCH_TASK_MISMATCH' : 'TASK_NOT_FOUND' });
        return;
      }
      if (req.method === 'GET' && parts.length === 7) {
        send(res, 200, { ok: true, task: sanitizeTask(task) });
        return;
      }
      if (req.method === 'GET' && parts[7] === 'artifacts' && parts.length === 8) {
        const accounts = this.deps.listAccounts();
        send(res, 200, { ok: true, artifacts: (task.artifacts || []).map((artifact) => sanitizeArtifact(artifact, task, accounts)) });
        return;
      }

      if (req.method === 'POST' && parts[7] === 'artifacts' && parts[9] === 'download' && parts.length === 10) {
        const artifactId = parts[8];
        if (!SAFE_ID.test(artifactId || '')) {
          send(res, 404, { ok: false, code: 'NOT_FOUND' });
          return;
        }
        const artifact = task.artifacts?.find((item) => item.id === artifactId);
        if (!artifact) {
          send(res, 404, { ok: false, code: 'ARTIFACT_NOT_FOUND' });
          return;
        }
        const body = await readJson(req);
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        if (!SAFE_ID.test(requestId) || requestId.length < 8) {
          send(res, 400, { ok: false, code: 'INVALID_REQUEST_ID' });
          return;
        }
        if ('url' in body || 'saveDir' in body || 'directory' in body) {
          send(res, 400, { ok: false, code: 'UNSUPPORTED_DOWNLOAD_INPUT' });
          return;
        }
        const fingerprint = createHash('sha256').update(`download\n${projectId}\n${batchId}\n${taskId}\n${artifactId}`).digest('hex');
        const completed = await this.executeIdempotent(requestId, fingerprint, async () => {
          const result = await this.deps.downloadArtifact({ projectId, batchId, taskId, artifactId });
          return {
            fingerprint,
            status: result.success ? 200 : result.code === 'ARTIFACT_NOT_FOUND' ? 404 : 409,
            body: { ok: result.success, code: result.code, requestId, jobId: result.jobId, bytes: result.bytes },
          };
        });
        send(res, completed.status, completed.body);
        return;
      }

      if (req.method === 'POST' && parts[7] === 'assign' && parts.length === 8) {
        const body = await readJson(req);
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        const accountId = typeof body.accountId === 'string' ? body.accountId : '';
        if (!SAFE_ID.test(requestId) || requestId.length < 8) {
          send(res, 400, { ok: false, code: 'INVALID_REQUEST_ID' });
          return;
        }
        if (!SAFE_ID.test(accountId)) {
          send(res, 400, { ok: false, code: 'INVALID_ACCOUNT_ID' });
          return;
        }
        if (!this.deps.listAccounts().some((account) => account.id === accountId)) {
          send(res, 404, { ok: false, code: 'ACCOUNT_NOT_FOUND' });
          return;
        }
        const fingerprint = createHash('sha256').update(`assign\n${projectId}\n${batchId}\n${taskId}\n${accountId}`).digest('hex');
        const completed = await this.executeIdempotent(requestId, fingerprint, async () => {
          const result = await this.deps.assign({ projectId, batchId, taskId, accountId });
          if (result.success) this.deps.changed?.([taskId], false);
          return {
            fingerprint,
            status: result.success ? 200 : result.code === 'ACCOUNT_NOT_FOUND' ? 404 : 409,
            body: { ok: result.success, code: result.code, requestId, assignedAccountId: result.success ? accountId : undefined },
          };
        });
        send(res, completed.status, completed.body);
        return;
      }
      const action = parts[7] as ControlTaskAction;
      if (req.method !== 'POST' || parts.length !== 8 || !['start', 'pause', 'cancel', 'retry', 'reconcile', 'confirm-generation'].includes(action)) {
        send(res, 404, { ok: false, code: 'NOT_FOUND' });
        return;
      }
      const body = await readJson(req);
      const requestId = typeof body.requestId === 'string' ? body.requestId : '';
      if (!SAFE_ID.test(requestId) || requestId.length < 8) {
        send(res, 400, { ok: false, code: 'INVALID_REQUEST_ID' });
        return;
      }
      const runId = typeof body.runId === 'string' ? body.runId : undefined;
      if ((action === 'reconcile' || action === 'confirm-generation') && (!runId || !SAFE_ID.test(runId) || Object.keys(body).some(k => !['requestId','runId'].includes(k)))) {
        send(res,400,{ok:false,code:'RUN_ID_REQUIRED'});
        return;
      }
      const fingerprint = createHash('sha256').update(`${runId || ''}\n${action}\n${projectId}\n${batchId}\n${taskId}`).digest('hex');
      const completed = await this.executeIdempotent(requestId, fingerprint, () => this.deps.dispatch({ requestId, action, projectId, batchId, taskId, ...((action === 'reconcile' || action === 'confirm-generation') ? { runId } : {}) }).then((result) => {
        const unavailable = result.code === 'RENDERER_UNAVAILABLE' || result.code === 'RENDERER_NOT_READY';
        const status = result.ok ? 202 : unavailable ? 503 : 409;
        return {
          fingerprint,
          status,
          body: { ok: result.ok, code: result.code, accepted: result.accepted === true, requestId },
        };
      }));
      send(res, completed.status, completed.body);
    } catch (error) {
      const code = error instanceof Error && error.message === 'BODY_TOO_LARGE'
        ? 'BODY_TOO_LARGE'
        : 'INVALID_REQUEST';
      send(res, code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, code });
    }
  }
}

export const LOCAL_CONTROL_UNBATCHED = UNBATCHED;
