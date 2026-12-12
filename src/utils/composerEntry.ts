/** 只在当前 Webview 内执行。所有点击均在同一轮事件循环内校验归属和命中点。 */
export const popupProbe = String.raw`
function inspectPopup(dismiss) {
  const norm = v => String(v || '').replace(/\s+/g, ' ').trim();
  const visible = el => {
    const r = el.getBoundingClientRect(), s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' &&
      s.display !== 'none' && s.opacity !== '0' && !el.closest?.('[hidden],[inert],[aria-hidden="true"]');
  };
  const dialogs = [...document.querySelectorAll('[role="dialog"],dialog,[aria-modal="true"],[role="alertdialog"],[class*="modal-content"],[class*="modal-wrapper"]')].filter(visible);
  for (const title of document.querySelectorAll('h1,h2,h3,div,span')) {
    if (!visible(title) || !/^下载电脑版(?:\s*使用完整功能)?$/.test(norm(title.innerText))) continue;
    for (let p = title; p && p !== document.body; p = p.parentElement) {
      if (window.getComputedStyle(p).position === 'fixed' && norm(p.innerText).includes('使用完整功能')) {
        if (!dialogs.some(d => d.contains(p) || p.contains(d))) dialogs.push(p);
        break;
      }
    }
  }
  const roots = dialogs.filter(d => !dialogs.some(other => d !== other && d.contains(other)));
  if (!roots.length) return { present:false };
  const blocked = { present:true, blocked:true };
  if (roots.length !== 1) return blocked;
  const root = roots[0], text = norm(root.innerText);
  const modern = [...root.querySelectorAll('h1,h2,h3,[role="heading"]')].some(h =>
    visible(h) && /^下载电脑版\s*新用户领\s*30\s*天订阅权益$/.test(norm(h.innerText)));
  const classic = /下载电脑版/.test(text) && /使用完整功能/.test(text) &&
    [...root.querySelectorAll('h1,h2,h3,div,span')].some(h => visible(h) && /^下载电脑版(?:\s*使用完整功能)?$/.test(norm(h.innerText)));
  if ((!modern && !classic) || /授权|验证|登录|支付|付费|扣费|积分|额度|确认生成|确认购买|升级会员|订购|充值|¥|￥/.test(text)) return blocked;
  const buttons = [...root.querySelectorAll(modern ? 'button' : 'button,[role="button"],[aria-label],div,span')].filter(el =>
    visible(el) && !el.disabled && !el.closest?.('a,[aria-disabled="true"]'));
  const label = el => norm(el.getAttribute('aria-label') || el.innerText || el.getAttribute('title'));
  const snooze = buttons.filter(el => label(el) === '下次提醒我' && !buttons.some(other => other !== el && other.contains(el) && label(other) === '下次提醒我'));
  const targets = snooze.length ? snooze : buttons.filter(el => /^关闭(弹窗)?$/.test(label(el)));
  if (targets.length !== 1) return blocked;
  const target = targets[0], r = target.getBoundingClientRect();
  const owner = target.closest?.('button,[role="button"]');
  if (owner && owner !== target && label(owner) !== label(target)) return blocked;
  if (document.elementFromPoint && !target.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))) return blocked;
  if (dismiss) target.click();
  return {present:true, clicked:dismiss, method:snooze.length ? 'snooze' : 'close-labelled'};
}`;

export interface EntryReport {
  ok: boolean;
  reason: string;
  attempts: number;
  candidates: number;
  clicks: string[];
}

