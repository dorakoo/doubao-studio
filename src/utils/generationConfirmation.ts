export interface GenerationConfirmationEvidence {
  state: 'present' | 'absent' | 'unknown';
  detectedAt: string;
  marker?: 'parameter_confirmation' | 'confirm_before_generation';
  model?: string;
  duration?: string;
  aspectRatio?: string;
}

/** 只用于延续原运行的人工确认等待。不能据此判定生成中、完成或授权发送。 */
export function samePendingConfirmation(
  saved: Omit<GenerationConfirmationEvidence, 'state'> | undefined,
  visible: GenerationConfirmationEvidence,
): boolean {
  const clean = (value?: string): string => (value || '').replace(/\s+/g, '').toLowerCase().replace(/秒$/, 's');
  return !!saved?.marker && visible.state === 'present' && saved.marker === visible.marker &&
    !!saved.model && !!saved.duration && !!saved.aspectRatio &&
    clean(saved.model) === clean(visible.model) && clean(saved.duration) === clean(visible.duration) &&
    clean(saved.aspectRatio) === clean(visible.aspectRatio);
}

export function classifyGenerationConfirmationText(text: string, detectedAt = new Date().toISOString()): GenerationConfirmationEvidence {
  const normalized = (text || '').replace(/\s+/g, ' ').trim();
  const parameterMarker = /视频生成参数确认/.test(normalized);
  const confirmMarker = /确认后.{0,16}(?:开始|进行|为你)?生成视频/.test(normalized) || /回复[“"']?确认[”"']?.{0,16}生成/.test(normalized);
  if (!parameterMarker && !confirmMarker) return { state: 'absent', detectedAt };
  const model = normalized.match(/Seedance\s*[0-9.]+(?:\s*Fast|\s*Mini)?/i)?.[0];
  const duration = normalized.match(/(?:时长|视频时长)[:：]?\s*(\d{1,2}\s*s|\d{1,2}\s*秒)/i)?.[1]?.replace(/\s+/g, '');
  const aspectRatio = normalized.match(/(?:比例|画面比例)[:：]?\s*(\d{1,2}:\d{1,2})/)?.[1];
  return {
    state: 'present',
    detectedAt,
    marker: parameterMarker ? 'parameter_confirmation' : 'confirm_before_generation',
    model,
    duration,
    aspectRatio,
  };
}

export function isGenerationConfirmationTask(task: {
  status?: string;
  errorInfo?: { code?: string };
} | undefined): boolean {
  return task?.status === 'waiting_generation_confirmation' || task?.errorInfo?.code === 'generation_confirmation_required';
}
