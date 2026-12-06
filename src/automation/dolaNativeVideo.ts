import type { InputEvent, WebviewTag } from 'electron';
import type { Task } from '../types';
import { DOLA_HOME, normalizeDolaConversationUrl } from '../utils/dolaManual';

type Point = { x: number; y: number };
type PageBlock = 'login_required' | 'human_verification' | 'membership_required' | 'quota_exhausted';
type Operation = 'openVideo' | 'openModel' | 'selectModel' | 'openOptions' | 'selectRatio' |
  'durationPoint' | 'focusPrompt' | 'preflight' | 'observe';
type PageData = {
  ok: boolean;
  point?: Point;
  remaining?: number;
  cost?: number;
  block?: PageBlock;
  receipt?: boolean;
  failure?: boolean;
  duration?: number;
  previewPoint?: Point;
};
type VideoConfig = NonNullable<Task['videoConfig']>;
const DOLA_FULL_CONTROLS_WIDTH = 1280;
const DOLA_CONTROL_NAMES: Record<Operation, string> = {
  openVideo: '视频入口', openModel: '模型按钮', selectModel: '模型选项', openOptions: '视频参数',
  selectRatio: '画面比例', durationPoint: '时长滑块', focusPrompt: '提示词输入区', preflight: '发送回读', observe: '生成结果',
};

export class DolaVideoError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const PAGE_BLOCK_MESSAGES: Record<PageBlock, string> = {
  login_required: '请在右侧 Dola 网页登录',
  human_verification: '请在右侧 Dola 网页完成人机验证',
  membership_required: 'Dola 网页要求升级或付费，任务已暂停',
  quota_exhausted: 'Dola 网页显示免费额度不足',
};

function checkPageBlock(page: PageData): void {
  if (page.block) throw new DolaVideoError(page.block, PAGE_BLOCK_MESSAGES[page.block]);
}

/** Dola 新版在时长前附带显式比例，旧会话只有时长。 */
export function matchesDolaVideoSubmission(sentText: string, prompt: string, config: VideoConfig): boolean {
  const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const comma = '\\s*[,，]\\s*';
  const pattern = '^(?:生成视频\\s*[:：]\\s*)?' + escape(normalize(prompt)) +
    '(?:' + comma + escape(config.aspectRatio) + ')?' + comma + escape(config.duration) + '$';
  return new RegExp(pattern).test(normalize(sentText));
}

