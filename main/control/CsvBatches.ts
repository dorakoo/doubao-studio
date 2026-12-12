import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { Account, Task } from '@doubao-studio/contracts';
import type { TaskService } from '../core/TaskService';
import { estimateDoubaoUnits, VIDEO_DAILY_UNITS } from '../utils/videoQuota';
import { parseCsv } from '../utils/csv';

type Body = Record<string, unknown>;
export type BatchReply = { ok: boolean; code: string; rows?: Body[]; [key: string]: unknown };
const reject = (code: string, row?: number): BatchReply => ({ ok: false, code, ...(row ? { row } : {}) });
const units = (task: Task): number => task.mode === 'video' ? estimateDoubaoUnits(task.videoConfig?.duration) : 0;
const digest = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

function asset(root: string, name: string, audio: boolean): string {
  const extensions = audio ? ['.mp3','.wav','.m4a','.aac'] : ['.jpg','.jpeg','.png','.webp'];
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.startsWith('..') || /[:*?"<>|]/.test(rel) ||
    !extensions.includes(extname(path).toLowerCase()) || lstatSync(root).isSymbolicLink()) throw Error();
  let cursor = root;
  for (const part of rel.split(sep)) {
    cursor = resolve(cursor, part);
    if (lstatSync(cursor).isSymbolicLink()) throw Error();
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || !file.size || file.size > 20 * 1024 ** 2 ||
    relative(realpathSync(root), realpathSync(path)) !== rel) throw Error();
  return path;
}

function eligible(account: Account | undefined, task: Task, reserved: number): string {
  if (!account) return 'ACCOUNT_REQUIRED';
  if (account.platform === 'dola') return 'EXPLICIT_START_REQUIRED';
  const health = account.health;
  if (account.status === 'error' || health?.availability?.state !== 'ready' || health.loginState === 'expired' ||
    health.verificationRequired || account.scheduling?.enabled === false ||
    Date.parse(health.cooldownUntil || '') > Date.now() || Date.parse(account.scheduling?.manualCooldownUntil || '') > Date.now()) {
    return 'ACCOUNT_ACTION_REQUIRED';
  }
  const quota = account.seedanceQuota;
  if (task.mode === 'video' && (quota?.exhausted || reserved + units(task) >
      Math.min(VIDEO_DAILY_UNITS, quota?.estimatedTotalUnits ?? VIDEO_DAILY_UNITS) - (quota?.usedUnits || 0))) return 'QUOTA_UNAVAILABLE';
  return 'READY';
}

function skipReason(task: Task, all: Task[]): string | undefined {
  if (task.status !== 'queued') return task.status.toUpperCase();
  if (task.executionIntent !== 'hold') return 'ALREADY_ARMED';
  if (task.runtime || task.lock || task.errorInfo || task.runHistory?.length || task.artifacts?.length ||
      task.outputs.length || task.result) return 'REVIEW_REQUIRED';
  for (const id of task.dependsOnTaskIds || []) {
    const dep = all.find(t => t.id === id && t.projectId === task.projectId);
    if (!dep || !(dep.status === 'done' ||
      (task.dependencyPolicy === 'all_finished' && ['fail','cancelled'].includes(dep.status)) ||
      (task.dependencyPolicy === 'all_accepted' && dep.runtime?.acceptanceObservation?.outcome === 'observing' &&
        dep.runtime.acceptanceObservation.runId === dep.runtime.runId && dep.assignedAccountId !== task.assignedAccountId))) {
      return 'DEPENDENCY_NOT_READY';
    }
  }
  return undefined;
}

function plan(batch: Task[], all: Task[], accounts: Account[], fill: boolean): string[] {
  const reserved = new Map<string, number>();
  const reserve = (t: Task): void => {
    if (t.assignedAccountId) reserved.set(t.assignedAccountId, (reserved.get(t.assignedAccountId) || 0) + units(t));
  };
  for (const t of all) {
    if (batch.includes(t)) continue;
    if ((t.status === 'queued' && t.executionIntent === 'armed') ||
      ['executing','generating','waiting_generation_confirmation','manual_submission_observing','waiting_verification'].includes(t.status)) reserve(t);
  }
  const reasons = batch.map(t => skipReason(t, all));
  // 先保留表内已指定账号的额度，再只给空行补位。
  for (const assigned of [true, false]) batch.forEach((t, i) => {
    if (!!t.assignedAccountId !== assigned || reasons[i]) return;
    if (!assigned && fill) {
      const best = accounts.filter(a => eligible(a, t, reserved.get(a.id) || 0) === 'READY')
        .sort((a,b) => (reserved.get(a.id) || 0) - (reserved.get(b.id) || 0))[0];
      if (best) t.assignedAccountId = best.id;
    }
    reasons[i] = eligible(accounts.find(a => a.id === t.assignedAccountId), t, reserved.get(t.assignedAccountId || '') || 0);
    if (reasons[i] === 'READY') reserve(t);
  });
  return reasons.map(r => r || 'REVIEW_REQUIRED');
}

