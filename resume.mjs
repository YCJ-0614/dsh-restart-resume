/**
 * resume.mjs —— 重启续接的纯逻辑程序。
 *
 * 这一层只做四件事，不碰任何 Harness 包，所以可以用普通 node 直接跑、直接测：
 *   1. 待续记录的原子落盘 / 读回（坏 JSON、过期、已投递都要能分辨）；
 *   2. 通过 DSH 的 schedule 服务创建 / 撤销一次性提醒（重启后仍会投递的载体）；
 *   3. 构造送回会话的 user 消息；
 *   4. 写一份能查现场的诊断日志。
 *
 * 为什么用 schedule 而不是只靠 agent.followup：
 *   followup 要求目标会话此刻已经是 live agent；而重启后插件可能比会话恢复先加载，
 *   也可能用户很久不打开那个会话。schedule 是持久化提醒，到点由 DSH 自己投递，
 *   不依赖插件的加载时机。followup 保留为 schedule 不可用时的兜底。
 */

import { appendFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** 待续记录版本号；格式变了就 bump，老记录直接作废。 */
export const RECORD_VERSION = 1;

/** 会话 id 白名单：只让像会话 id 的字符串进入比较，不拼进任何路径。 */
const SESSION_ID = /^(?!.*\.\.)[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/;

/** 判断一个值是否像合法的会话 id。 */
export function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** 待续记录默认保留时长（小时），超过就不再投递。 */
export const DEFAULT_TTL_HOURS = 24;

/** 一次性提醒的默认标题。 */
export const SCHEDULE_TITLE = 'DSH 重启后续接任务';

/** DSH home：优先宿主环境变量，回落 ~/.dsh。 */
export function homeRoot(env = process.env) {
  const configured = env?.DSH_HOME;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  return join(homedir(), '.dsh');
}

/** 待续文件的绝对路径。 */
export function pendingPath(config, env = process.env) {
  const file =
    typeof config?.pendingFile === 'string' && config.pendingFile.trim().length > 0
      ? config.pendingFile.trim()
      : 'dsh-restart-resume-pending.json';
  if (isAbsolute(file)) return file;
  return join(homeRoot(env), file);
}

/** 诊断日志：宿主 console 看不到时，这是唯一能查的现场。 */
export function journal(message, env = process.env) {
  try {
    appendFileSync(
      join(homeRoot(env), 'dsh-restart-resume.log'),
      '[' + new Date().toISOString() + '] ' + String(message) + '\n',
      'utf8',
    );
  } catch {
    /* 日志写不进去不影响主流程 */
  }
}

/** 原子落盘：先写临时文件再 rename，避免重启恰好发生在写文件的中间。 */
export function writePending(config, record, env = process.env) {
  const path = pendingPath(config, env);
  const temp = path + '.tmp-' + process.pid;
  writeFileSync(temp, JSON.stringify(record, null, 2), 'utf8');
  renameSync(temp, path);
  return path;
}

/**
 * 读取待续记录。
 *
 * 关键点：**「文件不存在」和「文件坏了」必须分开**。
 * 以前两者都 return null，坏文件会被当成"没有待续任务"，重启后静默不投递——踩过。
 *
 * @returns {{ record: object|null, reason: 'ok'|'missing'|'parse-error'|'invalid'|'expired' }}
 */
export function readPending(config, options = {}, env = process.env) {
  const path = pendingPath(config, env);
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { record: null, reason: 'missing' };
    }
    return { record: null, reason: 'parse-error' };
  }

  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { record: null, reason: 'parse-error' };
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { record: null, reason: 'invalid' };
  }
  if (value.version !== RECORD_VERSION) return { record: null, reason: 'invalid' };
  if (typeof value.sessionId !== 'string' || !SESSION_ID.test(value.sessionId)) {
    return { record: null, reason: 'invalid' };
  }
  if (typeof value.instruction !== 'string' || value.instruction.trim().length === 0) {
    return { record: null, reason: 'invalid' };
  }

  const ttlHours = Number.isFinite(options.ttlHours) ? options.ttlHours : DEFAULT_TTL_HOURS;
  const createdAt = Number(value.createdAt);
  if (Number.isFinite(createdAt) && Date.now() - createdAt > ttlHours * 3600 * 1000) {
    return { record: value, reason: 'expired' };
  }

  return {
    record: {
      ...value,
      status: value.status === 'delivered' ? 'delivered' : 'armed',
      scheduleId: typeof value.scheduleId === 'string' && value.scheduleId.length > 0 ? value.scheduleId : '',
    },
    reason: 'ok',
  };
}

/** 删除待续文件；删不掉就留着，最多重复一条续接指令。 */
export function clearPending(config, env = process.env) {
  try {
    unlinkSync(pendingPath(config, env));
  } catch {
    /* ignore */
  }
}

/**
 * 构造送回会话的用户消息。
 *
 * 与 dsh-functions 内置的「加载功能」同一套形状：role=user、source.kind=user，
 * 否则 agent 不会把它当成用户输入接收。
 */
export function resumeMessage(instruction) {
  return {
    id: 'restart-resume-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    role: 'user',
    content: [{ type: 'text', text: String(instruction) }],
    source: { kind: 'user' },
  };
}

/** 创建一次性提醒；返回 scheduleId，失败时抛错（由调用方决定降级还是中止）。 */
export async function createResumeSchedule(scheduleService, sessionId, instruction, delaySeconds) {
  if (scheduleService === undefined || scheduleService === null || typeof scheduleService.create !== 'function') {
    throw new Error('schedule 服务不可用');
  }
  const record = await scheduleService.create(sessionId, {
    title: SCHEDULE_TITLE,
    prompt: String(instruction),
    after_seconds: Math.max(1, Math.round(delaySeconds)),
  });
  const id = record?.id;
  if (typeof id !== 'string' || id.length === 0) throw new Error('schedule.create 没有返回 id');
  return id;
}

/** 撤销提醒；失败只返回 false，不抛（撤销是清理动作，不值得中断主流程）。 */
export async function cancelResumeSchedule(scheduleService, sessionId, scheduleId) {
  if (scheduleService === undefined || scheduleService === null || typeof scheduleService.delete !== 'function') {
    return false;
  }
  if (typeof scheduleId !== 'string' || scheduleId.length === 0) return false;
  try {
    await scheduleService.delete({ sessionId, id: scheduleId });
    return true;
  } catch {
    return false;
  }
}

/**
 * 查一个提醒还在不在排期里。
 * 不在 = 已经投递（一次性提醒投递后失效）或被手动删除，可以清理待续记录。
 * 查询失败时返回 undefined（不知道），调用方不要据此误判。
 */
export async function scheduleStillPending(scheduleService, sessionId, scheduleId) {
  if (scheduleService === undefined || scheduleService === null || typeof scheduleService.list !== 'function') {
    return undefined;
  }
  if (typeof scheduleId !== 'string' || scheduleId.length === 0) return undefined;
  try {
    const records = await scheduleService.list({ sessionId });
    if (!Array.isArray(records)) return undefined;
    return records.some((item) => String(item?.id ?? '') === scheduleId);
  } catch {
    return undefined;
  }
}
