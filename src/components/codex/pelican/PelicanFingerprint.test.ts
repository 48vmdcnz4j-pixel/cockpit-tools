import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidElement, type ReactElement } from 'react';
import { deferred, loadHookModule, settlePromises } from '../../../../tests/helpers/reactHookHarness';
import { useCodexPelicanStore } from '../../../stores/useCodexPelicanStore';
import type { CodexPelicanBatch, CodexPelicanFingerprint, CodexPelicanItem, CodexPelicanRequest } from '../../../types/codexPelican';
import { PELICAN_FINGERPRINT_ID, pelicanBenchmark } from './pelicanBenchmarks';

type Element = ReactElement<Record<string, any>>;

/** 展开渲染结果里的全部元素，方便按属性查找。 */
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, any>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

/** 翻译函数替身：把 key 和参数拼成字符串，断言时能同时核对两者。 */
const translate = (key: string, options?: Record<string, unknown>) => options ? `${key} ${JSON.stringify(options)}` : key;

/** 加载结果展示模块；load 用来控制评分接口的返回时机。 */
function loadFingerprint(load: (batchId: string, itemId: string) => Promise<CodexPelicanFingerprint>) {
  return loadHookModule(new URL('./PelicanFingerprint.tsx', import.meta.url), {
    'react-i18next': { useTranslation: () => ({ t: translate }) },
    '../../../services/codexPelicanService': { fingerprintPelican: load },
    './pelicanUtils': { pelicanError: (cause: Error) => cause.message },
  });
}

const batch = { id: 'batch', fingerprint: [{ prompt: 'p', expectedCount: 300 }] } as CodexPelicanBatch;
const item = { id: 'item', status: 'completed', finishedAt: 1 } as CodexPelicanItem;
// 造一份评分结果：rank 为 null 表示参考库里没有所选模型，probability 为 null 表示只够排名、算不出置信度。
const report = (rank: number | null, probability: number | null = 0.873): CodexPelicanFingerprint => ({
  verdict: probability == null ? 'partial' : 'scored',
  candidates: [{ name: 'gpt-6-sol', family: 'GPT', probability }],
  claimed: { model: 'gpt-6-astra', rank },
  rounds: [{ parsedNumbers: 298, minimumNumbers: 165, accepted: true }],
});

// 指纹检测的题目由后端随机生成，所以前端只能传轮数；切回普通题目后不能残留轮数，否则后端会误当成指纹检测。
test('choosing the fingerprint check sends rounds instead of a prompt, and leaving it restores normal tests', async (t) => {
  const store = useCodexPelicanStore;
  const original = store.getState().start;
  t.after(() => store.setState({ ...store.getInitialState(), start: original }, true));
  const requests: CodexPelicanRequest[] = [];
  store.setState({ selectedAccountIds: ['a'], start: async (request) => { requests.push(request); } });
  const useStore = Object.assign((select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), { getState: store.getState });
  const h = loadHookModule(new URL('./PelicanSetup.tsx', import.meta.url), {
    'react-i18next': { useTranslation: () => ({ t: translate }) },
    '../../../stores/useCodexPelicanStore': { useCodexPelicanStore: useStore },
    '../../../stores/useCodexAccountStore': { useCodexAccountStore: (select: (state: unknown) => unknown) => select({ accounts: [{ id: 'a', email: 'a@example.com' }] }) },
    '../../../services/codexWakeupService': { getCodexWakeupState: async () => ({ model_presets: [] }) },
    '../../../hooks/useDurableUiSetting': { useDurableUiSetting: () => '' },
    '../../../utils/durableUiSettings': { CODEX_PELICAN_PINNED_PROMPT_KEY: 'pinned-prompt' },
    '../../ModalErrorMessage': { useModalErrorState: () => ({ clear() {}, set() {} }), ModalErrorMessage: () => null },
    '../../SingleSelectDropdown': { SingleSelectDropdown: () => null },
    './PelicanProviderSetup': { PelicanProviderSetup: () => null },
    './PelicanAccountSummary': { PelicanAccountSummary: () => null },
    './PelicanReference': { PelicanReference: () => null },
  });
  t.after(h.unmount);
  h.render(() => h.exports.PelicanSetup({ mask: (value: string) => value }));
  // 每次都重新渲染再取节点，保证拿到的是最新状态下的界面。
  const all = () => elements(h.flush());
  // 按无障碍名称找下拉框；找不到返回 undefined，用来断言“轮数选项已隐藏”。
  const dropdown = (label: string) => all().find((node) => node.props.ariaLabel === label);
  // 提交表单并等异步的开始流程走完，之后才能检查发出的请求。
  const submit = async () => {
    all().find((node) => node.type === 'form')!.props.onSubmit({ preventDefault() {} });
    await settlePromises();
  };

  dropdown('pelican.benchmark')!.props.onChange(PELICAN_FINGERPRINT_ID);
  assert.equal(dropdown('pelican.benchmark')!.props.value, PELICAN_FINGERPRINT_ID);
  assert.equal(all().some((node) => node.type === 'textarea'), false);
  await submit();
  dropdown('pelican.fingerprint.rounds')!.props.onChange('1');
  await submit();
  assert.deepEqual(requests.map((request) => [request.fingerprintRounds, request.prompt]), [[3, ''], [1, '']]);

  dropdown('pelican.benchmark')!.props.onChange('candy');
  assert.equal(dropdown('pelican.fingerprint.rounds'), undefined);
  await submit();
  assert.equal('fingerprintRounds' in requests[2], false);
  assert.ok(requests[2].prompt.length > 0);
});

