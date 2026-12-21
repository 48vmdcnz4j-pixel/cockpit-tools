export const CODEX_PELICAN_DEFAULT_PROMPT = '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要有任何限制';
export const CODEX_PELICAN_DEFAULT_MODEL = 'gpt-6-astra';
export const CODEX_PELICAN_MAX_CONCURRENCY = 10;
export const CODEX_PELICAN_MAX_PROMPT_LENGTH = 100_000;

export type CodexPelicanStatus = 'running' | 'cancelling' | 'completed' | 'cancelled' | 'interrupted';
export type CodexPelicanItemStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface CodexPelicanProviderTarget {
  providerId: string;
  apiKeyId: string;
  model: string;
}

export interface CodexPelicanProviderSource extends CodexPelicanProviderTarget {
  providerName: string;
  apiKeyName: string;
  baseUrl: string;
  wireApi: string;
}

export interface CodexPelicanItem {
  provider?: CodexPelicanProviderSource;
  id: string;
  accountId: string;
  accountEmail: string;
  status: CodexPelicanItemStatus;
  startedAt?: number;
  finishedAt?: number;
  replyPreview?: string;
  hasHtml: boolean;
  error?: string;
  usage?: unknown;
  quota?: CodexPelicanQuotaUsage;
  responseModel?: string;
  responseId?: string;
}

export interface CodexPelicanQuotaUsage {
  consumedPercent?: number;
  beforeRemainingPercent?: number;
  remainingPercent?: number;
  windowMinutes?: number;
  resetAt?: number;
}

/** 指纹检测的一轮题目，由后端随机生成。 */
export interface CodexPelicanChallenge {
  prompt: string;
  expectedCount: number;
}

export interface CodexPelicanBatch {
  id: string;
  revision: number;
  createdAt: number;
  finishedAt?: number;
  status: CodexPelicanStatus;
  prompt: string;
  model: string;
  effort: string;
  concurrency: number;
  transport?: string;
  deliveryInstructions?: string;
  items: CodexPelicanItem[];
  error?: string;
  /** 仅模型指纹检测批次有值；普通测试和旧记录没有这个字段。 */
  fingerprint?: CodexPelicanChallenge[];
}

export interface CodexPelicanRequest {
  providerTargets?: CodexPelicanProviderTarget[];
  accountIds: string[];
  prompt: string;
  model: string;
  effort: string;
  concurrency: number;
  /** 有值时进行模型指纹检测，题目由后端生成，prompt 会被忽略。 */
  fingerprintRounds?: number;
}

/** 模型指纹检测的评分结果，字段与 Rust 侧 `Report` 对应。 */
export interface CodexPelicanFingerprint {
  verdict: 'scored' | 'partial' | 'unscorable' | 'notModel';
  candidates: { name: string; family: string; probability: number | null }[];
  /** rank 从 1 开始；null 表示参考库没有该模型，不能据此判断不一致。 */
  claimed: { model: string; rank: number | null };
  rounds: { parsedNumbers: number; minimumNumbers: number; accepted: boolean }[];
}

export interface CodexPelicanArtifact {
  rawReply: string;
  html: string | null;
}

export const isPelicanRunning = (batch: CodexPelicanBatch | null) =>
  batch?.status === 'running' || batch?.status === 'cancelling';

export const pelicanCompletedCount = (batch: CodexPelicanBatch) =>
  batch.items.filter((item) => item.status !== 'queued' && item.status !== 'running').length;
