/**
 * main/ipc/accounts.ts
 * 账号管理 IPC 处理器
 * 负责：账号 CRUD、Session 分区管理、Cookie/Storage 隔离
 */

import { ipcMain, session } from 'electron';
import { readJSON, writeJSON } from '../utils/store';
import { normalizeAccounts } from '../utils/persistenceNormalization';
import { v4 as uuidv4 } from 'uuid';
import { replaceIpcHandlers } from './lifecycle';
import { applyVideoQuotaAction, canReserveVideoUnits, localDateKey, VIDEO_DAILY_UNITS } from '../utils/videoQuota';
import type {
  Account,
  AccountAddParams,
  AccountUpdateParams,
  AccountIdParams,
  AccountSetStatusParams,
  AccountSetPinnedParams,
  AccountUpdateSeedanceQuotaParams,
  AccountUpdateHealthParams,
  AccountSetAvailabilityParams,
  AccountUpdateSchedulingParams,
  AccountPlatform,
} from '@doubao-studio/contracts';

// ==================== 类型定义 ====================

// 枚举/联合类型、领域模型接口和 IPC DTO 已迁移至 @doubao-studio/contracts。
// 此处通过 import type 引用，不产生运行时依赖。

export type { Account };

// ==================== 数据持久化 ====================

const STORE_FILE = 'accounts.json';
const DEFAULT_SEEDANCE_DAILY_UNITS = VIDEO_DAILY_UNITS;

function accountPlatform(account: Pick<Account, 'platform'>): AccountPlatform {
  return account.platform === 'dola' ? 'dola' : 'doubao';
}

function sessionPartition(platform: AccountPlatform, partition: string): string {
  return `persist:${platform}_${partition}`;
}

// GenerationMode 已迁移至 @doubao-studio/contracts

function normalizeQuota(account: Account): void {
  const today = localDateKey();
  if (!account.seedanceQuota || account.seedanceQuota.date !== today) {
    account.seedanceQuota = {
      date: today,
      usedUnits: 0,
      estimatedTotalUnits: DEFAULT_SEEDANCE_DAILY_UNITS,
      exhausted: false,
      updatedAt: new Date().toISOString(),
    };
  } else {
    account.seedanceQuota.estimatedTotalUnits = DEFAULT_SEEDANCE_DAILY_UNITS;
    account.seedanceQuota.exhausted = account.seedanceQuota.exhausted || account.seedanceQuota.usedUnits >= DEFAULT_SEEDANCE_DAILY_UNITS;
  }
}

function normalizeHealth(account: Account): void {
  account.health = {
    loginState: account.health?.loginState || 'unknown',
    verificationRequired: account.health?.verificationRequired || false,
    consecutiveFailures: account.health?.consecutiveFailures || 0,
    successCount: account.health?.successCount || 0,
    failureCount: account.health?.failureCount || 0,
    lastSuccessAt: account.health?.lastSuccessAt,
    lastFailureAt: account.health?.lastFailureAt,
    lastErrorCode: account.health?.lastErrorCode,
    cooldownUntil: account.health?.cooldownUntil,
    availability: account.health?.availability,
  };
  if (account.health.cooldownUntil && new Date(account.health.cooldownUntil).getTime() <= Date.now()) {
    account.health.cooldownUntil = undefined;
    account.health.verificationRequired = false;
  }
}

function normalizeScheduling(account: Account): void {
  account.scheduling = {
    enabled: account.scheduling?.enabled ?? true,
    weight: Math.max(0.1, Math.min(10, account.scheduling?.weight || 1)),
    preferredModes: account.scheduling?.preferredModes || [],
    manualCooldownUntil: account.scheduling?.manualCooldownUntil,
  };
  if (account.scheduling.manualCooldownUntil && new Date(account.scheduling.manualCooldownUntil).getTime() <= Date.now()) {
    account.scheduling.manualCooldownUntil = undefined;
  }
}

/** 读取所有账号（含运行时归一化） */
function loadAccounts(): Account[] {
  const raw = readJSON<unknown>(STORE_FILE, []);
  const result = normalizeAccounts(raw);
  // 仅在归一化确实改变数据时写回磁盘，避免每次读取产生无意义磁盘 IO
  if (result.changed) {
    saveAccounts(result.data);
  }
  if (result.warnings.length > 0) {
    console.warn('[Accounts] 数据归一化告警:', result.warnings);
  }
  return result.data;
}

/** 仅供同进程本机控制面读取；敏感字段由控制面投影时剔除。 */
export function listAccountsForLocalControl(): Account[] {
  return loadAccounts();
}

