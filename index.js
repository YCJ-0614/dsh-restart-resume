/**
 * dsh-restart-resume —— 任务需要重启 DSH 时，自动重启并在重启后把续接提示词送回会话。
 *
 * 背景：dsh-functions 0.4.0 起内置了「重启 DSH」（功能 id `restart-dsh`），
 * 它用脱离进程树的助手强杀整个应用进程树后重新拉起（Windows 上是
 * taskkill /T /F）。代价是：所有会话、所有正在跑的任务都会被终止，
 * 重启本身不保留任何「继续任务」的能力。
 *
 * 这个插件补上后半截。它给 agent 一个工具 `restart_dsh_and_continue`：
 *
 *   1. agent 在改完宿主侧代码、判断必须重启才能继续时调用它，并写明
 *      「重启后要做什么」的续接提示词；
 *   2. 工具先通过 DSH 的 schedule 服务创建一条一次性提醒（持久化，重启后仍会投递），
 *      再把 { sessionId, instruction, scheduleId } 原子落盘，最后调用
 *      dsh-functions 的 restart-dsh 排定重启；
 *   3. 重启后：schedule 到点把提示词投递回同一会话（主路径）；
 *      插件自己读回待续记录做两件事——确认 schedule 是否已投递（清账），
 *      以及 schedule 不可用时用 agent.followup 兜底投递。
 *
 * 为什么主路径是 schedule 而不是 followup：
 *   followup 要求目标会话此刻已经是 live agent。重启后插件可能比会话恢复先加载，
 *   也可能用户很久不打开那个会话。schedule 是持久化提醒，不依赖插件加载时机。
 *
 * 设计取舍：
 *   - 落盘用 JSON 文件而不是内存：强杀会清掉所有内存状态，文件才能跨重启。
 *   - 先建 schedule 再落盘再重启：任何一步失败都回滚，不留半截状态。
 *   - 主路径与兜底互斥：有 scheduleId 时一律不 followup，避免重启瞬间状态查不到时双投。
 */

import {
  clearPending,
  createResumeSchedule,
  cancelResumeSchedule,
  isValidSessionId,
  journal,
  pendingPath,
  readPending,
  resumeMessage,
  scheduleStillPending,
  writePending,
  RECORD_VERSION,
} from './resume.mjs';
import { scheduleDirectRestart } from './restart-direct.mjs';

/**
 * 依赖 agent 工具服务与会话注册表。
 *
 * `agents` 必须写进 inject：Cordis 里没注入就访问 `ctx.agents` 会直接抛
 * 「cannot get property agents without inject」，而可选链 `?.` 拦不住 getter 抛错——
 * 那样 apply 时的会话扫描会被 catch 静默吞掉，pending 永远送不出去（实测踩过）。
 * `functions` 与 `schedule` 都用 ctx.get 可选访问：内置重启不依赖 dsh-functions，
 * schedule 缺失时降级为 followup 兜底，别让插件整个不激活。
 */
export const inject = ['tools', 'agents'];

/** 工具名：agent 显式调用，避免任何"误判需要重启"的自动行为。 */
export const TOOL_NAME = 'restart_dsh_and_continue';

const DEFAULTS = {
  /** 兜底 followup 前延迟多久，给 agent 初始化留时间。 */
  resumeDelayMs: 1500,
  /** 一次性提醒在重启后多少秒投递（重启典型 15–25 秒）。 */
  resumeAfterSeconds: 45,
  /** 待续记录保留多久；超过就不再投递。 */
  pendingTtlHours: 24,
  /** 落盘文件名；相对路径基于 DSH_HOME。 */
  pendingFile: 'dsh-restart-resume-pending.json',
  /** 演练：只落盘并返回计划，不真的重启。 */
  dryRun: false,
  /** 内置重启助手：动手前的延时（给 HTTP 响应回到界面）。 */
  initialDelayMs: 900,
  /** 桌面端温柔关的宽限（外壳会拦下关闭，通常无效）。 */
  graceMs: 800,
  /** 助手轮询间隔。 */
  pollMs: 250,
  /** 等旧进程彻底退出的上限。 */
  waitExitMs: 30000,
  /** 等端口放开的上限。 */
  waitPortMs: 15000,
  /** 安全网开始接管的延时。 */
  guardDelayMs: 70000,
  /** 拉起后是否把窗口叫到前台。 */
  focusNudge: true,
  /** 叫窗口前最多等多久。 */
  focusWaitMs: 45000,
  /** 内置重启助手的日志路径；空串时按 DSH_HOME 推。 */
  restartLogPath: '',
  /** 重启来源：auto（内置优先，失败回退 dsh-functions）/ builtin / dsh-functions。 */
  restartDriver: 'auto',
};

