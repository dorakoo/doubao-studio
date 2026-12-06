import { describe, expect, it, vi } from 'vitest';
import { matchesDolaVideoSubmission, observeDolaResult, runDolaNativeVideo } from '../../src/automation/dolaNativeVideo';
import type { NativeVideoActions } from '../../src/automation/dolaNativeVideo';

function fixture(): NativeVideoActions {
  const point = { x: 10, y: 20 };
  return {
    prepare: vi.fn(async (): Promise<void> => {}),
    restoreViewport: vi.fn((): void => {}),
    preflight: vi.fn(async () => ({ ok: true, remaining: 2, cost: 1, point })),
    recordIntent: vi.fn(async (): Promise<void> => {}),
    submit: vi.fn(async (): Promise<void> => {}),
    observe: vi.fn(async () => ({ ok: true, receipt: true, duration: 4.096 })),
    recordReceipt: vi.fn(async (): Promise<void> => {}),
    getUrl: () => 'https://www.dola.com/chat/1234567890123456',
    download: vi.fn(async (): Promise<void> => {}),
    pause: vi.fn(async (): Promise<void> => {}),
    signal: new AbortController().signal,
  };
}

describe('Dola 原生视频运行链', () => {
  it('接受带比例与旧版时长回执，拒绝比例、时长或提示词发生变化', () => {
    const config = { model: 'seedance-2.0-fast', aspectRatio: '16:9', duration: '4s' } as const;
    const prompt = '测试（固定机位）[无文字]。';
    expect(matchesDolaVideoSubmission(`生成视频：${prompt}，16:9，4s`, prompt, config)).toBe(true);
    expect(matchesDolaVideoSubmission(`生成视频：${prompt}, 4s`, prompt, config)).toBe(true);
    expect(matchesDolaVideoSubmission(`生成视频：${prompt}，9:16，4s`, prompt, config)).toBe(false);
    expect(matchesDolaVideoSubmission(`生成视频：${prompt}，16:9，5s`, prompt, config)).toBe(false);
    expect(matchesDolaVideoSubmission(`生成视频：别的内容，16:9，4s`, prompt, config)).toBe(false);
  });

  it('已受理运行恢复时只观察绑定的会话并下载，同 run 不重新提交', async () => {
    const actions = fixture();
    await observeDolaResult(actions, 4, actions.getUrl());
    expect(actions.prepare).not.toHaveBeenCalled();
    expect(actions.recordIntent).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(actions.recordReceipt).not.toHaveBeenCalled();
    expect(actions.download).toHaveBeenCalledExactlyOnceWith(4.096);
    actions.getUrl = () => 'https://www.dola.com/chat/1234567890123457';
    await expect(observeDolaResult(actions, 4, 'https://www.dola.com/chat/1234567890123456')).rejects.toMatchObject({ code: 'submission_uncertain' });
    expect(actions.download).toHaveBeenCalledTimes(1);
  });
  it('落盘意图后单次发送，绑定回执后下载已匹配时长的成片', async () => {
    const actions = fixture();
    await runDolaNativeVideo(actions, 4);
    expect(actions.preflight).toHaveBeenCalledTimes(2);
    expect(actions.recordIntent).toHaveBeenCalledBefore(actions.submit as ReturnType<typeof vi.fn>);
    expect(actions.submit).toHaveBeenCalledTimes(1);
    expect(actions.submit).toHaveBeenCalledBefore(actions.restoreViewport as ReturnType<typeof vi.fn>);
    expect(actions.restoreViewport).toHaveBeenCalledBefore(actions.observe as ReturnType<typeof vi.fn>);
    expect(actions.recordReceipt).toHaveBeenCalledBefore(actions.download as ReturnType<typeof vi.fn>);
    expect(actions.download).toHaveBeenCalledTimes(1);
    expect(actions.download).toHaveBeenCalledWith(4.096);
  });

  it.each([
    { remaining: undefined, cost: undefined, code: 'dola_quota_unconfirmed' },
    { remaining: 0, cost: 1, code: 'quota_exhausted' },
  ])('额度不够或不可见时拒绝提交', async ({ remaining, cost, code }) => {
    const actions = fixture();
    actions.preflight = async () => ({ ok: true, remaining, cost, point: { x: 10, y: 20 } });
    await expect(runDolaNativeVideo(actions, 4)).rejects.toMatchObject({ code });
    expect(actions.recordIntent).not.toHaveBeenCalled();
    expect(actions.submit).not.toHaveBeenCalled();
    expect(actions.restoreViewport).toHaveBeenCalledTimes(1);
  });

  it('回读遇到平台失败或时长不匹配时保持单次发送且不下载', async () => {
    for (const [observation, code] of [
      [{ ok: true, receipt: true, failure: true }, 'generation_failed'],
      [{ ok: true, receipt: true, duration: 10 }, 'preview_mismatch'],
    ] as const) {
      const actions = fixture();
      actions.observe = async () => observation;
      await expect(runDolaNativeVideo(actions, 4)).rejects.toMatchObject({ code });
      expect(actions.submit).toHaveBeenCalledTimes(1);
      expect(actions.download).not.toHaveBeenCalled();
    }
  });

  it('提交意图持久化失败时发送为零', async () => {
    const actions = fixture();
    actions.recordIntent = async () => { throw new Error('写盘失败'); };
    await expect(runDolaNativeVideo(actions, 4)).rejects.toThrow('写盘失败');
    expect(actions.submit).not.toHaveBeenCalled();
  });

  it('第二次回读出现升级确认时保留提交意图且零发送', async () => {
    const actions = fixture();
    const initial = await actions.preflight();
    actions.preflight = vi.fn<NativeVideoActions['preflight']>()
      .mockResolvedValueOnce(initial).mockResolvedValueOnce({ ok: false, block: 'membership_required' });
    await expect(runDolaNativeVideo(actions, 4)).rejects.toMatchObject({ code: 'membership_required' });
    expect(actions.recordIntent).toHaveBeenCalledTimes(1);
    expect(actions.submit).not.toHaveBeenCalled();
  });
});