/** 保存所有账号 */
function saveAccounts(accounts: Account[]): boolean {
  return writeJSON(STORE_FILE, accounts);
}

// ==================== Session 管理 ====================

/** 活跃的 session 分区集合（用于清理） */
const activePartitions = new Set<string>();

/**
 * 为指定账号创建独立的 Electron Session
 * 通过 partition 实现 Cookie/Storage 完全隔离
 */
function getSessionForAccount(accountId: string, partition: string, platform: AccountPlatform): Electron.Session {
  const sess = session.fromPartition(sessionPartition(platform, partition));
  activePartitions.add(partition);

  if (platform === 'doubao') {
    sess.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'zh-CN'
    );
  }

  return sess;
}

/**
 * 清除指定账号的 Session 数据（Cookie/Storage）
 */
async function clearAccountSession(partition: string, platform: AccountPlatform): Promise<void> {
  const sess = session.fromPartition(sessionPartition(platform, partition));
  try {
    await sess.clearStorageData();
    await sess.clearCache();
    activePartitions.delete(partition);
  } catch (err) {
    console.error(`[Accounts] 清除 Session 失败 (partition=${partition}):`, err);
  }
}

// ==================== IPC 处理器注册 ====================

const ACCOUNT_IPC_CHANNELS = [
  'accounts:list', 'accounts:add', 'accounts:update', 'accounts:delete',
  'accounts:refresh', 'accounts:setStatus', 'accounts:setPinned',
  'accounts:updateScheduling', 'accounts:updateHealth', 'accounts:setAvailability',
  'accounts:updateSeedanceQuota', 'accounts:getPartition',
] as const;

