// 授权环境按工作室稳定账号 ID 放行。没有有效配置时保留人工交接。
export function getDolaVideoAccountIds(value: string | undefined = process.env.DOUBAO_STUDIO_DOLA_VIDEO_ACCOUNTS): string[] {
  return [...new Set((value || '').split(',').map((id) => id.trim())
    .filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id)))];
}

export function hasDolaVideoAccess(accountId: string | null | undefined): boolean {
  return !!accountId && getDolaVideoAccountIds().includes(accountId);
}
