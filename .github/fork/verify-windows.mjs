/**
 * 在真实的 Windows 上检查安装好的软件（由 fork-windows.yml 和 fork-verify.yml 调用）。
 *
 * 检查内容：
 * 1. 带代理的授权窗口能打开、页面确实经过代理、点关闭能关掉、关掉后能再开；
 *    HTTP 代理和带密码的 SOCKS5（不装内核）各测一遍。
 *    以前这里会白屏且关不掉，只有在真的 Windows 上才能重现。
 * 2. 同时打开多个登录窗口：先用软件自带的自检对本机假登录页开 3 个，检查上下两块都有内容、
 *    缩放后不错位、登录状态互不相通、回调被拦下、关闭后能再打开；再用真实命令经带密码的
 *    SOCKS5 开 3 个，检查每个窗口的浏览器都带着代理参数，资料不会出现在主界面能拿到的状态里。
 * 3. 共享号池能开始监听，外部请求能得到正确的拒绝。
 * 4. 开着登录窗口退出软件：正常退出不崩溃，没登录完的存成待授权账号，浏览器进程不残留。
 *
 * 前面没过也会接着做后面的，最后一起报：编译一次要四十分钟，一次多看到几个问题才划算。
 *
 * 做法：用 WebView2 的调试端口连上主界面，直接调用界面按钮所调用的命令。
 * 用法：node verify-windows.mjs <软件路径> <截图目录>
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [exe, shots] = process.argv.slice(2);
const DEBUG_PORT = 9222;
const PROXY_PORT = 18080;
const POOL_PORT = 45455;
const SOCKS_PORT = 18090;
const AUTH_TITLE = /codex|oauth/i;

/** 等待若干毫秒。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 反复检查直到得到结果；超时就报错，说明在等什么。 */
async function until(what, check, seconds = 30) {
  for (let i = 0; i < seconds * 2; i += 1) {
    const value = await check();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`等待超时：${what}`);
}

/** 执行一段 PowerShell 并返回输出。 */
const powershell = (script) => execFileSync('pwsh', ['-NoProfile', '-Command', script], { encoding: 'utf8' });

/** 截取整个屏幕。 */
function screenshot(name) {
  powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $m = [System.Drawing.Bitmap]::new($b.Width, $b.Height)
    [System.Drawing.Graphics]::FromImage($m).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $m.Save('${path.join(shots, name)}')
    # 缩小后的预览直接打进日志，不下载附件也能看到
    $s = [System.Drawing.Bitmap]::new($m, [System.Drawing.Size]::new(900, [int](900 * $b.Height / $b.Width)))
    $s.Save('${path.join(shots, name)}.jpg', [System.Drawing.Imaging.ImageFormat]::Jpeg)`);
  const file = `${path.join(shots, name)}.jpg`;
  const text = fs.readFileSync(file).toString('base64');
  for (let i = 0; i * 2000 < text.length; i += 1) console.log(`PREVIEW ${name} ${i} ${text.slice(i * 2000, (i + 1) * 2000)}`);
  fs.rmSync(file);
}

/** 连不上调试端口时，输出能说明原因的信息。 */
async function diagnose() {
  const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`).then((r) => r.text()).catch((error) => String(error.cause ?? error));
  console.log('调试端口返回：', list.slice(0, 1500));
  console.log(powershell(`Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 9222,18080,45455 | Format-Table LocalAddress,LocalPort,OwningProcess | Out-String
    Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'" | Where-Object CommandLine -notmatch '--type=' | ForEach-Object { $_.CommandLine.Substring(0, [Math]::Min(1200, $_.CommandLine.Length)) }
    Get-ChildItem "$env:USERPROFILE\\.antigravity_cockpit\\logs" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1 | ForEach-Object { Get-Content $_.FullName -Tail 25 }`));
}

