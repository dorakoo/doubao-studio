import { randomUUID } from 'crypto';
import type {
  GenerationMode,
  TaskExecutionIntent,
  VideoModel,
  VideoDuration,
  VideoAspectRatio,
  Task,
  TaskArtifact,
  TaskAddParams,
  TaskAssignParams,
  TaskUpdateStatusParams,
  TaskRecordDolaResultParams,
  DolaManualResult,
  TaskUpdateInput,
  TaskUpdateRuntimeParams,
  TaskSetQualityVerdictParams,
  TaskAcquireLockParams,
  TaskRenewLockParams,
  TaskReleaseLockParams,
  TaskRunSnapshot,
  TaskRunRecord,
  TaskValidateArtifactParams,
  CompletedOutput,
  AccountPlatform,
  QualityRejectionTag,
} from '@doubao-studio/contracts';
import { acquireTaskLease, renewTaskLease, canReleaseTaskLease } from '../utils/taskLease';
import { parseCsv } from '../utils/csv';

export interface TaskStore {
  read(): Task[];
  replace(tasks: Task[]): boolean;
}

export interface TaskServiceDependencies {
  store: TaskStore;
  defaultProjectId: () => string;
  id?: () => string;
  now?: () => string;
  nowMs?: () => number;
  /** 产物网络探针（Electron session 探测由 IPC 层注入，Core 只消费结果） */
  probeArtifact?: ArtifactProbe;
  /** 诊断脱敏用的路径 basename（IPC 注入 path.basename；Core 默认按分隔符截取末段） */
  basename?: (value: string) => string;
}

export interface TaskServiceFailure { success: false; error: string; task?: Task }

export type TaskServiceResult<T = undefined> =
  | ({ success: true } & (T extends undefined ? object : { data: T }))
  // 失败分支允许附带权威回读任务：写盘已发生但不满足调用方期望（并发冲突）时，
  // 服务端必须如实返回落盘事实，不得宣称已回滚。
  | TaskServiceFailure;

/** 判断结果是否为失败分支；回读漂移时可能同时携带权威任务 */
export function isTaskServiceFailure<T>(result: TaskServiceResult<T>): result is TaskServiceFailure {
  return result.success === false;
}

export interface TaskRecoverySummary {
  recoveredTasks: number;
  clearedLocks: number;
}

const LEGACY_UNCERTAIN_SUBMISSION = /发送按钮不可用|点击结果不确定|发送动作结果不确定|发送状态不确定|人工核对豆包会话/;

const DEPENDENCY_ERROR_CODES = new Set(['dependency_failed', 'dependency_missing', 'dependency_cycle']);

/** 依赖阻断不是平台生成失败，不允许直接重试，也不计入账号失败与额度消耗 */
function isDependencyBlockedTask(task: Task): boolean {
  return !!task.errorInfo?.code && DEPENDENCY_ERROR_CODES.has(task.errorInfo.code);
}

const VALID_QUALITY_REJECTION_TAGS: readonly QualityRejectionTag[] = [
  'product_structure', 'material', 'aspect_ratio', 'character_consistency', 'audio', 'bgm',
];

function normalizeBlockedByTaskIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result.sort();
}

function requiresSubmissionReconciliation(task: Task): boolean {
  if (task.runtime?.acceptanceObservation?.outcome === 'observing') return true;
  if (task.status === 'waiting_generation_confirmation' || task.status === 'manual_submission_observing') return true;
  if (!task.runtime?.submittedAt) return false;
  if (!['paused', 'waiting_verification', 'waiting_generation_confirmation', 'manual_submission_observing', 'fail', 'cancelled'].includes(task.status)) return false;
  if (task.runtime.provider === 'dola') return task.errorInfo?.code !== 'generation_failed';
  if (task.errorInfo?.code === 'submission_uncertain' || task.errorInfo?.code === 'generation_confirmation_required') return true;
  return LEGACY_UNCERTAIN_SUBMISSION.test(`${task.errorInfo?.message || ''} ${task.result || ''}`);
}

/** Dola 只在回读到本次发布及平台受理后保存具体会话。 */
function describeInterruptedTask(task: Task): {
  stage: 'manual_submission_observing' | 'paused'; code: 'submission_uncertain' | 'cancelled'; message: string; result: string;
} {
  const run = task.runtime;
  if (run?.provider !== 'dola' || !run.submittedAt) {
    return { stage: 'paused', code: 'cancelled', message: '程序重启，任务已安全暂停', result: '程序上次退出时任务仍在运行，可重新执行' };
  }
  if (task.status === 'generating' && task.assignedAccountId && /^https:\/\/www\.dola\.com\/chat\/[0-9]{8,30}$/.test(run.conversationUrl || '')) {
    const message = '程序重启，正在从 Dola 原会话恢复产物观察';
    return { stage: 'manual_submission_observing', code: 'submission_uncertain', message, result: message };
  }
  const message = 'Dola 提交后程序重启，请核对原对话';
  return { stage: 'paused', code: 'submission_uncertain', message, result: message };
}

/** CSV 导入时传入 Core 的最小账号投影 */
export interface TaskCsvAccountProjection {
  id: string;
  name: string;
  platform?: AccountPlatform;
}

/** CSV 导入命令：纯文本 + 账号投影 + 可选项目 ID */
export interface TaskCsvImportCommand {
  text: string;
  preview?: boolean;
  accounts: readonly TaskCsvAccountProjection[];
  projectId?: string;
}

/** CSV 导入成功返回的数据 */
export interface TaskCsvImportResultData {
  tasks: Task[];
  batchId: string;
  imported: number;
  skipped: number;
  errors: string[];
}