export function composerProgram(mode: 'video' | 'image', verifyOnly: boolean): string {
  return String.raw`(async function(){
    ${popupProbe}
    const video = ${mode === 'video'}, verifyOnly = ${verifyOnly};
    const labels = video ? ['视频生成'] : ['图片生成','图像生成'];
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const clicks = [];
    let attempts = 0, candidates = 0, trigger, root, firstUrl = window.location?.href;
    const report = (ok,reason) => ({ok,reason,attempts,candidates,clicks});
    const visible = e => {
      const r = e.getBoundingClientRect(), s = window.getComputedStyle(e);
      return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden' && s.opacity!=='0' &&
        !e.disabled && !e.closest('[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"],aside,article,[role="log"],[data-testid*="suggest"],[data-testid*="message-item"]');
    };
    const all = (scope,sel) => [...scope.querySelectorAll(sel)].filter(visible);
    const exact = e => labels.includes((e.getAttribute('aria-label') || e.innerText || '').trim());
    const hit = e => {
      const r = e.getBoundingClientRect();
      return e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    };
    const unchanged = () => window.location?.href === firstUrl &&
      ![...document.querySelectorAll('[data-testid="send_message"],[data-testid="receive_message"],[data-message-role="user"],[data-role="user"]')]
        .some(e => e.getClientRects().length && !e.closest('aside,[aria-hidden="true"]'));
    const choose = (e,kind) => {
      if (!unchanged() || !hit(e)) return false;
      clicks.push(kind);
      e.click();
      return true;
    };
    let end = Date.now() + (verifyOnly ? 1000 : 15000);
    let state = 'entry', waitingPopup = 0;
    let pendingButton, pendingRoot, pendingRect, pendingSince = 0, lostEditor = false;
    do {
      attempts++;
      if (video && !unchanged()) return report(false,'conversation_changed');
      const popup = inspectPopup(!waitingPopup);
      if (popup.present) {
        pendingButton = null;
        if (popup.blocked) return report(false,'unknown_dialog');
        if (popup.clicked) { clicks.push('promo'); waitingPopup = Date.now() + 1500; }
        if (Date.now() >= waitingPopup) return report(false,'promo_stuck');
        await sleep(150);
        continue;
      }
      waitingPopup = 0;
      const roots = all(document,'#input-engine-container').filter(el =>
        all(el,'textarea,[contenteditable="true"],[role="textbox"]').some(e => !e.readOnly && hit(e)));
      if (roots.length > 1) return report(false,'ambiguous_composer');
      root = roots[0];
      lostEditor = !root;
      if (!root) { pendingButton = null; await sleep(200); continue; }
      // 技能栏新版会把同一个退出按钮嵌套渲染两次。仅用它确认模式，不点击退出。
      const markers = video ? all(root,'[data-testid="skill_input_exit_button"]') : [];
      const skills = markers.filter(e => !markers.some(parent => parent !== e && parent.contains(e)));
      if (skills.length > 1) return report(false,'ambiguous_mode');
      const active = skills.length ? markers.every(exact) :
        all(root,'[data-testid="chat_input_action_mode"],[aria-selected="true"],[aria-pressed="true"],[data-valid-btn="mode-select-action-btn"]').some(exact);
      const ready = active && (!video || (all(root,'[data-input-engine-actionbar-control-key="video-model"]').length === 1 &&
        all(root,'[data-creation-params-panel-id]').length === 1));
      if (ready) return report(true,'ready');
      if (verifyOnly || active || skills.length) { state = 'controls'; await sleep(200); continue; }
      if (state === 'entry') {
        const entries = all(root,'button,[role="button"],[role="tab"]').filter(e => {
          if (!exact(e) || e.closest('[role="menu"],[role="listbox"]')) return false;
          const recommendation = e.closest('[class*="suggest"],[class*="recommend"]');
          if (!recommendation) return true;
          // 新首页把编辑区和推荐问题包在同一外层。仅放行编辑区内的原生技能栏，
          // 不能放行推荐列表内部的同名按钮，也不能单凭编号决定生成类型。
          if (root.contains(recommendation) || !recommendation.contains(root) ||
              !e.matches('button[data-testid^="skill_bar_button_"]') ||
              !/^skill_bar_button_\d+$/.test(e.getAttribute('data-testid')) ||
              !labels.includes((e.innerText || '').trim())) return false;
          const bar = e.closest('[class*="deterministic-overflow-list-"]');
          return !!bar && root.contains(bar) && all(bar,'button[data-testid^="skill_bar_button_"]').length > 1;
        });
        // 未绑定菜单的“对话”选择器可能先于技能栏挂载，等待直接入口，避免误切模式。
        const triggers = all(root,'[data-valid-btn="mode-select-action-btn"]').filter(e =>
          e.id || e.getAttribute('aria-controls') || e.getAttribute('aria-owns'));
        const options = entries.length ? entries : triggers;
        candidates = options.length;
        if (candidates > 1) return report(false,'ambiguous_entry');
        if (!candidates) pendingButton = null;
        if (candidates === 1) {
          trigger = options[0];
          // 新对话加载期间技能栏会重新挂载。等同一编辑区、按钮及命中位置稳定再单击。
          if (video && entries.length) {
            if (document.readyState && document.readyState !== 'complete') {
              pendingButton = null; await sleep(200); continue;
            }
            const rect = trigger.getBoundingClientRect();
            const key = [rect.left,rect.top,rect.width,rect.height].map(Math.round).join(',');
            if (pendingButton !== trigger || pendingRoot !== root || pendingRect !== key) {
              pendingButton = trigger;
              pendingRoot = root;
              pendingRect = key;
              pendingSince = Date.now();
            }
            if (Date.now() - pendingSince < 1500) { await sleep(200); continue; }
          }
          const menu = !entries.length || trigger.hasAttribute('aria-haspopup');
          if (!choose(trigger,menu ? 'trigger' : 'entry')) return report(false,'entry_covered');
          state = menu ? 'menu' : 'controls';
          end = Date.now() + (menu ? 5000 : 15000);
        }
      } else if (state === 'menu' || (state === 'controls' && trigger?.getAttribute('aria-expanded') === 'true')) {
        const id = trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns');
        const menus = id ? [document.getElementById(id)].filter(e => e && visible(e)) :
          all(root,'[role="menu"],[role="listbox"]').filter(e => trigger.id && e.getAttribute('aria-labelledby') === trigger.id);
        const options = menus.flatMap(m => all(m,'[role="menuitem"],[role="option"],button')).filter(e => e !== trigger && exact(e));
        if (options.length > 1) return report(false,'ambiguous_menu');
        if (options.length) {
          if (!choose(options[0],'option')) return report(false,'menu_covered');
          trigger = null;
          state = 'controls';
          end = Date.now()+15000;
        }
      }
      await sleep(200);
    } while (Date.now() < end);
    return report(false,waitingPopup ? 'promo_stuck' : lostEditor && state === 'controls' ? 'editor_lost' : state + '_missing');
  })()`;
}