/** 列出软件当前可见的窗口；`close` 不为空时，向该窗口发送“点了关闭按钮”的消息。 */
function windows(pid, close = '') {
  const output = powershell(`Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr a, IntPtr b);
  public static List<string> List(uint pid, string close) {
    var r = new List<string>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) { var s = new StringBuilder(256); GetWindowText(h, s, 256); var t = s.ToString();
        if (t.Length > 0) { r.Add(t); if (t == close) PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); } }
      return true; }, IntPtr.Zero);
    return r; } }
'@
    [W]::List(${pid}, '${close.replaceAll("'", "''")}') | ConvertTo-Json -AsArray -Compress`);
  return JSON.parse(output.trim() || '[]');
}

/** 连接主界面的调试端口，返回“在页面里执行代码”的函数。 */
async function connect() {
  const page = await until('主界面启动', async () => {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return pages.find((item) => item.type === 'page' && /tauri/.test(item.url));
    } catch {
      return null;
    }
  }, 90);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const waiting = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  /** 执行一段代码；20 秒没结果按卡死处理，这正是以前白屏时的表现。 */
  return async (expression) => {
    id += 1;
    const current = id;
    const answer = new Promise((resolve) => { waiting.set(current, resolve); });
    socket.send(JSON.stringify({
      id: current, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
    const message = await Promise.race([answer, sleep(20_000).then(() => null)]);
    if (!message) throw new Error(`界面没有响应：${expression.slice(0, 80)}`);
    const { result, exceptionDetails } = message.result;
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? String(exceptionDetails.exception?.value));
    return result.value;
  };
}

/** 本地代理：记下浏览器要去哪里，再转发出去。 */
function startProxy(visited) {
  const server = http.createServer((request, response) => { visited.push(request.url); response.writeHead(502).end(); });
  server.on('connect', (request, client, head) => {
    visited.push(request.url);
    const [host, port] = request.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) => { server.listen(PROXY_PORT, '127.0.0.1', () => resolve(server)); });
}

/** 向共享号池发一个没有凭据的请求。 */
const askPool = () => new Promise((resolve, reject) => {
  https.get({ host: '127.0.0.1', port: POOL_PORT, path: '/v2/pool/snapshot', rejectUnauthorized: false,
    headers: { authorization: 'Bearer nobody' } }, (response) => {
    let body = '';
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, body }));
  }).on('error', reject);
});

/**
 * 占住登录回调用的 1455 端口，记下收到的内容。回调要在软件里拦下，授权码不能真的发出去。
 *
 * 浏览器收到跳转时可能先把连接建好、等确认后才发请求，被拦下后就是一个空连接，里面没有授权码，不算没拦住。
 */
async function watchCallback() {
  const received = { connections: 0, data: [] };
  const servers = [];
  // localhost 可能先解析成 IPv6
  for (const host of ['127.0.0.1', '::1']) {
    const server = net.createServer((socket) => {
      received.connections += 1;
      socket.on('data', (chunk) => { received.data.push(chunk.toString('latin1').split('\r\n')[0].slice(0, 80)); });
      socket.on('error', () => {});
    });
    await new Promise((resolve) => { server.once('error', resolve); server.listen(1455, host, resolve); });
    servers.push(server);
  }
  return { received, stop: () => servers.forEach((server) => server.close()) };
}

/**
 * 运行软件自带的登录窗口自检（`src-tauri/src/login_windows_smoke.rs`），不通过就抛错。
 *
 * 它有自己的隔离目录和程序标识，不读写真实数据；三个窗口都开着时会写一个标记文件，趁这时截图。
 */