/** 归一化 config：坏值各自回落，不影响别的字段。 */
function settings(config) {
  const raw = config !== null && typeof config === 'object' ? config : {};
  const number = (value, fallback, min, max) => {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  };
  return {
    resumeDelayMs: number(raw.resumeDelayMs, DEFAULTS.resumeDelayMs, 0, 60_000),
    resumeAfterSeconds: number(raw.resumeAfterSeconds, DEFAULTS.resumeAfterSeconds, 5, 600),
    pendingTtlHours: number(raw.pendingTtlHours, DEFAULTS.pendingTtlHours, 1, 24 * 30),
    pendingFile:
      typeof raw.pendingFile === 'string' && raw.pendingFile.trim().length > 0
        ? raw.pendingFile.trim()
        : DEFAULTS.pendingFile,
    dryRun: raw.dryRun === true,
    initialDelayMs: number(raw.initialDelayMs, DEFAULTS.initialDelayMs, 0, 60_000),
    graceMs: number(raw.graceMs, DEFAULTS.graceMs, 0, 60_000),
    pollMs: Math.max(50, number(raw.pollMs, DEFAULTS.pollMs, 50, 5000)),
    waitExitMs: number(raw.waitExitMs, DEFAULTS.waitExitMs, 1000, 300_000),
    waitPortMs: number(raw.waitPortMs, DEFAULTS.waitPortMs, 0, 300_000),
    guardDelayMs: number(raw.guardDelayMs, DEFAULTS.guardDelayMs, 1000, 600_000),
    focusNudge: raw.focusNudge !== false,
    focusWaitMs: number(raw.focusWaitMs, DEFAULTS.focusWaitMs, 0, 300_000),
    restartLogPath:
      typeof raw.restartLogPath === 'string' && raw.restartLogPath.trim().length > 0
        ? raw.restartLogPath.trim()
        : DEFAULTS.restartLogPath,
    restartDriver:
      raw.restartDriver === 'builtin' || raw.restartDriver === 'dsh-functions'
        ? raw.restartDriver
        : 'auto',
  };
}

function info(ctx, message) {
  try {
    ctx.logger?.info?.(message);
  } catch {
    console.info('[restart-resume]', message);
  }
}
function warn(ctx, message) {
  try {
    ctx.logger?.warn?.(message);
  } catch {
    console.warn('[restart-resume]', message);
  }
}

/**
 * 插件体。
 * @param ctx cordis 上下文
 * @param config 本行 patch 的 config
 */