// 指纹检测时 prompt 也是空串，不能因此把“自定义但还没填”的题目认成指纹检测。
test('an empty custom prompt is never mistaken for the fingerprint check', () => {
  assert.equal(pelicanBenchmark(''), 'custom');
});

// 只有排第一才显示绿色；参考库没有的模型只能说“无法比对”，说成“不一致”会冤枉中转站。
test('only a first-place match is shown as passed, and an unknown model is not reported as a mismatch', () => {
  const h = loadFingerprint(async () => report(1));
  // 渲染结果卡片，取出颜色样式和全部文字，方便断言。
  const view = (value: CodexPelicanFingerprint) => {
    const root = h.exports.PelicanFingerprint({ state: { report: value, error: null, loading: false, retry() {} } }) as Element;
    return { tone: root.props.className as string, text: JSON.stringify(elements(root).map((node) => node.props.children)) };
  };
  h.render(() => null);
  assert.match(view(report(1)).tone, /score-passed/);
  assert.match(view(report(1)).text, /claimedMatch/);
  assert.match(view(report(1)).text, /87\.3/);
  for (const [rank, key] of [[4, 'claimedRank'], [null, 'claimedUnknown']] as const) {
    assert.match(view(report(rank)).tone, /score-partial/);
    assert.match(view(report(rank)).text, new RegExp(key));
  }
  assert.match(view(report(1, null)).text, /rankOnly/);
});

// 评分依赖完整回复；重测后旧请求可能晚到，必须丢弃；下载参考数据失败要能原地重试，不重新消耗额度。
test('scoring waits for the reply, ignores stale responses and can be retried after a failure', async (t) => {
  const calls: ReturnType<typeof deferred<CodexPelicanFingerprint>>[] = [];
  const h = loadFingerprint(() => { const call = deferred<CodexPelicanFingerprint>(); calls.push(call); return call.promise; });
  t.after(h.unmount);
  let ready = false;
  let current = item;
  h.render(() => h.exports.usePelicanFingerprint(batch, current, ready));
  assert.equal(calls.length, 0);

  ready = true;
  assert.equal(h.flush().loading, true);
  calls[0].reject(new Error('offline'));
  await settlePromises();
  assert.equal(h.flush().error, 'offline');

  h.flush().retry();
  assert.equal(h.flush().loading, true);
  // 用户重测后完成时间变化，第二次请求晚到的结果必须丢弃。
  current = { ...item, finishedAt: 2 };
  h.flush();
  calls[1].resolve(report(9));
  calls[2].resolve(report(1));
  await settlePromises();
  assert.equal(calls.length, 3);
  assert.equal(h.flush().report.claimed.rank, 1);
});
