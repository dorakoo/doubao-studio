/**
 * main/ipc/tasks.ts
 * 任务调度 IPC 处理器
 * 负责：任务队列管理、状态流转、批量操作、生成模式
 */

import { app, ipcMain, dialog, session, webContents } from 'electron';
import type { WebContents } from 'electron';
import { captureNativeDolaVideo } from '../utils/nativeDolaDownload';
import { stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { readJSON, writeJSON } from '../utils/store';
import { normalizeTasks, normalizeDownloadJobs } from '../utils/persistenceNormalization';
import { validateDownloadResponse, classifyDownloadException } from '../utils/downloadValidation';
import { resolvePublicShareMedia } from '../utils/publicShareMedia';
import { v4 as uuidv4 } from 'uuid';
import { getDefaultProjectId } from './projects';
import { replaceIpcHandlers } from './lifecycle';
import { hasSavedDolaDownload, recoverInterruptedDownloads, removeExactDownloadPart } from '../utils/downloadRecovery';
import { TaskEventStream } from '../core/TaskEventStream';
import { TaskRepository } from '../core/TaskRepository';
import { CsvBatches } from '../control/CsvBatches';
import { listAccountsForLocalControl } from './accounts';
import { TaskService } from '../core/TaskService';
import type { ArtifactProbeResult } from '../core/TaskService';
import type {
  Task,
  TaskErrorInfo,
  TaskRunSnapshot,
  TaskRunRecord,
  TaskLock,
  TaskArtifact,
  DownloadJob,
  TaskAddParams,
  TaskAssignParams,
  TaskRecordDolaResultParams,
  DolaManualResult,
  Account,
  TaskUpdateStatusParams,
  TaskUpdateRuntimeParams,  TaskSetQualityVerdictParams,
  TaskAcquireLockParams,
  TaskRenewLockParams,
  TaskReleaseLockParams,
  TaskImportCsvParams,
  TaskUpdateInput,
  TaskIdParams,
  CompletedOutput,
  TaskDownloadOutputsParams,
  TaskValidateArtifactParams,
  TaskValidateArtifactResult,
  TaskSaveAdapterReportParams,
} from '@doubao-studio/contracts';

// ==================== 类型定义 ====================

// 枚举/联合类型、领域模型接口和 IPC DTO 已迁移至 @doubao-studio/contracts。
// 此处通过 import type 引用，不产生运行时依赖。

export type {
  Task,
  TaskErrorInfo,
  TaskRunSnapshot,
  TaskRunRecord,
  TaskLock,
  TaskArtifact,
  DownloadJob,
};

// ==================== 数据持久化 ====================

const DOWNLOAD_STORE_FILE = 'downloads.json';
let downloadRecoveryApplied = false;
export const taskEventStream = new TaskEventStream();
const taskRepository = new TaskRepository({
  read: (filename, fallback) => readJSON(filename, fallback),
  write: (filename, data) => writeJSON(filename, data),
  normalize: normalizeTasks,
  defaultProjectId: getDefaultProjectId,
  events: taskEventStream,
  warn: (message, details) => console.warn(message, details),
});
const taskService = new TaskService({
  store: taskRepository,
  defaultProjectId: getDefaultProjectId,
  probeArtifact: createArtifactProbe(),
  basename: (value) => require('path').basename(value),
});

export function csvBatches(): CsvBatches {
  const root = require('node:path').join(app.getPath('userData'), 'DoubaoStudioAssets');
  return new CsvBatches(taskService, listAccountsForLocalControl, root);
}

/** 仅供同进程本机控制面只读使用；返回脱敏由控制面负责。 */
export function listTasksForLocalControl(): Task[] {
  const result = taskService.getTasks();
  if (!result.success) throw new Error(result.error);
  return result.data;
}

export interface LocalControlTaskLocator {
  projectId: string;
  batchId: string;
  taskId: string;
}

function locateTaskForLocalControl(locator: LocalControlTaskLocator): Task | null {
  const tasks = listTasksForLocalControl();
  return tasks.find((task) =>
    task.id === locator.taskId
    && (task.projectId || 'default-project') === locator.projectId
    && (task.batchId || '_unbatched') === locator.batchId
  ) || null;
}

/** 本机控制面指派出口：重新核对账号与任务归属，并只调用正式 TaskService.assign。 */
export function assignTaskForLocalControl(
  locator: LocalControlTaskLocator & { accountId: string },
): { success: boolean; code: string } {
  const accounts = readJSON<Array<{ id?: unknown }>>('accounts.json', []);
  if (!accounts.some((item) => item.id === locator.accountId)) {
    return { success: false, code: 'ACCOUNT_NOT_FOUND' };
  }
  if (!locateTaskForLocalControl(locator)) return { success: false, code: 'TASK_SCOPE_MISMATCH' };
  const result = taskService.assign({ taskId: locator.taskId, accountId: locator.accountId });
  if (!result.success) {
    const code = result.error.includes('执行中') ? 'TASK_ACTIVE' : result.error.includes('不存在') ? 'TASK_NOT_FOUND' : 'TASK_WRITE_FAILED';
    return { success: false, code };
  }
  const updated = locateTaskForLocalControl(locator);
  if (!updated || updated.assignedAccountId !== locator.accountId) {
    return { success: false, code: 'ASSIGN_READBACK_FAILED' };
  }
  return { success: true, code: 'ASSIGNED' };
}

type CsvImportResponse = {
  success: boolean;
  tasks?: Task[];
  batchId?: string;
  imported?: number;
  skipped?: number;
  errors?: string[];
  error?: string;
};

/** 文件入口共用同一 Core 导入边界；路径、大小和扩展名全部 fail-closed。 */
export function importCsvFile(filePath: string, projectId?: string): CsvImportResponse {
  try {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const resolved = path.resolve(filePath);
    if (path.extname(resolved).toLowerCase() !== '.csv') return { success: false, error: '仅支持 CSV 文件' };
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 10 * 1024 * 1024) {
      return { success: false, error: 'CSV 文件为空或超过 10MB 上限' };
    }
    const raw = fs.readFileSync(resolved, 'utf-8');
    const accounts = readJSON<Array<{ id: string; name: string; platform?: 'doubao' | 'dola' }>>('accounts.json', []);
    const result = taskService.importCsv({ text: raw, accounts, projectId });
    if (!result.success) return result;
    return {
      success: true,
      tasks: result.data.tasks,
      batchId: result.data.batchId,
      imported: result.data.imported,
      skipped: result.data.skipped,
      errors: result.data.errors,
    };
  } catch {
    return { success: false, error: 'CSV 导入失败，请检查文件格式和数据目录状态' };
  }
}

