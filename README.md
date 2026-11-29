# 重启后续接任务（dsh-restart-resume）

任务改到宿主侧、必须重启 DSH 才能继续时，让 agent 自己调用一个工具：它会保存一条「重启后要做什么」的续接提示词，**直接由插件自带的助手重启 DSH**（不依赖 dsh-functions，也不需要点任何按钮），并在重启后把提示词送回**同一个会话**，agent 从那里接着干。

## 为什么需要这个插件

DSH 的「重启」本质上是用脱离进程树的助手强杀整个应用进程树后重新拉起（Windows 上是 `taskkill /T /F`）。代价是：所有会话和任务都被终止，重启本身不保留任何"继续任务"的能力，所以重启后会话通常停在「本轮运行失败 INTERRUPTED」。

这个插件补上后半截：把续接提示词存进 DSH 的持久化提醒（schedule），重启后由 DSH 自己把提示词投递回会话，任务自动接上。

## 依赖

- DSH 自带的 `tools`、`agents`、`schedule` 服务。`schedule` 缺失时降级为 `agent.followup` 兜底。
- `dsh-functions` **不是必需**：插件自带重启助手（`restart-helper.mjs`），默认直接重启。装了 dsh-functions 时也可以把 `restartDriver` 设成 `dsh-functions` 用它的实现；`auto` 模式下内置失败会自动回退到它。
- 平台：Windows 桌面版完整支持；其它桌面平台会明确拒绝，不假装重启。CLI / headless 走本进程重启路径。

## 安装