export function registerAccountIPC(): () => void {
  const dispose = replaceIpcHandlers(ipcMain, ACCOUNT_IPC_CHANNELS);
  // ---- 获取所有账号 ----
  ipcMain.handle('accounts:list', async (): Promise<Account[]> => {
    // loadAccounts 已内置运行时归一化（额度日期重置、健康/调度补全、重复 ID 去重）
    return loadAccounts();
  });

  // ---- 添加账号 ----
  ipcMain.handle(
    'accounts:add',
    async (_event, params: AccountAddParams): Promise<{ success: boolean; account?: Account; error?: string }> => {
      try {
        const trimmedName = params.name?.trim();
        if (!trimmedName) {
          return { success: false, error: '账号名称不能为空' };
        }

        const accounts = loadAccounts();

        // 检查同名账号
        const platform: AccountPlatform = params.platform === 'dola' ? 'dola' : 'doubao';
        if (accounts.some((a) => a.name === trimmedName && accountPlatform(a) === platform)) {
          return { success: false, error: `账号「${trimmedName}」已存在` };
        }

        const newAccount: Account = {
          id: uuidv4(),
          name: trimmedName,
          platform,
          avatar: '', // 后续从豆包页面抓取
          partition: `account_${uuidv4().slice(0, 8)}`,
          status: 'idle',
          pinned: false,
          seedanceQuota: platform === 'doubao' ? {
            date: localDateKey(),
            usedUnits: 0,
            estimatedTotalUnits: DEFAULT_SEEDANCE_DAILY_UNITS,
            exhausted: false,
            updatedAt: new Date().toISOString(),
          } : undefined,
          health: {
            loginState: 'unknown',
            verificationRequired: false,
            consecutiveFailures: 0,
            successCount: 0,
            failureCount: 0,
          },
          scheduling: { enabled: true, weight: 1, preferredModes: [] },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        getSessionForAccount(newAccount.id, newAccount.partition, platform);

        accounts.push(newAccount);
        if (!saveAccounts(accounts)) {
          return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
        }

        return { success: true, account: newAccount };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  );

  // ---- 持久化网页真实可用性探测（不修改历史成功/失败计数） ----
  ipcMain.handle(
    'accounts:setAvailability',
    async (_event, params: AccountSetAvailabilityParams): Promise<{ success: boolean; account?: Account; error?: string }> => {
      const accounts = loadAccounts();
      const account = accounts.find((item) => item.id === params.id);
      if (!account) return { success: false, error: '账号不存在' };
      normalizeHealth(account);
      const health = account.health;
      if (!health) return { success: false, error: '账号健康状态初始化失败' };
      const allowedStates = new Set(['unknown', 'ready', 'action_required', 'login_required', 'unavailable']);
      const allowedSources = new Set(['startup', 'navigation', 'pre_task', 'pre_submit', 'manual']);
      const availability = params.availability;
      if (
        !availability || !allowedStates.has(availability.state) || !allowedSources.has(availability.source) ||
        typeof availability.reason !== 'string' || typeof availability.message !== 'string' ||
        !Number.isFinite(new Date(availability.checkedAt).getTime())
      ) {
        return { success: false, error: '账号可用性检测结果无效' };
      }

      const previousErrorCode = health.lastErrorCode;
      health.availability = {
        ...availability,
        reason: availability.reason.slice(0, 100),
        message: availability.message.slice(0, 300),
      };
      if (availability.state === 'ready') {
        health.loginState = 'ok';
        health.verificationRequired = false;
        if (['verification', 'human_verification', 'login_required'].includes(previousErrorCode || '')) {
          health.lastErrorCode = undefined;
          health.cooldownUntil = undefined;
        }
      } else if (availability.state === 'action_required') {
        health.verificationRequired = true;
        health.lastErrorCode = availability.reason;
      } else if (availability.state === 'login_required') {
        health.loginState = 'expired';
        health.verificationRequired = false;
        health.lastErrorCode = availability.reason;
      } else if (availability.state === 'unavailable') {
        health.lastErrorCode = availability.reason;
      }
      account.updatedAt = new Date().toISOString();
      if (!saveAccounts(accounts)) {
        return { success: false, error: '账号可用性写入失败，请检查磁盘空间和数据目录权限' };
      }
      return { success: true, account };
    },
  );

  // ---- 编辑账号名称 ----
  ipcMain.handle(
    'accounts:update',
    async (_event, params: AccountUpdateParams): Promise<{ success: boolean; error?: string }> => {
      const trimmedName = params.name?.trim();
      if (!trimmedName) {
        return { success: false, error: '账号名称不能为空' };
      }

      const accounts = loadAccounts();
      const account = accounts.find((a) => a.id === params.id);
      if (!account) {
        return { success: false, error: '账号不存在' };
      }

      // 排除自身后查重
      if (accounts.some((a) => a.id !== params.id && a.name === trimmedName && accountPlatform(a) === accountPlatform(account))) {
        return { success: false, error: `账号「${trimmedName}」已存在` };
      }

      account.name = trimmedName;
      account.updatedAt = new Date().toISOString();
      if (!saveAccounts(accounts)) {
        return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
      }

      return { success: true };
    }
  );

  // ---- 删除账号 ----
  ipcMain.handle(
    'accounts:delete',
    async (_event, params: AccountIdParams): Promise<{ success: boolean; error?: string }> => {
      const accounts = loadAccounts();
      const idx = accounts.findIndex((a) => a.id === params.id);
      if (idx === -1) {
        return { success: false, error: '账号不存在' };
      }

      // 引用完整性：存在关联任务时拒绝删除，避免产生孤儿任务引用
      const tasks = readJSON<Array<{ assignedAccountId?: string | null }>>('tasks.json', []);
      const linkedTaskCount = tasks.filter((t) => t.assignedAccountId === params.id).length;
      if (linkedTaskCount > 0) {
        return { success: false, error: `仍有 ${linkedTaskCount} 个任务指派到此账号，请先迁移或删除这些任务` };
      }

      const removed = accounts.splice(idx, 1)[0];
      if (!saveAccounts(accounts)) {
        return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
      }

      // 先持久化删除，再清理不可回滚的登录数据，避免写盘失败却把现有账号登出。
      await clearAccountSession(removed.partition, accountPlatform(removed));
      return { success: true };
    }
  );

  // ---- 刷新账号（清除 Session 后重新加载） ----
  ipcMain.handle(
    'accounts:refresh',
    async (_event, params: AccountIdParams): Promise<{ success: boolean; error?: string }> => {
      const accounts = loadAccounts();
      const account = accounts.find((a) => a.id === params.id);
      if (!account) {
        return { success: false, error: '账号不存在' };
      }

      await clearAccountSession(account.partition, accountPlatform(account));
      // 重新创建 Session
      getSessionForAccount(account.id, account.partition, accountPlatform(account));
      account.status = 'idle';
      account.updatedAt = new Date().toISOString();
      if (!saveAccounts(accounts)) {
        return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
      }

      return { success: true };
    }
  );

  // ---- 更新账号状态 ----
  ipcMain.handle(
    'accounts:setStatus',
    async (_event, params: AccountSetStatusParams): Promise<{ success: boolean }> => {
      const accounts = loadAccounts();
      const account = accounts.find((a) => a.id === params.id);
      if (!account) return { success: false };
      account.status = params.status;
      account.updatedAt = new Date().toISOString();
      if (!saveAccounts(accounts)) {
        return { success: false };
      }
      return { success: true };
    }
  );

  // ---- 切换置顶状态 ----
  ipcMain.handle(
    'accounts:setPinned',
    async (_event, params: AccountSetPinnedParams): Promise<{ success: boolean }> => {
      const accounts = loadAccounts();
      const account = accounts.find((a) => a.id === params.id);
      if (!account) return { success: false };
      account.pinned = params.pinned;
      account.updatedAt = new Date().toISOString();
      if (!saveAccounts(accounts)) {
        return { success: false };
      }
      return { success: true };
    }
  );

  ipcMain.handle('accounts:updateScheduling', async (_event, params: AccountUpdateSchedulingParams) => {
    const accounts = loadAccounts();
    const account = accounts.find((item) => item.id === params.id);
    if (!account) return { success: false };
    normalizeScheduling(account);
    account.scheduling = { ...account.scheduling!, ...params.updates };
    normalizeScheduling(account);
    account.updatedAt = new Date().toISOString();
    if (!saveAccounts(accounts)) {
      return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
    }
    return { success: true, account };
  });

  ipcMain.handle(
    'accounts:updateHealth',
    async (_event, params: AccountUpdateHealthParams): Promise<{ success: boolean; account?: Account; error?: string }> => {
      const accounts = loadAccounts();
      const account = accounts.find((item) => item.id === params.id);
      if (!account) return { success: false };
      normalizeHealth(account);
      const health = account.health!;
      const now = new Date();

      if (params.action === 'success') {
        health.loginState = 'ok';
        health.verificationRequired = false;
        health.consecutiveFailures = 0;
        health.successCount++;
        health.lastSuccessAt = now.toISOString();
        health.lastErrorCode = undefined;
        health.cooldownUntil = undefined;
      } else if (params.action === 'failure') {
        health.consecutiveFailures++;
        health.failureCount++;
        health.lastFailureAt = now.toISOString();
        health.lastErrorCode = params.errorCode;
        if (health.consecutiveFailures >= 3) {
          health.cooldownUntil = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
        }
      } else if (params.action === 'verification') {
        health.verificationRequired = true;
        health.lastErrorCode = 'verification';
        health.cooldownUntil = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
      } else if (params.action === 'login_expired') {
        health.loginState = 'expired';
        health.lastErrorCode = 'page_changed';
      } else {
        account.health = {
          loginState: 'unknown', verificationRequired: false, consecutiveFailures: 0,
          successCount: health.successCount, failureCount: health.failureCount,
        };
      }
      account.updatedAt = now.toISOString();
      if (!saveAccounts(accounts)) {
        return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
      }
      return { success: true, account };
    }
  );

  // ---- 更新 Seedance 每日额度预测 ----
  ipcMain.handle(
    'accounts:updateSeedanceQuota',
    async (_event, params: AccountUpdateSeedanceQuotaParams): Promise<{ success: boolean; account?: Account; error?: string }> => {
      const accounts = loadAccounts();
      const account = accounts.find((item) => item.id === params.id);
      if (!account) return { success: false };
      if (account.platform === 'dola') return { success: false, error: 'Dola 额度以官方网页显示为准' };
      normalizeQuota(account);
      const updatedAt = new Date().toISOString();
      // 同步完成读、检查与保存。余额被另一任务占用时禁止继续点击。
      if (!account.seedanceQuota || (params.action === 'reserve' && !canReserveVideoUnits(account.seedanceQuota, params.units))) {
        return { success: false, error: '本地预计额度不足，未预占' };
      }
      account.seedanceQuota = applyVideoQuotaAction(account.seedanceQuota, params.action === 'reserve' ? 'consume' : params.action, params.units, updatedAt);
      account.updatedAt = updatedAt;
      if (!saveAccounts(accounts)) {
        return { success: false, error: '账号数据写入失败，请检查磁盘空间和数据目录权限' };
      }
      return { success: true, account };
    }
  );

  // ---- 获取账号 Session 信息 ----
  ipcMain.handle(
    'accounts:getPartition',
    async (_event, params: AccountIdParams): Promise<string | null> => {
      const accounts = loadAccounts();
      const account = accounts.find((a) => a.id === params.id);
      return account ? account.partition : null;
    }
  );

  console.log('[IPC] 账号管理模块已注册');
  return dispose;
}
