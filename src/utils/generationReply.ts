import type { Task } from '../types';
import type { WebviewHandle } from './doubaoBridge';
import { classifyGenerationConfirmationText, samePendingConfirmation } from './generationConfirmation';
import { isSameDoubaoConversation } from './taskConversationLocator';
import { readTurnsProgram, resolveVideoArtifactInTurn, type Turn } from './turnObservation';

function eligibleRun(task: Task): boolean {
  const run = task.runtime, binding = run?.acceptanceObservation;
  if (!run?.submittedAt || run.generationReplyIntentAt || run.provider === 'dola' || !run.estimatedQuotaUnits ||
      !run.conversationUrl || !binding || binding.runId !== run.runId || binding.accountId !== task.assignedAccountId ||
      binding.conversationUrl !== run.conversationUrl || binding.outcome !== 'observing' ||
      task.mode !== 'video' || task.outputs.length || task.artifacts?.length) return false;
  return !task.attachments?.length && !task.audioAttachment && !run.input?.attachments?.length &&
    !!run.input?.prompt && run.input.prompt === task.prompt && ['paused','waiting_generation_confirmation'].includes(task.status);
}

/** 只接受原回合末尾唯一的豆包视频参数卡。普通追问、授权、费用和后续消息都不代答。 */
export function eligibleGenerationReply(task: Task, turns: Turn[]): boolean {
  const run = task.runtime, config = run?.input?.videoConfig;
  if (!eligibleRun(task) || !run?.input || config?.model !== 'seedance-2.0-fast') return false;
  const card = turns.at(-1);
  if (!card || card.role !== 'assistant' || card.videos.length || card.videoCards || turns.at(-2)?.role !== 'user' ||
      turns.filter(t => t.role === 'user').length !== 1) return false;
  if (resolveVideoArtifactInTurn(turns, run.input.prompt, config.duration, config.aspectRatio).state !== 'confirmation') return false;
  const text = card.text.normalize('NFKC').replace(/\s+/g,' ');
  if (!/视频生成参数确认/.test(text) || !/确认后.{0,28}(?:开始生成|生成视频)|回复.{0,8}确认.{0,18}生成/.test(text) ||
      /付费|收费|价格|支付|积分|购买|会员|升级|订阅|余额|不足|用尽|耗尽|扣费|充值|授权|肖像权|同意协议|验证|登录|已提交|正在生成|生成中|生成失败|Mini|[¥￥$]|\d+\s*(?:元|点|币)/i.test(text)) return false;
  const proof = classifyGenerationConfirmationText(text);
  return samePendingConfirmation(run.generationConfirmation,proof) &&
    proof.model?.toLowerCase() === 'seedance 2.0 fast' &&
    proof.duration?.replace(/秒$/,'s') === config.duration && proof.aspectRatio === config.aspectRatio;
}

type Phase = 'check' | 'fill' | 'ready' | 'click';

// 同一次页面执行内重新校验消息、输入区和遮挡。只允许固定的“确认”二字，不触发 Enter 兜底。
export function generationReplyProgram(phase: Phase, turns: Turn[], conversation: string): string {
  return String.raw`(() => {
    if (location.href !== ${JSON.stringify(conversation)} ||
        JSON.stringify(${readTurnsProgram}) !== ${JSON.stringify(JSON.stringify(turns))}) return false;
    const visible=e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden' &&
      getComputedStyle(e).opacity!=='0' && !e.closest('[inert],[hidden],[aria-hidden="true"]');
    const all=(sel,root=document)=>[...root.querySelectorAll(sel)].filter(visible);
    if(all('[role="dialog"],[role="alertdialog"],dialog,[aria-modal=true],[class*="modal-content"],iframe[title*="验证"]').length) return false;
    const roots=all('#input-engine-container');
    if(roots.length!==1)return false;
    const root=roots[0], editors=all('textarea,[role="textbox"],[contenteditable="true"]',root);
    if(editors.length!==1||all('[data-testid="skill_input_exit_button"],[data-input-engine-actionbar-control-key="video-model"],input[type=file][value], [data-testid*="attachment"]',root).length) return false;
    const e=editors[0], value=(e.value||e.innerText||'').trim();
    if(e.disabled||e.readOnly||[...all('span,div,button,p,small',root),...all('[role="alert"],[role="tooltip"],[class*="toast"],[class*="popover"]')]
      .some(n=>/付费|支付|订阅|会员|升级|验证|授权|余额|收费|积分|额度不足|用尽|购买|充值|[¥￥$]/.test(n.innerText||'')))return false;
    const hit=n=>{const r=n.getBoundingClientRect();return n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
    const phase=${JSON.stringify(phase)};
    if(!hit(e))return false;
    if(phase==='check')return !value;
    if(phase==='fill'){
      if(value)return false;
      e.focus();
      if(document.activeElement!==e&&!e.contains(document.activeElement))return false;
      return document.execCommand('insertText',false,'确认');
    }
    const btns=all('#flow-end-msg-send',root), b=btns[0];
    if(value!=='确认'||btns.length!==1||b.disabled||b.getAttribute('aria-disabled')==='true'||!hit(b))return false;
    if(phase==='click')b.click();
    return true;
  })()`;
}

export async function replyToGenerationCard(
  webview: WebviewHandle, task: Task, owned: () => boolean, claim: (at: string) => Promise<boolean>,
): Promise<'blocked' | 'sent' | 'uncertain'> {
  const conversation = task.runtime?.conversationUrl;
  if (!conversation || !owned() || !isSameDoubaoConversation(webview.getURL(),conversation)) return 'blocked';
  const turns: Turn[] = await webview.executeJavaScript(readTurnsProgram);
  if (!eligibleGenerationReply(task,turns)) return 'blocked';
  const step = async (phase: Phase): Promise<boolean> => owned() &&
    isSameDoubaoConversation(webview.getURL(),conversation) &&
    await webview.executeJavaScript(generationReplyProgram(phase,turns,conversation)) === true;
  if (!await step('check')) return 'blocked';
  await new Promise(resolve => setTimeout(resolve,650));
  if (!await step('fill')) return 'blocked';
  await new Promise(resolve => setTimeout(resolve,500));
  if (!await step('ready') || !await claim(new Date().toISOString())) return 'blocked';
  // 仅一次点击，持久化后即使超时或窗口退出也不补发。
  if (!await step('click')) return 'uncertain';
  for (let i=0;i<8;i++) {
    await new Promise(resolve => setTimeout(resolve,500));
    if (!owned() || !isSameDoubaoConversation(webview.getURL(),conversation)) return 'uncertain';
    const after: Turn[] = await webview.executeJavaScript(readTurnsProgram);
    if (after[turns.length]?.role === 'user' && after[turns.length].text.trim() === '确认' &&
        after[turns.length-1]?.text === turns.at(-1)?.text && after[0]?.text === turns[0]?.text) return 'sent';
  }
  return 'uncertain';
}