function row(t: Task, i: number, reason: string): Body {
  return { row: t.csvReceipt?.row || i + 1, taskId: t.id, assignment: t.assignedAccountId, executionIntent: t.executionIntent, status: t.status, reason };
}

function signature(t: Task): string {
  return JSON.stringify([t.prompt,t.mode,t.videoConfig?.model,t.videoConfig?.duration,t.videoConfig?.aspectRatio,
    (t.attachments || []).map(p => resolve(p).toLowerCase()),t.audioAttachment && resolve(t.audioAttachment).toLowerCase()]);
}

function validateRows(rows: string[][]): BatchReply | undefined {
  const headers = rows[0]?.map(v => v.toLowerCase());
  if (!headers || rows.length < 2 || rows.length > 501 || new Set(headers).size !== headers.length) return reject('INVALID_CSV');
  const modes = headers.filter(v => v === 'mode' || v === '模式');
  if (modes.length > 1 || (!modes.length && headers.some(v => ['duration','model','aspect_ratio','时长','模型','比例'].includes(v)))) return reject('INVALID_MODE_COLUMN');
  const col = headers.findIndex(v => ['depends_on','依赖行'].includes(v));
  const visiting = new Set<number>(), visited = new Set<number>();
  const visit = (i: number): boolean => {
    if (visiting.has(i) || !rows[i] || i < 1) return false;
    if (visited.has(i)) return true;
    visiting.add(i);
    if (rows[i][col] && !rows[i][col].split('|').every(v => /^\d+$/.test(v.trim()) && visit(Number(v)-1))) return false;
    visiting.delete(i);
    visited.add(i);
    return true;
  };
  for (let i = 1; i < rows.length; i++) {
    if (modes.length && !rows[i][headers.indexOf(modes[0])]) return reject('MODE_REQUIRED',i);
    if (rows[i].length !== headers.length) return reject('COLUMN_COUNT', i);
    if (!visit(i)) return reject('INVALID_DEPENDENCY', i);
  }
}

/** 同进程同步处理，整个批次和请求回执共用一次 Repository.replace。 */
function decodeRequest(body: Body): BatchReply | {
  bytes: Buffer; requestId: string; sha: string; fingerprint: string; assignPolicy: string; dryRun: boolean;
} {
  const { requestId, csvBase64, dryRun = true, assetRootId = 'studio', assignPolicy = 'preserve_then_fill_missing', executionIntent = 'hold' } = body;
  if (typeof requestId !== 'string' || typeof csvBase64 !== 'string' || typeof dryRun !== 'boolean' ||
      assetRootId !== 'studio' || executionIntent !== 'hold' || !['preserve','preserve_then_fill_missing'].includes(String(assignPolicy)) ||
      typeof assignPolicy !== 'string' || Object.keys(body).some(k => !['requestId','csvBase64','contentSha256','dryRun','assetRootId','assignPolicy','executionIntent'].includes(k))) return reject('INVALID_IMPORT');
  const bytes = Buffer.from(csvBase64, 'base64');
  const sha = digest(bytes);
  if (!bytes.length || bytes.length > 1024 ** 2 || bytes.toString('base64') !== csvBase64 ||
      typeof body.contentSha256 !== 'string' || sha !== body.contentSha256.toLowerCase()) return reject('DIGEST_MISMATCH');
  const fingerprint = digest(JSON.stringify([sha,assetRootId,assignPolicy,executionIntent]));

  return {bytes,requestId,sha,fingerprint,assignPolicy,dryRun};
}

export class CsvBatches {
  constructor(private service: TaskService, private accounts: () => Account[], private root: string) {}

