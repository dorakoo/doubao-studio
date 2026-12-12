import type { VideoDuration } from '../types';

/** 每个账号每日可用的视频额度单位。 */
export const VIDEO_DAILY_UNITS = 6;

/** 豆包经验估算，短片沿用原档，6–15 秒按 2 点。Dola 不用此表。 */
export function getVideoQuotaUsageUnits(duration: VideoDuration | string | undefined): number {
  return /^(4|5)s$/.test(duration ?? '') ? 1 : 2;
}

export function getVideoQuotaRemaining(quota: { usedUnits: number } | undefined): number {
  return Math.max(0, VIDEO_DAILY_UNITS - Math.max(0, quota?.usedUnits || 0));
}
