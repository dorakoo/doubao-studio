/**
 * main/preload.ts
 * 预加载脚本 - 在渲染进程加载前执行
 * 通过 contextBridge 安全地暴露 IPC 通信接口给渲染进程
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { ElectronAPI, Account, AccountAvailability, AccountPlatform, Task, GenerationMode, TaskExecutionIntent, TaskRecordDolaResultParams } from '@doubao-studio/contracts';

// ==================== 暴露 API ====================

const electronAPI = {
  control: {
    onCommand: (handler: (command: {
      commandId: string;
      requestId: string;
      runId?: string;
      action: 'start' | 'pause' | 'cancel' | 'retry' | 'reconcile' | 'confirm-generation';
      projectId: string;
      batchId: string;
      taskId: string;
    }) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: Parameters<typeof handler>[0]) => handler(command);
      ipcRenderer.on('control:command', listener);
      return () => ipcRenderer.removeListener('control:command', listener);
    },
    ready: (): void => ipcRenderer.send('control:ready'),
    complete: (result: { commandId: string; ok: boolean; code: string; accepted?: boolean }): void => {
      ipcRenderer.send('control:result', result);
    },
  },
  projects: {
    list: (): Promise<any[]> => ipcRenderer.invoke('projects:list'),
    add: (name: string, description?: string, color?: string): Promise<any> => ipcRenderer.invoke('projects:add', { name, description, color }),
    update: (id: string, updates: Record<string, any>): Promise<any> => ipcRenderer.invoke('projects:update', { id, updates }),
    delete: (id: string): Promise<any> => ipcRenderer.invoke('projects:delete', { id }),
  },
  // ---- 账号管理 ----
  accounts: {
    list: (): Promise<Account[]> => ipcRenderer.invoke('accounts:list'),
    add: (name: string, platform?: AccountPlatform): Promise<{ success: boolean; account?: Account; error?: string }> =>
      ipcRenderer.invoke('accounts:add', { name, platform }),
    update: (id: string, name: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('accounts:update', { id, name }),
    delete: (id: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('accounts:delete', { id }),
    refresh: (id: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('accounts:refresh', { id }),
    setStatus: (id: string, status: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('accounts:setStatus', { id, status }),
    setPinned: (id: string, pinned: boolean): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('accounts:setPinned', { id, pinned }),
    updateSeedanceQuota: (id: string, action: 'consume' | 'exhausted' | 'reserve', units?: number): Promise<{ success: boolean; account?: Account }> =>
      ipcRenderer.invoke('accounts:updateSeedanceQuota', { id, action, units }),
    updateHealth: (id: string, action: 'success' | 'failure' | 'verification' | 'login_expired' | 'clear', errorCode?: string): Promise<{ success: boolean; account?: Account }> =>
      ipcRenderer.invoke('accounts:updateHealth', { id, action, errorCode }),
    setAvailability: (id: string, availability: AccountAvailability): Promise<{ success: boolean; account?: Account }> =>
      ipcRenderer.invoke('accounts:setAvailability', { id, availability }),
    updateScheduling: (id: string, updates: Record<string, any>): Promise<any> => ipcRenderer.invoke('accounts:updateScheduling', { id, updates }),
    getPartition: (id: string): Promise<string | null> =>
      ipcRenderer.invoke('accounts:getPartition', { id }),
  },

  // ---- 任务调度 ----
  tasks: {
    list: (): Promise<Task[]> => ipcRenderer.invoke('tasks:list'),
    add: (prompts: string[], mode?: GenerationMode, videoConfig?: any, attachments?: string[], audioAttachment?: string, projectId?: string): Promise<{ success: boolean; tasks?: Task[]; error?: string }> =>
      ipcRenderer.invoke('tasks:add', { prompts, mode, videoConfig, attachments, audioAttachment, projectId }),
    assign: (taskId: string, accountId: string): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:assign', { taskId, accountId }),
    captureDolaVideo: (taskId: string, runId: string, guestId: number, durationSeconds: number): Promise<{
      success: boolean; task?: Task; error?: string;
    }> => ipcRenderer.invoke('tasks:captureDolaVideo', { taskId, runId, guestId, durationSeconds }),
    recordDolaResult: (params: TaskRecordDolaResultParams): Promise<{
      success: boolean; task?: Task; error?: string;
    }> => ipcRenderer.invoke('tasks:recordDolaResult', params),
    updateStatus: (
      taskId: string,
      status: string,
      result?: string,
      outputs?: string[],
      expectedObservation?: { runId: string; accountId: string; conversationUrl: string }
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('tasks:updateStatus', { taskId, status, result, outputs, expectedObservation }),
    updateRuntime: (taskId: string, patch: {
      executionIntent?: TaskExecutionIntent;
      status?: string;
      runtime?: Record<string, any>;
      errorInfo?: Record<string, any> | null;
      blockedByTaskIds?: string[];
      result?: string;
    }): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:updateRuntime', { taskId, ...patch }),
    setQualityVerdict: (taskId: string, status: 'accepted' | 'rejected', rejectionTags?: string[]): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:setQualityVerdict', { taskId, status, rejectionTags }),
    acquireLock: (taskId: string, ownerId: string): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:acquireLock', { taskId, ownerId }),
    renewLock: (taskId: string, ownerId: string): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:renewLock', { taskId, ownerId }),
    releaseLock: (taskId: string, ownerId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('tasks:releaseLock', { taskId, ownerId }),
    onChanged: (handler: (ids: string[], schedule: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, ids: string[], schedule: boolean): void => handler(ids, schedule);
      ipcRenderer.on('tasks:changed', listener);
      return () => ipcRenderer.removeListener('tasks:changed', listener);
    },
    armBatch: (projectId: string, batchId: string, count: number, preview: boolean): ReturnType<ElectronAPI['tasks']['armBatch']> =>
      ipcRenderer.invoke('tasks:armBatch', projectId, batchId, count, preview),
    importCsv: (projectId?: string, filePath?: string): Promise<any> =>
      ipcRenderer.invoke('tasks:importCsv', { projectId, filePath }),
    getPathForDroppedFile: (file: unknown): string => webUtils.getPathForFile(file as File),
    update: (taskId: string, updates: {
      prompt: string;
      videoConfig?: any;
      attachments?: string[];
      audioAttachment?: string;
    }): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:update', { taskId, updates }),
    delete: (taskId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('tasks:delete', { taskId }),
    retry: (taskId: string): Promise<{ success: boolean; task?: Task; error?: string }> =>
      ipcRenderer.invoke('tasks:retry', { taskId }),
    batchPause: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('tasks:batchPause'),
    getCompletedOutputs: (): Promise<Array<{ taskId: string; prompt: string; outputs: string[]; accountId: string | null; mode: GenerationMode }>> =>
      ipcRenderer.invoke('tasks:getCompletedOutputs'),
    selectImages: (): Promise<{ success: boolean; filePaths?: string[]; error?: string }> =>
      ipcRenderer.invoke('tasks:selectImages'),
    selectAudio: (): Promise<{ success: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke('tasks:selectAudio'),
    readFileAsBase64: (filePath: string): Promise<{ success: boolean; data?: string; error?: string }> =>
      ipcRenderer.invoke('tasks:readFileAsBase64', filePath),
    downloadOutputs: (
      outputs: Array<{ taskId: string; prompt: string; outputs: string[]; accountId: string | null; mode: GenerationMode }>,
      saveDir?: string
    ): Promise<{ success: boolean; count: number; failed: number; saveDir?: string; error?: string; jobIds?: string[] }> =>
      ipcRenderer.invoke('tasks:downloadOutputs', { outputs, saveDir }),
    downloadPublicShareMedia: (shareUrl: string, saveDir?: string): Promise<any> =>
      ipcRenderer.invoke('tasks:downloadPublicShareMedia', { shareUrl, saveDir }),
    listDownloads: (): Promise<any[]> => ipcRenderer.invoke('tasks:listDownloads'),
    exportDiagnostics: (): Promise<{ success: boolean; filePath?: string; error?: string }> =>
      ipcRenderer.invoke('tasks:exportDiagnostics'),
    validateArtifact: (taskId: string, artifactId: string): Promise<any> =>
      ipcRenderer.invoke('tasks:validateArtifact', { taskId, artifactId }),
    saveAdapterReport: (accountId: string, report: Record<string, any>): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('tasks:saveAdapterReport', { accountId, report }),
    selectAdapterRules: (): Promise<any> => ipcRenderer.invoke('tasks:selectAdapterRules'),
    selectSaveDir: (): Promise<{ success: boolean; dirPath?: string; error?: string }> =>
      ipcRenderer.invoke('tasks:selectSaveDir'),
  },

  // ---- 设置 ----
  settings: {
    get: (): Promise<Record<string, any>> => ipcRenderer.invoke('settings:get'),
    save: (settings: Record<string, any>): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('settings:save', settings),
  },
  logs: {
    list: (): Promise<any[]> => ipcRenderer.invoke('logs:list'),
    append: (entry: Record<string, any>): Promise<any> => ipcRenderer.invoke('logs:append', entry),
    clear: (): Promise<any> => ipcRenderer.invoke('logs:clear'),
  },

  // ---- 系统操作 ----
  system: {
    getVersion: (): Promise<string> => ipcRenderer.invoke('system:getVersion'),
    checkIntegrity: (): Promise<any> => ipcRenderer.invoke('system:checkIntegrity'),
    exportBackup: (): Promise<any> => ipcRenderer.invoke('system:exportBackup'),
    restoreBackup: (): Promise<any> => ipcRenderer.invoke('system:restoreBackup'),
    exportProject: (projectId: string): Promise<any> => ipcRenderer.invoke('system:exportProject', projectId),
    checkUpdate: (): Promise<any> => ipcRenderer.invoke('system:checkUpdate'),
    minimize: (): void => ipcRenderer.send('window:minimize'),
    toggleMaximize: (): void => ipcRenderer.send('window:toggleMaximize'),
    close: (): void => ipcRenderer.send('window:close'),
  },
} satisfies ElectronAPI;

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