  import(projectId: string, body: Body): BatchReply {
    const input = decodeRequest(body);
    if ('ok' in input) return input;
    const {bytes,requestId,sha,fingerprint,assignPolicy,dryRun} = input;
    const snapshot = this.service.getTasks();
    if (!snapshot.success) return reject('STORE_UNAVAILABLE');
    const all = snapshot.data;
    if (all.some(t => t.armReceipts?.some(r => r.requestId === requestId))) return reject('REQUEST_ID_CONFLICT');
    const existing = all.filter(t => t.projectId === projectId);
    const old = existing.filter(t => t.csvReceipt?.requestId === requestId);
    const receipt = (tasks: Task[], reused: boolean): BatchReply => ({
      ok:true, code: reused ? 'REUSED' : 'IMPORTED', projectId, requestId, batchId: tasks[0].batchId, contentSha256: sha,
      createdCount: reused ? 0 : tasks.length, reusedCount: reused ? tasks.length : 0,
      rows: tasks.map((t,i) => ({ ...row(t,i,t.csvReceipt?.reason || 'REVIEW_REQUIRED'), status:'queued', executionIntent:'hold', assignment:t.csvReceipt?.assignment })),
    });
    if (old.length) {
      if (old.some(t => t.csvReceipt?.fingerprint !== fingerprint)) return reject('REQUEST_ID_CONFLICT');
      if (old.length !== old[0].csvReceipt?.count) return reject('BATCH_DRIFT');
      return receipt(old,true);
    }
    const duplicate = existing.find(t => t.csvReceipt?.digest === sha);
    if (duplicate) return { ...reject('DUPLICATE_BATCH'), batchId: duplicate.batchId };
    let text: string;
    try {
      text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      const issue = validateRows(parseCsv(text));
      if (issue) return issue;
    } catch { return reject('INVALID_CSV'); }
    const accounts = this.accounts();
    const parsed = this.service.importCsv({ text, projectId, accounts, preview:true });
    if (!parsed.success) return reject('INVALID_CSV');
    if (parsed.data.errors.length) return { ...reject('INVALID_ROWS'), rows: parsed.data.errors.map(error => ({
      row: Number(/第 (\d+) 行/.exec(error)?.[1])-1, reason: error.includes('重名') ? 'AMBIGUOUS_ACCOUNT' : error.includes('账号') ? 'UNKNOWN_ACCOUNT' : 'INVALID_ROW',
    })) };
    const tasks = parsed.data.tasks;
    for (const [i,t] of tasks.entries()) {
      try {
        if ((t.attachments?.length || 0) > 9) throw Error();
        t.attachments = t.attachments?.map(name => asset(this.root,name,false));
        if (t.audioAttachment) t.audioAttachment = asset(this.root,t.audioAttachment,true);
      } catch { return reject('INVALID_ASSET',i+1); }
    }
    const groups = new Map<string,Task[]>();
    for (const t of existing) if (t.batchId) {
      const group = groups.get(t.batchId) || [];
      group.push(t);
      groups.set(t.batchId,group);
    }
    for (const [batchId, group] of groups) {
      if (group.length === tasks.length && group.every((t,i) => signature(t) === signature(tasks[i]))) return { ...reject('DUPLICATE_BATCH'), batchId };
    }
    const reasons = plan(tasks,all,accounts,assignPolicy === 'preserve_then_fill_missing');
    if (dryRun) return { ok:true, code:'VALIDATED', projectId, requestId, contentSha256:sha, createdCount:0, reusedCount:0,
      rows: tasks.map((t,i) => ({ ...row(t,i,reasons[i]), taskId:null })) };
    tasks.forEach((t,i) => {
      t.csvReceipt = {requestId,digest:sha,fingerprint,row:i+1,count:tasks.length,assignment:t.assignedAccountId,reason:reasons[i]};
    });
    return this.service.commitCsvBatch(all,tasks) ? receipt(tasks,false) : reject('TASK_WRITE_FAILED');
  }

  arm(projectId: string, batchId: string, body: Body, preview = false): BatchReply {
    const {requestId,expectedCount} = body;
    const snapshot = this.service.getTasks();
    if (!snapshot.success) return reject('STORE_UNAVAILABLE');
    const all = snapshot.data;
    const batch = all.filter(t => t.projectId === projectId && t.batchId === batchId);
    if (!batch.length || batch.some(t => t.source !== 'csv')) return reject('BATCH_NOT_FOUND');
    if (typeof requestId !== 'string' || expectedCount !== batch.length) return reject('BATCH_SIZE_MISMATCH');
    if (all.some(t => (t.csvReceipt?.requestId === requestId ||
        (t.batchId !== batchId || t.projectId !== projectId) && t.armReceipts?.some(r => r.requestId === requestId)))) return reject('REQUEST_ID_CONFLICT');
    const prior = batch.map(t => t.armReceipts?.find(r => r.requestId === requestId));
    if (prior.some(Boolean) && !prior.every(r => r?.count === expectedCount)) return reject('BATCH_DRIFT');
    const reasons = prior.every(Boolean) ? prior.map(r => r?.reason || 'REVIEW_REQUIRED') : plan(batch,all,this.accounts(),false);
    if (!prior.some(Boolean)) batch.forEach((t,i) => {
      if (!t.csvReceipt || reasons[i] !== 'READY') return;
      try {
        for (const path of t.attachments || []) asset(this.root,path,false);
        if (t.audioAttachment) asset(this.root,t.audioAttachment,true);
      } catch { reasons[i] = 'INVALID_ASSET'; }
    });
    const ready = reasons.filter(r => r === 'READY').length;
    if (!preview && !prior.some(Boolean)) {
      batch.forEach((t,i) => {
        t.armReceipts = [...(t.armReceipts || []),{ requestId, count:expectedCount, reason:reasons[i] }];
        if (reasons[i] !== 'READY') return;
        t.executionIntent = 'armed';
        t.updatedAt = new Date().toISOString();
      });
      if (!this.service.commitCsvBatch(all,[])) return reject('TASK_WRITE_FAILED');
    }
    return { ok:true, code:preview ? 'PREVIEW' : prior.some(Boolean) ? 'REUSED' : 'ARMED', projectId,batchId,requestId,
      armedCount:preview || prior.some(Boolean) ? 0 : ready, eligibleCount:ready, rows:batch.map((t,i) => row(t,i,reasons[i])) };
  }
}