已发布到 npm：[`dsh-restart-resume`](https://www.npmjs.com/package/dsh-restart-resume)

在 DSH 里装成 bundle，两种方式任选：

```bash
# A. 命令行：装进 profile（等价于在 profile 目录执行 pnpm add）
dsh plugin --profile desktop add dsh-restart-resume
#    装完再把 "dsh-restart-resume" 加进
#    $DSH_HOME/profiles/desktop/package.json 的 dsh.profile.bundles

# B. 让 Agent 用插件管理器安装（依赖和 bundles 注册一起完成）
plugin_manager install_bundle target="dsh-restart-resume"
```

或先从 npm 取到本地再装：

```bash
npm install -g dsh-restart-resume
```

### 从源码（develop 用）

```bash
git clone https://github.com/YCJ-0614/dsh-restart-resume.git
```

然后在 DSH profile 里把该目录作为 bundle 装上：`plugin_manager install_bundle`，target 指向它的绝对路径。

宿主半边改动需要**重启 DSH** 才生效（这是装插件本身的一次性重启；之后的任务重启由本插件自动完成）。

## 用法

agent 在判断"必须重启 DSH 才能继续"时调用工具 `restart_dsh_and_continue`：

```json
{
  "instruction": "宿主侧插件已改完。重启后继续：重新加载 dsh-xxx 并验证功能栏出现新条目，然后完成剩余的自检。",
  "sessionId": "可选：要续接的会话 id，不传用当前会话"
}
```

`instruction` 是重启后送回会话的提示词，要写清楚从哪一步继续、目标是什么。调用后本轮就停下，不要再输出长篇总结。

插件还会往系统提示里注册一段 `restart-resume:tool-guide`：明确告诉 agent 工具表里有 `restart_dsh_and_continue`、什么场景该用、参数怎么写。只注册工具不注入这段说明时，agent 往往不会主动想到它——`systemPrompt` 服务不可用时这段会自动跳过，只记一行日志。

## 三步数据流

```
agent 调用工具
  → schedule.create(sessionId, { prompt: instruction, title, after_seconds: 45 })   // 主路径：持久化提醒
  → writePending({ sessionId, instruction, scheduleId, status: 'armed' })          // 原子落盘
  → scheduleDirectRestart()  或  ctx.functions.execute('restart-dsh')             // 插件自带助手 / dsh-functions 回退
  ─────────────────────────── DSH 重启 ───────────────────────────
  → schedule 到点把提示词投递回同一会话（主路径，不依赖插件加载时机）
  → 插件 apply 读回记录：有 scheduleId 就完全信任 schedule，从不 followup
                        无 scheduleId（历史降级记录）才用 agent.followup 兜底
```

## 配置（`cordis.patch.yml`）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `restartDriver` | `auto` | 重启来源：`auto`（内置优先，失败回退 dsh-functions）/ `builtin` / `dsh-functions` |
| `resumeAfterSeconds` | `45` | 一次性提醒在重启后多少秒投递；重启典型 15–25 秒，留缓冲 |
| `resumeDelayMs` | `1500` | schedule 不可用时，兜底 followup 前延迟多少毫秒 |
| `pendingTtlHours` | `24` | 待续记录保留多少小时；超过清理、不再投递 |
| `pendingFile` | `dsh-restart-resume-pending.json` | 待续记录文件；相对路径基于 `DSH_HOME` |
| `dryRun` | `false` | 演练：只落盘，不创建提醒、不触发重启 |

## 自检

不真重启，用真 cordis 覆盖落盘、schedule 创建、回滚、投递、降级和 dryRun：

```bash
ELECTRON_RUN_AS_NODE=1 "E:/DeepSeekHarness/DeepSeek Harness.exe" test/selftest.mjs
```

## 排查

出问题先看三份日志：

- `DSH_HOME/dsh-restart-resume.log`：插件自己的现场记录（apply 读到什么、schedule 状态、followup 结果、用了内置还是回退）。
- `DSH_HOME/dsh-restart-resume-restart.log`：**内置**重启助手的日志（有没有真的强杀 + 拉起新进程）。
- `DSH_HOME/dsh-functions-restart.log`：只有走 dsh-functions 回退时才看这份。

常见情况：

| 现象 | 含义 |
| --- | --- |
| pending 文件还在，日志 `schedule ... stillPending=true` | 提醒还没到点，等着就行 |
| pending 文件还在，日志 `pending 文件存在但 JSON 解析失败` | 文件被外部改坏了；删掉它即可，插件不会误投递 |
| 重启后什么也没发生 | 看 `dsh-restart-resume-restart.log` 有没有 `已拉起 ... pid=`；没有说明重启助手被进程树带走了 |
| 日志 `tool: 内置重启 mode=... started=true` | 走的是插件自带实现，成功排定 |
| 日志 `tool: restart-dsh 回退返回 ...` | 内置不可用，自动回退到了 dsh-functions |
| 日志 `apply: 已注册 systemPrompt 使用说明` | 使用说明已注入，agent 应该知道何时调用工具 |
| 日志 `信任 schedule 主路径，本进程不投递` | scheduleId 存在，插件主动跳过 followup，这是防重复投递的正常路径 |
| 会话里出现两条「继续」 | 旧版本的竞态：schedule 和 followup 都投递了。已修复为二者互斥；若仍出现，检查日志里有没有 `跳过 followup（避免与 schedule 重复）` |

## 边界

- 强杀重启会结束所有会话和任务；只有调用工具时落盘的这一条续接提示词会跨重启保留。
- 重启后 DSH 是否自动打开该会话由外壳决定；`schedule` 的持久化提醒会在会话可用时投递。
- 主路径与兜底互斥：有 scheduleId 时完全信任 schedule，插件的 followup 一律跳过；只有 schedule 创建失败的历史记录（无 scheduleId）才走 followup。改这个是因为重启瞬间 schedule 状态常查不到（`stillPending=undefined`），旧逻辑误判为"不知道"就启动兜底，和到点的 schedule 一起投出两条重复消息。
- 查不到 schedule 状态时保留落盘文件，不误删——等 schedule 自己投递；下一次启动再确认清理。
- 落盘文件里的 `instruction` 是 agent 自己写的内容，本插件原样送回，不解释、不执行。

## License

MIT