/** 仅使用页面可见控件以及当前任务对话中的消息卡片。 */
function readDolaPage(
  operation: Operation, prompt: string, config: VideoConfig, matchesSubmission: typeof matchesDolaVideoSubmission,
): PageData {
  const denied = { ok: false };
  if (location.origin !== 'https://www.dola.com') return denied;
  const text = (element: Element): string => (element.textContent || '').replace(/\s+/g, ' ').trim();
  const visible = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === 'visible';
  };
  const select = (scope: ParentNode, selector: string, predicate: (el: Element) => boolean): HTMLElement | undefined => {
    const matching = [...scope.querySelectorAll<HTMLElement>(selector)].filter(
      (el) => visible(el) && !el.matches(':disabled,[aria-disabled="true"]') && predicate(el),
    );
    return matching.length === 1 ? matching[0] : undefined;
  };
  const point = (el: HTMLElement | undefined): Point | undefined => {
    if (!el) return undefined;
    const r = el.getBoundingClientRect();
    const x = Math.floor(r.left + r.width / 2);
    const y = Math.floor(r.top + r.height / 2);
    const hit = document.elementFromPoint(x, y);
    return hit && el.contains(hit) ? { x, y } : undefined;
  };
  const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alert"],[aria-modal="true"]')].filter(visible);
  const billing = dialogs.map(text).join(' ');
  if (/免费(?:额度|次数)(?:已)?用(?:完|尽)|(?:额度|次数)不足/.test(billing)) return { ok: false, block: 'quota_exhausted' };
  if (/立即升级|订阅 Dola 会员|确认付费|确认支付|upgrade now|confirm payment/i.test(billing) ||
    [...document.querySelectorAll('iframe[title="订阅"]')].some(visible)) return { ok: false, block: 'membership_required' };
  if (/人机验证|请完成验证|security verification/i.test(billing)) return { ok: false, block: 'human_verification' };
  if ([...document.querySelectorAll('button,[role="button"]')].some((el) =>
    visible(el) && /^(登录|立即登录|Log in|Sign in)$/i.test(text(el)),
  )) return { ok: false, block: 'login_required' };
  if (dialogs.length) return denied;
  const root = document.querySelector('#input-engine-container');
  if (!root || !visible(root)) return denied;

  const observe = (): PageData => {
    const messages = [...document.querySelectorAll('[data-testid="message-block-container"]')];
    const sentMessage = '[data-testid="send_message"] [data-testid="message_text_content"]';
    const submitted = messages.filter((item) => {
      const sent = item.querySelector(sentMessage);
      return !!sent && matchesSubmission(text(sent), prompt, config);
    });
    if (submitted.length !== 1) return denied;
    const start = messages.indexOf(submitted[0]) + 1;
    const next = messages.findIndex((item, index) => index >= start && item.querySelector('[data-testid="send_message"]'));
    const answers = messages.slice(start, next === -1 ? undefined : next)
      .flatMap((item) => [...item.querySelectorAll('[data-testid="receive_message"]')]);
    const receipt = answers.some((item) => /Seedance 2\.0 Fast/.test(text(item)) && /每日免费额度/.test(text(item)));
    const failure = answers.some((item) => /生成失败|无法生成|版权限制|额度不足|用完|次数已达/.test(text(item)));
    const successes = answers.filter((item) => /^(?:你的视频生成好了[。！]?)$/.test(
      text(item.querySelector('[data-testid="message_text_content"]') || item),
    ));
    const success = successes.length === 1 ? successes[0] : undefined;
    const video = success?.querySelector('video') ?? undefined;
    const duration = video && Number.isFinite(video.duration) && video.readyState >= 1 ? video.duration : undefined;
    // 静态封面仅在收到真实鼠标悬停后才加载视频和官方下载入口。
    const preview = success && duration === undefined ?
      select(success, '[class^="video-player-wrapper-"],[class*=" video-player-wrapper-"]', () => true) || video : undefined;
    const previewPoint = point(preview);
    if (preview && !previewPoint) preview.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return { ok: true, receipt, failure, duration, previewPoint };
  };
  if (operation === 'observe') return observe();

  if (!/^\/chat\/?$/.test(location.pathname)) return denied;
  const editor = select(root, '[contenteditable="true"]', () => true);
  const model = (): HTMLElement | undefined => select(root, 'button', (el) => /^模型\s*Dreamina Seedance/.test(text(el)));
  const options = (): HTMLElement | undefined => select(root, 'button', (el) => /^(?:自动|\d+:\d+)\s*·\s*\d+s$/.test(text(el)));
  const menu = select(document, '[role="menu"]', () => true);
  const target = (el: HTMLElement | undefined): PageData => {
    const position = point(el);
    return position ? { ok: true, point: position } : denied;
  };

  const preflight = (): PageData => {
    const selectedModel = model();
    const selectedOptions = options();
    if (!editor || text(editor) !== prompt.replace(/\s+/g, ' ').trim() || !selectedModel || !selectedOptions ||
      !/^模型\s*Dreamina Seedance 2\.0 Fast$/.test(text(selectedModel)) ||
      text(selectedOptions) !== config.aspectRatio + ' · ' + config.duration) return denied;
    const send = select(root, 'button[data-testid="chat_input_send_button"],button#flow-end-msg-send,button[aria-label]',
      (el) => /^(发送|Send)$/i.test(el.getAttribute('aria-label') || text(el)));
    const targets = [...root.querySelectorAll('[role="status"],[aria-live="polite"]')].filter(visible);
    const quote = targets.map((el) => text(el).match(/^今日剩余免费视频生成次数[：:\s]*(\d+)\s*次[；;，,。\s]+本次(?:生成)?(?:将|预计)?消耗\s*(\d+)\s*次[。]?$/)).filter(Boolean);
    return {
      ok: !!send,
      point: point(send),
      remaining: quote.length === 1 ? Number(quote[0]?.[1]) : undefined,
      cost: quote.length === 1 ? Number(quote[0]?.[2]) : undefined,
    };
  };
  switch (operation) {
    case 'openVideo':
      return model() ? { ok: true } : target(select(root, 'button', (el) => text(el) === '视频生成'));
    case 'openModel':
      if (/^模型\s*Dreamina Seedance 2\.0 Fast$/.test(text(model() || root))) return { ok: true };
      return target(model());
    case 'selectModel':
      if (/^模型\s*Dreamina Seedance 2\.0 Fast$/.test(text(model() || root))) return { ok: true };
      return menu ? target(select(menu, '[role="menuitem"]', (el) => /^Dreamina Seedance 2\.0 Fast(?:\s|快速|$)/.test(text(el)))) : denied;
    case 'openOptions':
      return target(options());
    case 'selectRatio':
      return menu ? target(select(menu, 'button', (el) => text(el) === config.aspectRatio)) : denied;
    case 'durationPoint': {
      const optionsMenu = menu || select(document, '[role="menu"]', () => true);
      return { ok: true, point: optionsMenu ? point(select(optionsMenu, '[role="slider"]', () => true)) : undefined };
    }
    case 'focusPrompt':
      if (!editor) return denied;
      editor.focus();
      return { ok: document.activeElement === editor };
    case 'preflight':
      return preflight();
  }
}