export function apply(ctx, config = {}) {
  const opts = settings(config);
  /** 本次进程已经送过的会话，避免同一条记录被多个入口重复送。 */
  const delivered = new Set();

  const scheduleService = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('schedule') : undefined;
    } catch {
      return undefined;
    }
  };
  const agentsService = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
    } catch {
      return undefined;
    }
  };

  // 系统提示注入：工具表里虽然有这个工具，但 agent 未必知道「什么时候」该用它。
  // 少了这一层，任务里它可能自己拼重启命令、让用户去点界面，或者干脆卡住不动（实测踩过）。
  const systemPrompt = (() => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined;
    } catch {
      return undefined;
    }
  })();
  if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.section === 'function') {
    const orderOf = (name, fallback) => {
      try {
        const value =
          typeof systemPrompt.getSectionOrder === 'function' ? systemPrompt.getSectionOrder(name) : NaN;
        return Number.isFinite(value) ? value : fallback;
      } catch {
        return fallback;
      }
    };
    ctx.effect(() =>
      systemPrompt.section({
        name: 'restart-resume:tool-guide',
        order: orderOf('DEPLOYMENT_PERSONA_SUFFIX', 90) + 3,
        interpolate: false,
        text: [
          '### 重启 DSH 并继续任务（dsh-restart-resume）',
          '',
          '你的工具表里有 `restart_dsh_and_continue`。任务进行中如果必须重启 DSH 才能继续（典型场景：你刚改了宿主侧插件代码、patch 配置，或装了需要重启才生效的东西），直接调用它，不要让用户去点界面按钮，也不要自己拼重启命令：',
          '',
          '- `instruction`：写清楚重启后从哪一步继续、目标是什么、当前进度和注意事项。重启后插件会把这段话原样送回当前会话，你就从那里接着做。',
          '- `sessionId`：可省略，默认当前会话。',
          '',
          '调用后本轮立即停止输出，不要再调用其它工具，等重启完成和续接提示词回来。',
        ].join('\n'),
      }),
    );
    journal('apply: 已注册 systemPrompt 使用说明');
  } else {
    journal('apply: systemPrompt 不可用，跳过使用说明注入');
  }

  const readResult = readPending(opts, { ttlHours: opts.pendingTtlHours });
  let pending = readResult.record;
  const reason = readResult.reason;

  if (reason === 'missing') {
    // 正常：没有待续任务
  } else if (reason === 'parse-error') {
    journal(`apply: pending 文件存在但 JSON 解析失败，保留原文件供排查：${pendingPath(opts)}`);
    warn(ctx, '待续文件解析失败，详见 DSH_HOME/dsh-restart-resume.log');
  } else if (reason === 'invalid') {
    journal(`apply: pending 记录字段非法，已清理：${pendingPath(opts)}`);
    clearPending(opts);
  } else if (reason === 'expired') {
    journal(`apply: pending 记录已过期，已清理：session=${String(pending?.sessionId ?? '')}`);
    clearPending(opts);
  } else if (pending !== null) {
    journal(
      `apply: 发现待续 session=${pending.sessionId} status=${pending.status} ` +
        `scheduleId=${pending.scheduleId.length > 0 ? pending.scheduleId : '(none)'}`,
    );
  }

  /** 把一个 agent 变成待续目标；重复调用只送一次。 */
  const deliverTo = (agent) => {
    if (pending === null || agent === null || agent === undefined) return;
    // 互斥规则：有 scheduleId 时投递归 schedule 主路径，本进程绝不 followup。
    // 这一道闸口同时挡住 agent/created 和兜底轮询，是防重复的核心。
    if (pending.scheduleId.length > 0) {
      journal(`deliver: 会话 ${String(agent.id ?? '')} 有 scheduleId，跳过 followup（避免与 schedule 重复）`);
      return;
    }
    const id = String(agent.id ?? '');
    if (id !== pending.sessionId || delivered.has(id)) return;
    if (typeof agent.followup !== 'function') {
      journal(`deliver: agent ${id} 没有 followup`);
      warn(ctx, `会话 ${id} 没有 followup，无法送续接指令`);
      return;
    }
    delivered.add(id);
    journal(`deliver: 兜底命中会话 ${id}，${opts.resumeDelayMs}ms 后投递`);
    const instruction = pending.instruction;
    const timer = setTimeout(() => {
      try {
        agent.followup(resumeMessage(instruction));
        journal(`deliver: 兜底投递成功 ${id}，清理落盘`);
        info(ctx, `已把续接指令送回会话 ${id}`);
        clearPending(opts);
        pending = null;
      } catch (error) {
        journal(`deliver: 兜底投递失败 ${id}: ${error?.message ?? String(error)}`);
        warn(ctx, `送续接指令失败：${error?.message ?? String(error)}`);
        delivered.delete(id);
      }
    }, opts.resumeDelayMs);
    if (typeof timer.unref === 'function') timer.unref();
  };

  /** 扫描现有会话，命中就兜底投递；返回是否已经处理完。 */
  const scanExisting = () => {
    if (pending === null) return true;
    try {
      const list = agentsService()?.list?.() ?? [];
      journal(
        `scan: agents=${Array.isArray(list) ? list.length : 'not-array'} ` +
          `ids=${(Array.isArray(list) ? list : []).map((a) => String(a?.id ?? '')).join(',')}`,
      );
      for (const agent of list) {
        deliverTo(agent);
        if (pending === null || delivered.size > 0) return true;
      }
    } catch (error) {
      journal(`scan: 失败 ${error?.message ?? String(error)}`);
      warn(ctx, `扫描现有会话失败：${error?.message ?? String(error)}`);
    }
    return pending === null || delivered.size > 0;
  };

  /** 启动兜底轮询：2 秒一次，最多 10 分钟。 */
  const startFallbackPolling = () => {
    if (!scanExisting()) {
      let ticks = 0;
      const maxTicks = 300;
      const tick = () => {
        if (pending === null || delivered.size > 0 || ticks >= maxTicks) {
          journal(
            `scan: 停止（pending=${pending === null ? 'none' : 'kept'}, ` +
              `delivered=${delivered.size}, ticks=${ticks}）`,
          );
          return;
        }
        ticks += 1;
        const timer = setTimeout(() => {
          if (!scanExisting()) tick();
        }, 2000);
        if (typeof timer.unref === 'function') timer.unref();
      };
      tick();
    }
  };

  // 重启后的处置：主路径与兜底互斥，绝不并行竞速。
  //
  // 实测踩过的坑：schedule 建好后重启，本进程查它的状态返回 undefined
  // （schedule 服务刚起来还没就绪，或 list 形状对不上），旧逻辑把"查不到"
  // 当成"不知道"就启动了 followup 兜底。结果 schedule 到点投一条、followup
  // 又投一条，用户收到两条重复的续接指令。
  //
  // 新规则：只要落盘记录里有 scheduleId，就完全信任 schedule，本进程一律不
  // 走 followup——哪怕查不到状态。查不到只影响"什么时候清理落盘"，不影响投递。
  // followup 只服务于没有 scheduleId 的历史记录（schedule 创建失败时落盘的）。
  if (pending !== null) {
    if (pending.status === 'delivered') {
      journal(`apply: 记录已是 delivered，清理落盘：${pending.sessionId}`);
      clearPending(opts);
      pending = null;
    } else if (pending.scheduleId.length > 0) {
      const record = pending;
      void (async () => {
        const still = await scheduleStillPending(scheduleService(), record.sessionId, record.scheduleId);
        journal(`apply: schedule ${record.scheduleId} stillPending=${String(still)}`);
        if (still === false) {
          journal('apply: schedule 已投递或已失效，仅清理落盘（投递由 schedule 负责，不重复发送）');
          clearPending(opts);
          pending = null;
        } else {
          // true = 还在排期，等它到点投递；undefined = 查不到，也不插手。
          journal('apply: 信任 schedule 主路径，本进程不投递，等待 schedule 到点');
        }
      })();
    } else {
      journal('apply: 没有 scheduleId（历史降级记录），启动 followup 兜底');
      startFallbackPolling();
    }
  }

  // agent/created 入口同样受互斥规则约束：有 scheduleId 时 deliverTo 会自己跳过。
  ctx.on('agent/created', ({ agent }) => {
    journal(`event: agent/created ${String(agent?.id ?? '')}`);
    deliverTo(agent);
  });

  // ---------------------------------------------------------------- 工具

  ctx.tools.register({
    name: TOOL_NAME,
    description:
      '当任务必须重启 DSH 才能继续时（例如改了宿主侧插件代码、patch 配置），调用此工具：' +
      '它会把你写的续接提示词保存下来，由插件自带的助手直接重启 DSH（不需要点任何按钮，也不依赖 dsh-functions），' +
      '重启后在同一个会话里把提示词送回来，让你接着做未完成的任务。' +
      '只在确实需要重启时调用；instruction 要写清楚重启后从哪一步继续、目标是什么。' +
      '调用后本轮就停下来，不要再调用其它工具或输出长篇总结。',
    parameters: {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          minLength: 1,
          description: '重启后送回当前会话的续接提示词。写清要继续做什么、当前进度和注意事项。',
        },
        sessionId: {
          type: 'string',
          description: '可选。要续接的会话 id；不传时用当前调用工具的会话。',
        },
      },
      required: ['instruction'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: String(result) }],
    },
    async execute(args, exec) {
      const instruction = typeof args?.instruction === 'string' ? args.instruction.trim() : '';
      if (instruction.length === 0) throw new Error('instruction 不能为空：请写明重启后要继续做什么。');

      const fromTool = String(exec?.agent?.id ?? '');
      const requested = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
      const sessionId = requested !== '' ? requested : fromTool;
      if (!isValidSessionId(sessionId)) {
        throw new Error('无法确定续接的会话：请在 sessionId 里显式给出一个合法的会话 id。');
      }

      // 先清掉旧记录，避免同一会话堆多条续接、或旧 schedule 误投递。
      const previous = readPending(opts, { ttlHours: opts.pendingTtlHours });
      if (previous.record !== null) {
        await cancelResumeSchedule(scheduleService(), previous.record.sessionId, previous.record.scheduleId);
        clearPending(opts);
        journal(`tool: 清理旧待续记录 session=${previous.record.sessionId}`);
      }

      // 主路径：持久化提醒。创建失败就降级为 followup 兜底，不阻塞重启。
      let scheduleId = '';
      if (!opts.dryRun) {
        try {
          scheduleId = await createResumeSchedule(
            scheduleService(),
            sessionId,
            instruction,
            opts.resumeAfterSeconds,
          );
          journal(`tool: schedule 已创建 id=${scheduleId}，${opts.resumeAfterSeconds}s 后投递`);
        } catch (error) {
          journal(`tool: schedule 创建失败，降级为 followup 兜底：${error?.message ?? String(error)}`);
          warn(ctx, `schedule 不可用，改用 followup 兜底：${error?.message ?? String(error)}`);
        }
      }

      const record = {
        version: RECORD_VERSION,
        sessionId,
        instruction,
        scheduleId,
        status: 'armed',
        createdAt: Date.now(),
      };
      const path = writePending(opts, record);
      journal(`tool: 落盘 ${path} session=${sessionId} scheduleId=${scheduleId || '(none)'} dryRun=${opts.dryRun}`);
      info(ctx, `待续任务已落盘：${path}（会话 ${sessionId}）`);

      if (opts.dryRun) {
        return JSON.stringify({
          ok: true,
          dryRun: true,
          sessionId,
          scheduleId,
          path,
          message: '演练模式：已保存续接提示词，没有真的重启。去掉 dryRun 后才会触发 restart-dsh。',
        });
      }

      // 重启：优先插件自带的实现（不依赖 dsh-functions），失败再回退到它的 restart-dsh。
      const rollback = async (reason) => {
        await cancelResumeSchedule(scheduleService(), sessionId, scheduleId);
        clearPending(opts);
        pending = null;
        journal(`tool: 回滚（${reason}）`);
      };

      let restarted = false;
      let restartDriver = '';
      if (opts.restartDriver !== 'dsh-functions') {
        try {
          const direct = await scheduleDirectRestart(ctx, opts);
          journal(`tool: 内置重启 mode=${direct.mode} started=${String(direct.started)}`);
          if (direct.started === true) {
            restarted = true;
            restartDriver = 'builtin';
          } else if (direct.mode === 'unsupported') {
            journal(`tool: 内置重启不支持当前平台：${direct.reason ?? ''}`);
          }
        } catch (error) {
          journal(`tool: 内置重启抛错 ${error?.message ?? String(error)}`);
        }
      }

      if (!restarted && opts.restartDriver !== 'builtin') {
        const functions = (() => {
          try {
            return typeof ctx.get === 'function' ? ctx.get('functions') : undefined;
          } catch {
            return undefined;
          }
        })();
        if (functions === null || functions === undefined || typeof functions.execute !== 'function') {
          await rollback('没有可用的重启实现');
          throw new Error('重启失败：内置重启不可用，且 dsh-functions 没有加载。');
        }
        let outcome;
        try {
          outcome = await functions.execute('restart-dsh', { sessionId });
          journal(`tool: restart-dsh 回退返回 ${JSON.stringify(outcome)}`);
        } catch (error) {
          journal(`tool: restart-dsh 回退抛错 ${error?.message ?? String(error)}`);
          await rollback('restart-dsh 抛错');
          throw new Error('调用 restart-dsh 失败：' + (error?.message ?? String(error)));
        }
        if (outcome?.ok !== true) {
          journal(`tool: restart-dsh 回退未成功 ${String(outcome?.error ?? '未知错误')}`);
          await rollback('restart-dsh 未成功');
          throw new Error('调用 restart-dsh 失败：' + String(outcome?.error ?? '未知错误'));
        }
        restarted = true;
        restartDriver = 'dsh-functions';
      }

      if (!restarted) {
        await rollback('没有可用的重启实现');
        throw new Error('重启失败：没有可用的重启实现（restartDriver=' + opts.restartDriver + '）。');
      }

      return JSON.stringify({
        ok: true,
        sessionId,
        scheduled: true,
        scheduleId,
        driver: restartDriver,
        message:
          '已保存续接提示词并排定重启。DSH 会在几秒后自动关闭并重新打开；' +
          '重启后本插件会把提示词送回同一个会话，你从那里继续。现在请停止输出。',
        path,
      });
    },
  });

  info(
    ctx,
    `工具 ${TOOL_NAME} 已注册；resumeAfterSeconds=${opts.resumeAfterSeconds}, dryRun=${opts.dryRun}`,
  );
}
