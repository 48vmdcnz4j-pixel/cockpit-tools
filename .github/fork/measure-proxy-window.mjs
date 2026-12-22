/**
 * 在真实 Windows 上，用一个“慢代理”测量授权页多久能用、流量都去了哪里。
 *
 * 慢代理由 slow_socks5.py 模拟：来回 200 毫秒、每个连接约 70 KB/s，与用户实测的代理一致。
 * 内置窗口走完整链路：WebView2 → 本地 Mihomo 内核 → 带密码的 SOCKS5。
 * 同时测 Edge 无痕窗口。每种各测“软件现在的参数”和“关掉后台下载的参数”。
 * 用法：node measure-proxy-window.mjs <软件路径> <截图目录>
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [exe, shots] = process.argv.slice(2);
const SECONDS = 55;
const HERE = import.meta.dirname;
const DATA = path.join(process.env.LOCALAPPDATA, 'com.jlcodes.cockpit-tools');
const POLICY = 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
/** 关掉与登录无关的后台联网；不碰证书校验、沙箱等安全功能。 */
const QUIET = [
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
  '--disable-extensions', '--no-pings', '--disable-domain-reliability',
];

/** 等待若干毫秒。 */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** 执行一段 PowerShell。 */
const powershell = (script) => execFileSync('pwsh', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
/** 毫秒转成一位小数的秒。 */
const seconds = (ms) => (ms ? `${(ms / 1000).toFixed(1)}s` : '没完成');

/** 截屏并把缩小的预览打进日志。 */
function screenshot(name) {
  const file = path.join(shots, `${name}.jpg`);
  powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $m = [System.Drawing.Bitmap]::new($b.Width, $b.Height)
    [System.Drawing.Graphics]::FromImage($m).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    [System.Drawing.Bitmap]::new($m, [System.Drawing.Size]::new(900, [int](900 * $b.Height / $b.Width))).Save('${file}', [System.Drawing.Imaging.ImageFormat]::Jpeg)`);
  const text = fs.readFileSync(file).toString('base64');
  for (let i = 0; i * 2000 < text.length; i += 1) console.log(`PREVIEW ${name} ${i} ${text.slice(i * 2000, (i + 1) * 2000)}`);
}

/** 设置软件的 WebView2 附加参数；端口用 0，让每个浏览器进程各开各的调试端口。 */
const setPolicy = (args) => powershell(`New-Item -Path '${POLICY}' -Force | Out-Null
  Set-ItemProperty -Path '${POLICY}' -Name '${path.basename(exe)}' -Value '${['--remote-debugging-port=0', ...args].join(' ')}'`);

/** 从资料目录读出浏览器实际使用的调试端口。 */
async function debugPort(profile) {
  for (let i = 0; i < 120; i += 1) {
    try { return Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { await sleep(500); }
  }
  throw new Error(`没有找到调试端口：${profile}`);
}

/** 在页面里执行一段代码；连不上或超时返回空。 */
async function evaluate(port, match, expression, limit = 4000) {
  try {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.find((item) => item.type === 'page' && match.test(item.url));
    if (!page) return { pages: pages.map((item) => `${item.type} ${item.url.slice(0, 80)}`) };
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const message = await Promise.race([new Promise((resolve) => { socket.onmessage = ({ data }) => resolve(JSON.parse(data)); }), sleep(limit)]);
    socket.close();
    return { value: message?.result?.result?.value, error: message?.result?.exceptionDetails?.exception };
  } catch (error) { return { error: String(error) }; }
}

/** 启动一个慢代理，返回读取统计的函数。 */
function slowProxy(port, auth = '') {
  const file = path.join(shots, `proxy-${port}.json`);
  const child = spawn('python', ['-I', path.join(HERE, 'slow_socks5.py'), String(port), '100', '70', file, ...(auth ? [auth] : [])], { stdio: 'ignore' });
  return { stop: () => child.kill(), stats: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } } };
}

const PAGE = `(() => { const r = performance.getEntriesByType('resource'), n = performance.getEntriesByType('navigation')[0],
  p = performance.getEntriesByName('first-contentful-paint')[0];
  return { fcp: p?.startTime, load: n?.loadEventEnd, count: r.length, title: document.title, url: location.href.slice(0, 60),
    input: !!document.querySelector('input') }; })()`;

/** 持续观察一个授权页，最后打印结果。 */
async function watch(name, port, proxy) {
  const started = Date.now(); let last = null; let shown = null; let other = null;
  while (Date.now() - started < SECONDS * 1000) {
    await sleep(800);
    const { value, pages, error } = await evaluate(port, /openai/, PAGE);
    if (value) { last = value; if (value.input && !shown) shown = Date.now() - started; } else { other = pages ?? error; }
  }
  const rows = Object.entries(proxy.stats()).sort((a, b) => b[1].down - a[1].down);
  const isPage = ([host]) => /openai|oaistatic|chatgpt|cloudflare|statsig/.test(host);
  const sum = (list) => Math.round(list.reduce((total, [, item]) => total + item.down, 0) / 1024);
  console.log(`【${name}】输入框出现 ${seconds(shown)}  首次显示 ${seconds(last?.fcp)}  加载完 ${seconds(last?.load)}  资源 ${last?.count ?? 0} 个  `
    + `登录页流量 ${sum(rows.filter(isPage))} KB  后台流量 ${sum(rows.filter((row) => !isPage(row)))} KB  连接 ${rows.reduce((n, [, item]) => n + item.conns, 0)} 个`);
  if (!last) console.log('    没连上页面：', JSON.stringify(other));
  for (const [host, item] of rows.slice(0, 12)) console.log(`    ${Math.round(item.down / 1024)} KB  ${item.conns} 个连接  第 ${item.first} 秒  ${host}`);
}

/** 用软件自己的命令打开内置授权窗口并测量。 */
async function builtin(name, mainPort, proxyPort) {
  const proxy = slowProxy(proxyPort, 'demo:secret'); await sleep(1500);
  const invoke = async (command, args) => {
    const { value, error } = await evaluate(mainPort, /tauri/, `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}).then((v) => v ?? true, (e) => { throw e; })`, 60_000);
    if (error || value === undefined) throw new Error(`${command}: ${JSON.stringify(error)}`);
    return value;
  };
  const t = Date.now();
  const login = await invoke('codex_oauth_login_start', { proxyUrl: `socks5://demo:secret@127.0.0.1:${proxyPort}`, reauthAccountId: null, proxyResource: null });
  console.log(`${name}：准备代理用了 ${seconds(Date.now() - t)}`); const t2 = Date.now();
  await invoke('codex_oauth_open_incognito_window', { authUrl: login.authUrl });
  console.log(`${name}：打开窗口用了 ${seconds(Date.now() - t2)}`);
  const port = await debugPort(path.join(DATA, 'oauth-proxy-webview', login.loginId, 'EBWebView'));
  const timers = [8, 20, 45].map((s) => setTimeout(() => screenshot(`${name}-${s}s`), s * 1000));
  await watch(name, port, proxy); timers.forEach(clearTimeout);
  await invoke('codex_oauth_login_cancel', { loginId: login.loginId, source: 'ci' }).catch(() => {});
  proxy.stop();
}

