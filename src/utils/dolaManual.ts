import type { GenerationMode } from '../types';

export const DOLA_HOME = 'https://www.dola.com/chat/';

export function getDolaTaskUrl(mode: GenerationMode): string {
  return mode === 'image' ? new URL('create-image', DOLA_HOME).href : DOLA_HOME;
}

export const DOLA_MANUAL_LABEL = '在官方网页手动处理';
