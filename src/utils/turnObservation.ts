import type { WebviewHandle } from './doubaoBridge';
import type { Task } from '../types';
import { isSameDoubaoConversation } from './taskConversationLocator';

export type Turn = { role: string; text: string; videos: string[]; videoCards?: number };
export type TurnResult = { state: 'unknown' | 'confirmation' | 'generating' | 'completed'; url?: string; previewIndex?: number };

/** 原会话可能包含旧答案、已过期确认卡及其他用户问题，不允许全页搜索视频。 */
export function resolveVideoArtifactInTurn(turns: Turn[], prompt: string, duration?: string, ratio?: string): TurnResult {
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
    // 豆包会在原文后加上比例、时长及分辨率。只能剥离完整的平台参数尾，禁止前缀模糊匹配。
    const meta = /^,?(?:(\d{1,2}:\d{1,2}),)?(\d{1,2})(?:s|秒)(?:,(?:480|720|1080)p)?$/i.exec(suffix);
    return body.startsWith(key) && meta && meta[2]+'s' === duration &&
      (!ratio || ratio === 'auto' || !meta[1] || meta[1] === ratio) ? i : -1;
  }).filter(i => i >= 0);
  if (matches.length !== 1) return unknown;
  let state: TurnResult = unknown;
  let confirmed = false;
  let mediaIndex = -1;
  for (let index = matches[0]+1; index < turns.length; index++) {
    const turn = turns[index];
    if (turn.role === 'user') {
      if (state.state === 'confirmation' && !confirmed && /^(确认|确认生成|开始生成|确认生成视频)[。!！]?$/.test(normalize(turn.text))) {
        confirmed = true;
        state = {state:'generating'};
        continue;
      }
      // 已出现新问题或重复确认时，不再把上轮的等待状态当作当前仍在生成。
      if (state.state !== 'completed') return unknown;
      break;
    }
    if (turn.role !== 'assistant') break;
    if (/视频生成参数确认|确认后.{0,16}生成视频|回复.{0,6}确认.{0,16}生成/.test(turn.text)) state = {state:'confirmation'};
    else if (/视频生成已提交|正在生成视频|视频生成中|本次生成将消耗/.test(turn.text)) state = {state:'generating'};
    if (/视频生成好了|视频已(?:经|为你|为您)?生成|视频生成完成|视频生成成功|视频已完成/.test(turn.text)) {
      state = {state:'completed'};
    }
    if (state.state === 'completed' && (turn.videoCards || turn.videos.length)) {
      // 两张卡中仅一张已加载也有歧义，不能把先加载的那条当成唯一产物。
      if (mediaIndex !== -1 || (turn.videoCards || 0) > 1 || turn.videos.length > 1) return unknown;
      mediaIndex = index;
    }
  }
  if (state.state !== 'completed') return state;
  const media = turns[mediaIndex];
  if (!media) return unknown;
  if (mediaIndex === turns.length-1 && media.videoCards === 1 && !media.videos.length) {
    return {state:'unknown',previewIndex:mediaIndex};
  }
  const url = media.videos[0];
  return url && /^https:\/\//i.test(url) ? {state:'completed',url} : unknown;
}

const collectTurns = `
    const user = '[data-message-role="user"],[data-role="user"],[data-testid="send_message"]';
    const bot = '[data-message-role="assistant"],[data-role="assistant"],[data-testid="receive_message"]';
    const selector = user + ',' + bot;
    const cards = el => Array.from(el.querySelectorAll('[class*="block-video-"]')).filter(n =>
      n.getClientRects().length && !n.closest('[hidden],[aria-hidden="true"],[inert]'));
    const nodes = Array.from(document.querySelectorAll(selector)).filter(el =>
      !el.parentElement?.closest(selector) && !el.closest('aside,[aria-hidden="true"]') && el.getClientRects().length
    );
    const rows = nodes.map(el => ({
      role: el.matches(user) ? 'user' : 'assistant',
      // 同一回复会分段追加参数、额度回执和视频卡。用户侧只取正文，排除时间戳。
      text: (el.matches(user) ? el.querySelector('[data-testid="message_text_content"]') || el : el).innerText || '',
      videoCards: cards(el).length,
      videos: Array.from(el.querySelectorAll('video')).map(v =>
        [v.currentSrc,v.src,v.querySelector('source')?.src].find(src => src?.startsWith('https://')) || '')
    }));
`;
export const readTurnsProgram = `(() => { ${collectTurns} return rows; })()`;

/** 只悬停在已核对的完成回复内，不点击卡片或操作画布。下一轮仍须从原消息中读取视频。 */
function previewProgram(url: string, turns: Turn[], index: number): string {
  return `(() => {
    ${collectTurns}
    if (location.href !== ${JSON.stringify(url)} || JSON.stringify(rows) !== ${JSON.stringify(JSON.stringify(turns))}) return;
    const card = cards(nodes[${index}])[0];
    if (!card || card.querySelector('video') || card.closest('button,a,[role="dialog"]')) return;
    card.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}));
    card.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
  })()`;
}

export async function observeBoundTurn(webview: WebviewHandle, task: Task, conversation: string, canPreview: () => boolean): Promise<TurnResult> {
  if (!isSameDoubaoConversation(webview.getURL(),conversation)) return {state:'unknown'};
  const turns: Turn[] = await webview.executeJavaScript(readTurnsProgram);
  if (!isSameDoubaoConversation(webview.getURL(),conversation)) return {state:'unknown'};
  const config = task.runtime?.input?.videoConfig || task.videoConfig;
  const result = resolveVideoArtifactInTurn(turns, task.runtime?.input?.prompt || task.prompt, config?.duration, config?.aspectRatio);
  if (result.previewIndex !== undefined && canPreview()) {
    await webview.executeJavaScript(previewProgram(webview.getURL(),turns,result.previewIndex));
  }
  return result;
}
