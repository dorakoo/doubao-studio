import type { Account, GenerationMode, Task } from '../types';

export const DOLA_HOME = 'https://www.dola.com/chat/';

export function getDolaTaskUrl(mode: GenerationMode): string {
  return mode === 'image' ? new URL('create-image', DOLA_HOME).href : DOLA_HOME;
}

export const DOLA_MANUAL_LABEL = '在官方网页手动处理';

export function hasDolaVideoAccess(accountId: string | null | undefined): boolean {
  return !!accountId && typeof window !== 'undefined' &&
    !!window.electronAPI?.dolaVideoAccountIds?.includes(accountId);
}

export function isDolaManualAccount(account: Account | null | undefined): boolean {
  return account?.platform === 'dola' && !hasDolaVideoAccess(account.id);
}

export function validateDolaVideoTask(task: Task): string | null {
  if (!hasDolaVideoAccess(task.assignedAccountId)) return DOLA_MANUAL_LABEL;
  const config = task.videoConfig;
  if (task.mode !== 'video' || !config || config.model !== 'seedance-2.0-fast' ||
    !/^(?:[4-9]|10)s$/.test(config.duration) || task.attachments?.length || task.audioAttachment) {
    return 'Dola 原生自动任务支持 2.0 Fast、4–10 秒的纯文本视频';
  }
  return null;
}

export function normalizeDolaConversationUrl(value: string | undefined): string | null {
  if (!value) return null;
  const match = /^https:\/\/www\.dola\.com\/chat\/([0-9]{8,30})\/?(?:[?#].*)?$/.exec(value.trim());
  return match ? new URL(match[1], DOLA_HOME).href : null;
}
