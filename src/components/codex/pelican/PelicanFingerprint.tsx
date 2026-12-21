import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fingerprintPelican } from '../../../services/codexPelicanService';
import type { CodexPelicanBatch, CodexPelicanFingerprint, CodexPelicanItem } from '../../../types/codexPelican';
import { pelicanError } from './pelicanUtils';

export interface PelicanFingerprintState {
  report: CodexPelicanFingerprint | null;
  error: string | null;
  loading: boolean;
  /** 重新评分。只读取本地已保存的回复，不会再次请求模型。 */
  retry: () => void;
}

/**
 * 读取一条结果的指纹评分。
 *
 * `ready` 由调用方控制，回复加载完才开始。评分放在 hook 里而不是展示组件里，
 * 是因为卡片和详情弹窗会同时展示同一份结果，不应该各算一遍。
 */
export function usePelicanFingerprint(batch: CodexPelicanBatch, item: CodexPelicanItem, ready: boolean): PelicanFingerprintState {
  const { t } = useTranslation();
  const [report, setReport] = useState<CodexPelicanFingerprint | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const enabled = ready && !!batch.fingerprint?.length && item.status === 'completed';
  useEffect(() => {
    setReport(null); setError(null);
    if (!enabled) return;
    // 重测或切换批次后，旧请求可能更晚返回，不能覆盖新结果。
    let disposed = false;
    void fingerprintPelican(batch.id, item.id)
      .then((value) => { if (!disposed) setReport(value); })
      .catch((cause) => { if (!disposed) setError(pelicanError(cause, t)); });
    return () => { disposed = true; };
  }, [enabled, batch.id, item.id, item.finishedAt, attempt, t]);
  return { report, error, loading: enabled && !report && !error, retry: () => setAttempt((value) => value + 1) };
}

/** 把 0–1 的概率格式化成百分数；极小值不显示成 0，避免误解为“完全不可能”。 */
function formatProbability(value: number): string {
  const percent = value * 100;
  if (percent > 0 && percent < 0.1) return '<0.1';
  return String(Math.round(percent * 10) / 10);
}

/** 展示指纹排名、所选模型的名次和每轮有效数字数量。 */
export function PelicanFingerprint({ state }: { state: PelicanFingerprintState }) {
  const { t } = useTranslation();
  const { report, error, loading, retry } = state;
  if (loading) return <p className="pelican-score-note" role="status">{t('pelican.fingerprint.analyzing')}</p>;
  if (error) return <div className="pelican-score"><p className="pelican-cell-error" role="alert">{error}</p>
    <button type="button" className="btn btn-secondary" onClick={retry}>{t('common.windowsOperation.retry')}</button></div>;
  if (!report) return null;

  const { claimed } = report;
  const top = report.candidates[0];
  // 排第一才用“通过”的绿色；其余情况一律用中性色。排名不能证明模型被替换，标红会误导用户。
  const tone = top && claimed.rank === 1 ? 'passed' : 'partial';
  const claimedText = claimed.rank === 1 ? t('pelican.fingerprint.claimedMatch', { model: claimed.model })
    : claimed.rank ? t('pelican.fingerprint.claimedRank', { model: claimed.model, rank: claimed.rank })
      : t('pelican.fingerprint.claimedUnknown', { model: claimed.model });
  return <details className={`pelican-score pelican-score-${tone}`}>
    <summary>{top ? <>
      <span>{t('pelican.fingerprint.closest', { name: top.name })}</span>
      <span>{top.probability == null ? t('pelican.fingerprint.rankOnly') : t('pelican.fingerprint.confidence', { percent: formatProbability(top.probability) })}</span>
    </> : <span>{t(report.verdict === 'notModel' ? 'pelican.fingerprint.notModel' : 'pelican.fingerprint.unscorable')}</span>}</summary>
    {top && <>
      <p className="pelican-score-note">{claimedText}</p>
      <ol>{report.candidates.map((candidate) => <li key={candidate.name}>
        {candidate.name}{candidate.probability != null && ` · ${formatProbability(candidate.probability)}%`}
      </li>)}</ol>
    </>}
    <ul>{report.rounds.map((round, index) => <li key={index}>
      {t('pelican.fingerprint.round', { number: index + 1, count: round.parsedNumbers, minimum: round.minimumNumbers })}
    </li>)}</ul>
    <p className="pelican-score-note">{t('pelican.fingerprint.disclaimer')}</p>
  </details>;
}