export interface NativeVideoActions {
  prepare: () => Promise<void>;
  restoreViewport?: () => void;
  preflight: () => Promise<PageData>;
  recordIntent: () => Promise<void>;
  submit: (point: Point) => Promise<void>;
  observe: () => Promise<PageData>;
  recordReceipt: (conversation: string) => Promise<void>;
  getUrl: () => string;
  download: (duration: number) => Promise<void>;
  pause: (ms: number) => Promise<void>;
  signal: AbortSignal;
  now?: () => number;
}

/** 从第一次记录提交意图起，错误和超时只能回读，不能重新提交。 */
export async function runDolaNativeVideo(actions: NativeVideoActions, expectedSeconds: number): Promise<void> {
  actions.signal.throwIfAborted();
  try {
    await actions.prepare();
    const preflight = await actions.preflight();
    checkPageBlock(preflight);
    if (!preflight.ok || !preflight.point) throw new DolaVideoError('page_changed', 'Dola 生成前控件回读未通过');
    if (!Number.isSafeInteger(preflight.remaining) || !Number.isSafeInteger(preflight.cost) || !preflight.cost || preflight.cost < 0) {
      throw new DolaVideoError('dola_quota_unconfirmed', 'Dola 页面未提供可核对的免费剩余次数和本次消耗');
    }
    if ((preflight.remaining ?? 0) < preflight.cost) throw new DolaVideoError('quota_exhausted', 'Dola 免费额度不足');

    await actions.recordIntent();
    actions.signal.throwIfAborted();
    const confirmed = await actions.preflight();
    checkPageBlock(confirmed);
    if (!confirmed.ok || !confirmed.point || confirmed.remaining !== preflight.remaining || confirmed.cost !== preflight.cost) {
      throw new DolaVideoError('submission_uncertain', 'Dola 持久化提交意图后页面发生变化');
    }
    actions.signal.throwIfAborted();
    await actions.submit(confirmed.point);
  } finally {
    actions.restoreViewport?.();
  }
  await observeDolaResult(actions, expectedSeconds);
}

type DolaObservationActions = Pick<NativeVideoActions, 'observe' | 'getUrl' | 'download' | 'pause' | 'signal' | 'now'> &
  Partial<Pick<NativeVideoActions, 'recordReceipt'>>;

/** 恢复只能沿已持久化的会话观察和下载，参数中没有编写或发送方法。 */
export async function observeDolaResult(
  actions: DolaObservationActions, expectedSeconds: number, acceptedConversation?: string,
): Promise<void> {
  const now = actions.now || Date.now;
  const start = now();
  let conversation: string | null = acceptedConversation || null;
  let bound = !!acceptedConversation;
  while (now() - start < (bound ? 8 * 60_000 : 75_000)) {
    actions.signal.throwIfAborted();
    const current = normalizeDolaConversationUrl(actions.getUrl());
    if (conversation && current !== conversation) throw new DolaVideoError('submission_uncertain', 'Dola 已离开本次绑定的对话');
    conversation ||= current;
    const observed = conversation ? await actions.observe() : null;
    if (observed) checkPageBlock(observed);
    if (conversation && observed && (observed.receipt || observed.duration) && !bound) {
      await actions.recordReceipt?.(conversation);
      bound = true;
    }
    if (observed?.failure) throw new DolaVideoError('generation_failed', 'Dola 回读到明确的生成失败');
    if (bound && observed?.duration !== undefined && Math.abs(observed.duration - expectedSeconds) <= 0.5) {
      actions.signal.throwIfAborted();
      await actions.download(observed.duration);
      return;
    }
    if (bound && observed?.duration !== undefined) throw new DolaVideoError('preview_mismatch', 'Dola 成片时长与任务不一致，需要核对');
    await actions.pause(1500);
  }
  throw new DolaVideoError('submission_uncertain', 'Dola 生成结果待在原对话核对');
}

