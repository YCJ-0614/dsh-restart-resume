/**
 * restart-direct.mjs —— 插件自带的重启实现，不依赖 dsh-functions。
 *
 * 手法与 dsh-functions 的 restart.js 一致：spawn 一个脱离应用进程树的助手，
 * 由它在延时后强杀整棵进程树并重新拉起。区别只是这里由本插件自己发起，
 * 所以即使没装 dsh-functions，重启也能工作。
 *
 * 平台：
 *   - Windows 桌面版：完整支持（taskkill /T /F + 重新拉起 + 叫窗口）。
 *   - 其它桌面平台：明确不支持，返回 unsupported，不假装重启。
 *   - CLI / headless：本进程退出后按同样命令重新拉起。
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

/** 与插件同目录的重启助手。 */
const HELPER_PATH = fileURLToPath(new URL('./restart-helper.mjs', import.meta.url));

/** 默认参数；profile 里的 config 可以覆盖。 */
const DEFAULTS = {
  initialDelayMs: 900,
  graceMs: 800,
  pollMs: 250,
  waitExitMs: 30000,
  waitPortMs: 15000,
  guardDelayMs: 70000,
  focusNudge: true,
  focusWaitMs: 45000,
};

/** 桌面端的整树关闭目前只在 Windows 上实现。 */
export function isDesktopRestartSupported(platform = process.platform) {
  return platform === 'win32';
}

/**
 * 本进程跑在哪种形态里。
 * 判据与 dsh-functions 相同：IPC 通道是桌面壳的硬信号，argv 里的桌面入口是软信号。
 */
export function detectMode() {
  const argvText = process.argv.join(' ');
  const hasIpc = typeof process.send === 'function' && process.connected === true;
  const desktopEntry = argvText.includes('dsh-desktop-host');
  const desktopShell = hasIpc || desktopEntry;
  const base = {
    platform: process.platform,
    hasIpc,
    desktopEntry,
    pid: process.pid,
    ppid: process.ppid,
    execPath: process.execPath,
  };
  if (desktopShell && !isDesktopRestartSupported(process.platform)) {
    return { ...base, mode: 'unsupported', desktopEntry: true };
  }
  return { ...base, mode: desktopShell ? 'desktop' : 'cli' };
}

/** 当前 Web 端口：从 webServer 服务推，拿不到返回 0（助手会按固定延时兜底）。 */
export function webPortOf(ctx) {
  try {
    const server = ctx.get('webServer');
    if (server === undefined || server === null) return 0;
    if (typeof server.getOrigin === 'function') {
      const origin = String(server.getOrigin());
      const parsed = new URL(origin);
      const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
      if (Number.isSafeInteger(port) && port > 0 && port < 65536) return port;
    }
    const raw = Number(server.port);
    if (Number.isSafeInteger(raw) && raw > 0 && raw < 65536) return raw;
  } catch {
    return 0;
  }
  return 0;
}

/** 助手日志路径：优先 config.restartLogPath，其次 DSH_HOME，最后 tmpdir。 */
export function restartLogPath(opts, env = process.env) {
  if (typeof opts?.restartLogPath === 'string' && opts.restartLogPath.trim().length > 0) {
    return opts.restartLogPath.trim();
  }
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0) {
    return join(env.DSH_HOME, 'dsh-restart-resume-restart.log');
  }
  if (typeof env.USERPROFILE === 'string' && env.USERPROFILE.length > 0) {
    return join(env.USERPROFILE, '.dsh', 'dsh-restart-resume-restart.log');
  }
  try {
    return join(tmpdir(), 'dsh-restart-resume-restart.log');
  } catch {
    return '';
  }
}

/** 组装助手 payload；单独导出是为了自检能验形状。 */
export function buildRestartPayload(ctx, opts, mode) {
  const settings = { ...DEFAULTS, ...(typeof opts === 'object' && opts !== null ? opts : {}) };
  const logPath = restartLogPath(settings);
  return mode.mode === 'desktop'
    ? {
        mode: 'desktop',
        appPid: mode.ppid,
        appExec: mode.execPath,
        port: webPortOf(ctx),
        initialDelayMs: settings.initialDelayMs,
        graceMs: settings.graceMs,
        pollMs: settings.pollMs,
        waitExitMs: settings.waitExitMs,
        waitPortMs: settings.waitPortMs,
        guardDelayMs: settings.guardDelayMs,
        focusNudge: settings.focusNudge,
        focusWaitMs: settings.focusWaitMs,
        logPath,
      }
    : {
        mode: 'cli',
        pid: mode.pid,
        execPath: mode.execPath,
        argv: process.argv.slice(1),
        cwd: process.cwd(),
        initialDelayMs: settings.initialDelayMs,
        pollMs: settings.pollMs,
        waitExitMs: settings.waitExitMs,
        logPath,
      };
}

/**
 * 起一个脱离应用进程树的重启助手。
 * @returns {{ payload: object, started: boolean, mode: string }}
 */
export async function scheduleDirectRestart(ctx, opts = {}) {
  const mode = detectMode();
  if (mode.mode === 'unsupported') {
    return { payload: null, started: false, mode: mode.mode, reason: '一键重启目前只支持 Windows 桌面版（当前平台：' + mode.platform + '）' };
  }
  const payload = buildRestartPayload(ctx, opts, mode);
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const outer = spawn(process.execPath, [HELPER_PATH, '--outer', JSON.stringify(payload)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: process.cwd(),
    env,
  });
  outer.unref();

  // spawn 的失败是异步 'error' 事件，不等就会变成「提示已排定重启，然后什么都没发生」。
  const started = await new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    outer.once('error', () => done(false));
    outer.once('exit', (code) => done(code === 0));
    setTimeout(() => done(true), 3000);
  });

  return { payload, started, mode: mode.mode };
}
