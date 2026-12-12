import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { WebviewHandle } from '../../src/utils/doubaoBridge';
import { requireFreeFast } from '../../src/utils/freeFastPolicy';

const config = { model:'seedance-2.0-fast', duration:'6s', aspectRatio:'16:9' };
const quote = '本次生成将消耗每日免费额度。';

function fixture(kind: string): WebviewHandle {
  const node = (innerText: string, id = '') => ({
    innerText, id, closest: (): null => null,
    getAttribute: (key: string): string | null =>
      key === 'aria-describedby' && kind === 'linked' ? 'price' : null,
    getBoundingClientRect: (): object => ({width:40,height:32,top:0,left:0}),
    contains(this: object, other: unknown): boolean { return this === other; },
    dispatchEvent: (): boolean => true,
  });
  const send = node('发送'), editor = node(quote);
  const root = {
    ...node(''),
    querySelectorAll: (sel: string): unknown[] => {
      if (sel.includes('video-model')) return [node('模型 Seedance 2.0 ' + (kind === 'mini' ? 'Mini' : 'Fast'))];
      if (sel.includes('creation-params')) return [node(kind === 'wrong' ? '自动 · 10s' : '16:9 · 6s')];
      if (sel.startsWith('textarea')) return [editor];
      if (sel.startsWith('#flow-end')) return [send];
      if (kind === 'blocked') return [node(quote),node('免费额度不足，升级会员')];
      if (kind === 'cost') return [node('本次将消耗 3 点')];
      return kind === 'free' || kind === 'covered' ? [node(quote)] : [editor,node('预计剩余 6 单位')];
    },
  };
  const document = {
    elementFromPoint: (): object => kind === 'covered' ? root : send,
    querySelectorAll: (sel: string): unknown[] => {
      if (sel === '#input-engine-container') return [root];
      if (sel.startsWith('[role="tooltip"]')) return kind === 'silent' ? [] : [node(quote,'price')];
      return kind === 'modal' ? [node('确认')] : [];
    },
  };
  return {
    getURL: (): string => '', loadURL: (): void => {},
    executeJavaScript: async (code: string): Promise<unknown> => runInNewContext(code,{
      document, window:{}, PointerEvent:class {}, MouseEvent:class {},
      getComputedStyle: (): object => ({visibility:'visible',opacity:'1'}),
    }),
  };
}

describe('豆包 Fast 免费限定版', () => {
  it.each(['free','linked'])('仅当前输入区或关联提示提供明确免费依据 %s', async (kind: string) => {
    await expect(requireFreeFast(fixture(kind),config)).resolves.toBeUndefined();
  });
  it.each([
    ['mini','fast_controls_changed'],['wrong','fast_controls_changed'],
    ['covered','fast_controls_changed'],['blocked','free_quote_blocked'],
    ['modal','free_quote_blocked'],['cost','free_quote_blocked'],['unrelated','free_quote_blocked'],
  ])('不以提示词、未关联提示或预计余额代替报价 %s', async (kind: string, code: string) => {
    await expect(requireFreeFast(fixture(kind),config)).rejects.toMatchObject({code});
  });
  it('即使界面显示 Fast 也拒绝任务指定 Mini', async () => {
    await expect(requireFreeFast(fixture('free'),{...config,model:'seedance-2.0-mini'}))
      .rejects.toMatchObject({code:'fast_model_required'});
  });
  it('无报价时允许进入本地预算检查，回读异常仍暂停', async () => {
    const view = fixture('silent');
    await requireFreeFast(view,config,true);
    await expect(requireFreeFast(view,config)).resolves.toBeUndefined();
    view.executeJavaScript = async (): Promise<never> => { throw Error('detached'); };
    await expect(requireFreeFast(view,config)).rejects.toMatchObject({code:'free_quote_unconfirmed'});
  });
  it('最终报价在写意图前和点击发送前分别回读', () => {
    const panel = readFileSync('src/components/BrowserPanel.tsx','utf8');
    const check = 'if (freeOnly) await requireFreeFast(webview, videoConfig);';
    const intent = panel.indexOf("markSubmissionIntent('submitting'");
    expect(panel.indexOf('await requireFreeFast(webview, videoConfig);')).toBeGreaterThan(0);
    expect(panel.indexOf('await requireFreeFast(webview, videoConfig);')).toBeLessThan(intent);
    expect(panel.indexOf(check)).toBeGreaterThan(intent);
    const reserve = panel.indexOf("updateSeedanceQuota(accountId, 'reserve'");
    expect(reserve).toBeGreaterThan(intent);
    expect(reserve).toBeLessThan(panel.indexOf(check));
    expect(panel.indexOf(check)).toBeLessThan(panel.indexOf('submitPromptWithNativeClick(webview)'));
  });
});
