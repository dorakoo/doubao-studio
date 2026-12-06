import { open, rename, stat, unlink } from 'node:fs/promises';
import type { DownloadItem, Event, WebContents } from 'electron';

interface NativeDownloadPoint { x: number; y: number }

function locateCardControl(kind: 'video' | 'download'): NativeDownloadPoint | null {
  const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="receive_message"]')].filter((card) =>
    /^(?:你的视频生成好了[。！]?)$/.test(card.querySelector('[data-testid="message_text_content"]')?.textContent?.trim() || '') &&
    card.querySelector('video'),
  );
  if (cards.length !== 1) return null;
  // Dola 新预览把 pointer events 交给播放器容器，内部 video 不参与命中。
  const card = cards[0];
  const wrappers = card.querySelectorAll('[class^="video-player-wrapper-"],[class*=" video-player-wrapper-"]');
  const targets = kind === 'download' ? card.querySelectorAll('[data-testid="edit_image_hover_tag_download_btn"]') :
    wrappers.length ? wrappers : card.querySelectorAll('video');
  const el = targets.length === 1 ? targets[0] : undefined;
  if (!el || getComputedStyle(el).visibility !== 'visible') return null;
  const rect = el.getBoundingClientRect();
  const x = Math.floor(rect.left + rect.width / 2);
  const y = Math.floor(rect.top + rect.height / 2);
  const hit = document.elementFromPoint(x, y);
  return rect.height > 0 && rect.width > 0 && !!hit && el.contains(hit) ? { x, y } : null;
}

async function validMP4(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(12);
    const data = await handle.read(header, 0, header.length, 0);
    return data.bytesRead === header.length && header.toString('ascii', 4, 8) === 'ftyp';
  } finally {
    await handle.close();
  }
}

/** 仅接收本次 guest 点击官方下载控件后发起的第一个下载。 */
export async function captureNativeDolaVideo(
  guest: WebContents,
  file: string,
  jobId: string,
  persistVerifiedBytes: (bytes: number) => boolean,
): Promise<number> {
  const expectedUrl = guest.getURL();
  const temporary = file + '.' + jobId + '.part';
  const getPoint = async (kind: 'video' | 'download'): Promise<NativeDownloadPoint | null> => {
    const point = await guest.executeJavaScript('(' + locateCardControl.toString() + ')(' + JSON.stringify(kind) + ')') as NativeDownloadPoint | null;
    const zoom = guest.getZoomFactor();
    return point && { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom) };
  };
  const media = await getPoint('video');
  if (!media) throw new Error('无法在原对话定位唯一视频');
  guest.sendInputEvent({ type: 'mouseMove', ...media });
  await new Promise<void>((done) => setTimeout(done, 180));
  const button = await getPoint('download');
  if (!button || guest.getURL() !== expectedUrl) throw new Error('Dola 官方下载控件不可用');
  const browserSession = guest.session;
  let activeItem: DownloadItem | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: ((event: Event, item: DownloadItem, owner: WebContents) => void) | undefined;
  try {
    const bytes = await new Promise<number>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Dola 官方下载未在等待窗口内完成')), 60_000);
      listener = (_event, item, owner) => {
        if (owner.id !== guest.id) return;
        if (listener) browserSession.removeListener('will-download', listener);
        activeItem = item;
        if (guest.getURL() !== expectedUrl || !/\.mp4$/i.test(item.getFilename())) {
          item.cancel();
          reject(new Error('Dola 返回的文件类型或会话与任务不符'));
          return;
        }
        item.setSavePath(temporary);
        item.once('done', (_done, state) => {
          if (state === 'completed' && item.getReceivedBytes() > 0) resolve(item.getReceivedBytes());
          else reject(new Error('Dola 官方下载未完整完成'));
        });
      };
      browserSession.on('will-download', listener);
      guest.sendInputEvent({ type: 'mouseDown', ...button, button: 'left', clickCount: 1 });
      guest.sendInputEvent({ type: 'mouseUp', ...button, button: 'left', clickCount: 1 });
    });
    if ((await stat(temporary)).size !== bytes || !await validMP4(temporary)) {
      throw new Error('Dola 下载文件不是完整的 MP4');
    }
    if (!persistVerifiedBytes(bytes)) throw new Error('Dola 下载凭据未能落盘');
    await rename(temporary, file);
    return bytes;
  } finally {
    if (listener) browserSession.removeListener('will-download', listener);
    if (timer) clearTimeout(timer);
    try { if (activeItem?.getState() === 'progressing') activeItem.cancel(); } catch {}
    await unlink(temporary).catch(() => undefined);
  }
}
