/**
 * dsh-restart-resume 自检 —— 只需要真 cordis，不需要 DSH 在跑，也不会真的重启。
 *
 *   ELECTRON_RUN_AS_NODE=1 "E:/DeepSeekHarness/DeepSeek Harness.exe" test/selftest.mjs
 *
 * 覆盖：
 *   1. resume.mjs 纯逻辑：读写往返、坏 JSON、字段非法、过期；
 *   2. 工具：创建 schedule → 落盘 → 调用 restart-dsh；
 *   3. 回滚：restart-dsh 失败时撤销 schedule 并清理落盘；
 *   4. 重启后：schedule 已投递 → 清理记录，不重复 followup；
 *   4.1 schedule 状态查不到时也不走 followup，避免双投；
 *   5. 降级：没有 scheduleId 时用 followup 兜底投递；
 *   6. dryRun 不创建 schedule、不触发重启。
 */

import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const require = createRequire(join(ROOT, 'package.json'));

let failures = 0;
const check = (name, ok, extra = '') => {
  if (ok) console.log('  ok  ' + name);
  else {
    failures += 1;
    console.log('  XX  ' + name + (extra === '' ? '' : ' -- ' + extra));
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 真 cordis：装过就从依赖解析；跑在 DSH 里就从应用包解析。 */
const cordisCandidates = [
  '@deepseek-ai/cordis',
  'cordis',
  join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'cordis'),
];
let cordis = null;
let cordisError = '';
for (const candidate of cordisCandidates) {
  try {
    const isPath = candidate.includes(':') || candidate.includes('\\') || candidate.includes('/');
    const mod = require(isPath ? candidate : require.resolve(candidate));
    const value = mod && typeof mod.Context === 'function' ? mod : mod?.default ?? mod;
    if (typeof value.Context !== 'function') throw new Error('这个包里没有 Context');
    cordis = value;
    break;
  } catch (error) {
    cordisError = String(error?.message ?? error);
  }
}
if (cordis === null) {
  console.log('  XX  拿不到真 cordis：' + cordisError);
  process.exit(1);
}

const plugin = await import(pathToFileURL(join(ROOT, 'index.js')).href);
const resume = await import(pathToFileURL(join(ROOT, 'resume.mjs')).href);
const restartDirect = await import(pathToFileURL(join(ROOT, 'restart-direct.mjs')).href);
const tempHome = mkdtempSync(join(tmpdir(), 'restart-resume-'));
process.env.DSH_HOME = tempHome;

console.log('dsh-restart-resume 自检\n');

console.log('0 插件形状');
check('导出 apply / inject / TOOL_NAME', typeof plugin.apply === 'function' && Array.isArray(plugin.inject) && typeof plugin.TOOL_NAME === 'string');
check('inject 含 tools / agents', ['tools', 'agents'].every((x) => plugin.inject.includes(x)));
check('不再强制依赖 functions', !plugin.inject.includes('functions'));
{
  // 回归护栏：import 丢了时 auto 模式会抛 ReferenceError 再被 catch 吞掉，
  // 表现为静默回退 dsh-functions、内置重启永远不生效（踩过）。
  const indexSource = readFileSync(join(ROOT, 'index.js'), 'utf8');
  check('index.js 导入了内置重启', indexSource.includes("from './restart-direct.mjs'"));
  check('工具描述不再写「通过 dsh-functions」', !indexSource.includes('通过 dsh-functions 的「重启 DSH」功能自动重启'));
}

console.log('0.1 内置重启的纯函数形状');
{
  const mode = restartDirect.detectMode();
  check('detectMode 返回已知模式', ['desktop', 'cli', 'unsupported'].includes(mode.mode));
  check('detectMode 带 pid/execPath', Number.isSafeInteger(mode.pid) && typeof mode.execPath === 'string');
  const desktop = restartDirect.buildRestartPayload({ get: () => undefined }, {}, { mode: 'desktop', ppid: 1234, execPath: 'E:/x/y.exe' });
  check('desktop payload 用父进程 pid', desktop.mode === 'desktop' && desktop.appPid === 1234 && desktop.appExec === 'E:/x/y.exe');
  check('desktop payload 带延时与日志路径', Number.isFinite(desktop.initialDelayMs) && typeof desktop.logPath === 'string');
  const cli = restartDirect.buildRestartPayload({ get: () => undefined }, {}, { mode: 'cli', pid: 9, execPath: 'node' });
  check('CLI payload 带 argv/cwd', cli.mode === 'cli' && Array.isArray(cli.argv) && typeof cli.cwd === 'string');
}

const pendingFile = 'pending.json';
const config = { resumeDelayMs: 20, resumeAfterSeconds: 45, pendingTtlHours: 24, pendingFile, dryRun: false, restartDriver: 'dsh-functions' };
const pendingPath = join(tempHome, pendingFile);

console.log('1 resume.mjs 纯逻辑');
{
  await resume.writePending(config, { version: 1, sessionId: 'session-abc', instruction: '继续 A', scheduleId: '', status: 'armed', createdAt: Date.now() });
  const { record, reason } = resume.readPending(config, { ttlHours: 24 });
  check('写入后能原样读回', reason === 'ok' && record.sessionId === 'session-abc' && record.instruction === '继续 A');
  check('status 默认 armed', record.status === 'armed');
  resume.clearPending(config);
  check('清理后读到 missing', resume.readPending(config, { ttlHours: 24 }).reason === 'missing');

  writeFileSync(pendingPath, '{ "version": 1, "sessionId": "x", "instruction": "a\\d" }', 'utf8');
  const broken = resume.readPending(config, { ttlHours: 24 });
  check('坏 JSON 返回 parse-error', broken.reason === 'parse-error');
  check('坏 JSON 保留原文件', existsSync(pendingPath));

  writeFileSync(pendingPath, JSON.stringify({ version: 1, sessionId: '../evil', instruction: 'x', createdAt: Date.now() }), 'utf8');
  check('非法 sessionId 返回 invalid', resume.readPending(config, { ttlHours: 24 }).reason === 'invalid');

  writeFileSync(pendingPath, JSON.stringify({ version: 1, sessionId: 'session-old', instruction: 'x', createdAt: Date.now() - 25 * 3600 * 1000 }), 'utf8');
  check('超过 TTL 返回 expired', resume.readPending(config, { ttlHours: 24 }).reason === 'expired');
  rmSync(pendingPath, { force: true });
}

/** 造一个 cordis Context：工具注册表 + functions + agents + schedule。 */
function newContext({ functions = true, schedule = true } = {}) {
  const ctx = new cordis.Context();
  const tools = new Map();
  let executeCalls = 0;
  let restartShouldFail = false;
  const schedules = new Map();
  let scheduleSeq = 0;
  let scheduleCreateCalls = 0;
  let scheduleDeleteCalls = 0;
  const registeredAgents = [];

  ctx.provide('tools', {
    register(definition) {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  });
  ctx.provide('agents', {
    list: () => registeredAgents,
    get: (id) => registeredAgents.find((a) => a.id === id),
  });
  const sections = [];
  ctx.provide('systemPrompt', {
    section(section) {
      sections.push(section);
      return () => {};
    },
    getSectionOrder() {
      return 90;
    },
  });
  if (functions) {
    ctx.provide('functions', {
      async execute(id, context) {
        executeCalls += 1;
        if (restartShouldFail) return { ok: false, error: 'restart-dsh 模拟失败' };
        return { ok: true, result: { scheduled: true, id, sessionId: context.sessionId } };
      },
    });
  }
  if (schedule) {
    ctx.provide('schedule', {
      async create(sessionId, request) {
        scheduleCreateCalls += 1;
        const id = 'sched-' + ++scheduleSeq;
        schedules.set(id, { id, sessionId, ...request });
        return { id, kind: 'after', title: request.title, prompt: request.prompt, afterSeconds: request.after_seconds, scheduledAt: new Date().toISOString() };
      },
      async list(request) {
        return [...schedules.values()].filter((s) => s.sessionId === request.sessionId);
      },
      async delete(request) {
        scheduleDeleteCalls += 1;
        return { id: request.id, deleted: schedules.delete(request.id) };
      },
    });
  }
  return {
    ctx,
    tools,
    schedules,
    sections,
    get executeCalls() { return executeCalls; },
    get scheduleCreateCalls() { return scheduleCreateCalls; },
    get scheduleDeleteCalls() { return scheduleDeleteCalls; },
    setRestartShouldFail(v) { restartShouldFail = v; },
    registeredAgents,
  };
}

console.log('2 工具：创建 schedule → 落盘 → 触发 restart-dsh');
{
  const app = newContext();
  await app.ctx.plugin(plugin, config);
  await sleep(30);
  check('工具已注册', app.tools.has(plugin.TOOL_NAME));
  check(
    '注册了 systemPrompt 使用说明',
    app.sections.some(
      (s) => s.name === 'restart-resume:tool-guide' && String(s.text).includes('restart_dsh_and_continue'),
    ),
  );
  const tool = app.tools.get(plugin.TOOL_NAME);
  const result = JSON.parse(await tool.execute({ instruction: '继续把 TODO 改完' }, { agent: { id: 'session-abc' } }));
  check('工具返回成功', result.ok === true && result.scheduled === true);
  check('创建了 schedule', app.scheduleCreateCalls === 1 && app.schedules.size === 1);
  check('schedule 绑对了会话', [...app.schedules.values()][0]?.sessionId === 'session-abc');
  const record = JSON.parse(readFileSync(pendingPath, 'utf8'));
  check('落盘含 scheduleId', record.scheduleId === 'sched-1' && record.sessionId === 'session-abc');
  check('触发了 restart-dsh', app.executeCalls === 1);
  await (app.ctx.dispose ? app.ctx.dispose() : Promise.resolve());
}

console.log('3 回滚：restart-dsh 失败 → 撤销 schedule 并清理');
{
  rmSync(pendingPath, { force: true });
  const app = newContext();
  await app.ctx.plugin(plugin, config);
  await sleep(30);
  app.setRestartShouldFail(true);
  const tool = app.tools.get(plugin.TOOL_NAME);
  let threw = false;
  try {
    await tool.execute({ instruction: '测试回滚' }, { agent: { id: 'session-rollback' } });
  } catch (error) {
    threw = /restart-dsh/.test(String(error?.message ?? ''));
  }
  check('restart-dsh 失败时抛错', threw);
  check('撤销了 schedule', app.scheduleDeleteCalls >= 1 && app.schedules.size === 0);
  check('清理了落盘', !existsSync(pendingPath));
  await (app.ctx.dispose ? app.ctx.dispose() : Promise.resolve());
}

console.log('4 重启后：schedule 已投递 → 清理记录，不重复 followup');
{
  rmSync(pendingPath, { force: true });
  const app = newContext();
  // 模拟「重启前建过 schedule，重启后它已投递（列表里没有）」
  writeFileSync(pendingPath, JSON.stringify({ version: 1, sessionId: 'session-abc', instruction: '继续', scheduleId: 'sched-gone', status: 'armed', createdAt: Date.now() }), 'utf8');
  const messages = [];
  const agent = { id: 'session-abc', followup: (m) => messages.push(m) };
  app.registeredAgents.push(agent);
  await app.ctx.plugin(plugin, config);
  // 重启后会话恢复：agent/created 会触发，这是以前重复投递的入口。
  app.ctx.emit('agent/created', { agent });
  await sleep(150);
  check('没有重复 followup', messages.length === 0);
  check('清理了已投递的记录', !existsSync(pendingPath));
  await (app.ctx.dispose ? app.ctx.dispose() : Promise.resolve());
}

console.log('4.1 schedule 状态查不到（undefined）时也不重复投递');
{
  rmSync(pendingPath, { force: true });
  const app = newContext();
  // schedule.list 抛错 → scheduleStillPending 返回 undefined → 旧逻辑会启动兜底造成重复
  const original = app.ctx.get('schedule');
  original.list = async () => { throw new Error('schedule 服务未就绪'); };
  writeFileSync(pendingPath, JSON.stringify({ version: 1, sessionId: 'session-unk', instruction: '继续未知态', scheduleId: 'sched-unk', status: 'armed', createdAt: Date.now() }), 'utf8');
  const messages = [];
  const agent = { id: 'session-unk', followup: (m) => messages.push(m) };
  app.registeredAgents.push(agent);
  await app.ctx.plugin(plugin, config);
  app.ctx.emit('agent/created', { agent });
  await sleep(250);
  check('状态未知时没有 followup 重复投递', messages.length === 0);
  check('状态未知时保留落盘（不误删，等 schedule 自己投递）', existsSync(pendingPath));
  await (app.ctx.dispose ? app.ctx.dispose() : Promise.resolve());
}

console.log('5 降级：没有 scheduleId → followup 兜底投递');
{
  rmSync(pendingPath, { force: true });
  const app = newContext({ schedule: false });
  writeFileSync(pendingPath, JSON.stringify({ version: 1, sessionId: 'session-fb', instruction: '兜底继续', scheduleId: '', status: 'armed', createdAt: Date.now() }), 'utf8');
  const messages = [];
  app.registeredAgents.push({ id: 'session-fb', followup: (m) => messages.push(m) });
  await app.ctx.plugin(plugin, config);
  await sleep(250);
  check('兜底收到续接消息', messages.length === 1);
  check('消息是 user 且内容正确', messages[0]?.role === 'user' && messages[0]?.content?.[0]?.text === '兜底继续');
  check('投递后清掉落盘', !existsSync(pendingPath));
  await (app.ctx.dispose ? app.ctx.dispose() : Promise.resolve());
}

console.log('6 dryRun 不创建 schedule、不重启');
{
  rmSync(pendingPath, { force: true });
  const app = newContext();
  await app.ctx.plugin(plugin, { ...config, dryRun: true });
  await sleep(30);
  const tool = app.tools.get(plugin.TOOL_NAME);
  const result = JSON.parse(await tool.execute({ instruction: '演练' }, { agent: { id: 'session-dry' } }));
  check('dryRun 标记', result.dryRun === true && result.ok === true);
  check('没有创建 schedule', app.scheduleCreateCalls === 0);
  check('没有调用 restart-dsh', app.executeCalls === 0);
  check('仍然落盘', existsSync(pendingPath));
  await (app.ctx.dispose ? app.ctx.dispose() : Promise.resolve());
}

rmSync(tempHome, { recursive: true, force: true });

console.log('\n' + (failures === 0 ? '全部通过' : failures + ' 项失败'));
process.exit(failures === 0 ? 0 : 1);