/** 产物网络探针：Electron session/partition 探测由 IPC 边界提供，Core 只消费结果 */
function createArtifactProbe(): (artifact: TaskArtifact, assignedAccountId: string | null) => Promise<ArtifactProbeResult> {
  return async (artifact, assignedAccountId) => {
    const accounts = readJSON<Array<{ id: string; partition: string }>>('accounts.json', []);
    const account = accounts.find((item) => item.id === assignedAccountId);
    const accountSession = account ? session.fromPartition(`persist:doubao_${account.partition}`) : session.defaultSession;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await accountSession.fetch(artifact.url, {
        method: 'GET',
        headers: { Referer: 'https://www.doubao.com/', Range: 'bytes=0-0' },
        signal: controller.signal,
      });
      await response.body?.cancel();
      return {
        kind: 'response',
        statusCode: response.status,
        contentType: response.headers.get('content-type') || undefined,
        contentLength: Number(response.headers.get('content-length') || 0) || undefined,
      };
    } catch (err: any) {
      return err?.name === 'AbortError'
        ? { kind: 'timeout' }
        : { kind: 'error', message: err?.message || '未知网络错误' };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** 读取下载记录（含运行时归一化 + 中断恢复） */
function loadDownloadJobs(): DownloadJob[] {
  const raw = readJSON<unknown>(DOWNLOAD_STORE_FILE, []);
  const result = normalizeDownloadJobs(raw);
  // 仅在归一化确实改变数据时写回磁盘
  if (result.changed) {
    writeJSON(DOWNLOAD_STORE_FILE, result.data);
  }
  if (result.warnings.length > 0) {
    console.warn('[Downloads] 数据归一化告警:', result.warnings);
  }
  const jobs = result.data;
  // 启动时优先复核已提升到最终路径的 Dola 文件，其余中断记录按原流程处理。
  if (!downloadRecoveryApplied) {
    downloadRecoveryApplied = true;
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const recovery = recoverInterruptedDownloads(fs, path, jobs, new Date().toISOString());
    if (recovery.recovered > 0 && !writeJSON(DOWNLOAD_STORE_FILE, jobs)) return normalizeDownloadJobs(raw).data;
  }
  return jobs;
}

function saveDownloadJobs(jobs: DownloadJob[]): boolean {
  return writeJSON(DOWNLOAD_STORE_FILE, jobs.slice(-1000));
}

function getAvailableDownloadPath(fs: typeof import('fs'), path: typeof import('path'), saveDir: string, fileName: string): string {
  const parsed = path.parse(fileName);
  let candidate = path.join(saveDir, fileName);
  for (let suffix = 2; fs.existsSync(candidate); suffix++) {
    candidate = path.join(saveDir, `${parsed.name}-${suffix}${parsed.ext}`);
  }
  return candidate;
}

export interface LocalControlArtifactDownloadResult {
  success: boolean;
  code: string;
  jobId?: string;
  bytes?: number;
}

async function findSavedArtifact(task: Task, downloadId: string): Promise<LocalControlArtifactDownloadResult> {
  const job = loadDownloadJobs().find((item) => item.id === downloadId &&
    item.taskId === task.id && item.accountId === task.assignedAccountId && item.status === 'done');
  if (!job?.filePath || !job.bytes) return { success: false, code: 'ARTIFACT_FILE_MISSING' };
  const info = await stat(job.filePath).catch(() => null);
  return info?.isFile() && info.size === job.bytes
    ? { success: true, code: 'ARTIFACT_ALREADY_SAVED', jobId: job.id, bytes: job.bytes }
    : { success: false, code: 'ARTIFACT_FILE_MISSING' };
}

function parseDownloadUrl(value: string): URL | null {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveLocalControlSaveDir(
  fs: typeof import('fs'),
  path: typeof import('path'),
  app: Electron.App,
): string | null {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  let configuredDir: string | null = null;
  try {
    if (fs.existsSync(settingsPath)) {
      const value = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const downloadDir = (value as Record<string, unknown>).downloadDir;
        if (typeof downloadDir === 'string' && downloadDir.trim()) configuredDir = downloadDir.trim();
      }
    }
  } catch {}
  const saveDir = configuredDir || path.join(app.getPath('downloads'), '豆包工作室产物');
  try {
    if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true });
    return saveDir;
  } catch {
    return null;
  }
}