async function verifyLoginWindows(hold = true) {
  const callback = hold ? await watchCallback() : { received: { connections: 0, data: [] }, stop: () => {} };
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'login-smoke-'));
  // 自检只认放了这个标记的空目录，防止误写到别的地方
  fs.writeFileSync(path.join(directory, 'frontend-smoke.allowed'), 'cockpit-frontend-smoke-v1');
  const child = spawn(exe, ['--login-windows-smoke-test', directory], {
    env: { ...process.env, COCKPIT_LOGIN_SMOKE_SCREENSHOT: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 崩溃原因只会写在这里
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  let code = null;
  child.on('exit', (value) => { code = value ?? -1; });
  /** 读自检写下的结果；还没写出来或正写到一半时为空。 */
  const evidence = () => { try { return JSON.parse(fs.readFileSync(path.join(directory, 'login-windows-evidence.json'), 'utf8')); } catch { return null; } };
  try {
    await until('登录窗口自检打开 3 个窗口', () => code !== null || fs.existsSync(path.join(directory, 'screenshot-now')), 120);
    if (code === null) screenshot('login-windows.png');
    await until('登录窗口自检结束', () => code !== null, 180);
  } finally {
    child.kill();
    await sleep(1500);
    callback.stop();
    console.log('登录窗口自检：', JSON.stringify(evidence(), null, 1));
    console.log(`登录窗口自检的输出（退出码 ${code}）：`, output.slice(-3000));
    console.log('1455 端口收到：', JSON.stringify(callback.received));
  }
  if (callback.received.data.length) throw new Error('登录网页真的访问了回调地址，没有拦住');
  if (code !== 0 || evidence()?.status !== 'Passed') throw new Error(`登录窗口自检没有通过，退出码 ${code}`);
}

/** 正在运行的网页控件浏览器进程的启动参数；`--type=` 的是它们的子进程，不算。 */
const browserCommandLines = () => JSON.parse(powershell(`@(Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' } | ForEach-Object CommandLine) | ConvertTo-Json -AsArray -Compress`).trim() || '[]');

/** 登录窗口的浏览器进程；它们的资料目录都在这个文件夹下。 */
const loginBrowsers = () => browserCommandLines().filter((line) => line.includes('oauth-proxy-webview'));

fs.mkdirSync(shots, { recursive: true });
let failure = null;
console.log('===== 重现崩溃');
await verifyLoginWindows(false).catch((error) => console.log(String(error)));
console.log('===== 正式检查');
await verifyLoginWindows().catch((error) => { failure = error; console.error(error); });
const visited = [];
const proxy = await startProxy(visited);
// 软件自己也会传浏览器参数，环境变量在某些 WebView2 版本里会被忽略，所以同时写进策略
powershell(`$k = 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments'
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -Path $k -Name '${path.basename(exe)}' -Value '--remote-debugging-port=${DEBUG_PORT}'`);
const app = spawn(exe, [], {
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT}` },
  stdio: 'ignore',
});
/** 软件的退出码；还在运行时为空。 */
let appCode = null;
app.on('exit', (value) => { appCode = value ?? -1; });
try {
  const evaluate = await connect();
  /** 调用后端命令，和界面按钮走的是同一条路。 */
  const invoke = (command, args = {}) => evaluate(
    `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`
    + '.catch((error) => { throw new Error(typeof error === "string" ? error : JSON.stringify(error)); })',
  );
  await until('界面显示出来', () => evaluate('document.querySelectorAll("nav button").length > 3'), 60);
  await sleep(3000);
  screenshot('launch.png');
  const menu = await evaluate('[...document.querySelectorAll("nav button")].map((b) => b.title).filter(Boolean).join(" | ")');
  console.log('菜单：', menu);

  // ── 带代理的授权窗口 ──
  const before = windows(app.pid);
  // 标题在加载过程中会变，所以每次都重新找
  const authWindow = () => windows(app.pid).find((name) => !before.includes(name) && AUTH_TITLE.test(name));
  const slowStats = path.join(shots, 'socks.json');
  const slow = spawn('python', ['-I', path.join(import.meta.dirname, 'slow_socks5.py'), String(SOCKS_PORT), '100', '70', slowStats, 'demo:secret'], { stdio: 'ignore' });
  /** SOCKS5 模拟代理收到过哪些目标。 */
  const socksTargets = () => { try { return Object.keys(JSON.parse(fs.readFileSync(slowStats, 'utf8'))); } catch { return []; } };
  const cases = [
    { name: 'HTTP 代理', url: `http://127.0.0.1:${PROXY_PORT}`, seen: () => visited.some((url) => url.startsWith('auth.openai.com')) },
    // 带密码的 SOCKS5，且没有安装代理内核；延迟和速度按普通收费代理模拟
    { name: '带密码的 SOCKS5', url: `socks5://demo:secret@127.0.0.1:${SOCKS_PORT}`, seen: () => socksTargets().includes('auth.openai.com') },
  ];
  await sleep(1500);
  await evaluate(`window.__TAURI_INTERNALS__.invoke('codex_oauth_login_start', { proxyUrl: 'socks5://demo:wrong@127.0.0.1:${SOCKS_PORT}', reauthAccountId: null, proxyResource: null })
    .then(() => { throw new Error('密码错误却没有报错'); }, (error) => { if (!String(error).includes('PROXY_AUTH_FAILED')) throw new Error(String(error)); })`);
  console.log('密码错误：当场报出');
  for (const [index, item] of cases.entries()) {
    const login = await invoke('codex_oauth_login_start', { proxyUrl: item.url, reauthAccountId: null, proxyResource: null });
    for (const round of [1, 2]) {
      const opened = Date.now();
      await invoke('codex_oauth_open_incognito_window', { authUrl: login.authUrl });
      await until(`${item.name} 第 ${round} 次打开授权窗口`, authWindow);
      await until(`${item.name} 授权页经过代理`, item.seen, 40);
      await until(`${item.name} 授权页加载完`, () => { const name = authWindow(); return name && !/加载|Loading/.test(name); }, 40);
      console.log(`${item.name} 第 ${round} 次：${((Date.now() - opened) / 1000).toFixed(1)} 秒加载完`);
      if (round === 1) screenshot(`auth-window-${index + 1}.png`);
      // 主界面仍有响应，说明没有互相卡死
      await evaluate('1 + 1');
      windows(app.pid, authWindow());
      await until(`${item.name} 第 ${round} 次关闭授权窗口`, () => !authWindow(), 10);
    }
    await invoke('codex_oauth_login_cancel', { loginId: login.loginId, source: 'ci' }).catch(() => {});
  }

  // ── 同时打开 3 个内置登录窗口，共用一个带密码的 SOCKS5 ──
  const socks = cases[1].url;
  // 前面单个窗口的浏览器要几秒才退干净，不等的话后面会数多
  await until('之前的授权窗口浏览器退出', () => loginBrowsers().length === 0, 40);
  await invoke('codex_login_windows_open', {
    proxySourceName: 'CI',
    items: [1, 2, 3].map((index) => ({
      clientId: String(index), proxy: { kind: 'url', url: socks }, saveAsPending: false,
      info: { account: `ci${index}@example.test`, password: 'ci-password', twoFactorSecret: 'JBSWY3DPEHPK3PXP' },
    })),
  });
  const sessions = await until('3 个登录窗口都在等待登录', async () => {
    const list = await invoke('codex_login_windows_list');
    if (list.some((session) => session.status === 'failed')) throw new Error(`登录窗口打开失败：${JSON.stringify(list)}`);
    return list.filter((session) => session.status === 'waiting').length === 3 && list;
  }, 90);
  const exposed = JSON.stringify(sessions);
  if (/ci-password|JBSWY3DP|demo|secret/.test(exposed)) throw new Error(`主界面能拿到的状态里有资料：${exposed}`);
  await until('3 个登录窗口都显示出来', () => windows(app.pid).filter((name) => /^Codex OAuth \d/.test(name)).length === 3, 20);
  // 每个窗口一个独立的浏览器进程，各有各的资料目录，都带着代理参数
  const browsers = loginBrowsers();
  const proxied = browsers.filter((line) => /--proxy-server=http:\/\/127\.0\.0\.1:\d+/.test(line));
  if (browsers.length !== 3 || proxied.length !== 3) {
    throw new Error(`登录窗口的浏览器应有 3 个且都带代理，实际 ${browsers.length} 个，带代理的 ${proxied.length} 个`);
  }
  await sleep(4000);
  screenshot('login-windows-proxied.png');
  // 主界面不能冒充资料栏
  await evaluate(`window.__TAURI_INTERNALS__.invoke('codex_login_bar_state')
    .then(() => { throw new Error('主界面拿到了登录资料'); }, (error) => { if (!String(error).includes('COMMAND_NOT_ALLOWED')) throw new Error(String(error)); })`);
  await invoke('codex_login_windows_cancel_all');
  await until('取消后登录窗口全部关闭', () => !windows(app.pid).some((name) => /^Codex OAuth \d/.test(name)), 20);
  await until('登录窗口的浏览器进程全部退出', () => loginBrowsers().length === 0, 40);
  await evaluate('1 + 1');
  console.log('3 个登录窗口：同时打开、都经过代理、能一起关闭');

  // ── 共享号池 ──
  const host = await invoke('codex_shared_pool_save_settings', {
    input: { enabled: true, port: POOL_PORT, name: 'CI', extraAddresses: [`127.0.0.1:${POOL_PORT}`] },
  });
  if (!host.running) throw new Error(`共享号池没有启动：${host.error}`);
  const answer = await askPool();
  if (answer.status !== 401 || !answer.body.includes('invalid_device')) throw new Error(`共享号池答复不对：${JSON.stringify(answer)}`);
  await evaluate(`(async () => {
    document.querySelector('nav button[title*="Codex API"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    document.querySelectorAll('button.filter-tab').forEach((b) => { if (b.querySelector('.lucide-share-2')) b.click(); });
    await new Promise((resolve) => setTimeout(resolve, 1500));
  })()`);
  screenshot('shared-pool.png');
  await invoke('codex_shared_pool_save_settings', { input: { enabled: false, port: POOL_PORT, name: 'CI', extraAddresses: [] } });
  console.log('共享号池：监听正常，未授权请求被拒绝');

  // ── 开着登录窗口退出软件 ──
  await invoke('codex_login_windows_open', {
    proxySourceName: 'CI',
    items: [1, 2].map((index) => ({
      clientId: `exit${index}`, proxy: { kind: 'url', url: socks }, saveAsPending: true,
      info: { account: `exit${index}@example.test`, password: 'ci-password' },
    })),
  });
  await until('退出前 2 个登录窗口都在等待登录', async () => (await invoke('codex_login_windows_list'))
    .filter((session) => session.status === 'waiting').length === 2, 60);
  // 退出后收不到答复，不等结果
  evaluate(`void window.__TAURI_INTERNALS__.invoke('handle_window_close', { action: 'quit', remember: false })`).catch(() => {});
  await until('软件退出', () => appCode !== null, 45);
  await until('退出后登录窗口的浏览器进程全部结束', () => loginBrowsers().length === 0, 40);
  slow.kill();
  const accounts = new DatabaseSync(path.join(os.homedir(), '.antigravity_cockpit', 'codex_accounts.sqlite'), { readOnly: true });
  const kept = accounts.prepare("SELECT count(*) AS count FROM summaries WHERE email LIKE 'exit%@example.test'").get().count;
  accounts.close();
  console.log(`开着登录窗口退出：退出码 ${appCode}，存成待授权账号 ${kept} 个`);
  if (appCode !== 0 || kept !== 2) throw new Error(`开着登录窗口退出不正常：退出码 ${appCode}，存下 ${kept} 个`);
} catch (error) {
  failure ??= error;
  console.error(error);
  screenshot('failure.png');
  await diagnose().catch((detail) => console.log('诊断失败：', detail));
  console.log('当前窗口：', windows(app.pid), '代理收到：', visited.slice(0, 10));
} finally {
  app.kill();
  proxy.close();
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
