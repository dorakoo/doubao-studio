import type { WebviewHandle } from './doubaoBridge';
import type { Task } from '../types';
import { isSameDoubaoConversation } from './taskConversationLocator';

type Turn = { role: string; text: string; videos: string[] };
export type TurnResult = { state: 'unknown' | 'confirmation' | 'generating' | 'completed'; url?: string };

/** 原会话可能包含旧答案、已过期确认卡及其他用户问题，不允许全页搜索视频。 */
export function resolveVideoArtifactInTurn(turns: Turn[], prompt: string, duration?: string): TurnResult {
  const normalize = (v: string): string => v.normalize('NFKC').replace(/\s+/g, '').trim();
  const key = normalize(prompt);
  const unknown: TurnResult = { state:'unknown' };
  if (!key) return unknown;
  const matches = turns.map((t,i) => {
    if (t.role !== 'user') return -1;
    const text = normalize(t.text);
    const body = text.replace(/^生成视频[:：]/,'');
    if (text === key || body === key) return i;
    const suffix = body.slice(key.length);
    return body.startsWith(key) && /^,?(?:\d+:\d+,)?\d{1,2}(?:s|秒)$/.test(suffix) &&
      !!duration && suffix.replace(/秒$/,'s').split(',').pop() === duration ? i : -1;
  }).filter(i => i >= 0);
  if (matches.length !== 1) return unknown;
  let state: TurnResult = unknown;
  let confirmed = false;
  const videos = new Set<string>();
  for (const turn of turns.slice(matches[0]+1)) {
    if (turn.role === 'user') {
      if (state.state === 'confirmation' && !confirmed && /^(确认|确认生成|开始生成)$/.test(normalize(turn.text))) {
        confirmed = true;
        continue;
      }
      break;
    }
    if (turn.role !== 'assistant') break;
    if (/视频生成参数确认|确认后.{0,16}生成视频|回复.{0,6}确认.{0,16}生成/.test(turn.text)) state = {state:'confirmation'};
    if (/视频生成已提交|正在生成视频|视频生成中|本次生成将消耗/.test(turn.text)) state = {state:'generating'};
    if (/你的视频生成好了|视频已生成|视频生成完成|视频生成成功/.test(turn.text)) {
      state = {state:'completed'};
      for (const url of turn.videos) if (/^https:\/\//i.test(url)) videos.add(url);
    }
  }
  if (state.state === 'completed') return videos.size === 1 ? {state:'completed',url:[...videos][0]} : unknown;
  return state;
}

export async function observeBoundTurn(webview: WebviewHandle, task: Task, conversation: string): Promise<TurnResult> {
  if (!isSameDoubaoConversation(webview.getURL(),conversation)) return {state:'unknown'};
  const turns: Turn[] = await webview.executeJavaScript(`(() => {
    const user = '[data-message-role="user"],[data-role="user"],[data-testid="send_message"]';
    const bot = '[data-message-role="assistant"],[data-role="assistant"],[data-testid="receive_message"]';
    const selector = user + ',' + bot;
    return Array.from(document.querySelectorAll(selector)).filter(el =>
      !el.parentElement?.closest(selector) && !el.closest('aside,[aria-hidden="true"]') && el.getClientRects().length
    ).map(el => ({
      role: el.matches(user) ? 'user' : 'assistant',
      text: (el.querySelector('[data-testid="message_text_content"]') || el).innerText || '',
      videos: Array.from(el.querySelectorAll('video')).map(v => v.currentSrc || v.src || v.querySelector('source')?.src || '')
    }));
  })()`);
  if (!isSameDoubaoConversation(webview.getURL(),conversation)) return {state:'unknown'};
  return resolveVideoArtifactInTurn(turns, task.runtime?.input?.prompt || task.prompt, task.videoConfig?.duration);
}