/**
 * 本机控制面单产物下载出口。调用方只能提供稳定 artifact ID；远程 URL 与保存目录
 * 均从受信任的应用台账/设置读取，结果不返回绝对路径。
 */
export async function downloadArtifactForLocalControl(
  locator: LocalControlTaskLocator & { artifactId: string },
): Promise<LocalControlArtifactDownloadResult> {
  const task = locateTaskForLocalControl(locator);
  const artifact = task?.artifacts?.find((item) => item.id === locator.artifactId);
  if (!task || !artifact) return { success: false, code: 'ARTIFACT_NOT_FOUND' };
  if (artifact.validation?.state === 'expired' || artifact.validation?.state === 'invalid') {
    return { success: false, code: 'ARTIFACT_NOT_DOWNLOADABLE' };
  }

  if (artifact.localDownloadId) return findSavedArtifact(task, artifact.localDownloadId);
  const parsedUrl = parseDownloadUrl(artifact.url);
  if (!parsedUrl) return { success: false, code: 'ARTIFACT_NOT_DOWNLOADABLE' };

  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const { app } = require('electron') as typeof import('electron');
  const saveDir = resolveLocalControlSaveDir(fs, path, app);
  if (!saveDir) return { success: false, code: 'DOWNLOAD_DIRECTORY_UNAVAILABLE' };

  const accounts = readJSON<Array<{ id: string; partition: string; platform?: 'doubao' | 'dola' }>>('accounts.json', []);
  const account = accounts.find((item) => item.id === task.assignedAccountId);
  if (!task.assignedAccountId || !account) return { success: false, code: 'ACCOUNT_NOT_FOUND' };
  if (account.platform === 'dola') return { success: false, code: 'PLATFORM_NOT_VERIFIED' };
  const accountSession = session.fromPartition(`persist:doubao_${account.partition}`);
  const now = new Date().toISOString();
  const job: DownloadJob = {
    id: uuidv4(),
    taskId: task.id,
    accountId: task.assignedAccountId,
    mode: task.mode,
    url: artifact.url,
    status: 'downloading',
    attempts: 1,
    saveDir,
    createdAt: now,
    updatedAt: now,
  };
  const jobs = loadDownloadJobs();
  jobs.push(job);
  if (!saveDownloadJobs(jobs)) return { success: false, code: 'DOWNLOAD_LEDGER_WRITE_FAILED' };

  let temporaryPath: string | undefined;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    const response = await accountSession.fetch(artifact.url, {
      headers: {
        Referer: 'https://www.doubao.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout));
    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || '';
    const validation = validateDownloadResponse(response.status, contentType, buffer.length, task.mode);
    if (!validation.valid) throw new Error(validation.message || 'DOWNLOAD_VALIDATION_FAILED');

    let ext = path.extname(parsedUrl.pathname).toLowerCase();
    if (!ext || ext.length > 6) {
      if (contentType.includes('video/mp4') || task.mode === 'video') ext = '.mp4';
      else if (contentType.includes('webp')) ext = '.webp';
      else if (contentType.includes('jpeg')) ext = '.jpg';
      else ext = '.png';
    }
    const filePath = getAvailableDownloadPath(fs, path, saveDir, `${task.id.substring(0, 8)}_${artifact.id.substring(0, 8)}${ext}`);
    temporaryPath = `${filePath}.${job.id}.part`;
    fs.writeFileSync(temporaryPath, buffer);
    fs.renameSync(temporaryPath, filePath);
    job.status = 'done';
    job.filePath = filePath;
    job.bytes = buffer.length;
    job.updatedAt = new Date().toISOString();
    if (!saveDownloadJobs(jobs)) return { success: false, code: 'DOWNLOAD_LEDGER_WRITE_FAILED' };
    return { success: true, code: 'DOWNLOADED', jobId: job.id, bytes: buffer.length };
  } catch (error) {
    try { removeExactDownloadPart(fs, path, saveDir, temporaryPath, job.id); } catch {}
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    const classified = classifyDownloadException(normalizedError);
    job.status = 'failed';
    job.error = classified.message;
    job.updatedAt = new Date().toISOString();
    saveDownloadJobs(jobs);
    return { success: false, code: 'DOWNLOAD_FAILED', jobId: job.id };
  }
}

// ==================== IPC 处理器注册 ====================

interface DolaCaptureRequest { taskId: string; runId: string; guestId: number; durationSeconds: number }

const nativeDolaDownloads = new Set<string>();

function matchesDolaDuration(seconds: number, expected: string | undefined): boolean {
  return Number.isFinite(seconds) && !!expected && /^(?:[4-9]|10)s$/.test(expected) &&
    Math.abs(seconds - Number.parseInt(expected, 10)) <= 0.5;
}

function completeSavedDolaVideo(
  task: Task, job: DownloadJob, origin: 'active' | 'startup',
): { success: boolean; task?: Task; error?: string } {
  const receipt = job.dolaVideo;
  if (job.status !== 'done' || !receipt || !job.accountId || !job.bytes || job.taskId !== task.id ||
    !matchesDolaDuration(receipt.durationSeconds, task.videoConfig?.duration) ||
    !/^https:\/\/www\.dola\.com\/chat\/[0-9]{8,30}$/.test(job.url)) {
    return { success: false, error: 'Dola 下载凭据与任务不符' };
  }
  const saved = taskService.completeDolaVideo(task.id, job.accountId, receipt.runId, {
    id: job.id, url: job.url, kind: 'video', source: 'page', localDownloadId: job.id,
    durationSeconds: receipt.durationSeconds, runId: receipt.runId, conversationUrl: job.url, discoveredAt: job.updatedAt,
    validation: { state: 'valid', checkedAt: job.updatedAt, contentType: 'video/mp4', contentLength: job.bytes },
  }, origin);
  return saved.success ? { success: true, task: saved.data } : saved;
}

/** 只从真实落盘的收据补齐本地任务。恢复不打开网页或再次提交。 */
function restoreSavedDolaVideos(jobs: DownloadJob[]): void {
  const saved = jobs.filter((job) => job.status === 'done' && job.dolaVideo);
  if (!saved.length) return;
  const result = taskService.getTasks();
  if (!result.success) return;
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  for (const task of result.data) {
    if (!['paused', 'manual_submission_observing'].includes(task.status) || task.runtime?.provider !== 'dola' ||
      task.errorInfo?.code !== 'submission_uncertain') continue;
    const matches = saved.filter((job) => job.taskId === task.id && job.accountId === task.assignedAccountId &&
      job.dolaVideo?.runId === task.runtime?.runId && job.url === task.runtime?.conversationUrl);
    if (matches.length === 1 && hasSavedDolaDownload(fs, path, matches[0])) completeSavedDolaVideo(task, matches[0], 'startup');
  }
}

async function saveDolaVideo(sender: WebContents, params: DolaCaptureRequest): Promise<{
  success: boolean; task?: Task; error?: string;
}> {
  const result = taskService.getTasks();
  const task = result.success ? result.data.find((item) => item.id === params.taskId) : undefined;
  const run = task?.runtime;
  if (!task || !run || run.runId !== params.runId || run.provider !== 'dola' ||
    task.status !== 'generating' || task.lock?.ownerId !== run.runId ||
    Date.parse(task.lock.expiresAt) <= Date.now() ||
    !matchesDolaDuration(params.durationSeconds, task.videoConfig?.duration)) {
    return { success: false, error: 'Dola 下载任务、时长或租约无效' };
  }
  const account = readJSON<Account[]>('accounts.json', []).find((item) => item.id === task.assignedAccountId);
  const guest = Number.isSafeInteger(params.guestId) ? webContents.fromId(params.guestId) : undefined;
  const conversation = run.conversationUrl;
  if (!account || account.platform !== 'dola' || !guest || guest.hostWebContents?.id !== sender.id ||
    guest.session !== session.fromPartition('persist:dola_' + account.partition) ||
    !conversation || !/^https:\/\/www\.dola\.com\/chat\/[0-9]{8,30}$/.test(conversation) ||
    guest.getURL().split(/[?#]/)[0].replace(/\/$/, '') !== conversation) {
    return { success: false, error: 'Dola 下载账号或会话未通过校验' };
  }
  if (nativeDolaDownloads.has(run.runId)) return { success: false, error: '正在下载这个 Dola 产物' };
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const { app } = require('electron') as typeof import('electron');
  const saveDir = resolveLocalControlSaveDir(fs, path, app);
  if (!saveDir) return { success: false, error: '无法创建下载目录' };
  const id = uuidv4();
  const filePath = path.join(saveDir, 'dola-' + id + '.mp4');
  const createdAt = new Date().toISOString();
  const job: DownloadJob = {
    id, taskId: task.id, accountId: account.id, mode: 'video', url: conversation, status: 'downloading', attempts: 1,
    saveDir, filePath, createdAt, updatedAt: createdAt,
    dolaVideo: { runId: run.runId, durationSeconds: params.durationSeconds },
  };
  const writeJob = (patch: Partial<DownloadJob>): DownloadJob | null => {
    const updated = { ...job, ...patch, updatedAt: new Date().toISOString() };
    return saveDownloadJobs([...loadDownloadJobs().filter((item) => item.id !== job.id), updated]) ? updated : null;
  };
  if (!writeJob({})) return { success: false, error: 'Dola 下载意图无法持久化' };
  nativeDolaDownloads.add(run.runId);
  try {
    let bytes: number;
    try {
      bytes = await captureNativeDolaVideo(guest, filePath, id, (size) => Boolean(writeJob({ bytes: size })));
    } catch {
      const error = 'Dola 官方下载中断，待在原对话核对';
      writeJob({ status: 'failed', error });
      return { success: false, error };
    }
    const saved = writeJob({ status: 'done', bytes });
    if (!saved) {
      return { success: false, error: '已保存文件，但下载台账写入失败' };
    }
    return completeSavedDolaVideo(task, saved, 'active');
  } finally {
    nativeDolaDownloads.delete(run.runId);
  }
}

const TASK_IPC_CHANNELS = [
  'tasks:list', 'tasks:add', 'tasks:assign', 'tasks:updateStatus', 'tasks:update',
  'tasks:delete', 'tasks:retry', 'tasks:batchPause', 'tasks:updateRuntime', 'tasks:setQualityVerdict', 'tasks:recordDolaResult', 'tasks:captureDolaVideo',
  'tasks:armBatch', 'tasks:acquireLock', 'tasks:renewLock', 'tasks:importCsv', 'tasks:releaseLock',
  'tasks:getCompletedOutputs', 'tasks:selectImages', 'tasks:selectAudio',
  'tasks:readFileAsBase64', 'tasks:downloadOutputs', 'tasks:downloadPublicShareMedia', 'tasks:listDownloads',
  'tasks:exportDiagnostics', 'tasks:validateArtifact', 'tasks:saveAdapterReport',
  'tasks:selectAdapterRules', 'settings:get', 'settings:save', 'tasks:selectSaveDir',
] as const;

export function registerTaskIPC(): () => void {
  const dispose = replaceIpcHandlers(ipcMain, TASK_IPC_CHANNELS);
  const recoveryResult = taskService.recoverInterruptedTasks();
  if (!recoveryResult.success) {
    dispose();
    throw new Error('任务恢复失败，请检查数据目录和磁盘状态');
  }
  // 在任何新下载开始前，仅恢复上次进程遗留的下载状态。
  restoreSavedDolaVideos(loadDownloadJobs());
  writeJSON('schema.json', { version: 6, appVersion: '2.0.0', updatedAt: new Date().toISOString() });
  // ---- 获取所有任务 ----
  ipcMain.handle('tasks:list', async (): Promise<Task[]> => {
    const result = taskService.getTasks();
    if (!result.success) throw new Error(result.error);
    return result.data;
  });

  // ---- 添加任务（支持批量 + 指定模式 + 视频配置 + 附件） ----
  ipcMain.handle(
    'tasks:add',
    async (_event, params: TaskAddParams): Promise<{ success: boolean; tasks?: Task[]; error?: string }> => {
      try {
        const result = taskService.create(params);
        return result.success ? { success: true, tasks: result.data } : result;
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 公开分享页媒体下载（独立临时会话，不复用账号 Cookie） ----
  ipcMain.handle(
    'tasks:downloadPublicShareMedia',
    async (_event, params: { shareUrl?: unknown; saveDir?: unknown }) => {
      if (typeof params?.shareUrl !== 'string') {
        return { success: false, count: 0, error: '公开分享链接无效' };
      }
      const fs = require('fs') as typeof import('fs');
      const path = require('path') as typeof import('path');
      const { app } = require('electron') as typeof import('electron');
      const transientSession = session.fromPartition(`public-share-${uuidv4()}`);
      try {
        const fetchPublic = (url: string, init?: Record<string, unknown>) => transientSession.fetch(url, init as RequestInit);
        const resolution = await resolvePublicShareMedia(params.shareUrl, fetchPublic);
        if (resolution.status !== 'resolved' || !resolution.mediaUrl || !resolution.finalShareUrl) {
          return { success: false, count: 0, error: resolution.error || '未找到公开媒体流' };
        }

        // 分享页解析与真正下载之间不携带任何临时 Cookie。
        await transientSession.clearStorageData({ storages: ['cookies'] });
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60_000);
        const response = await transientSession.fetch(resolution.mediaUrl, {
          method: 'GET',
          credentials: 'omit',
          headers: { Referer: resolution.finalShareUrl },
          signal: controller.signal,
        }).finally(() => clearTimeout(timeout));
        const buffer = Buffer.from(await response.arrayBuffer());
        const contentType = response.headers.get('content-type') || '';
        const validation = validateDownloadResponse(response.status, contentType, buffer.length, 'video');
        if (!validation.valid) {
          return { success: false, count: 0, error: validation.message || '公开媒体流下载验证失败' };
        }

        const defaultDir = path.join(app.getPath('downloads'), '豆包工作室产物');
        const saveDir = typeof params.saveDir === 'string' && params.saveDir.trim() ? params.saveDir : defaultDir;
        if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true });
        const ext = path.extname(new URL(resolution.mediaUrl).pathname).toLowerCase() || '.mp4';
        const filePath = getAvailableDownloadPath(fs, path, saveDir, `public-share-${Date.now()}${ext.length <= 6 ? ext : '.mp4'}`);
        const temporaryPath = `${filePath}.${uuidv4()}.part`;
        fs.writeFileSync(temporaryPath, buffer);
        fs.renameSync(temporaryPath, filePath);
        return {
          success: true,
          count: 1,
          saveDir,
          sourceHost: resolution.sourceHost,
          contentType,
          contentLength: buffer.length,
        };
      } catch (error: unknown) {
        const classified = classifyDownloadException(error instanceof Error ? error : {});
        return { success: false, count: 0, error: classified.message };
      } finally {
        await transientSession.clearStorageData().catch(() => undefined);
      }
    },
  );

  // ---- 指派任务给账号 ----
  ipcMain.handle(
    'tasks:assign',
    async (_event, params: TaskAssignParams): Promise<{ success: boolean; task?: Task; error?: string }> => {
      return taskService.assign(params);
    }
  );

  ipcMain.handle('tasks:captureDolaVideo', async (event, params: DolaCaptureRequest) =>
    saveDolaVideo(event.sender, params),
  );

  ipcMain.handle('tasks:recordDolaResult', async (_event, params: TaskRecordDolaResultParams): Promise<{
    success: boolean; task?: Task; error?: string;
  }> => {
    const isDola = (): boolean => readJSON<Account[]>('accounts.json', []).some(
      (account) => account.id === params.accountId && account.platform === 'dola',
    );
    const task = taskService.getTasks();
    const current = task.success && task.data.find((item) => item.id === params.taskId);
    if (!isDola() || !current || current.assignedAccountId !== params.accountId || current.updatedAt !== params.expectedUpdatedAt) {
      return { success: false, error: '任务或 Dola 账号已经变化，请重新打开详情' };
    }
    let result: DolaManualResult;
    if (current.mode === 'chat') {
      const text = typeof params.text === 'string' ? params.text.trim() : '';
      if (!text) return { success: false, error: '请先粘贴对话结果' };
      result = { kind: 'chat', text };
    } else if (current.mode === 'image' || current.mode === 'video') {
      const extensions = current.mode === 'image' ? ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'] : ['mp4', 'webm', 'mov', 'm4v'];
      try {
        const selected = await dialog.showOpenDialog({
          title: '选择从 Dola 下载的本地文件',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: current.mode === 'image' ? '图片' : '视频', extensions }],
        });
        if (selected.canceled || !selected.filePaths.length) return { success: false };
        const files = [...new Set(selected.filePaths)];
        for (const file of files) {
          if (!isAbsolute(file) || !extensions.includes(extname(file).slice(1).toLowerCase())) {
            return { success: false, error: '所选文件类型与任务模式不匹配' };
          }
          const info = await stat(file);
          if (!info.isFile() || info.size === 0) return { success: false, error: '所选文件不存在或内容为空' };
        }
        result = { kind: current.mode, files };
      } catch {
        return { success: false, error: '无法读取所选文件，请检查文件是否可访问' };
      }
    } else {
      return { success: false, error: 'Dola 手动任务支持对话、图片和视频' };
    }
    if (!isDola()) return { success: false, error: 'Dola 账号已不存在' };
    const saved = taskService.recordDolaResult(params, result);
    return saved.success ? { success: true, task: saved.data } : saved;
  });

  // ---- 更新任务状态 ----
  ipcMain.handle(
    'tasks:updateStatus',
    async (
      _event,
      params: TaskUpdateStatusParams
    ): Promise<{ success: boolean; error?: string }> => {
      return taskService.updateStatus(params);
    }
  );

  // ---- 编辑任务并重置为待执行 ----
  ipcMain.handle(
    'tasks:update',
    async (
      _event,
      params: {
        taskId: string;
        updates: TaskUpdateInput;
      }
    ): Promise<{ success: boolean; task?: Task; error?: string }> => {
      const result = taskService.update(params);
      return result.success ? { success: true, task: result.data } : result;
    }
  );

  // ---- 删除任务 ----
  ipcMain.handle(
    'tasks:delete',
    async (_event, params: TaskIdParams): Promise<{ success: boolean; error?: string }> => {
      return taskService.delete(params.taskId);
    }
  );

  // ---- 重试任务（失败/已完成任务重置为排队状态） ----
  ipcMain.handle(
    'tasks:retry',
    async (_event, params: TaskIdParams): Promise<{ success: boolean; task?: Task; error?: string }> => {
      const result = taskService.retry(params.taskId);
      return result.success ? { success: true, task: result.data } : result;
    }
  );

  // ---- 批量暂停/继续 ----
  ipcMain.handle(
    'tasks:batchPause',
    async (): Promise<{ success: boolean }> => {
      const result = taskService.batchPause();
      return { success: result.success };
    }
  );

  // ---- 持久化运行阶段、心跳与结构化错误 ----
  ipcMain.handle(
    'tasks:updateRuntime',
    async (_event, params: TaskUpdateRuntimeParams): Promise<{ success: boolean; task?: Task; error?: string }> => {
      const result = taskService.updateRuntime(params);
      if (result.success) return { success: true, task: result.data };
      // 并发冲突时服务端返回权威回读任务：如实透传，禁止伪造“已回滚”。
      return result.task ? { success: false, error: result.error, task: result.task } : { success: false, error: result.error };
    }
  );

  ipcMain.handle(
    'tasks:setQualityVerdict',
    async (_event, params: TaskSetQualityVerdictParams): Promise<{ success: boolean; task?: Task; error?: string }> => {
      const result = taskService.setQualityVerdict(params);
      return result.success ? { success: true, task: result.data } : result;
    }
  );

  ipcMain.handle(
    'tasks:acquireLock',
    async (_event, params: TaskAcquireLockParams): Promise<{ success: boolean; task?: Task; error?: string }> => {
      const result = taskService.acquireLock(params);
      return result.success ? { success: true, task: result.data } : result;
    }
  );

  ipcMain.handle(
    'tasks:renewLock',
    async (_event, params: TaskRenewLockParams): Promise<{ success: boolean; task?: Task; error?: string }> => {
      const result = taskService.renewLock(params);
      return result.success ? { success: true, task: result.data } : result;
    }
  );

  ipcMain.handle('tasks:armBatch', (_event, projectId: string, batchId: string, count: number, preview: boolean) =>
    csvBatches().arm(projectId, batchId, { requestId: uuidv4(), expectedCount: count }, preview !== false));

  ipcMain.handle(
    'tasks:importCsv',
    async (_event, params?: TaskImportCsvParams): Promise<CsvImportResponse> => {
      try {
        let filePath = typeof params?.filePath === 'string' ? params.filePath : '';
        if (!filePath) {
          const selected = await dialog.showOpenDialog({
            title: '导入 CSV 任务',
            properties: ['openFile'],
            filters: [{ name: 'CSV', extensions: ['csv'] }],
          });
          if (selected.canceled || !selected.filePaths[0]) return { success: false };
          filePath = selected.filePaths[0];
        }
        return importCsvFile(filePath, params?.projectId);
      } catch {
        return { success: false, error: 'CSV 导入失败，请检查文件格式和数据目录状态' };
      }
    }
  );

  ipcMain.handle(
    'tasks:releaseLock',
    async (_event, params: TaskReleaseLockParams): Promise<{ success: boolean; error?: string }> => {
      return taskService.releaseLock(params);
    }
  );

  // ---- 批量获取已完成任务的产物 ----
  ipcMain.handle(
    'tasks:getCompletedOutputs',
    async (): Promise<CompletedOutput[]> => {
      const result = taskService.getCompletedOutputs();
      if (!result.success) throw new Error(result.error);
      return result.data;
    }
  );

  // ---- 选择参考图片（文件对话框） ----
  ipcMain.handle(
    'tasks:selectImages',
    async (): Promise<{ success: boolean; filePaths?: string[]; error?: string }> => {
      try {
        const result = await dialog.showOpenDialog({
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] },
          ],
          title: '选择参考图片',
        });
        if (result.canceled) {
          return { success: true, filePaths: [] };
        }
        return { success: true, filePaths: result.filePaths };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 选择参考音频（文件对话框） ----
  ipcMain.handle(
    'tasks:selectAudio',
    async (): Promise<{ success: boolean; filePath?: string; error?: string }> => {
      try {
        const result = await dialog.showOpenDialog({
          properties: ['openFile'],
          filters: [
            { name: '音频文件', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'] },
          ],
          title: '选择参考音频',
        });
        if (result.canceled || result.filePaths.length === 0) {
          return { success: true };
        }
        return { success: true, filePath: result.filePaths[0] };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 读取文件为 base64（用于缩略图显示） ----
  ipcMain.handle(
    'tasks:readFileAsBase64',
    async (_event, filePath: string): Promise<{ success: boolean; data?: string; error?: string }> => {
      try {
        const fs = require('fs');
        const fileBuffer = fs.readFileSync(filePath);
        const base64 = fileBuffer.toString('base64');
        // 根据文件扩展名推断 MIME 类型
        const ext = filePath.split('.').pop()?.toLowerCase();
        const mimeTypes: Record<string, string> = {
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          webp: 'image/webp',
          bmp: 'image/bmp',
          mp3: 'audio/mpeg',
          wav: 'audio/wav',
          m4a: 'audio/mp4',
          aac: 'audio/aac',
          flac: 'audio/flac',
          ogg: 'audio/ogg',
        };
        const mime = mimeTypes[ext || ''] || 'image/jpeg';
        return { success: true, data: `data:${mime};base64,${base64}` };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 批量下载产物 ----
  ipcMain.handle(
    'tasks:downloadOutputs',
    async (
      _event,
      params: TaskDownloadOutputsParams
    ): Promise<{ success: boolean; count: number; failed: number; saveDir?: string; error?: string; jobIds?: string[] }> => {
      try {
        const fs = require('fs');
        const path = require('path');
        const { app } = require('electron');

        // 默认下载目录
        const defaultDir = path.join(app.getPath('downloads'), '豆包工作室产物');
        const saveDir = params.saveDir || defaultDir;

        // 确保目录存在
        if (!fs.existsSync(saveDir)) {
          fs.mkdirSync(saveDir, { recursive: true });
        }

        let downloadedCount = 0;
        const failures: string[] = [];
        const jobs = loadDownloadJobs();
        const jobIds: string[] = [];
        const accounts = readJSON<Array<{ id: string; partition: string }>>('accounts.json', []);

        for (const task of params.outputs) {
          const account = accounts.find((item) => item.id === task.accountId);
          const accountSession = account
            ? session.fromPartition(`persist:doubao_${account.partition}`)
            : session.defaultSession;
          for (let outputIndex = 0; outputIndex < task.outputs.length; outputIndex++) {
            const url = task.outputs[outputIndex];
            let parsedUrl: URL;
            try {
              parsedUrl = new URL(url);
              if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('不支持的地址协议');
            } catch {
              failures.push(`${task.taskId.slice(0, 8)}: 产物地址无效`);
              continue;
            }
            const now = new Date().toISOString();
            const job: DownloadJob = {
              id: uuidv4(),
              taskId: task.taskId,
              accountId: task.accountId,
              mode: task.mode,
              url,
              status: 'downloading',
              attempts: 1,
              saveDir,
              createdAt: now,
              updatedAt: now,
            };
            jobs.push(job);
            jobIds.push(job.id);
            saveDownloadJobs(jobs);
            let temporaryPath: string | undefined;
            try {
              const controller = new AbortController();
              const timeout = setTimeout(() => controller.abort(), 60000);
              const response = await accountSession.fetch(url, {
                headers: {
                  Referer: 'https://www.doubao.com/',
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
                },
                signal: controller.signal,
              }).finally(() => clearTimeout(timeout));

              const buffer = Buffer.from(await response.arrayBuffer());
              const contentType = response.headers.get('content-type') || '';

              // 统一验证：HTTP 状态、非空文件、视频 content-type
              const validation = validateDownloadResponse(response.status, contentType, buffer.length, task.mode);
              if (!validation.valid) {
                const failure = validation.message || '下载验证失败';
                failures.push(`${task.taskId.slice(0, 8)}: ${failure}`);
                job.status = 'failed';
                job.error = failure;
                job.updatedAt = new Date().toISOString();
                saveDownloadJobs(jobs);
                continue;
              }

              let ext = path.extname(parsedUrl.pathname).toLowerCase();
              if (!ext || ext.length > 6) {
                if (contentType.includes('video/mp4') || task.mode === 'video') ext = '.mp4';
                else if (contentType.includes('webp')) ext = '.webp';
                else if (contentType.includes('jpeg')) ext = '.jpg';
                else ext = '.png';
              }
              const fileName = `${task.taskId.substring(0, 8)}_${outputIndex + 1}${ext}`;
              const filePath = getAvailableDownloadPath(fs, path, saveDir, fileName);
              temporaryPath = `${filePath}.${job.id}.part`;
              fs.writeFileSync(temporaryPath, buffer);
              fs.renameSync(temporaryPath, filePath);
              job.status = 'done';
              job.filePath = filePath;
              job.bytes = buffer.length;
              job.updatedAt = new Date().toISOString();
              saveDownloadJobs(jobs);
              downloadedCount++;
            } catch (e: any) {
              try {
                removeExactDownloadPart(fs, path, saveDir, temporaryPath, job.id);
              } catch {}
              const classified = classifyDownloadException(e);
              failures.push(`${task.taskId.slice(0, 8)}: ${classified.message}`);
              job.status = 'failed';
              job.error = classified.message;
              job.updatedAt = new Date().toISOString();
              saveDownloadJobs(jobs);
              console.warn(`[tasks:downloadOutputs] 下载产物失败 (${classified.type}):`, e.message);
            }
          }
        }

        return {
          success: downloadedCount > 0,
          count: downloadedCount,
          failed: failures.length,
          saveDir,
          error: failures.length ? failures.slice(0, 3).join('；') : undefined,
          jobIds,
        };
      } catch (err: any) {
        return { success: false, count: 0, failed: 0, error: err.message };
      }
    }
  );

  ipcMain.handle('tasks:listDownloads', async (): Promise<DownloadJob[]> => {
    return loadDownloadJobs();
  });

  ipcMain.handle(
    'tasks:exportDiagnostics',
    async (): Promise<{ success: boolean; filePath?: string; error?: string }> => {
      try {
        const fs = require('fs');
        const path = require('path');
        const result = await dialog.showSaveDialog({
          title: '导出诊断包',
          defaultPath: `doubao-studio-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (result.canceled || !result.filePath) return { success: false };

        const tasksResult = taskService.buildTaskDiagnostics();
        if (!tasksResult.success) return { success: false, error: tasksResult.error };
        const tasks = tasksResult.data;
        const accounts = readJSON<Array<Record<string, any>>>('accounts.json', []).map((account) => ({
          id: account.id,
          name: account.name,
          status: account.status,
          pinned: account.pinned,
          seedanceQuota: account.seedanceQuota,
          health: account.health,
        }));
        const downloads = loadDownloadJobs().map((job) => ({
          ...job,
          url: '[已脱敏]',
          saveDir: path.basename(job.saveDir),
          filePath: job.filePath ? path.basename(job.filePath) : undefined,
        }));
        const payload = {
          exportedAt: new Date().toISOString(),
          appVersion: require('electron').app.getVersion(),
          platform: process.platform,
          taskCount: tasks.length,
          accountCount: accounts.length,
          tasks,
          accounts,
          downloads,
        };
        fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf-8');
        return { success: true, filePath: result.filePath };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  ipcMain.handle(
    'tasks:validateArtifact',
    async (_event, params: TaskValidateArtifactParams): Promise<TaskValidateArtifactResult> => {
      try {
        const result = await taskService.validateArtifact(params);
        if (!result.success) return { success: false, error: result.error };
        return {
          success: result.data.valid,
          artifact: result.data.artifact,
          error: result.data.artifact.validation?.error,
        };
      } catch {
        return { success: false, error: '产物验证失败，请检查网络和数据目录状态' };
      }
    }
  );

  ipcMain.handle(
    'tasks:saveAdapterReport',
    async (_event, params: TaskSaveAdapterReportParams): Promise<{ success: boolean }> => {
      const reports = readJSON<Array<Record<string, any>>>('adapter-diagnostics.json', []);
      reports.push({ ...params.report, accountId: params.accountId, savedAt: new Date().toISOString() });
      writeJSON('adapter-diagnostics.json', reports.slice(-50));
      return { success: true };
    }
  );

  ipcMain.handle(
    'tasks:selectAdapterRules',
    async (): Promise<{ success: boolean; bundle?: Record<string, any>; error?: string }> => {
      try {
        const selected = await dialog.showOpenDialog({
          title: '导入豆包页面适配规则', properties: ['openFile'],
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (selected.canceled || !selected.filePaths[0]) return { success: false };
        const fs = require('fs');
        const bundle = JSON.parse(fs.readFileSync(selected.filePaths[0], 'utf-8'));
        return { success: true, bundle };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 保存/获取设置 ----
  const settingsPath = require('path').join(
    app.getPath('userData'),
    'settings.json'
  );

  ipcMain.handle(
    'settings:get',
    async (): Promise<Record<string, any>> => {
      try {
        const fs = require('fs');
        if (fs.existsSync(settingsPath)) {
          return JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        }
      } catch (e: any) {
        console.warn('[settings:get] 读取设置失败:', e.message);
      }
      return {};
    }
  );

  ipcMain.handle(
    'settings:save',
    async (_event, settings: Record<string, any>): Promise<{ success: boolean; error?: string }> => {
      try {
        const fs = require('fs');
        const path = require('path');
        const dir = path.dirname(settingsPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        const current = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) : {};
        fs.writeFileSync(settingsPath, JSON.stringify({ ...current, ...settings }, null, 2), 'utf-8');
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 选择下载目录 ----
  ipcMain.handle(
    'tasks:selectSaveDir',
    async (): Promise<{ success: boolean; dirPath?: string; error?: string }> => {
      try {
        const result = await dialog.showOpenDialog({
          properties: ['openDirectory', 'createDirectory'],
          title: '选择下载目录',
        });
        if (result.canceled) {
          return { success: true, dirPath: undefined };
        }
        return { success: true, dirPath: result.filePaths[0] };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  console.log('[IPC] 任务调度模块已注册');
  return dispose;
}
