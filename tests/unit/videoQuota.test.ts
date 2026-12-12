import { describe, expect, it } from 'vitest';
import {
  VIDEO_DAILY_UNITS,
  getVideoQuotaRemaining,
  getVideoQuotaUsageUnits,
} from '../../src/utils/videoQuota';
import { estimateDoubaoUnits, canReserveVideoUnits } from '../../main/utils/videoQuota';

describe('视频额度规则', () => {
  it('每日 6 单位，余额不足或已耗尽不得预占', () => {
    expect(VIDEO_DAILY_UNITS).toBe(6);
    const quota = { date:'today', usedUnits:4, estimatedTotalUnits:6, exhausted:false, updatedAt:'now' };
    expect(canReserveVideoUnits(quota,2)).toBe(true);
    expect(canReserveVideoUnits({...quota,usedUnits:5},2)).toBe(false);
    expect(canReserveVideoUnits({...quota,exhausted:true},1)).toBe(false);
    expect(canReserveVideoUnits(quota,0)).toBe(false);
    expect(canReserveVideoUnits(quota,undefined)).toBe(false);
  });

  it.each([
    ['4s', 1], ['5s', 1], ['6s', 2], ['10s', 2], ['11s', 2], ['15s', 2],
  ])('%s 消耗 %i 单位', (duration, units) => {
    expect(getVideoQuotaUsageUnits(duration)).toBe(units);
    expect(estimateDoubaoUnits(duration)).toBe(units);
  });

  it('剩余额度只由每日 6 单位减去已使用量计算并收敛到零', () => {
    expect(getVideoQuotaRemaining({ usedUnits: 2 })).toBe(4);
    expect(getVideoQuotaRemaining({ usedUnits: 8 })).toBe(0);
  });
});