export function createDolaNativeVideoPage(
  webview: HTMLWebViewElement, task: Task, pause: (ms: number) => Promise<void>,
): Pick<NativeVideoActions, 'prepare' | 'restoreViewport' | 'preflight' | 'submit' | 'observe' | 'getUrl'> {
  const config = task.videoConfig;
  if (!config) throw new DolaVideoError('page_changed', 'Dola 视频参数缺失');
  const native = webview as unknown as Pick<WebviewTag, 'sendInputEvent' | 'getZoomFactor' | 'setZoomFactor'>;
  let originalZoom: number | undefined;
  const readViewport = async (): Promise<number> =>
    await webview.executeJavaScript('location.origin === "https://www.dola.com" ? innerWidth : 0') as number;
  const read = async (operation: Operation): Promise<PageData> => {
    const expression = '(' + readDolaPage.toString() + ')(' +
      [operation, task.prompt, config].map((item) => JSON.stringify(item)).join(',') +
      ',(' + matchesDolaVideoSubmission.toString() + '))';
    return webview.executeJavaScript(expression) as Promise<PageData>;
  };
  const nativePoint = (point: Point): Point => {
    const zoom = native.getZoomFactor();
    return { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom) };
  };
  const click = async (point: Point): Promise<void> => {
    const { x, y } = nativePoint(point);
    await native.sendInputEvent({ type: 'mouseMove', x, y });
    await native.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await native.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  };
  const waitFor = async (operation: Operation): Promise<PageData> => {
    for (let count = 0; count < 12; count++) {
      const result = await read(operation).catch((): PageData => ({ ok: false }));
      checkPageBlock(result);
      if (result.ok) {
        if (result.point) await click(result.point);
        return result;
      }
      await pause(700);
    }
    throw new DolaVideoError('page_changed', `Dola 的${DOLA_CONTROL_NAMES[operation]}未能稳定回读`);
  };
  const key = async (keyCode: string, modifiers?: InputEvent['modifiers']): Promise<void> => {
    await native.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    await native.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  return {
    prepare: async (): Promise<void> => {
      await webview.loadURL(DOLA_HOME);
      const viewportWidth = await readViewport();
      if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
        throw new DolaVideoError('page_changed', 'Dola 无法核对窗口宽度');
      }
      if (viewportWidth < DOLA_FULL_CONTROLS_WIDTH) {
        // 窄布局会把模型和时长折叠成无名称图标，临时展开带标签的原生控件。
        originalZoom = native.getZoomFactor();
        native.setZoomFactor(originalZoom * viewportWidth / DOLA_FULL_CONTROLS_WIDTH);
        for (let count = 0; count < 12; count++) {
          // 缩放命令与页面布局更新分别完成；等调整后的坐标生效，再定位网页控件。
          if (await readViewport() >= DOLA_FULL_CONTROLS_WIDTH - 4) break;
          if (count === 11) throw new DolaVideoError('page_changed', 'Dola 的完整视频控件布局未能展开');
          await pause(100);
        }
      }
      await waitFor('openVideo');
      await waitFor('openModel');
      await waitFor('selectModel');
      await waitFor('openOptions');
      await waitFor('selectRatio');
      let duration = await read('durationPoint');
      if (!duration.point) {
        await waitFor('openOptions');
        duration = await read('durationPoint');
      }
      if (!duration.point) throw new DolaVideoError('page_changed', 'Dola 无法定位原生时长滑块');
      await click(duration.point);
      await key('Home');
      for (let second = 4; second < Number.parseInt(config.duration, 10); second++) await key('Right');
      await key('Escape');
      await waitFor('focusPrompt');
      await key('A', ['control']);
      await webview.insertText(task.prompt);
    },
    restoreViewport: (): void => {
      if (originalZoom === undefined || !webview.isConnected) return;
      native.setZoomFactor(originalZoom);
      originalZoom = undefined;
    },
    preflight: () => read('preflight'),
    submit: click,
    observe: async (): Promise<PageData> => {
      const observed = await read('observe');
      if (observed.previewPoint) await native.sendInputEvent({ type: 'mouseMove', ...nativePoint(observed.previewPoint) });
      return observed;
    },
    getUrl: () => webview.getURL(),
  };
}