/** 产物校验成功返回的数据 */
export interface TaskValidateArtifactResultData {
  valid: boolean;
  artifact: TaskArtifact;
}

/** 产物网络探针结果：由 IPC 层注入的 Electron 探测产生 */
export type ArtifactProbeResult =
  | { kind: 'response'; statusCode: number; contentType?: string; contentLength?: number }
  | { kind: 'timeout' }
  | { kind: 'error'; message: string };

/** 产物探针：Core 只消费结果，网络/session/账号解析由注入实现负责 */
export type ArtifactProbe = (
  artifact: TaskArtifact,
  assignedAccountId: string | null,
) => Promise<ArtifactProbeResult>;

const ACTIVE = new Set<Task['status']>(['executing', 'generating', 'waiting_verification', 'waiting_generation_confirmation', 'manual_submission_observing']);
const WRITE_ERROR = '任务数据写入失败，请检查磁盘空间和数据目录权限';
const RENEW_WRITE_ERROR = '任务锁续租写入失败';
const RELEASE_WRITE_ERROR = '任务锁释放写入失败';
const TERMINAL_STATUSES: ReadonlyArray<Task['status']> = ['done', 'fail', 'paused', 'cancelled'];
const VALID_MODELS: readonly VideoModel[] = ['seedance-2.5', 'seedance-2.0', 'seedance-2.0-fast', 'seedance-2.0-mini'];
const VALID_RATIOS: readonly VideoAspectRatio[] = ['1:1', '3:4', '4:3', '9:16', '16:9', '21:9'];
const VALID_DURATIONS: readonly VideoDuration[] = ['4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'];

function parseCsvModeStrict(value: string): GenerationMode | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return 'chat';
  if (['chat', '对话'].includes(normalized)) return 'chat';
  if (['image', '图片'].includes(normalized)) return 'image';
  if (['video', '视频'].includes(normalized)) return 'video';
  if (['music', '音乐'].includes(normalized)) return 'music';
  return null;
}

function resolveCsvAccount(
  value: string,
  accounts: readonly TaskCsvAccountProjection[],
): { account?: TaskCsvAccountProjection; error?: string } {
  const input = value.trim();
  if (!input) return {};
  const byId = accounts.find((account) => account.id === input);
  if (byId) return { account: byId };

  let platform: AccountPlatform | undefined;
  let name = input;
  const prefixMatch = /^(doubao|dola):(.*)$/i.exec(input);
  if (prefixMatch) {
    platform = prefixMatch[1].toLowerCase() as AccountPlatform;
    name = prefixMatch[2].trim();
    if (!name) return { error: `账号标识「${input}」缺少账号名称` };
  }

  const matches = accounts.filter((account) =>
    account.name === name && (!platform || (account.platform || 'doubao') === platform)
  );
  if (matches.length === 1) return { account: matches[0] };
  if (matches.length > 1) return { error: `账号「${input}」存在重名，请使用平台前缀或账号 ID` };
  return { error: `未找到账号「${input}」` };
}

function artifactId(url: string): string {
  let hash = 5381;
  for (let index = 0; index < url.length; index++) hash = ((hash << 5) + hash) ^ url.charCodeAt(index);
  return `artifact-${(hash >>> 0).toString(16)}`;
}

export class TaskService {
  private readonly id: () => string;
  private readonly now: () => string;
  private readonly nowMs: () => number;
  private readonly basename: (value: string) => string;

  constructor(private readonly deps: TaskServiceDependencies) {
    this.id = deps.id || randomUUID;
    this.now = deps.now || (() => new Date().toISOString());
    this.nowMs = deps.nowMs || (() => Date.now());
    this.basename = deps.basename || ((value) => value.split(/[\\/]/).pop() || value);
  }

  private readTasks(): Task[] | null {
    try {
      return this.deps.store.read();
    } catch {
      return null;
    }
  }

  private persist(tasks: Task[]): boolean {
    try {
      return this.deps.store.replace(tasks);
    } catch {
      return false;
    }
  }

  /**
   * 回读已持久化数据，按字段分别校验，严格区分“未请求校验”与“请求清空”。
   *
   * @param taskId 目标任务
   * @param expected 每个字段独立判定：`undefined` = 未请求校验该字段，`null` = 期望该字段已清除
   */
  private readBackMatches(
    taskId: string,
    expected: { status?: Task['status']; blockedByTaskIds?: string[] | null; errorInfoCode?: string | null },
  ): boolean {
    const stored = this.readTasks();
    if (!stored) return false;
    const task = stored.find((item) => item.id === taskId);
    if (!task) return false;
    if (expected.status !== undefined && task.status !== expected.status) return false;
    if (expected.blockedByTaskIds !== undefined) {
      const actual = task.blockedByTaskIds && task.blockedByTaskIds.length > 0 ? task.blockedByTaskIds : null;
      if (actual === null || expected.blockedByTaskIds === null) {
        if (actual !== expected.blockedByTaskIds) return false;
      } else if (actual.length !== expected.blockedByTaskIds.length
        || actual.some((id, index) => id !== expected.blockedByTaskIds?.[index])) {
        return false;
      }
    }
    if (expected.errorInfoCode !== undefined) {
      const actualCode = task.errorInfo?.code ?? null;
      if (actualCode !== expected.errorInfoCode) return false;
    }
    return true;
  }

  /** 回读当前落盘任务；读取失败或任务不存在时返回 undefined */
  private readPersistedTask(taskId: string): Task | undefined {
    const stored = this.readTasks();
    return stored?.find((item) => item.id === taskId);
  }

