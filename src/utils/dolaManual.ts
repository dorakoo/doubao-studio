import type { GenerationMode, Task } from '../types';

export const DOLA_HOME = 'https://www.dola.com/chat/';

export function getDolaTaskUrl(mode: GenerationMode): string {
  return mode === 'image' ? new URL('create-image', DOLA_HOME).href : DOLA_HOME;
}

export const DOLA_VIDEO_SCOPE = 'Dola 网页自动任务支持 2.0 Fast、4–10 秒的纯文本视频';
export const DOLA_EXPLICIT_START = '请为 Dola 任务指派账号后单独启动';

export function validateDolaVideoTask(task: Task): string | null {
  const config = task.videoConfig;
  if (task.mode !== 'video' || !config || config.model !== 'seedance-2.0-fast' ||
    !/^(?:[4-9]|10)s$/.test(config.duration) || task.attachments?.length || task.audioAttachment) {
    return DOLA_VIDEO_SCOPE;
  }
  return null;
}

export function normalizeDolaConversationUrl(value: string | undefined): string | null {
  if (!value) return null;
  const match = /^https:\/\/www\.dola\.com\/chat\/([0-9]{8,30})\/?(?:[?#].*)?$/.exec(value.trim());
  return match ? new URL(match[1], DOLA_HOME).href : null;
}

/** 只观察启动后已绑定到该账号、运行和输入的原会话。 */
export function getDolaObservationTarget(task: Task): string | null {
  const run = task.runtime;
  if (run?.provider !== 'dola' || !run.runId || !run.submittedAt || !task.assignedAccountId ||
    run.input.prompt !== task.prompt || validateDolaVideoTask(task)) return null;
  return normalizeDolaConversationUrl(run.conversationUrl);
}
