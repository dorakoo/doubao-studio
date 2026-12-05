import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Account, DownloadJob, Task } from '@doubao-studio/contracts';

const state = vi.hoisted(() => ({
  files: {} as Record<string, unknown>,
  writes: [] as string[],
}));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  dialog: {},
  session: { fromPartition: vi.fn(), defaultSession: {} },
}));

vi.mock('../../main/utils/store', () => ({
  readJSON: vi.fn((filename: string, fallback: unknown) => structuredClone(state.files[filename] ?? fallback)),
  writeJSON: vi.fn((filename: string, value: unknown) => {
    state.files[filename] = structuredClone(value);
    state.writes.push(filename);
    return true;
  }),
}));

vi.mock('../../main/utils/persistenceNormalization', () => ({
  normalizeTasks: (value: unknown) => ({ data: structuredClone(value), changed: false, warnings: [] }),
  normalizeDownloadJobs: (value: unknown) => ({ data: structuredClone(value), changed: false, warnings: [] }),
}));

import { assignTaskForLocalControl, downloadArtifactForLocalControl, registerTaskIPC } from '../../main/ipc/tasks';

const baseTask: Task = {
  id: 'task-1', projectId: 'project-1', batchId: 'batch-1', prompt: 'secret',
  assignedAccountId: null, status: 'queued', mode: 'video', result: null, outputs: [], artifacts: [],
  createdAt: '2026-09-12T00:00:00.000Z', updatedAt: '2026-09-12T00:00:00.000Z',
};

function account(id: string, platform: Account['platform'] = 'doubao'): Account {
  return {
    id, name: id, platform, avatar: '', partition: id, status: 'idle', pinned: false,
    createdAt: '2026-09-12T00:00:00.000Z', updatedAt: '2026-09-12T00:00:00.000Z',
  };
}

describe('本机控制任务动作正式服务出口', () => {
  beforeEach(() => {
    state.files = {
      'tasks.json': [structuredClone(baseTask)],
      'accounts.json': [account('account-1')],
      'projects.json': [{ id: 'default-project', name: '默认项目', description: '', color: '#fff', archived: false, createdAt: 'now', updatedAt: 'now' }],
    };
    state.writes = [];
  });

  it('只通过 TaskService 持久化指派，不产生执行状态或运行快照', () => {
    const result = assignTaskForLocalControl({ projectId: 'project-1', batchId: 'batch-1', taskId: 'task-1', accountId: 'account-1' });
    expect(result).toEqual({ success: true, code: 'ASSIGNED' });
    const stored = state.files['tasks.json'] as Task[];
    expect(stored[0]).toMatchObject({ assignedAccountId: 'account-1', status: 'queued' });
    expect(stored[0].runtime).toBeUndefined();
    expect(state.writes).toEqual(['tasks.json']);
  });

  it('账号不存在时 fail-closed 且任务台账不写入', () => {
    const result = assignTaskForLocalControl({ projectId: 'project-1', batchId: 'batch-1', taskId: 'task-1', accountId: 'missing' });
    expect(result).toEqual({ success: false, code: 'ACCOUNT_NOT_FOUND' });
    expect(state.writes).toEqual([]);
  });

  it('任务在项目或批次中漂移时 fail-closed', () => {
    const wrongProject = assignTaskForLocalControl({ projectId: 'project-2', batchId: 'batch-1', taskId: 'task-1', accountId: 'account-1' });
    const wrongBatch = assignTaskForLocalControl({ projectId: 'project-1', batchId: 'batch-2', taskId: 'task-1', accountId: 'account-1' });
    expect(wrongProject.code).toBe('TASK_SCOPE_MISMATCH');
    expect(wrongBatch.code).toBe('TASK_SCOPE_MISMATCH');
    expect(state.writes).toEqual([]);
  });

  it('Dola 与豆包共用正式指派，指派后仍须显式启动和核对网页额度', () => {
    state.files['accounts.json'] = [account('dola-1', 'dola')];
    const result = assignTaskForLocalControl({ projectId: 'project-1', batchId: 'batch-1', taskId: 'task-1', accountId: 'dola-1' });
    expect(result).toEqual({ success: true, code: 'ASSIGNED' });
    expect((state.files['tasks.json'] as Task[])[0]).toMatchObject({
      assignedAccountId: 'dola-1', status: 'queued', executionIntent: 'hold',
    });
    expect(state.writes).toEqual(['tasks.json']);
  });

  it('重启只登记匹配原运行且已落盘的 Dola 文件，Agent 可回读，重复启动不重复登记', async () => {
    const saveDir = mkdtempSync(join(tmpdir(), 'doubao-dola-recovery-'));
    const urls = {
      original: 'https://www.dola.com/chat/123456789',
      unrelated: 'https://www.dola.com/chat/987654321',
    };
    const mp4 = Buffer.from('00000018667479706d703432', 'hex');
    const cases = [
      { id: 'promoted', status: 'downloading', url: urls.original, bytes: mp4.length },
      { id: 'recorded', status: 'done', url: urls.original, bytes: mp4.length },
      { id: 'other-chat', status: 'done', url: urls.unrelated, bytes: mp4.length },
      { id: 'wrong-size', status: 'downloading', url: urls.original, bytes: mp4.length + 1 },
    ] as const;
    const time = baseTask.createdAt;
    state.files['tasks.json'] = cases.map(({ id }): Task => ({
      ...baseTask, id, assignedAccountId: 'dola-1', status: 'generating',
      videoConfig: { model: 'seedance-2.0-fast', duration: '4s', aspectRatio: '16:9' },
      runtime: {
        provider: 'dola', runId: 'run-' + id, attempt: 1, stage: 'generating', message: '',
        startedAt: time, stageStartedAt: time, lastHeartbeatAt: time, submittedAt: time,
        conversationUrl: urls.original, input: { prompt: baseTask.prompt, mode: 'video', attachments: [] },
      },
    }));
    const jobs = cases.map(({ id, status, url, bytes }, index): DownloadJob & { filePath: string } => {
      const jobId = `12345678-1234-1234-1234-123456789ab${index}`;
      return {
        id: jobId, taskId: id, accountId: 'dola-1', mode: 'video', url, status, attempts: 1,
        saveDir, filePath: join(saveDir, `dola-${jobId}.mp4`), bytes, createdAt: time, updatedAt: time,
        dolaVideo: { runId: 'run-' + id, durationSeconds: 4 },
      };
    });
    try {
      for (const job of jobs) writeFileSync(job.filePath, mp4);
      state.files['downloads.json'] = jobs;
      registerTaskIPC()();
      registerTaskIPC()();
      const tasks = state.files['tasks.json'] as Task[];
      expect(tasks.map((task) => [task.id, task.status, task.artifacts?.length])).toEqual([
        ['promoted', 'done', 1], ['recorded', 'done', 1],
        ['other-chat', 'manual_submission_observing', 0], ['wrong-size', 'manual_submission_observing', 0],
      ]);
      expect((state.files['downloads.json'] as DownloadJob[]).map((job) => job.status)).toEqual(['done', 'done', 'done', 'failed']);
      const verified = await downloadArtifactForLocalControl({
        projectId: 'project-1', batchId: 'batch-1', taskId: 'promoted', artifactId: jobs[0].id,
      });
      expect(verified).toEqual({ success: true, code: 'ARTIFACT_ALREADY_SAVED', jobId: jobs[0].id, bytes: mp4.length });
    } finally {
      for (const job of jobs) unlinkSync(job.filePath);
      rmdirSync(saveDir);
    }
  });
});