  /** 将任务重置为排队状态，清除运行结果、产物列表、错误信息和锁 */
  private resetTaskForQueue(task: Task, timestamp: string, executionIntent?: TaskExecutionIntent): void {
    if (executionIntent) task.executionIntent = executionIntent;
    task.status = 'queued';
    task.result = null;
    task.outputs = [];
    task.dolaManualResult = undefined;
    task.errorInfo = undefined;
    // 暂停/中断任务重新入队时不应继承旧运行锁，否则恢复后会被当作仍在执行。
    task.lock = undefined;
    if (task.runtime) {
      task.runtime = {
        ...task.runtime,
        stage: 'queued',
        message: '等待执行',
        stageStartedAt: timestamp,
        lastHeartbeatAt: timestamp,
      };
    }
    task.updatedAt = timestamp;
  }

  create(params: TaskAddParams): TaskServiceResult<Task[]> {
    const prompts = (params.prompts || []).map((prompt) => prompt.trim()).filter(Boolean);
    if (prompts.length === 0) return { success: false, error: '请输入至少一条提示词' };
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const mode: GenerationMode = params.mode || 'chat';
    const created = prompts.map((prompt): Task => {
      const timestamp = this.now();
      return {
        id: this.id(), prompt, assignedAccountId: null, status: 'queued', mode,
        executionIntent: params.executionIntent || 'hold',
        videoConfig: params.videoConfig, attachments: params.attachments,
        audioAttachment: params.audioAttachment, result: null, outputs: [], artifacts: [],
        runHistory: [], source: 'manual', dependsOnTaskIds: [],
        projectId: params.projectId || this.deps.defaultProjectId(),
        createdAt: timestamp, updatedAt: timestamp,
      };
    });
    tasks.push(...created);
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: created };
  }

  assign(params: TaskAssignParams): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };
    if (ACTIVE.has(task.status)) return { success: false, error: '任务正在自动化执行中，无法重新指派' };
    if (requiresSubmissionReconciliation(task)) {
      return { success: false, error: '任务须先核对原对话，再重新指派' };
    }
    task.assignedAccountId = params.accountId;
    // 指派本身永远不是执行授权；需要执行时必须显式 armTasks。
    this.resetTaskForQueue(task, this.now(), 'hold');
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  update(params: { taskId: string; updates: TaskUpdateInput }): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };
    if (requiresSubmissionReconciliation(task)) {
      return { success: false, error: 'Dola 任务须先核对原对话，再编辑重跑' };
    }
    const prompt = params.updates?.prompt?.trim();
    if (!prompt) return { success: false, error: '提示词不能为空' };
    task.prompt = prompt;
    task.videoConfig = params.updates.videoConfig;
    task.attachments = params.updates.attachments?.length ? params.updates.attachments : undefined;
    task.audioAttachment = params.updates.audioAttachment || undefined;
    this.resetTaskForQueue(task, this.now(), 'hold');
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  completeDolaVideo(
    taskId: string, accountId: string, runId: string, artifact: TaskArtifact, origin: 'active' | 'startup' = 'active',
  ): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === taskId);
    const run = task?.runtime;
    if (!task || task.assignedAccountId !== accountId || run?.provider !== 'dola' || run.runId !== runId ||
      !run.submittedAt || !run.conversationUrl || run.conversationUrl !== artifact.conversationUrl) {
      return { success: false, error: '任务、原对话或执行租约已变化' };
    }
    const eligible = origin === 'startup'
      ? ['paused', 'manual_submission_observing'].includes(task.status) && task.errorInfo?.code === 'submission_uncertain' && !task.lock
      : task.status === 'generating' && task.lock?.ownerId === runId && Date.parse(task.lock.expiresAt) > this.nowMs();
    if (!eligible) {
      return { success: false, error: '任务、原对话或执行租约已变化' };
    }
    const timestamp = this.now();
    task.status = 'done';
    task.executionIntent = 'hold';
    task.result = null;
    task.outputs = [];
    task.artifacts = [...(task.artifacts || []), artifact];
    task.errorInfo = undefined;
    task.runtime = { ...run, stage: 'completed', message: 'Dola 官方视频已下载', stageStartedAt: timestamp, lastHeartbeatAt: timestamp };
    const history = task.runHistory?.find((item) => item.runId === runId);
    if (history) {
      history.finishedAt = timestamp;
      history.finalStage = 'completed';
      history.outcome = 'done';
      history.errorCode = undefined;
      history.durationMs = Math.max(0, Date.parse(timestamp) - Date.parse(history.startedAt));
    }
    task.updatedAt = timestamp;
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  recordDolaResult(params: TaskRecordDolaResultParams, result: DolaManualResult): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task || task.assignedAccountId !== params.accountId || task.updatedAt !== params.expectedUpdatedAt) {
      return { success: false, error: '任务或账号已经变化，请重新打开详情' };
    }
    if (!['queued', 'paused', 'fail'].includes(task.status) || task.lock || requiresSubmissionReconciliation(task)) {
      return { success: false, error: '当前任务状态不能登记手动结果' };
    }
    if (task.mode !== result.kind || (result.kind === 'chat' ? !result.text.trim() : !result.files.length)) {
      return { success: false, error: '结果为空或与任务模式不符' };
    }

    task.status = 'done';
    task.executionIntent = 'hold';
    task.result = null;
    task.outputs = [];
    task.dolaManualResult = result;
    task.runtime = undefined;
    task.errorInfo = undefined;
    task.blockedByTaskIds = undefined;
    task.qualityVerdict = undefined;
    task.updatedAt = this.now();
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  private finishBoundRun(task: Task, params: TaskUpdateStatusParams): boolean {
    const expected = params.expectedObservation;
    if (expected) {
      const runtime = task.runtime;
      const binding = runtime?.acceptanceObservation;
      if (params.status !== 'done' || params.outputs?.length !== 1 || !params.outputs[0].startsWith('https://') ||
          !runtime || runtime.runId !== expected.runId || task.assignedAccountId !== expected.accountId ||
          runtime.conversationUrl !== expected.conversationUrl ||
          !['generating','manual_submission_observing','waiting_generation_confirmation','paused','fail'].includes(task.status) ||
          (binding && (binding.runId !== expected.runId || binding.accountId !== expected.accountId ||
            binding.conversationUrl !== expected.conversationUrl || binding.outcome === 'completed')) ||
          task.artifacts?.some(a => a.url === params.outputs?.[0] && a.runId !== expected.runId)) {
        return false;
      }
      runtime.stage = 'completed';
      runtime.message = '原会话产物已核对';
      runtime.lastHeartbeatAt = this.now();
      const record = task.runHistory?.find(r => r.runId === runtime.runId);
      if (record) {
        record.finalStage = 'completed';
        record.outcome = 'done';
        record.finishedAt = runtime.lastHeartbeatAt;
        record.errorCode = undefined;
      }
    }
    return true;
  }

  updateStatus(params: TaskUpdateStatusParams): TaskServiceResult {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };
    if (!this.finishBoundRun(task, params)) return { success:false, error:'原运行或会话已变化，未登记产物' };
    task.status = params.status;
    if (params.result !== undefined) task.result = params.result;
    const timestamp = this.now();
    if (params.outputs !== undefined) {
      task.outputs = [...new Set(params.outputs.filter(Boolean))];
      const existing = new Map((task.artifacts || []).map((artifact) => [artifact.url, artifact]));
      for (const url of task.outputs) {
        if (!existing.has(url)) existing.set(url, {
          id: artifactId(url), url,
          kind: task.mode === 'video' ? 'video' : task.mode === 'image' ? 'image' : 'file',
          source: 'network', runId: task.runtime?.runId,
          conversationUrl: task.runtime?.conversationUrl, discoveredAt: timestamp,
        });
      }
      task.artifacts = [...existing.values()];
    }
    if (params.status === 'done') {
      task.errorInfo = undefined;
      const runtime = task.runtime;
      const observation = runtime?.acceptanceObservation;
      const artifact = task.artifacts?.find((item) => item.runId === task.runtime?.runId) || task.artifacts?.[0];
      if (runtime && observation && artifact) {
        task.runtime = {
          ...runtime,
          acceptanceObservation: {
            ...observation,
            expectedArtifact: { ...observation.expectedArtifact, artifactId: artifact.id },
            lease: { ...observation.lease, lastHeartbeatAt: timestamp, expiresAt: timestamp },
            outcome: 'completed',
            completedAt: timestamp,
          },
        };
      }
    }
    task.updatedAt = timestamp;
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true };
  }

  delete(taskId: string): TaskServiceResult {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const index = tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return { success: false, error: '任务不存在' };
    if (ACTIVE.has(tasks[index].status)) return { success: false, error: '任务正在执行，请先暂停后再删除' };
    const dependentCount = tasks.filter((task) => task.dependsOnTaskIds?.includes(taskId)).length;
    if (dependentCount > 0) return { success: false, error: `仍有 ${dependentCount} 个任务依赖此任务，请先调整依赖关系` };
    tasks.splice(index, 1);
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true };
  }

  retry(taskId: string): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === taskId);
    if (!task) return { success: false, error: '任务不存在' };
    if (requiresSubmissionReconciliation(task)) {
      return { success: false, error: '任务存在已提交记录，请先核对平台结果；为避免重复扣费，禁止重新发送' };
    }
    // waiting_verification 已释放执行锁和账号忙状态，用户完成登录/验证后
    // 必须能从这里重新入队；真正仍在执行/生成的任务继续拒绝重试。
    if (task.status === 'executing' || task.status === 'generating') {
      return { success: false, error: '任务正在执行中，无法重试' };
    }
    if (isDependencyBlockedTask(task)) {
      return { success: false, error: '依赖阻断错误不能直接重试，请先修复依赖关系' };
    }
    // 重试是明确的重新执行动作，必须显式 armed 后才能被调度器启动。
    this.resetTaskForQueue(task, this.now(), 'armed');
    // 依赖已恢复并允许重新入队时，必须同时清除历史阻断证据，避免恢复后仍显示旧阻断。
    task.blockedByTaskIds = undefined;
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  batchPause(): TaskServiceResult {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const timestamp = this.now();
    let changed = false;
    for (const task of tasks) {
      // 该状态已经释放执行锁，但平台侧仍停在一次已提交请求的人工确认边界。
      // 批量暂停不得把它降级成普通 cancelled，否则会丢失禁止重发保护。
      if (task.status === 'waiting_generation_confirmation' ||
        (task.status === 'manual_submission_observing' && task.runtime?.provider !== 'dola')) continue;
      if (ACTIVE.has(task.status)) {
        task.status = 'paused';
        task.result = '批量暂停';
        const code = task.runtime?.provider === 'dola' && task.runtime.submittedAt ? 'submission_uncertain' : 'cancelled';
        task.errorInfo = { code, message: '批量暂停', recoverable: true, detectedAt: timestamp };
        if (task.runtime) {
          task.runtime = { ...task.runtime, stage: 'paused', message: '批量暂停', stageStartedAt: timestamp, lastHeartbeatAt: timestamp };
        }
        task.updatedAt = timestamp;
        changed = true;
      }
    }
    if (!changed) return { success: true };
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true };
  }

  recoverInterruptedTasks(): TaskServiceResult<TaskRecoverySummary> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };

    const timestamp = this.now();
    let recoveredTasks = 0;
    let clearedLocks = 0;
    let changed = false;

    for (const task of tasks) {
      const acceptedObservation = task.runtime?.acceptanceObservation;
      if (task.status === 'generating' && acceptedObservation?.outcome === 'observing' &&
        acceptedObservation.runId === task.runtime?.runId) {
        task.status = 'manual_submission_observing';
        task.result = '程序重启，正在从原会话恢复只读产物观察';
        task.runtime = {
          ...task.runtime,
          stage: 'manual_submission_observing',
          message: task.result,
          stageStartedAt: timestamp,
          lastHeartbeatAt: timestamp,
          acceptanceObservation: {
            ...acceptedObservation,
            lease: { ...acceptedObservation.lease, lastHeartbeatAt: timestamp, expiresAt: timestamp },
          },
        };
        task.updatedAt = timestamp;
        if (task.lock) clearedLocks++;
        task.lock = undefined;
        recoveredTasks++;
        changed = true;
        continue;
      }
      if (task.status === 'waiting_generation_confirmation' || task.status === 'manual_submission_observing') {
        if (task.lock) {
          task.lock = undefined;
          clearedLocks++;
          changed = true;
        }
        continue;
      }
      if (!ACTIVE.has(task.status)) {
        if (task.lock) {
          task.lock = undefined;
          clearedLocks++;
          changed = true;
        }
        continue;
      }

      const { stage, code, message, result } = describeInterruptedTask(task);
      task.status = stage;
      task.result = result;
      task.errorInfo = {
        code,
        message: result,
        recoverable: true,
        detectedAt: timestamp,
      };
      if (task.runtime) {
        task.runtime = {
          ...task.runtime,
          stage,
          message,
          stageStartedAt: timestamp,
          lastHeartbeatAt: timestamp,
        };
      }
      task.updatedAt = timestamp;
      if (task.lock) clearedLocks++;
      task.lock = undefined;

      if (task.runtime && stage === 'paused') {
        const runtime = task.runtime;
        const activeRun = task.runHistory?.find(
          (run) => run.runId === runtime.runId && !run.finishedAt,
        );
        if (activeRun) {
          activeRun.finishedAt = timestamp;
          activeRun.finalStage = 'paused';
          activeRun.outcome = 'paused';
          activeRun.errorCode = task.errorInfo.code;
          activeRun.durationMs = Math.max(0, new Date(timestamp).getTime() - new Date(activeRun.startedAt).getTime());
        }
      }

      recoveredTasks++;
      changed = true;
    }

    if (!changed) return { success: true, data: { recoveredTasks: 0, clearedLocks: 0 } };
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: { recoveredTasks, clearedLocks } };
  }

  /**
   * 按请求构造回读校验条件：只有显式请求的字段才参与比较，
   * 未请求的字段保持缺省（= 不校验），明确请求清空时才要求回读为空。
   */
  private buildRuntimeVerification(params: TaskUpdateRuntimeParams): {
    status?: Task['status'];
    blockedByTaskIds?: string[] | null;
    errorInfoCode?: string | null;
  } {
    const verification: {
      status?: Task['status'];
      blockedByTaskIds?: string[] | null;
      errorInfoCode?: string | null;
    } = {};
    if (params.status !== undefined) verification.status = params.status;
    if (params.blockedByTaskIds !== undefined) {
      const normalized = normalizeBlockedByTaskIds(params.blockedByTaskIds);
      // 空数组表示“清除阻断”，归一化为 null 才能与落盘的 undefined 正确比较。
      verification.blockedByTaskIds = normalized && normalized.length > 0 ? normalized : null;
    }
    if (params.errorInfo !== undefined) {
      verification.errorInfoCode = params.errorInfo === null ? null : params.errorInfo.code;
    }
    return verification;
  }

  updateRuntime(params: TaskUpdateRuntimeParams): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };

    const timestamp = this.now();
    const claim = params.runtime?.generationReplyIntentAt;
    if (claim !== undefined) {
      const run = task.runtime, binding = run?.acceptanceObservation;
      if (!claim || !Number.isFinite(Date.parse(claim)) || !run?.submittedAt || !run.generationConfirmation ||
          run.generationReplyIntentAt || run.runId !== params.runtime?.runId || !run.estimatedQuotaUnits ||
          !binding || binding.outcome !== 'observing' || binding.runId !== run.runId ||
          binding.accountId !== task.assignedAccountId || binding.conversationUrl !== run.conversationUrl ||
          task.status !== 'waiting_generation_confirmation' || task.outputs.length || task.artifacts?.length) {
        return { success:false, error:'生成确认已登记或原任务状态不匹配' };
      }
    }

    if (params.executionIntent) task.executionIntent = params.executionIntent;
    if (params.status) task.status = params.status;
    if (params.blockedByTaskIds !== undefined) {
      const blocked = normalizeBlockedByTaskIds(params.blockedByTaskIds);
      task.blockedByTaskIds = blocked && blocked.length > 0 ? blocked : undefined;
    }
    if (params.result !== undefined) task.result = params.result;
    if (params.errorInfo === null) task.errorInfo = undefined;
    else if (params.errorInfo) task.errorInfo = params.errorInfo;

    if (params.runtime) {
      if (!task.runtime && !params.runtime.runId) {
        return { success: false, error: '运行快照尚未初始化' };
      }
      const startsNewRun = Boolean(
        params.runtime.runId && task.runtime?.runId && params.runtime.runId !== task.runtime.runId,
      );
      // 新 run 必须替换而不是合并旧快照。否则旧 submittedAt/conversationUrl 会
      // 穿透到改派后的新运行，防重复门禁会把安全的新提交误判为二次发送。
      // 旧 run 的不可变证据仍保留在 runHistory 中。
      task.runtime = (startsNewRun
        ? { ...params.runtime }
        : { ...(task.runtime || {}), ...params.runtime }) as TaskRunSnapshot;
      const runtime = task.runtime;
      task.runHistory = task.runHistory || [];
      let record = task.runHistory.find((item) => item.runId === runtime.runId);
      if (!record && runtime.runId && runtime.startedAt) {
        record = { runId: runtime.runId, attempt: runtime.attempt, startedAt: runtime.startedAt };
        task.runHistory.push(record);
        task.runHistory = task.runHistory.slice(-20);
      }
      if (record && params.status && TERMINAL_STATUSES.includes(params.status)) {
        record.finishedAt = timestamp;
        record.finalStage = runtime.stage;
        record.outcome = params.status === 'fail' ? 'failed' : params.status as TaskRunRecord['outcome'];
        record.errorCode = task.errorInfo?.code;
        record.durationMs = Math.max(0, new Date(timestamp).getTime() - new Date(record.startedAt).getTime());
      }
    }

    task.updatedAt = timestamp;
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    if (claim) {
      const saved = this.readPersistedTask(task.id);
      if (saved?.runtime?.generationReplyIntentAt !== claim || saved.runtime.runId !== params.runtime?.runId ||
          saved.status !== 'waiting_generation_confirmation') return {success:false,error:'确认意图回读失败'};
    }
    // 写入后回读确认：写盘已发生，服务端无法回滚，漂移时必须如实返回权威回读状态。
    if (!this.readBackMatches(params.taskId, this.buildRuntimeVerification(params))) {
      const authoritative = this.readPersistedTask(params.taskId);
      if (!authoritative) return { success: false, error: '任务状态写入后回读失败，无法确认落盘结果' };
      return { success: false, error: '任务状态已被并发修改，已返回权威回读状态', task: authoritative };
    }
    return { success: true, data: task };
  }


  setQualityVerdict(params: TaskSetQualityVerdictParams): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };
    if (params.status !== 'accepted' && params.status !== 'rejected') {
      return { success: false, error: '质量裁决状态无效' };
    }
    let rejectionTags: QualityRejectionTag[] | undefined;
    if (params.status === 'rejected') {
      const requested = params.rejectionTags || [];
      if (requested.length === 0) return { success: false, error: '拒收裁决必须至少选择一个有效标签' };
      const hasInvalid = requested.some((tag) => !VALID_QUALITY_REJECTION_TAGS.includes(tag));
      if (hasInvalid) return { success: false, error: '拒收标签包含非法值，写入已拒绝' };
      rejectionTags = [...new Set(requested)].sort() as QualityRejectionTag[];
    }
    const timestamp = this.now();
    task.qualityVerdict = { status: params.status, rejectionTags, decidedAt: timestamp };
    task.updatedAt = timestamp;
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  acquireLock(params: TaskAcquireLockParams): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };

    const nowMs = this.nowMs();
    const accountConflict = task.assignedAccountId && tasks.some((item) =>
      item.id !== task.id &&
      item.assignedAccountId === task.assignedAccountId &&
      item.lock &&
      Date.parse(item.lock.expiresAt) > nowMs,
    );
    if (accountConflict) return { success: false, error: '该账号已经被其他任务锁定' };

    const decision = acquireTaskLease(task.lock, params.ownerId, nowMs);
    if (!decision.success) return decision;

    task.lock = decision.lock;
    task.updatedAt = new Date(nowMs).toISOString();
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };
    return { success: true, data: task };
  }

  renewLock(params: TaskRenewLockParams): TaskServiceResult<Task> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };

    const nowMs = this.nowMs();
    const decision = renewTaskLease(task.lock, params.ownerId, nowMs);
    if (!decision.success) return decision;

    task.lock = decision.lock;
    task.updatedAt = new Date(nowMs).toISOString();
    if (!this.persist(tasks)) return { success: false, error: RENEW_WRITE_ERROR };
    return { success: true, data: task };
  }

  releaseLock(params: TaskReleaseLockParams): TaskServiceResult {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    const task = tasks.find((item) => item.id === params.taskId);
    if (!task) return { success: false, error: '任务不存在' };

    if (!canReleaseTaskLease(task.lock, params.ownerId)) {
      return { success: false, error: '任务锁 owner 不匹配' };
    }

    const nowMs = this.nowMs();
    task.lock = undefined;
    task.updatedAt = new Date(nowMs).toISOString();
    if (!this.persist(tasks)) return { success: false, error: RELEASE_WRITE_ERROR };
    return { success: true };
  }

  /** CSV 批量导入：纯文本解析 → 字段规范化 → 账号匹配 → 依赖映射 → 单次 Repository 写入 */
  /** 在线批次事务。仅在同一同步调用内使用仓库的版本快照，提交时再次检查漂移。 */
  commitCsvBatch(snapshot: Task[], added: Task[]): boolean {
    snapshot.push(...added);
    return this.persist(snapshot);
  }

  importCsv(command: TaskCsvImportCommand): TaskServiceResult<TaskCsvImportResultData> {
    // 1. 去除 UTF-8 BOM
    const text = command.text.replace(/^\uFEFF/, '');

    // 2. 纯解析（parseCsv 可能抛出未闭合引号错误）
    let rows: string[][];
    try {
      rows = parseCsv(text);
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }

    // 3. 结构校验：至少包含表头和一行数据
    if (rows.length < 2) return { success: false, error: 'CSV 没有可导入的数据行' };

    // 4. 识别表头列索引
    const headers = rows[0].map((header) => header.trim().toLowerCase());
    const indexOf = (...names: string[]): number =>
      names.map((name) => headers.indexOf(name)).find((index) => index >= 0) ?? -1;
    const promptIndex = indexOf('prompt', '提示词');

    // 5. 结构校验：必须存在 prompt 或 提示词 列
    if (promptIndex < 0) return { success: false, error: 'CSV 必须包含 prompt 或 提示词 列' };

    // 6. 纯行处理：字段规范化、账号匹配、空行跳过（无副作用）
    const modeIndex = indexOf('mode', '模式');
    const modelIndex = indexOf('model', '模型');
    const durationIndex = indexOf('duration', '时长');
    const ratioIndex = indexOf('aspectratio', 'aspect_ratio', '比例');
    const attachmentsIndex = indexOf('attachments', '参考图片');
    const audioIndex = indexOf('audio', '参考音频');
    const accountIndex = indexOf('account', '账号');
    const dependsIndex = indexOf('depends_on', '依赖行');
    const policyIndex = indexOf('dependency_policy', '依赖策略');

    const errors: string[] = [];
    const sourceRows: number[] = [];

    interface CsvPartialTask {
      prompt: string;
      mode: GenerationMode;
      assignedAccountId: string | null;
      videoConfig: Task['videoConfig'];
      attachments: string[] | undefined;
      audioAttachment: string | undefined;
      dependencyPolicy: 'all_done' | 'all_accepted' | 'all_finished';
      dependsOnRaw: string;
    }
    const partialTasks: CsvPartialTask[] = [];

    for (let dataIndex = 1; dataIndex < rows.length; dataIndex++) {
      const row = rows[dataIndex];
      const prompt = (row[promptIndex] || '').trim();
      if (!prompt) {
        errors.push(`第 ${dataIndex + 1} 行：提示词为空`);
        continue;
      }
      const rawMode = modeIndex >= 0 ? row[modeIndex] || '' : '';
      const mode = parseCsvModeStrict(rawMode);
      if (!mode) {
        errors.push(`第 ${dataIndex + 1} 行：模式「${rawMode.trim()}」无效`);
        continue;
      }
      const rawModel = modelIndex >= 0 ? (row[modelIndex] || '').trim() : '';
      const rawDuration = durationIndex >= 0 ? (row[durationIndex] || '').trim() : '';
      const rawAspectRatio = ratioIndex >= 0 ? (row[ratioIndex] || '').trim() : '';
      if (mode === 'video' && rawModel && !VALID_MODELS.includes(rawModel as VideoModel)) {
        errors.push(`第 ${dataIndex + 1} 行：视频模型「${rawModel}」无效`);
        continue;
      }
      if (mode === 'video' && rawDuration && !VALID_DURATIONS.includes(rawDuration as VideoDuration)) {
        errors.push(`第 ${dataIndex + 1} 行：视频时长「${rawDuration}」无效`);
        continue;
      }
      if (mode === 'video' && rawAspectRatio && !VALID_RATIOS.includes(rawAspectRatio as VideoAspectRatio)) {
        errors.push(`第 ${dataIndex + 1} 行：画面比例「${rawAspectRatio}」无效`);
        continue;
      }
      const accountName = accountIndex >= 0 ? (row[accountIndex] || '').trim() : '';
      const accountResolution = resolveCsvAccount(accountName, command.accounts);
      if (accountResolution.error) {
        errors.push(`第 ${dataIndex + 1} 行：${accountResolution.error}`);
        continue;
      }
      const rawPolicy = policyIndex >= 0 ? (row[policyIndex] || '').trim() : '';
      if (rawPolicy && rawPolicy !== 'all_done' && rawPolicy !== 'all_accepted' && rawPolicy !== 'all_finished') {
        errors.push(`第 ${dataIndex + 1} 行：依赖策略「${rawPolicy}」无效`);
        continue;
      }

      partialTasks.push({
        prompt,
        mode,
        assignedAccountId: accountResolution.account?.id || null,
        videoConfig: mode === 'video' ? {
          model: (rawModel || 'seedance-2.0-mini') as VideoModel,
          duration: (rawDuration || '10s') as VideoDuration,
          aspectRatio: (rawAspectRatio || '16:9') as VideoAspectRatio,
        } : undefined,
        attachments: attachmentsIndex >= 0
          ? (row[attachmentsIndex] || '').split('|').map((item) => item.trim()).filter(Boolean)
          : undefined,
        audioAttachment: audioIndex >= 0 ? (row[audioIndex] || '').trim() || undefined : undefined,
        dependencyPolicy: rawPolicy === 'all_finished' ? 'all_finished' : rawPolicy === 'all_accepted' ? 'all_accepted' : 'all_done',
        dependsOnRaw: dependsIndex >= 0 ? (row[dependsIndex] || '') : '',
      });
      sourceRows.push(dataIndex + 1);
    }

    // 7. 零有效任务：返回 success，不调用 Repository read、ID、时钟或 replace
    if (partialTasks.length === 0) {
      return {
        success: true,
        data: {
          tasks: [],
          batchId: '',
          imported: 0,
          skipped: rows.length - 1,
          errors: errors.slice(0, 20),
        },
      };
    }

    // 8. Repository read（fail-closed）
    const existingTasks = this.readTasks();
    if (!existingTasks) return { success: false, error: WRITE_ERROR };

    // 9. 单次 now() — 整个批次共享同一时间
    const timestamp = this.now();

    // 10. 生成 batchId（后缀来自注入 ID 生成器）
    const batchId = `batch-${timestamp.replace(/[-:.TZ]/g, '').slice(0, 14)}-${this.id().slice(0, 6)}`;

    // 11. 为每个成功任务生成独立 ID 并构造 Task 对象
    const projectId = command.projectId || this.deps.defaultProjectId();
    const imported: Task[] = partialTasks.map((partial): Task => ({
      id: this.id(),
      prompt: partial.prompt,
      assignedAccountId: partial.assignedAccountId,
      status: 'queued',
      mode: partial.mode,
      executionIntent: 'hold',
      videoConfig: partial.videoConfig,
      attachments: partial.attachments,
      audioAttachment: partial.audioAttachment,
      result: null,
      outputs: [],
      artifacts: [],
      runHistory: [],
      batchId,
      source: 'csv',
      dependsOnTaskIds: [],
      dependencyPolicy: partial.dependencyPolicy,
      projectId,
      createdAt: timestamp,
      updatedAt: timestamp,
    }));

    // 12. 构造依赖关系：CSV 行号 → 本次成功导入任务的 ID
    const taskByCsvRow = new Map(sourceRows.map((rowNumber, index) => [rowNumber, imported[index]]));
    imported.forEach((task, index) => {
      const partial = partialTasks[index];
      task.dependsOnTaskIds = partial.dependsOnRaw.split('|')
        .map((item) => Number(item.trim()))
        .map((rowNumber) => taskByCsvRow.get(rowNumber)?.id)
        .filter((id): id is string => !!id);
    });

    if (command.preview) {
      return { success: true, data: { tasks: imported, batchId, imported: imported.length, skipped: errors.length, errors } };
    }

    // 13. 所有有效任务一次性追加至 Repository 返回的受追踪数组
    existingTasks.push(...imported);

    // 14. 单次 Repository replace（fail-closed）
    if (!this.persist(existingTasks)) return { success: false, error: WRITE_ERROR };

    // 15. 返回结果
    return {
      success: true,
      data: {
        tasks: imported,
        batchId,
        imported: imported.length,
        skipped: rows.length - 1 - imported.length,
        errors: errors.slice(0, 20),
      },
    };
  }

  /** 产物校验：查找 → 注入探针 → 四态判定 → 单次 Repository 写入（fail-closed） */
  async validateArtifact(params: TaskValidateArtifactParams): Promise<TaskServiceResult<TaskValidateArtifactResultData>> {
    // 1. Repository read（fail-closed）
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };

    // 2. 查找任务与产物；不存在时零探针/零时钟/零写入
    const task = tasks.find((item) => item.id === params.taskId);
    const artifact = task?.artifacts?.find((item) => item.id === params.artifactId);
    if (!task || !artifact) return { success: false, error: '产物不存在' };

    // 3. 探针依赖注入（Electron 网络探测由 IPC 层提供）
    if (!this.deps.probeArtifact) return { success: false, error: '产物验证不可用' };
    const probe = await this.deps.probeArtifact(artifact, task.assignedAccountId);

    // 4. 单次 now() — validation.checkedAt 与 task.updatedAt 共用
    const timestamp = this.now();

    // 5. 四态判定（保持既有语义：2xx 含 206 为 valid，401/403/404/410 为 expired，其余为 invalid）
    let validation: TaskArtifact['validation'];
    if (probe.kind === 'response') {
      const { statusCode } = probe;
      const state: NonNullable<TaskArtifact['validation']>['state'] =
        statusCode >= 200 && statusCode < 300 ? 'valid'
          : [401, 403, 404, 410].includes(statusCode) ? 'expired'
            : 'invalid';
      validation = {
        state,
        checkedAt: timestamp,
        contentType: probe.contentType,
        contentLength: probe.contentLength,
        statusCode,
      };
    } else if (probe.kind === 'timeout') {
      validation = { state: 'unknown', checkedAt: timestamp, error: '验证超时' };
    } else {
      validation = { state: 'invalid', checkedAt: timestamp, error: probe.message };
    }
    artifact.validation = validation;
    task.updatedAt = timestamp;

    // 6. 单次 Repository replace（fail-closed，写失败不返回成功）
    if (!this.persist(tasks)) return { success: false, error: WRITE_ERROR };

    // 7. 返回：valid 标志由 state 派生，错误消息沿用 validation.error
    return {
      success: true,
      data: { valid: validation.state === 'valid', artifact },
    };
  }

  /** 只读查询：返回全部任务（零写入） */
  getTasks(): TaskServiceResult<Task[]> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    return { success: true, data: tasks };
  }

  /** 只读查询：已完成且有产物的任务摘要（零写入） */
  getCompletedOutputs(): TaskServiceResult<CompletedOutput[]> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    return {
      success: true,
      data: tasks
        .filter((task) => task.status === 'done' && task.outputs.length > 0)
        .map((task) => ({
          taskId: task.id,
          prompt: task.prompt,
          outputs: task.outputs,
          accountId: task.assignedAccountId,
          mode: task.mode,
        })),
    };
  }

  /** 只读查询：导出诊断用的脱敏任务投影（路径名经注入 basename 收敛，零写入） */
  buildTaskDiagnostics(): TaskServiceResult<Task[]> {
    const tasks = this.readTasks();
    if (!tasks) return { success: false, error: WRITE_ERROR };
    return {
      success: true,
      data: tasks.map((task) => ({
        ...task,
        prompt: `[已脱敏，长度 ${task.prompt.length}]`,
        dolaManualResult: undefined,
        attachments: (task.attachments || []).map((item) => this.basename(item)),
        audioAttachment: task.audioAttachment ? this.basename(task.audioAttachment) : undefined,
        outputs: task.outputs.map((_, index) => `[产物地址 ${index + 1}]`),
        artifacts: (task.artifacts || []).map((artifact) => ({ ...artifact, url: '[已脱敏]' })),
      })),
    };
  }
}
