/// <reference types="vite/client" />
import type { WebviewHandle } from './doubaoBridge';

/** 专用构建固定限制豆包视频。不从网页、CSV 或本机控制请求接收放宽开关。 */
export const FREE_FAST_ONLY = import.meta.env.MODE === 'free-fast';

export type FastVideo = { model: string; duration: string; aspectRatio: string };
const reasons = {
  fast_model_required: '本版仅允许 Seedance 2.0 Fast，已暂停',
  fast_controls_changed: 'Fast 模型、比例、时长或输入区回读不一致，已暂停',
  free_quote_blocked: '检测到费用、权益限制或待处理弹窗，已暂停',
  free_quote_unconfirmed: '费用检查未完成，已暂停',
  local_quota_unavailable: '本地预计额度不足或记账未完成，未发送',
  free_material_confirmation: '素材确认可能直接提交，免费限定版已暂停',
} as const;
export type FastBlock = keyof typeof reasons;

export class FreeFastPause extends Error {
  constructor(readonly code: FastBlock) {
    super(reasons[code]);
  }
}

// 仅检查当前编辑区及发送按钮关联的悬浮提示。用户输入、旧回复和全站推广均不能证明免费。
export function fastReadbackProgram(config: FastVideo, hover: boolean): string {
  const expected = (config.aspectRatio === 'auto' ? '自动' : config.aspectRatio) + ' · ' + config.duration;
  return String.raw`(() => {
    const visible = e => {
      const r=e.getBoundingClientRect(), s=getComputedStyle(e);
      return r.width>0 && r.height>0 && s.visibility!=='hidden' && s.opacity!=='0' &&
        !e.closest('[aria-hidden="true"],[hidden],[inert]');
    };
    const all = (sel,scope=document) => [...scope.querySelectorAll(sel)].filter(visible);
    const text = e => (e.innerText||'').replace(/\s+/g,' ').trim();
    const roots = all('#input-engine-container');
    if (roots.length!==1) return 'fast_controls_changed';
    const root=roots[0], models=all('[data-input-engine-actionbar-control-key="video-model"]',root);
    const params=all('[data-creation-params-panel-id]',root);
    const editors=all('textarea,[contenteditable="true"],[role="textbox"]',root);
    if (models.length!==1 || text(models[0])!=='模型 Seedance 2.0 Fast' ||
        params.length!==1 || text(params[0])!==${JSON.stringify(expected)} ||
        params[0].getAttribute('aria-expanded')==='true' ||
        editors.length!==1 || !(editors[0].value||text(editors[0])).trim()) return 'fast_controls_changed';
    const buttons=all('#flow-end-msg-send',root);
    if (buttons.length!==1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled')==='true')
      return 'fast_controls_changed';
    const button=buttons[0], rect=button.getBoundingClientRect();
    const x=rect.left+rect.width/2, y=rect.top+rect.height/2;
    if (!button.contains(document.elementFromPoint(x,y))) return 'fast_controls_changed';
    if (all('[role="dialog"],dialog,[aria-modal="true"],[role="alertdialog"],iframe[title*="会员"]').length)
      return 'free_quote_blocked';
    const parts=all('span,div,button,p,small,strong',root).filter(e=>
      !e.contains(editors[0]) && !editors[0].contains(e) &&
      !e.closest('article,aside,[role="log"],[data-testid*="suggest"],[class*="recommend-item"]'));
    const tips=all('[role="tooltip"],[role="alert"],[class*="toast"],[class*="popover"]');
    if ([...parts,...tips].some(e=>/不足|用完|用尽|耗尽|已达上限|剩余\s*0|暂无额度|付费|收费|支付|会员|升级|充值|订阅|积分|扣费|购买|开通|余额|超出|限购|金币|钻石|豆币|\d+(?:\.\d+)?\s*(?:元|点|币)|[¥￥$]|paywall|subscribe|upgrade|credits?|insufficient/i.test(text(e))))
      return 'free_quote_blocked';
    if (${hover}) {
      const opts={bubbles:true,clientX:x,clientY:y,view:window};
      button.dispatchEvent(new PointerEvent('pointerover',{...opts,pointerType:'mouse'}));
      button.dispatchEvent(new MouseEvent('mouseover',opts));
    }
    const related=tips.filter(e=>e.id && button.getAttribute('aria-describedby')===e.id);
    const free=/^(?:本次|此次)(?:视频)?生成(?:将|会)?(?:消耗(?:每日|今日)?免费额度|免费|使用(?:每日|今日)?免费额度)[。！]?$/;
    const explicit=[...parts,...related].some(e=>free.test(text(e)));
    if ([...parts,...tips].some(e=>!(explicit && free.test(text(e))) && /不免费|非免费|计费|消耗|扣除|价格|售价|费用|收费|试用|套餐|付[款钱]|quota|price|cost/i.test(text(e))))
      return 'free_quote_blocked';
    return explicit ? 'free' : 'no_price_displayed';
  })()`;
}

export async function requireFreeFast(
  webview: WebviewHandle, config: FastVideo | undefined, hover = false,
): Promise<void> {
  if (config?.model !== 'seedance-2.0-fast') throw new FreeFastPause('fast_model_required');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result: unknown = await Promise.race([
      webview.executeJavaScript(fastReadbackProgram(config, hover)),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3000); }),
    ]);
    // 仅网页检查完整且没有价格提示时，允许进入本地预占。异常不能当作隐藏额度。
    if (result === 'free' || result === 'no_price_displayed') return;
    if (result === 'fast_controls_changed' || result === 'free_quote_blocked') throw new FreeFastPause(result);
  } catch (error: unknown) {
    if (error instanceof FreeFastPause) throw error;
  } finally {
    clearTimeout(timer);
  }
  throw new FreeFastPause('free_quote_unconfirmed');
}