/** 按软件的参数启动 Edge 无痕窗口并测量。 */
async function edge(name, proxyPort, extra) {
  const proxy = slowProxy(proxyPort); await sleep(1500);
  const profile = path.join(process.env.RUNNER_TEMP, `edge-${proxyPort}`);
  const child = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [`--user-data-dir=${profile}`, `--proxy-server=socks5://127.0.0.1:${proxyPort}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', ...extra,
    '--inprivate', '--new-window', 'https://auth.openai.com/log-in'], { stdio: 'ignore' });
  await watch(name, await debugPort(profile), proxy);
  child.kill(); proxy.stop();
}

fs.mkdirSync(shots, { recursive: true });
setPolicy([]);
const app = spawn(exe, [], { stdio: 'ignore' });
const mainPort = await debugPort(path.join(DATA, 'EBWebView'));
await sleep(8000);
await evaluate(mainPort, /tauri/, "window.__TAURI_INTERNALS__.invoke('codex_proxy_engine_install', { archivePath: null })", 20_000);
for (let i = 0; i < 90; i += 1) {
  const { value } = await evaluate(mainPort, /tauri/, "window.__TAURI_INTERNALS__.invoke('codex_proxy_engine_status')");
  if (value?.installed_version || value?.installedVersion) { console.log('内核已安装'); break; }
  if (i === 89) console.log('内核没装上：', JSON.stringify(value));
  await sleep(1000);
}
/** 两项同时测；其中一项失败不影响另一项的结果。 */
const both = async (...tasks) => { for (const r of await Promise.allSettled(tasks)) if (r.status === 'rejected') console.log('失败：', r.reason); };
await both(builtin('内置窗口-现在', mainPort, 18081), edge('Edge-现在', 18083, []));
setPolicy(QUIET);
await both(builtin('内置窗口-改进', mainPort, 18082), edge('Edge-改进', 18084, QUIET));
app.kill();
process.exit(0);
