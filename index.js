// llm-key-pool — DeepSeek Harness 插件：把多个已配置的模型路由（每个可以带自己的
// apiKeyEnv / 中转站）串成一个"号池"，每个号池注册成一条独立的 provider route。
// DSH 的每次模型请求都由它所在的号池决定发给哪个成员；某个成员额度用尽（5 小时
// 窗口 / 周额度 / 限流 / 密钥失效）时自动跳过它，过一段时间（或手动清零）再放回来。
//
// 多号池（本文件的主结构）：
//   一个插件实例可以同时挂 N 个号池，每个号池有自己的成员列表、自己的顺序、自己的
//   冷却账本。号池之间默认**互不干扰**：同一个上游 key 在 A 池被冷却，不影响 B 池
//   继续试它（因为要的是"多个独立的号池可以互相切换"）。想让两个池共享同一份冷却
//   真相时，把那个池的 shareCooldown 打开即可。
//
//   增删号池走 registerAdapter 的"一条路由一个句柄"，可以在 DSH 运行中即时生效，
//   不需要重启；号池定义落在 statePath 里，重启后照旧。
//
// 设计要点（都是实测约束，不是偏好）：
//
//   1. 只做"路由聚合"，不持有任何密钥。成员是 dsh 里已经存在的 provider route，
//      密钥由那个 route 自己的 apiKeyEnv 解析 —— 本插件不读、不存、不打印密钥。
//   2. 失败判定只看 finish 里的 failure.code / status，外加中转站常见的中英文
//      额度文案兜底；不解析正常响应内容。
//   3. 一次尝试里只要已经吐出过任何 chunk 就不再切换（半截内容收不回来），但照样
//      把该成员标记冷却 —— 最坏情况是"这一轮报一次错，下一轮自动好"。一个 chunk
//      都没吐就失败的，当场切下一个成员，用户看不到错误。
//   4. 冷却按"号池 + 密钥组"记账：同一个池里几个路由共用一个 key 时只冷却一次；
//      不同池之间默认各记各的。
//   5. 冷却状态落盘到 $DSH_HOME/llm-key-pool.json，重启 DSH 不会忘记。
//   6. 全部成员都冷却时，providerRetryPolicy 让 dsh-llm-retry 继续重试；冷却结束
//      后的下一次重试就会成功，用户不需要重发消息。

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_ALLOW_HOSTS,
  DEFAULT_INDEX_URL,
  checkUpdate,
  downloadVerified,
  installBundle,
  readVersionAt,
} from './updater.js'

export const name = 'llm-key-pool'
export const inject = ['llm']

const STATE_VERSION = 4
const DEFAULT_ROUTE = 'pool'
const DEFAULT_DISPLAY_NAME = '号池 1'
/**
 * 池对外宣告的模型编号。前端只看到这一个号；池内成员各自用自己真实的模型 id，
 * 换成员对上层透明。默认沿用 deepseek-v4.1-flash，老会话与默认模型配置不用改。
 */
const DEFAULT_PUBLIC_MODEL = 'deepseek-v4.1-flash'
const DEFAULT_PANEL_PORT = 4111
/** provider route 允许的字符：路由名会进设置页和 URL 之外的地方，保守一点。 */
const ROUTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** 失败类别 → 冷却时长表的键。 */
const KIND_KEYS = ['weekly', 'window', 'quota', 'rateLimit', 'auth', 'config', 'transient', 'other']

/** 思考档位的展示顺序（dsh 认的那一套）。 */
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * 算"已经给了用户内容"的分块类型。这些一旦发出去就收不回来，所以出现任何一个
 * 之后就不能再换成员；usage 之类的元数据不算。
 */
const CONTENT_CHUNKS = new Set(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end'])

/**
 * 把上游报的 usage 块和本地测到的时刻，折算成一行统计给 recordUsage。
 * 上游字段名照 DSH 的 TokenUsage：inputTokens / outputTokens / cacheReadTokens /
 * cacheWriteTokens；也兼容 uncachedInputTokens 那种已扣缓存的写法。
 * 没有任何 token 数时返回 undefined —— 宁可不显示，也不要在界面上写 0。
 */
function usageSample(usage, startedAt, firstChunkAt, endedAt) {
  if (usage === undefined || usage === null) return undefined
  const pick = (...names) => {
    for (const name of names) {
      const value = usage[name]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    }
    return 0
  }
  const input = pick('inputTokens', 'uncachedInputTokens', 'promptTokens', 'prompt_tokens')
  const output = pick('outputTokens', 'completionTokens', 'completion_tokens')
  const cacheRead = pick('cacheReadTokens', 'cachedInputTokens', 'cache_read_input_tokens')
  const cacheWrite = pick('cacheWriteTokens', 'cache_creation_input_tokens')
  if (input + output + cacheRead + cacheWrite === 0) return undefined
  const sample = { input, output, cacheRead, cacheWrite }
  // 生成速度只按"第一个字之后吐了多少"，输入处理时间不算进去。
  if (output > 0 && firstChunkAt > 0 && endedAt > firstChunkAt) {
    sample.decodeTokens = output
    sample.decodeMs = endedAt - firstChunkAt
  }
  // 首字延迟从发请求算到第一个内容块；一个字都没出来的那次没有意义，不记。
  if (firstChunkAt > 0) sample.firstChunkMs = firstChunkAt - startedAt
  return sample
}

// ---------- 失败对象规范化 ----------

/**
 * DSH 会话日志对失败对象是**白名单 + 严格类型**校验：只认
 * message / code / status / providerRetryAfterMs / requestId，多一个键就整条
 * 事件拒收；status 必须是 100..599 的整数，providerRetryAfterMs 必须是正有限
 * 数，其余一律非空字符串。号池把成员适配器的失败原样往上传，而成员可能是第三方
 * 适配器（pi-ai、中转站 SDK 等），它们的 failure 上常年挂着 `cause`、`error`、
 * `body`、`data`、`retryable` 这类额外字段 —— 一旦原样透传，上层写 llm/retry
 * 记录时就会抛 "carries non-JSON-serializable data"，整轮对话直接判死。
 *
 * 所以出口统一过这一道：只留合法字段，越界的丢掉，message/code 缺失或为空时
 * 补一个安全的默认值。返回的对象永远可以被 DSH 写进会话日志。
 *
 * @param {unknown} failure - 成员适配器给的失败原因（可能是任意形状）。
 * @param {object} [fallback] - 缺 message/code 时用的兜底文案与代号。
 * @returns {{message: string, code: string, status?: number, providerRetryAfterMs?: number, requestId?: string}}
 */
export function safeFailure(failure, fallback = {}) {
  const source = failure !== null && typeof failure === 'object' ? failure : {}
  const rawMessage = source.message
  const rawCode = source.code
  let message = typeof rawMessage === 'string' ? rawMessage : ''
  if (message.length === 0) {
    message = typeof fallback.message === 'string' && fallback.message.length > 0
      ? fallback.message
      : '号池成员返回了无法识别的失败原因'
  }
  let code = typeof rawCode === 'string' ? rawCode : ''
  if (code.length === 0) code = typeof fallback.code === 'string' && fallback.code.length > 0 ? fallback.code : 'UNKNOWN'

  const out = { message, code }
  const status = source.status
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) out.status = status
  const retryAfter = source.providerRetryAfterMs
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) out.providerRetryAfterMs = retryAfter
  const requestId = source.requestId
  if (typeof requestId === 'string' && requestId.length > 0) out.requestId = requestId
  return out
}

// ---------- 统计口径 ----------

/**
 * 本地日期键 YYYY-MM-DD。用本地时区而不是 UTC：用户看"今天消耗了多少"，
 * 指的是他这边的今天。UTC 会让凌晨八点前的那一段算到前一天去。
 */
function dayKey(at = Date.now()) {
  const date = new Date(at)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 小时槽键：epoch 小时序号。24 格就是最近 24 小时，天然对齐，不用记起始时刻。 */
function hourKey(at = Date.now()) {
  return Math.floor(at / 3_600_000)
}

/** 24 小时直方保留几格。 */
const BUCKET_HOURS = 24

/**
 * 一份干净的空统计。所有计数都从 0 起，界面据此判断"这条线还没跑过"，
 * 而不是拿 undefined 去猜。
 */
function blankStats() {
  return {
    // 累计（从装上那天起）
    requests: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ok: 0,
    fail: 0,
    // 最近一次的速度与首字延迟：历史平均会把"刚换号"的当下表现冲淡
    firstChunkMs: 0,
    decodeMs: 0,
    decodeTokens: 0,
    // 今日（按本地日期滚动，跨天自动归零）
    day: '',
    today: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ok: 0, fail: 0 },
    // 失败原因分布：kind → 次数
    causes: {},
    // 最近 24 小时的 token 直方：小时序号 → { in, out }
    buckets: {},
  }
}

/**
 * 把落盘里读到的（可能是旧版本写的、也可能是手改坏的）统计补成完整形状。
 * 缺的字段补默认值，坏的值当 0 —— 界面永远拿得到能算的形状。
 */
function normalizeStats(raw) {
  const stats = blankStats()
  if (raw === null || typeof raw !== 'object') return stats
  const num = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  for (const key of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite', 'ok', 'fail',
    'firstChunkMs', 'decodeMs', 'decodeTokens']) {
    stats[key] = num(raw[key])
  }
  if (typeof raw.day === 'string') stats.day = raw.day
  if (raw.today !== null && typeof raw.today === 'object') {
    for (const key of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite', 'ok', 'fail']) {
      stats.today[key] = num(raw.today[key])
    }
  }
  if (raw.causes !== null && typeof raw.causes === 'object') {
    for (const [kind, count] of Object.entries(raw.causes)) {
      if (typeof kind === 'string' && num(count) > 0) stats.causes[kind] = num(count)
    }
  }
  if (raw.buckets !== null && typeof raw.buckets === 'object') {
    for (const [slot, pair] of Object.entries(raw.buckets)) {
      const index = Number(slot)
      if (!Number.isFinite(index)) continue
      const input = num(pair?.in)
      const output = num(pair?.out)
      if (input + output === 0) continue
      stats.buckets[String(index)] = { in: input, out: output }
    }
  }
  return stats
}

/**
 * 跨天时把「今日」那一组清零。每次记账前调一次 —— 只在日期变了的时候动手，
 * 平时是读一次字符串比较，开销可以忽略。
 */
function rollDay(stats, at = Date.now()) {
  const today = dayKey(at)
  if (stats.day === today) return stats
  stats.day = today
  stats.today = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ok: 0, fail: 0 }
  return stats
}

/** 往直方里记一笔，顺手丢掉超过 24 小时的老格子，避免状态文件无限长。 */
function addBucket(stats, at, input, output) {
  const slot = hourKey(at)
  const key = String(slot)
  const pair = stats.buckets[key] ?? { in: 0, out: 0 }
  stats.buckets[key] = { in: pair.in + input, out: pair.out + output }
  const oldest = slot - BUCKET_HOURS + 1
  for (const existing of Object.keys(stats.buckets)) {
    if (Number(existing) < oldest) delete stats.buckets[existing]
  }
}

/** 一分钟错误率窗口。 */
const ERROR_RATE_WINDOW_MS = 60 * 1000
/**
 * 一分钟错误率至少要几个样本才启用判断。
 * 只跑过一两次就按错误率判死，会把一条刚起来的线误伤。
 */
const ERROR_RATE_MIN_SAMPLES = 3

/**
 * 各类失败默认容忍几次才冷却（照 LiteLLM 的 allowed_fails）。
 * 瞬时类和未知类给几次机会：一次网络抖动不该把一条好好的线停掉 15 秒。
 * 额度 / 限流 / 鉴权 / 配置四类为 0 —— 它们重试再多次也不会自己好，
 * 第一次就该换线。
 */
const DEFAULT_ALLOWED_FAILS = {
  weekly: 0,
  window: 0,
  quota: 0,
  rateLimit: 1,
  auth: 0,
  config: 0,
  transient: 2,
  other: 1,
}

/** 各类失败的默认冷却时长（毫秒）。 */const DEFAULT_COOLDOWN_MS = {
  weekly: 7 * 24 * 60 * 60 * 1000,
  window: 5 * 60 * 60 * 1000,
  quota: 5 * 60 * 60 * 1000,
  rateLimit: 3 * 60 * 1000,
  auth: 24 * 60 * 60 * 1000,
  config: 10 * 60 * 1000,
  transient: 15 * 1000,
  other: 30 * 1000,
}

/**
 * 额度类冷却：这几种失败意味着「上游不给额度了」，不是「这条线现在抖」。
 * 它们的恢复时刻只由上游决定，本地任何一次成功都推不翻它 —— 探针的小请求
 * 能穿过去，不代表正式请求也能穿过去（doubao 实测就是这样）。
 */
const QUOTA_KINDS = new Set(['weekly', 'window', 'quota'])

/**
 * 手动「检测」探针的输出上限。
 *
 * 不能再压到 8 —— 检测要验证思考强度，而思考模型会先把额度花在推理上：上限太低时
 * 推理还没吐完就被截断，上游一个字都回不来，于是被误判成「推理未生效(silent)」。
 * 64 是"够跑一小段推理、又不会真花钱"的折中；检测是手动点击且有 5 秒节流的低频操作。
 * 只想验连通性的场景由 maxTokens 之外的路径覆盖，不受影响。
 */
const PROBE_MAX_TOKENS = 64
/** 一次探针的最长等待，避免上游卡死时界面一直转圈。 */
const PROBE_TIMEOUT_MS = 30 * 1000
/** 探针结果在状态里保留多久；过期后界面不再显示旧结论。 */
const PROBE_RESULT_TTL_MS = 15 * 60 * 1000
/** 同一个成员两次探针之间的最小间隔，防止连点刷爆额度。 */
const PROBE_MIN_GAP_MS = 5 * 1000

/**
 * 半开探测：冷却到期后不直接把成员放回满额轮转，先让它「只在没人可用时才被碰」。
 *
 * 为什么需要：`blockedUntil` 一到点，成员立刻回到候选表第一位，下一条真请求就是
 * 拿它当靶子。可上游额度往往还没回来，于是烧掉一次机会、整轮再卡一次，接着又进
 * 冷却 —— 这就是「解封一打又 429」的循环。LiteLLM 的 cooldown 恢复是带验证的。
 *
 * 做法：续期冷却时记下「它已经探失败几次」（probeFails）。冷却到期后：
 *  - 还有别的可用成员 → 跳过它，让别人接（不烧它的机会）；
 *  - 全池只剩它一个 → 放行，但这次成功后要重新验一遍才算真恢复。
 * 连续探失败越多次，续冷时间按 2 的幂拉长，上限 6 小时。
 */
const HALF_OPEN_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000

/**
 * 上游明确给出的恢复时刻，最长认多久。
 *
 * 为什么要有个上限：错误文案里偶尔会出现一个荒谬的年份（上游 bug、或者别的地方的
 * 时间戳被正则误抓），真按它算就等于把这个号永久钉死，比不解析还糟。
 *
 * 为什么是 90 天而不是更短：月额度、周额度的真实恢复时刻动辄在 3～30 天之后
 * （doubao 的月额度写的是「reset at 2026-12-10」，open-design 的 coding plan
 * 写的是 reset_at 明天），拿一个「两倍默认值」的窄封顶去截，会把真实恢复时刻
 * 砍掉一大半 —— 到点放回去，上游照样 402，白撞一轮又回到原点。宁可等它自己
 * 到点，也不提前放回。
 */
const MAX_TRUSTED_RESET_MS = 90 * 24 * 60 * 60 * 1000

/**
 * 会话粘性：同一个会话尽量固定在同一条成员线上。
 *
 * 为什么重要：上游的前缀缓存是按「同一份前缀」命中的。轮转每次请求都重新排游标，
 * 同一段对话每隔一轮就换一条线，缓存全部作废 —— 界面上看到的缓存率低，有很大
 * 一部分是插件自己把缓存拆了。OpenRouter 的 provider 会话亲和、LiteLLM 的
 * 按会话固定 deployment 都是这个目的。
 *
 * TTL 取 30 分钟：一次对话里相邻两轮的间隔通常远小于它，而半小时后旧会话的
 * 前缀缓存也已经过期，粘着没有收益，反而让负载全压在同一条线上。
 */
const STICKY_TTL_MS = 30 * 60 * 1000
/** 粘性表最多记多少条会话，防止长跑之后无限膨胀。 */
const STICKY_MAX_ENTRIES = 512

/**
 * 状态写入磁盘的合并延迟。
 *
 * 以前每一次用量记账都同步 writeFileSync + renameSync，模型每答完一次就在事件循环
 * 上做一次磁盘写 —— 并发一上来就是肉眼可见的顿。改成脏标记 + 尾部去抖：
 * 用量这类"丢了最多少算一点统计"的写入合并成一次；冷却账本这类"丢了会错放成员"
 * 的写入仍然立刻落盘（见 writeState 的 immediate 用法）。
 */
const PERSIST_DEBOUNCE_MS = 1000

/**
 * 探针该发哪一档思考强度。
 *
 * 「检测」要回答的是「这个号的推理到底开没开」，所以必须真的发一档出去、再看上游
 * 有没有回思考内容 —— 只发请求不看档位是测不出来的。挑法按优先级：
 *   1. 成员自己配了默认档 → 就用它（用户选了哪档就验哪档）；
 *   2. 否则在它声明的档位里挑偏中间的那一档（跳过 off，那不是思考）；
 *   3. 没声明档位 → 返回 undefined，请求里不带 reasoningEffort（发出去会被拒）。
 * 为什么要"偏中间"：最低档很多上游会退回近似非思考模式，测不出真实开销；最高档
 * 又容易把 maxTokens 全花在推理上。取中间是对"开没开"最敏感的一档。
 */
function pickProbeEffort(member, capacity) {
  if (typeof member?.reasoningEffort === 'string' && member.reasoningEffort.length > 0) {
    return member.reasoningEffort
  }
  const declared = capacity?.reasoning?.efforts
  if (!Array.isArray(declared) || declared.length === 0) return undefined
  const thinking = declared.filter(id => typeof id === 'string' && id.length > 0 && id !== 'off')
  if (thinking.length === 0) return undefined
  // 按 EFFORT_ORDER 排一遍再取中间，避免上游按字母序给档位导致取到奇怪的一档。
  const ordered = EFFORT_ORDER.filter(id => thinking.includes(id))
  const extra = thinking.filter(id => !EFFORT_ORDER.includes(id))
  const list = [...ordered, ...extra]
  return list[Math.floor(list.length / 2)]
}

/** 周额度文案。 */
const WEEKLY_PATTERN = /(?:weekly|per[\s_-]*week|7[\s_-]*day|周额度|本周额度|每周(?:额度|上限|限额)|周上限|按周)/i
/** 5 小时 / 小时级窗口文案。 */
const WINDOW_PATTERN = /(?:(?:5|五)[\s_-]*(?:个)?[\s_-]*(?:小时|h(?![a-z])|hour)|rolling[\s_-]*(?:5|five)[\s_-]*hour|(?:hourly|每小时|小时级)[\s_-]*(?:limit|额度|限额|窗口)|小时(?:级)?(?:额度|限额|窗口)|窗口额度)/i
/** 额度 / 余额耗尽文案。 */
const QUOTA_PATTERN = /(?:insufficient[\s_-]*(?:quota|balance|credits?)|quota[\s_-]*(?:exceeded|exhausted|reached)|(?:exceed(?:ed|s)?|over)[\s_-]*(?:your[\s_-]*)?(?:quota|limit)|out[\s_-]+of[\s_-]+(?:credits?|budget)|余额不足|额度(?:已)?(?:用尽|耗尽|不足|用完|超限)|(?:超出|超过).{0,8}(?:额度|限额)|配额(?:已)?(?:用尽|耗尽|不足))/i
/** 限流文案。 */
const RATE_LIMIT_PATTERN = /(?:rate[\s_-]*limit|too[\s_-]*many[\s_-]*requests|频率限制|请求(?:过于|太)频繁|限流)/i
/** 鉴权文案。 */
const AUTH_PATTERN = /(?:unauthori[sz]ed|invalid[\s_-]*(?:api[\s_-]*)?key|incorrect[\s_-]*api[\s_-]*key|invalid[\s_-]*token|authentication[\s_-]*fail|密钥(?:无效|错误|失效|不存在)|鉴权失败|未授权)/i
/** 配置错误（模型名不存在、请求体非法）类代码前缀。 */
const CONFIG_CODES = new Set([
  'UNKNOWN_MODEL',
  'INVALID_REQUEST',
  'INVALID_CONFIG',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
  'MODEL_UNSUPPORTED',
  'CONTEXT_WINDOW_EXCEEDED',
])

/**
 * 把上游原话里的密钥痕迹抹掉，再存进状态、再回给界面。
 *
 * 插件本身不读也不存密钥，但上游报错时偶尔会把整个 Authorization 或 key 片段
 * 抄进 message（"invalid api key: sk-abcd…"）。这些 message 会落进状态文件、
 * 并通过管理接口回给界面，所以出口处统一过一遍。
 *
 * @param {unknown} value - 任意上游字符串。
 * @returns {string} 抹干净后的文本。
 */
export function scrubSecrets(value) {
  if (typeof value !== 'string') return ''
  return value
    // 已经带前缀的常见密钥形态，整串换掉
    .replace(/\b(?:sk|rk|pk|ak|ghp|gho|ghs|ghu|github_pat|xox[baprs]|AIza)[-_A-Za-z0-9]{8,}/g, '[key redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[key redacted]')
    // Bearer / Basic 后面的凭证
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [key redacted]')
    // 任何 "key/secret/token/password = xxxx" 形式
    .replace(/\b(api[_-]?key|apikey|access[_-]?token|secret|password)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi, '$1=[key redacted]')
    // 兜底：一长串高熵字符（32 位以上、混合字母数字）当成 key
    .replace(/\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g, '[key redacted]')
}

/**
 * 把一个 finish failure 归类。
 * @param {unknown} failure - finish 里带的 LlmFailure。
 * @returns {'weekly'|'window'|'quota'|'rateLimit'|'auth'|'config'|'transient'|'other'}
 */
export function classifyFailure(failure) {
  const code = typeof failure?.code === 'string' ? failure.code : ''
  const status = typeof failure?.status === 'number' ? failure.status : undefined
  // 有的适配器把状态只写在 code 里（HTTP_402 / HTTP_429），没有 status 字段。
  const codeStatus = (() => {
    const hit = /^HTTP_(\d{3})$/.exec(code)
    return hit === null ? undefined : Number(hit[1])
  })()
  const effectiveStatus = status ?? codeStatus
  const message = typeof failure?.message === 'string' ? failure.message : ''
  const detail = `${code} ${message}`

  // 代码能定案时先用代码；但"额度"类必须在代码之外再看文案，因为同一个 429
  // 既可能是限流，也可能是 5 小时窗口或周额度用尽，冷却时长差三个数量级。
  // 403 同理：中转站常用 403 表示额度用尽，直接按鉴权处理会把冷却设成 24 小时。
  if (code === 'ACCOUNT_QUOTA' || code === 'QUOTA' || code === 'RATE_LIMIT'
    || effectiveStatus === 402 || effectiveStatus === 429
    || WEEKLY_PATTERN.test(detail) || WINDOW_PATTERN.test(detail) || QUOTA_PATTERN.test(detail)) {
    if (WEEKLY_PATTERN.test(detail)) return 'weekly'
    if (WINDOW_PATTERN.test(detail)) return 'window'
    if (QUOTA_PATTERN.test(detail)) return 'quota'
    if (code === 'RATE_LIMIT' || effectiveStatus === 429) return 'rateLimit'
    return 'quota'
  }
  if (
    code === 'AUTH'
    || code === 'INVALID_CREDENTIAL'
    || code === 'MISSING_CREDENTIAL'
    || code === 'ACCOUNT_SIGN_IN_REQUIRED'
    || code === 'ACCOUNT_TOKEN_INVALID'
    || effectiveStatus === 401
    || effectiveStatus === 403
  ) return 'auth'
  if (CONFIG_CODES.has(code)) return 'config'
  if (code === 'SERVER' || code === 'TIMEOUT' || code === 'TRANSPORT' || code === 'STREAM_CLOSED' || code === 'EMPTY_RESPONSE') return 'transient'

  // 中转站常把额度写成 403/429 + 一句中文，code 退化成 HTTP_xxx 或 PI_AI_ERROR，
  // 所以文案是最后一道判据，顺序不能反：周 → 5 小时 → 额度 → 限流 → 鉴权。
  if (WEEKLY_PATTERN.test(message) && /(?:limit|额度|quota|exceed|用尽|耗尽|上限)/i.test(message)) return 'weekly'
  if (WINDOW_PATTERN.test(message)) return 'window'
  if (QUOTA_PATTERN.test(message)) return 'quota'
  if (RATE_LIMIT_PATTERN.test(message)) return 'rateLimit'
  if (AUTH_PATTERN.test(message)) return 'auth'
  if (effectiveStatus === 400 || effectiveStatus === 404 || effectiveStatus === 422) return 'config'
  if (effectiveStatus !== undefined && effectiveStatus >= 500) return 'transient'
  return 'other'
}

function asString(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

function asPositiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * 「对外声明」：池卡片上人工填的上下文窗口 / 输入类型，覆盖从成员推出来的值。
 *
 * 为什么要让人工声明：DSH 的会话按「池对外报的窗口 × 阈值」决定何时自动压缩。
 * 成员自己报的窗口未必是用户买到的全部（中转站常只报一半甚至不报）；输入类型也
 * 一样，上游默认取全员交集，池里只要有一条线没声明支持图片，整个池就收不了图。
 * 人工声明只影响「对外怎么说」，不改任何成员的真实配置；真实能力另有夹取兜底。
 *
 * 只收正有限数（数字，或纯数字字符串 "1000000"）；"1m" 这类简写由界面层解析成数字后再传。
 */
function asDeclaredWindow(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim().length > 0 ? Number(value.trim()) : NaN
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined
}

/** 输入类型只认 text / image，去重并保持顺序；清空 = 未声明。 */
function asDeclaredInputs(value) {
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const item of value) {
    const id = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if ((id === 'text' || id === 'image') && !out.includes(id)) out.push(id)
  }
  return out.length > 0 ? out : undefined
}

/**
 * 请求里带没带图片。pi-ai / dsh 的 messages 里 content 可以是字符串或块数组，
 * 图片块是 { type: 'image', ... }。只认这个形状，别的（audio、file）不管。
 */
function contentHasImage(messages) {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'image') return true
    }
  }
  return false
}

/**
 * 把用户填的「会员到期」规范化成一个毫秒时间戳。
 *
 * 为什么要专门做一层：界面上的输入框给人填日期，写进去的必须能跨重启、
 * 能直接算倒计时，还得挡住手滑填进来的垃圾（"月底"、"2026-13-45"）。
 * 认三种写法：
 *  - `yyyy-mm-dd`：按**本地日期**当天 23:59:59.999 算 —— 人说的"到期日"
 *    指的是那一天还能用，不是那天零点就断。
 *  - 完整 ISO 时间戳（带 Z 或偏移）：按它自己说的时刻算。
 *  - 毫秒数：直接收。
 * 认不出来的返回 undefined，等于没登记，界面就不显示这一条。
 */
export function memberExpiry(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.length === 0) return undefined
  // 纯日期：按当地那一天的最后一毫秒。
  const day = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text)
  if (day !== null) {
    const [, y, m, d] = day
    const parsed = new Date(Number(y), Number(m) - 1, Number(d), 23, 59, 59, 999)
    // 挡掉 2026-13-45 这类会被 Date 悄悄滚到下个月的写法。
    if (parsed.getFullYear() !== Number(y) || parsed.getMonth() !== Number(m) - 1 || parsed.getDate() !== Number(d)) {
      return undefined
    }
    return parsed.getTime()
  }
  // 完整时间戳 / 毫秒数字符串。
  const numeric = Number(text)
  if (Number.isFinite(numeric) && numeric > 0) return numeric
  const at = Date.parse(text)
  return Number.isFinite(at) && at > 0 ? at : undefined
}

/** 毫秒时间戳 → 当地 `yyyy-mm-dd`，给界面直接显示，不让前端再猜时区。 */
export function formatLocalDate(ms) {
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 会员周期：一个月或一年。别的值一律不认，免得存进一个算不出结果的周期。 */
export const MEMBER_PERIODS = ['month', 'year']

/** 周期写法的归一：认 `month`/`1m`/月 和 `year`/`1y`/年，别的一律 undefined。 */
export function memberPeriod(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  if (text === 'month' || text === '1m' || text === '月' || text === '1个月') return 'month'
  if (text === 'year' || text === '1y' || text === '年' || text === '1年') return 'year'
  return undefined
}

/**
 * 从「会员开始日 + 周期」算出到期日。
 *
 * 关键是月末要**夹住**而不是滚过去：1 月 31 日买一个月，到期是 2 月 28 日（闰年 29 日），
 * 不能算成 3 月 3 日 —— JavaScript 的 `setMonth` 会把溢出的日期顺延到下个月，
 * 那是"31 号往后数 31 天"的算法，跟人对"一个月会员"的理解不一样，还会白送两天。
 *
 * 返回当天 23:59:59.999：人说的"到期日"是那天还能用。
 * 开始日都认不出来就返回 undefined，等于没登记。
 */
export function memberExpiryFrom(startValue, period) {
  const span = memberPeriod(period)
  if (span === undefined) return undefined
  const day = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(startValue ?? '').trim())
  if (day === null) return undefined
  const [, y, m, d] = day
  const year = Number(y)
  const month = Number(m) - 1
  const date = Number(d)
  // 先挡掉本身就不存在的开始日（2026-13-45、2026-02-30）。
  const start = new Date(year, month, date, 0, 0, 0, 0)
  if (start.getFullYear() !== year || start.getMonth() !== month || start.getDate() !== date) return undefined
  const addYears = span === 'year' ? 1 : 0
  const addMonths = span === 'month' ? 1 : 0
  const targetYear = year + addYears
  const targetMonth = month + addMonths
  // 目标月有几天：下个月第 0 天 = 本月最后一天。
  const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate()
  const targetDay = Math.min(date, lastDay)
  return new Date(targetYear, targetMonth, targetDay, 23, 59, 59, 999).getTime()
}

/**
 * 还剩几个整天（按当地自然日算）。
 *
 * 不能直接拿毫秒差除以 86400000：那样「今天 23:59 到期」在下午就显示 0 天，
 * 而用户理解的「还有 0 天」是今天最后一天。所以两边都先归到各自当地零点再相减，
 * 今天到期 = 0，明天到期 = 1，昨天到期 = -1。
 */
export function daysUntil(untilMs, nowMs) {
  const startOfDay = ms => new Date(ms).setHours(0, 0, 0, 0)
  const from = startOfDay(nowMs)
  const to = startOfDay(untilMs)
  return Math.round((to - from) / 86400000)
}

/**
 * 把「还要等多久」写成一句人话：3 天 13 小时 / 2 小时 5 分钟。
 *
 * 只对「全池都不可用」那一条收尾错误用。那段文案是用户和 auto-review 都会看到的
 * 最后一句，光说「没有可用成员」既说不出等多久，也让上层没法判断该不该重试。
 */
export function humanSpan(ms) {
  const totalMinutes = Math.max(1, Math.round(ms / 60000))
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
  return `${minutes} 分钟`
}

/**
 * 从一个成员记录里取出会员相关字段，统一成内存里那一份形状。
 *
 * 三个字段的关系：`memberFrom`（开始日，毫秒）+ `memberPeriod`（month|year）
 * → 推出 `memberUntil`（到期日，毫秒）。只要前两个齐全，就以推出来的为准，
 * 不采信记录里那个可能是旧算法留下的 `memberUntil` —— 两个字段打架时，
 * 必须有一个确定的赢家，否则界面上会出现「剩 3 天」和「12-31 到期」对不上。
 *
 * 老状态文件只存了 `memberUntil`（那时还没有开始日和周期），照收，只是没法回显
 * 「哪天起、买了多久」。这也让升级不需要迁移脚本。
 */
function memberFieldsOf(record) {
  if (record === null || typeof record !== 'object') return {}
  const period = memberPeriod(record.memberPeriod)
  // 两种来源都认：状态文件里存的是毫秒 `memberFrom`，手写配置里更自然是
  // `memberFromDate: '2026-01-31'`。memberExpiry 两种都吃得下。
  const from = memberExpiry(record.memberFrom ?? record.memberFromDate)
  if (from !== undefined && period !== undefined) {
    const until = memberExpiryFrom(formatLocalDate(from), period)
    if (until !== undefined) {
      return { memberFrom: from, memberPeriod: period, memberUntil: until }
    }
  }
  const legacy = memberExpiry(record.memberUntil)
  return legacy === undefined ? {} : { memberUntil: legacy }
}
/**
 * 上游在错误里给出"什么时候恢复"的几种写法。
 *
 * 时区偏移必须一起吞进捕获组：豆包这类上游写的是
 *   05-hour usage quota. It will reset at 2026-12-01 15:53:35 +0800 CST
 * 只抓到 "2026-12-01 15:53:35" 会把北京时间当 UTC 再补一个 Z，等于把恢复时刻
 * 往后推 8 小时 —— 上游说 15:53 恢复，插件钉到 23:53。额度白白废掉大半天。
 */
const RESET_PATTERNS = [
  // reset_at / resets / reset at / 恢复时间 后面跟一个 ISO 时刻（含可选时区，
  // 时区与时刻之间允许空格：豆包写的是 "15:53:35 +0800 CST"）
  /reset[^0-9]{0,24}(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)/i,
  /(?:恢复|重置)[^0-9]{0,8}(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)/,
]

/**
 * 从错误文案里读上游自己给的恢复时刻。中转站经常在 402/429 里带一个
 * `reset_at`，用它比猜冷却时长准得多 —— 到点就自动放回来。
 * @param {unknown} message - 失败信息原文。
 * @returns {number|undefined} 毫秒时间戳，解析不出来就 undefined。
 */
export function resetAtFromMessage(message) {
  if (typeof message !== 'string' || message.length === 0) return undefined
  for (const pattern of RESET_PATTERNS) {
    const hit = pattern.exec(message)
    if (hit === null) continue
    let raw = hit[1].replace(' ', 'T').replace(/\s+/g, '')
    // 上游已经写了时区（Z 或 ±HHMM / ±HH:MM）就用它，没写才按 UTC 补 Z。
    // 补 Z 这一步只对"没带时区"的时间成立：带偏移的时间再补 Z 会解析失败，
    // 带偏移却被剥掉会整体偏 8 小时。
    const hasZone = /Z$|[+-]\d{2}:?\d{2}$/.test(raw)
    if (!hasZone) raw = `${raw}Z`
    // "2026-12-01T15:53:35+0800" 这种无冒号偏移在部分运行时上不被认，统一补冒号。
    raw = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

// ---------- 配置校验 ----------

/**
 * 校验一个号池的定义。产出的对象就是运行期唯一认的结构：成员数组的顺序就是
 * 试成员的顺序，所以"设置顺序"这件事不需要额外字段。
 * @param {Record<string, unknown>} raw - 配置里给的一个池。
 * @param {number} index - 在配置里的位置，用来生成默认路由名。
 * @param {Set<string>} takenRoutes - 已经被占用的路由名。
 */
export function resolvePool(raw, index, takenRoutes = new Set()) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`llm-key-pool: config.pools[${index}] must be an object`)
  }
  let route = asString(raw.route, undefined)
  if (route === undefined) route = index === 0 ? DEFAULT_ROUTE : `pool-${index + 1}`
  if (!ROUTE_PATTERN.test(route)) {
    throw new Error(`llm-key-pool: 号池路由名 "${route}" 只能用字母、数字、点、下划线、连字符，且以字母或数字开头`)
  }
  if (takenRoutes.has(route)) throw new Error(`llm-key-pool: 号池路由名 "${route}" 重复`)

  const displayName = asString(raw.displayName, index === 0 ? DEFAULT_DISPLAY_NAME : `号池 ${index + 1}`)

  const rawMembers = Array.isArray(raw.members) ? raw.members : []
  if (rawMembers.length === 0) {
    throw new Error(`llm-key-pool: 号池 "${route}" 的 members 至少要有一个 { provider, model } 成员`)
  }

  const seenLabels = new Set()
  const members = rawMembers.map((entry, memberIndex) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`llm-key-pool: 号池 "${route}" 的 members[${memberIndex}] must be an object`)
    }
    const provider = asString(entry.provider, undefined)
    if (provider === undefined) {
      throw new Error(`llm-key-pool: 号池 "${route}" 的 members[${memberIndex}].provider is required`)
    }
    if (provider === route) {
      throw new Error(`llm-key-pool: 号池 "${route}" 的成员不能指向自己`)
    }
    const model = asString(entry.model, undefined)
    if (model === undefined) {
      throw new Error(`llm-key-pool: 号池 "${route}" 的 members[${memberIndex}].model is required`)
    }
    let label = asString(entry.label, provider)
    if (seenLabels.has(label)) {
      let suffix = 2
      while (seenLabels.has(`${label}#${suffix}`)) suffix += 1
      label = `${label}#${suffix}`
    }
    seenLabels.add(label)
    return {
      label,
      provider,
      model,
      // 同一个池里共用同一把 key 的成员写同一个 keyGroup，冷却只记一次，不会几
      // 个路由轮着把同一份额度烧三遍。
      keyGroup: asString(entry.keyGroup, label),
      reasoningEffort: entry.reasoningEffort,
      weight: asPositiveNumber(entry.weight, 1),
      enabled: entry.enabled !== false,
      // 会员：存「从哪天开始 + 买了多久」这两个买的时候就知道的事实，
      // 到期日是推出来的。另外仍接受直接给 memberUntil（老状态文件里就是它），
      // 但只要有开始日和周期，就以推出来的为准 —— 免得两个字段互相打脸。
      ...memberFieldsOf(entry),
    }
  })

  return {
    route,
    displayName,
    // 对外唯一模型号。成员各自的 model 只在这个池内部用。
    model: asString(raw.model, DEFAULT_PUBLIC_MODEL),
    // 纯显示用的壳子名：界面把同一个壳子下的池归到一组里，不影响路由注册。
    // 不写时按路由根自动推（pool / pool-2 / pool-3 归到 pool），克隆出来的池
    // 自然落进同一个壳子。
    shell: asString(raw.shell, undefined),
    members,
    // false = 这个池的冷却只记在自己账上（默认）；true = 与同 keyGroup 的其他池共享。
    shareCooldown: raw.shareCooldown === true,
    /**
     * 调度方式。
     *
     * false（默认）= 按优先级：永远从第 1 位开始试，它冷却/失败/停用了才往后走。
     * true = 轮流分流：每个请求把「轮到的那一个」转成第一位，负载平均落到每条线上，
     *        成员上的 weight 决定各自占多少份额。
     *
     * 默认改成「按优先级」是因为成员行现在显示的就是优先级序号：如果同时还在
     * 偷偷轮转，界面上写着「1 号最优先」，实际却轮着派，那界面就等于说谎。
     * 想要分流在池卡片上切一下即可，切回去原来的 weight 配比还在。
     */
    rotation: raw.rotation === true,
    // 「对外声明」：人工填的对外上下文窗口 / 输入类型。没声明时不带这两个字段，
    // 对外仍按成员的声明推导（和以前一样）。
    ...(asDeclaredWindow(raw.declaredContextWindow) === undefined ? {} : { declaredContextWindow: asDeclaredWindow(raw.declaredContextWindow) }),
    ...(asDeclaredInputs(raw.declaredInputs) === undefined ? {} : { declaredInputs: asDeclaredInputs(raw.declaredInputs) }),
  }
}

/**
 * 校验并归一化插件配置。支持两种写法：老的"顶层 route/members 一个池"，以及
 * "pools: [...] 多个池"。两者可以同时写，顶层那个排第一。
 * @param {Record<string, unknown>} config - patch 里给的原始配置。
 */
export function resolveConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('llm-key-pool: config must be an object')
  }

  const rawPools = []
  if (config.route !== undefined || config.members !== undefined || config.displayName !== undefined) {
    rawPools.push({
      route: config.route,
      displayName: config.displayName,
      model: config.model,
      members: config.members,
      shareCooldown: config.shareCooldown,
      rotation: config.rotation,
      shell: config.shell,
      declaredContextWindow: config.declaredContextWindow,
      declaredInputs: config.declaredInputs,
    })
  }
  if (Array.isArray(config.pools)) rawPools.push(...config.pools)
  // 一个池都没有也要能装起来：新用户第一次装的时候本来就没池，让他进设置页
  // 自己建第一个池，比启动即报错强。没有池就什么都不注册，插件安静待着。

  const takenRoutes = new Set()
  const pools = []
  rawPools.forEach((raw, index) => {
    const pool = resolvePool(raw, index, takenRoutes)
    takenRoutes.add(pool.route)
    pools.push(pool)
  })

  // 成员只能指向真服务商，不能指向任何一个号池 —— 否则会绕成环。
  for (const pool of pools) {
    for (const member of pool.members) {
      if (takenRoutes.has(member.provider)) {
        throw new Error(`llm-key-pool: 号池 "${pool.route}" 的成员 "${member.provider}" 也是一个号池路由，不能嵌套`)
      }
    }
  }

  const rawCooldown = (config.cooldown !== null && typeof config.cooldown === 'object') ? config.cooldown : {}
  const cooldown = {}
  for (const key of KIND_KEYS) cooldown[key] = asPositiveNumber(rawCooldown[key], DEFAULT_COOLDOWN_MS[key])

  const rawAllowed = (config.allowedFails !== null && typeof config.allowedFails === 'object') ? config.allowedFails : {}
  const allowedFails = {}
  for (const key of KIND_KEYS) {
    const value = rawAllowed[key]
    allowedFails[key] = typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.trunc(value)
      : DEFAULT_ALLOWED_FAILS[key]
  }

  return {
    pools,
    cooldown,
    statePath: asString(config.statePath, join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'llm-key-pool.json')),
    // 一次请求里最多试几个成员（含首个）。默认等于成员数：一轮之内把所有成员
    // 都试一遍，用户最多等"成员数"次失败。单个池可以用 pool.maxAttemptsPerRequest 覆盖。
    maxAttemptsPerRequest: Math.max(1, Math.trunc(asPositiveNumber(config.maxAttemptsPerRequest, 16))),
    skipCoolingMembers: config.skipCoolingMembers !== false,
    /**
     * 每类失败容忍几次才真的冷却（照 LiteLLM 的 allowed_fails）。
     * 默认：额度/鉴权/配置 0 次（立刻停），限流 1 次，瞬时 2 次，其他 1 次。
     * 写 0 表示该类不容忍，写大表示这条线更能扛。
     */
    allowedFails,
    /**
     * 一分钟错误率阈值：最近 60 秒内失败占比超过它就跳过这个成员。
     * 0.6 = 六成失败才算"这条线在抖"。样本少于 3 次时不启用这条判断。
     * 注意这里不能走 asPositiveNumber：它会把 0 当成"没填"退回默认值，
     * 而 0 在这里是有意义的（只要失败过一次就跳过）。
     */
    errorRateThreshold: (() => {
      const raw = config.errorRateThreshold
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0.6
      return Math.min(1, Math.max(0, raw))
    })(),
    /**
     * 并发时要不要挑"当前在飞请求最少"的那条线（LiteLLM 的 least-busy）。
     * 默认开：不挑的话几个并发请求会一起压在同一条线上排队。
     */
    leastBusy: config.leastBusy !== false,
    /**
     * 延迟优先：按成员最近一次首字延迟排序，快的先派。
     * 默认关 —— 轮转已经保证了均摊，延迟优先会让慢线几乎不被使用。
     */
    preferFast: config.preferFast === true,
    /**
     * 池对外宣告的上下文窗口再加一道上限。dsh 按"窗口 × 阈值比例"决定什么时候
     * 自动压缩上下文：窗口报 1,000,000 就意味着要长到 80 万 token 才压。
     * 想早点压（留足余量、别撞上游天花板）就在这里封顶，例如 200000。
     * 只往小里封、不往大里抬 —— 抬大了会撑爆真成员。
     *
     * 注意：这是「池没有人工声明时」的全局保守默认。池卡片上明确声明了
     * declaredContextWindow 的，以声明为准（仍受成员真实最小窗口限制）；
     * 否则人在界面上填了 1M、对外却还报 200K，这个声明开关就白开了。
     */
    contextWindowCap: asPositiveNumber(config.contextWindowCap, undefined),
    /** true = 启动时忽略状态文件里的号池定义，用配置里的重新种一遍。 */
    reseed: config.reseed === true,
    panelPort: Math.trunc(asPositiveNumber(config.panelPort, DEFAULT_PANEL_PORT)),
    panelEnabled: config.panelEnabled !== false,
    /**
     * 自动检查新版：默认开。启动 90 秒后查一次，之后每 6 小时一次。
     * 只查不装 —— 装不装由用户在界面上点，插件不会自己换掉正在跑的代码。
     */
    autoUpdateCheck: config.autoUpdateCheck !== false,
    updateIndexUrl: asString(config.updateIndexUrl, DEFAULT_INDEX_URL),
    updateAllowHosts: Array.isArray(config.updateAllowHosts) && config.updateAllowHosts.length > 0
      ? config.updateAllowHosts.filter(item => typeof item === 'string' && item.length > 0)
      : DEFAULT_ALLOW_HOSTS,
    updateCheckIntervalMs: Math.max(60_000, Math.trunc(asPositiveNumber(config.updateCheckIntervalMs, UPDATE_CHECK_INTERVAL_MS))),
    /**
     * 半开探测：冷却到期后不裸奔放回轮转，先按"全池只剩它才碰"的半开状态观察。
     * 默认开。关掉就回到旧行为：blockedUntil 一到点立刻满额放回。
     */
    halfOpenEnabled: config.halfOpenEnabled !== false,
    /**
     * 会话粘性：同一会话（DSH 给每个请求盖的 sessionId）尽量固定同一条成员线，
     * 保住上游前缀缓存。默认开。关掉就每次请求都按轮转游标重新排。
     */
    stickyEnabled: config.stickyEnabled !== false,
  }
}

/** 自动查新版的间隔：6 小时。发版不会一天十几次，查太勤只是白耗流量。 */
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 启动后多久做第一次自动检查：等宿主把界面画完再查，别抢启动带宽。 */
const UPDATE_FIRST_CHECK_DELAY_MS = 90 * 1000

/** 内置主题表：与 DS Bot 自己的 THEMES 一一对应。
 *  独立面板没有宿主页面，读不到 --bt-*，所以把宿主选中的那套颜色抄过来自己上色，
 *  保证"设置页里那块"和"独立面板"看起来是同一个产品。 */
const HOST_THEMES = {
  deepseek: {
    light: { bg: '#fcfcfc', sidebar: '#f7f7f7', bubble: '#eeeeee', card: '#ffffff', text: '#141414', accent: '#4d6bfe' },
    dark: { bg: '#141414', sidebar: '#1b1b1b', bubble: '#262626', card: '#1f1f1f', text: '#f2f2f2', accent: '#4d6bfe' },
  },
  mono: {
    light: { bg: '#ffffff', sidebar: '#f9f9f9', bubble: '#f0f0f0', card: '#ffffff', text: '#0d0d0d', accent: '#0d0d0d' },
    dark: { bg: '#0f0f0f', sidebar: '#171717', bubble: '#242424', card: '#1c1c1c', text: '#f4f4f4', accent: '#f4f4f4' },
  },
  paper: {
    light: { bg: '#faf9f5', sidebar: '#f3f0e8', bubble: '#ebe7dc', card: '#ffffff', text: '#1f1e1b', accent: '#d97757' },
    dark: { bg: '#1f1e1b', sidebar: '#262521', bubble: '#34322d', card: '#2a2925', text: '#f3f0e8', accent: '#e08a6d' },
  },
  moonlight: {
    light: { bg: '#f7f9fc', sidebar: '#eef2f8', bubble: '#e5ebf5', card: '#ffffff', text: '#121826', accent: '#1e86ff' },
    dark: { bg: '#0b1020', sidebar: '#10172a', bubble: '#1a2340', card: '#141c33', text: '#e8edf7', accent: '#4f9dff' },
  },
  fei: {
    light: { bg: '#faf6ee', sidebar: '#f3ede2', bubble: '#efe8db', card: '#fdfbf7', text: '#211f1b', accent: '#1e8294' },
    dark: { bg: '#1d1c19', sidebar: '#23221e', bubble: '#2d2b26', card: '#27251f', text: '#f2ede3', accent: '#3fa9ba' },
  },
}

/**
 * 读宿主的主题：DS Bot 存在 bot/state.json 的 prefs 里 —— theme 是主题 id（内置的
 * 那几个，或者用户自建的 my-xxx），accent 是用户单独挑的强调色，appearance.mode
 * 是 light/dark（没有就是跟随系统）。
 * 读不到就返回空对象，面板退回自己那两套默认，绝不因为读不到就白屏。
 */
function hostAppearance() {
  try {
    const statePath = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'bot', 'state.json')
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    const prefs = parsed?.prefs
    if (prefs === null || typeof prefs !== 'object') return { known: false }
    const themes = { ...HOST_THEMES }
    // 用户自建主题：prefs.themes 里的 my-xxx，字段和内置的一样。
    if (prefs.themes !== null && typeof prefs.themes === 'object') {
      for (const [id, theme] of Object.entries(prefs.themes)) {
        if (typeof id === 'string' && id.startsWith('my-') && theme !== null && typeof theme === 'object') {
          themes[id] = theme
        }
      }
    }
    const id = typeof prefs.theme === 'string' && themes[prefs.theme] !== undefined ? prefs.theme : 'deepseek'
    const theme = themes[id]
    const accent = typeof prefs.accent === 'string' && /^#[0-9a-f]{6}$/i.test(prefs.accent) ? prefs.accent : undefined
    const mode = prefs.appearance?.mode === 'dark' || prefs.appearance?.mode === 'light'
      ? prefs.appearance.mode
      : 'system'
    const pick = side => {
      const from = theme?.[side]
      if (from === null || typeof from !== 'object') return undefined
      const out = {}
      for (const key of ['bg', 'sidebar', 'bubble', 'card', 'text']) {
        if (typeof from[key] === 'string') out[key] = from[key]
      }
      const own = typeof from.accent === 'string' ? from.accent : undefined
      // 用户单独挑的强调色优先于主题自带的那一个。
      if (accent !== undefined) out.accent = accent
      else if (own !== undefined) out.accent = own
      return Object.keys(out).length === 0 ? undefined : out
    }
    return { known: true, id, mode, light: pick('light'), dark: pick('dark') }
  } catch {
    return { known: false }
  }
}

// ---------- 状态（落盘） ----------

function emptyState() {
  return { version: STATE_VERSION, pools: {}, groups: {}, cursors: {} }
}

function readState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return emptyState()
    // 版本不匹配一律当成"第一次见"重来。以前是硬比 STATE_VERSION，抬一次版本
    // 就等于把所有人的号池定义和冷却账本一次性扔掉 —— 迁移不写就没得救。
    const version = typeof parsed.version === 'number' ? parsed.version : 0
    if (version < 1 || version > STATE_VERSION) return emptyState()
    if (parsed.pools === null || typeof parsed.pools !== 'object') return emptyState()
    if (parsed.groups === null || typeof parsed.groups !== 'object') return emptyState()
    const pools = { ...parsed.pools }
    // v3 → v4：0.6.3 起界面上的成员数字是「优先级」，默认调度也随之改成按优先级。
    // 老状态里存着 rotation: true（那是当时「默认开轮转」写进去的，不是用户主动
    // 选的），这里统一翻成 false —— 否则界面上写着「1 号最优先」，背后还在轮着派，
    // 界面等于在说谎。用户以后自己切回轮流分流会存成 true，那时不再被改。
    if (version < 4) {
      for (const record of Object.values(pools)) {
        if (record !== null && typeof record === 'object') record.rotation = false
      }
    }
    return {
      version: STATE_VERSION,
      pools,
      groups: { ...parsed.groups },
      // v2 之前没有游标：补空对象，下次派工照常从 0 起。
      cursors: parsed.cursors !== null && typeof parsed.cursors === 'object' ? { ...parsed.cursors } : {},
    }
  } catch {
    // 文件不存在、被手改坏、或读到半截：都当空状态重来。绝不能因为状态文件
    // 坏了就让整条模型路由装不上。
    return emptyState()
  }
}

/**
 * 真正落盘的那一步（同步，原子替换）。
 *
 * 只在写盘节流器决定"现在写"的时候被调，以及进程退出前强制 flush 时被调。
 */
function writeStateNow(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    renameSync(tmp, path)
  } catch {
    // 落盘失败只影响"重启后还记得"这件事，当前进程内的冷却照样有效。
  }
}

/**
 * 进程退出时要把没落盘的统计写出去。钩子必须是**模块级单例**：
 * 每个 apply 各挂一次（测试里一次流程会 mount 十几个），进程的监听器上限是 10，
 * 挂满就报 MaxListenersExceededWarning —— 那不是"内存泄漏"，是真会丢最后一段统计。
 */
const pendingFlush = new Set()
let exitHookInstalled = false

function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  const onExit = () => {
    for (const flush of pendingFlush) {
      try {
        flush()
      } catch {
        // 退出路径上任何异常都不该再抛出去。
      }
    }
    pendingFlush.clear()
  }
  for (const event of ['beforeExit', 'SIGINT', 'SIGTERM']) {
    try {
      process.on(event, onExit)
    } catch {
      // 某些宿主环境不允许监听信号；退出时少写一次盘不影响正确性。
    }
  }
}

/**
 * 写盘节流器：把「每来一个请求就同步写一次盘」改成「一秒内的变更合并成一次写」。
 *
 * 两种写入：
 *  - `writeState()`        —— 可以合并的变更（用量记账、游标推进）。丢了顶多少算一点统计，
 *                            下次任何一次写盘都会把它带上。
 *  - `writeState(true)`    —— 必须立刻落盘的变更（冷却账本、号池定义）。丢了会把
 *                            一个已经失效的成员放回调度，不能等。
 *
 * 进程退出（beforeExit / SIGINT / SIGTERM）时强制 flush，不让最后一段统计凭空消失。
 */
function createStateWriter(path, state) {
  let timer
  let dirty = false

  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!dirty) return
    dirty = false
    writeStateNow(path, state)
  }

  const writer = (immediate = false) => {
    if (immediate) {
      dirty = true
      flush()
      return
    }
    dirty = true
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      if (dirty) {
        dirty = false
        writeStateNow(path, state)
      }
    }, PERSIST_DEBOUNCE_MS)
    // 这个定时器不该拖住进程退出：真退出时走 flush。
    if (typeof timer?.unref === 'function') timer.unref()
  }

  writer.flush = flush
  pendingFlush.add(flush)
  installExitHook()

  return writer
}

/** 号池定义转成可落盘的样子（去掉函数、保持顺序）。 */
function poolRecord(pool, order) {
  return {
    route: pool.route,
    displayName: pool.displayName,
    model: pool.model,
    ...(typeof pool.shell === 'string' && pool.shell.length > 0 ? { shell: pool.shell } : {}),
    shareCooldown: pool.shareCooldown === true,
    // 默认按优先级：只有明确存了 true 才算轮流分流。
    rotation: pool.rotation === true,
    order,
    ...(asDeclaredWindow(pool.declaredContextWindow) === undefined ? {} : { declaredContextWindow: asDeclaredWindow(pool.declaredContextWindow) }),
    ...(asDeclaredInputs(pool.declaredInputs) === undefined ? {} : { declaredInputs: asDeclaredInputs(pool.declaredInputs) }),
    members: pool.members.map(member => ({
      label: member.label,
      provider: member.provider,
      model: member.model,
      keyGroup: member.keyGroup,
      ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      weight: member.weight,
      enabled: member.enabled !== false,
      ...memberFieldsOf(member),
    })),
  }
}

function poolFromRecord(record) {
  return {
    route: record.route,
    displayName: asString(record.displayName, record.route),
    model: asString(record.model, DEFAULT_PUBLIC_MODEL),
    ...(typeof record.shell === 'string' && record.shell.length > 0 ? { shell: record.shell } : {}),
    shareCooldown: record.shareCooldown === true,
    rotation: record.rotation === true,
    ...(asDeclaredWindow(record.declaredContextWindow) === undefined ? {} : { declaredContextWindow: asDeclaredWindow(record.declaredContextWindow) }),
    ...(asDeclaredInputs(record.declaredInputs) === undefined ? {} : { declaredInputs: asDeclaredInputs(record.declaredInputs) }),
    members: (Array.isArray(record.members) ? record.members : []).map(member => ({
      label: asString(member?.label, String(member?.provider ?? 'member')),
      provider: String(member?.provider ?? ''),
      model: String(member?.model ?? ''),
      keyGroup: asString(member?.keyGroup, asString(member?.label, String(member?.provider ?? 'member'))),
      ...(member?.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      weight: asPositiveNumber(member?.weight, 1),
      enabled: member?.enabled !== false,
      ...memberFieldsOf(member),
    })).filter(member => member.provider.length > 0 && member.model.length > 0),
  }
}

// ---------- 号池适配器 ----------

/**
 * 号池适配器：结构性地实现 dsh-llm 的 LlmAdapter 契约。一个实例同时服务 N 条
 * 路由；每个方法都带着"这是哪条路由"的参数进来，按路由去 store 里找那个池。
 * 用结构实现而不是继承，是为了不 import 第二份 @deepseek-ai/dsh-llm。
 */
class KeyPoolAdapter {
  constructor(plugin) {
    this.plugin = plugin
  }

  providerInfo(route) {
    const pool = this.plugin.pool(route)
    return { id: route, name: pool === undefined ? route : pool.displayName }
  }

  /**
   * 让 dsh-llm-retry 在"所有成员都冷却"时继续重试：额度、限流、鉴权都纳入可
   * 重试集合，重试次数按成员数放大 —— 冷却结束后的那次重试就会成功。
   *
   * 这里的形状必须和 ResolvedNormalRetryPolicy 逐字段对齐：退避三件套
   * （initialDelayMs / maxDelayMs / jitterRatio）是**顶层**字段，不是嵌套的
   * `backoff` 对象。写成嵌套时 dsh-llm-retry 的 localDelay 读到 undefined，
   * `undefined * 2 ** n` 得到 NaN，于是它把 delayMs: NaN 写进 llm/retry 记录；
   * 会话日志拒绝非有限数字，抛 "llm/retry carries non-JSON-serializable data"，
   * 整轮对话直接判死 —— 这正是"号池在冷却期把 Bot 打死"的根因。
   * 值本身也再兜一层：任何非有限或非正数都退回安全默认，绝不让 NaN 出这个函数。
   */
  providerRetryPolicy(route) {
    const pool = this.plugin.pool(route)
    const memberCount = pool === undefined ? 1 : Math.max(1, pool.members.length)
    return {
      mode: 'normal',
      maxRetries: Math.max(3, memberCount * 2),
      retryableCodes: [
        'QUOTA',
        'ACCOUNT_QUOTA',
        'RATE_LIMIT',
        'AUTH',
        'INVALID_CREDENTIAL',
        'EMPTY_RESPONSE',
        'SERVER',
        'TIMEOUT',
        'TRANSPORT',
        'STREAM_CLOSED',
      ],
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      jitterRatio: 0.2,
    }
  }

  /**
   * 图片计价。dsh 的 tokenMeter 每次测量都会**同步**调它，而测量是压缩上下文、
   * 算用量百分比的前置步骤；平台里这一行没有可选链
   * （`adapters.get(p)?.adapter.imageRequestPricing(p, m)`），适配器上缺这个方法
   * 就是一个 TypeError —— 用户看到的是"切换模型时无法压缩对话"。
   *
   * 转发给第一个候选成员；成员都没声明就返回 undefined（平台退回自己的中性估算）。
   */
  imageRequestPricing(route, model) {
    void model
    return this.plugin.delegateCapability(route, 'imageRequestPricing')
  }

  /** 图片投送目标（尺寸 / 字节上限）。成员没实现就按平台默认，原样送。 */
  imageRequestTarget(route, model, image) {
    void model
    const target = this.plugin.delegateCapability(route, 'imageRequestTarget', image)
    if (target !== undefined) return target
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /**
   * 池对外只宣告**一个**模型编号。前端（模型选择器、会话设置）永远只认这一个号，
   * 池内换哪个成员、成员各自真实的模型 id 是什么，都在后台完成 —— 这样额度用完
   * 换线路时，用户不需要重新选模型。
   *
   * 元信息取可用成员的公共部分：上下文窗口取最小值，输入类型取交集（任何一个成员
   * 不支持图片，就不对上层宣称支持），避免"宣称支持、实际打不过去"。
   */
  async listModels(route) {
    const pool = this.plugin.pool(route)
    if (pool === undefined) return []
    const meta = await this.plugin.poolModelInfo(pool)
    return [{
      provider: route,
      id: pool.model,
      name: pool.model,
      ...(Array.isArray(meta.inputModalities) ? { inputModalities: [...meta.inputModalities] } : {}),
    }]
  }

  /**
   * 解析模型元信息。请求里带的是池的对外模型号时，合成一份；带的是某个成员自己的
   * 模型号时，照旧按那个号去匹配成员（兼容老配置和老会话）。
   */
  async resolveModel(route, model, signal) {
    const pool = this.plugin.pool(route)
    if (pool === undefined) return { provider: route, id: model, name: model }

    if (model === pool.model) {
      const meta = await this.plugin.poolModelInfo(pool, signal)
      return { provider: route, id: pool.model, name: pool.model, ...meta }
    }

    // 这里只是读元信息，不推进轮转游标 —— 否则每解一次模型就把派工顺序带偏一格，
    // 真正发请求的那次反而拿不到预期的起点。
    const candidates = this.plugin.orderedMembers(pool, model, false)
    for (const member of candidates) {
      if (member.model !== model) continue
      if (this.plugin.cooling(pool, member)) continue
      const info = await this.tryResolve(route, member, model, signal)
      if (info !== undefined) return info
    }
    for (const member of candidates) {
      if (member.model !== model) continue
      const info = await this.tryResolve(route, member, model, signal)
      if (info !== undefined) return info
    }
    // 没有任何成员能回答：至少给一个合法身份，让能力校验按默认走，真正的
    // 失败留到 stream 里报，那里的错误才有上下文。
    return { provider: route, id: model, name: model }
  }

  async tryResolve(route, member, model, signal) {
    const inner = this.plugin.innerFor(member.provider)
    if (inner === undefined) return undefined
    try {
      const info = await inner.resolveModel(member.provider, model, signal)
      return { ...info, provider: route, id: model }
    } catch {
      return undefined
    }
  }

  /**
   * 把"这条路由"钉进闭包里。DSH 调 prepareCall(provider, model) 之后只用返回的
   * stream，所以这里必须自己记住 provider —— 否则多号池下同一个实例分不清是谁。
   */
  async prepareCall(route, model, signal) {
    return {
      model: await this.resolveModel(route, model, signal),
      stream: options => this.streamFor(route, options),
    }
  }

  /** 兼容直接调 adapter.stream 的路径：优先认 options.provider。 */
  stream(options) {
    const requested = typeof options?.provider === 'string' ? options.provider : undefined
    const route = requested !== undefined && this.plugin.pool(requested) !== undefined
      ? requested
      : this.plugin.firstRoute()
    if (route === undefined) {
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '还没有配置任何号池' } } }
      })()
    }
    return this.streamFor(route, options)
  }

  /**
   * 主流程：在一个池里按顺序试成员。一个 chunk 都没吐出就失败的当场换下一个；
   * 已经吐出内容的失败原样透传（同时标记冷却，下一轮自动换）。
   */
  async * streamFor(route, options) {
    const pool = this.plugin.pool(route)
    if (pool === undefined) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: `号池 "${route}" 已经不存在了` } } }
      return
    }
    const signal = options.signal
    // 上层当场选了档位：只把支持这档的成员排进候选，避免"选了 high 结果被不支持
    // 的成员用默认档答了"。整个池里没有任何成员支持这一档时**明确报错**，不静默
    // 降级 —— 降级会让人以为 high 生效了，实际是别人的默认档在答。
    const wantedEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0
      ? options.reasoningEffort
      : undefined
    let candidates = this.plugin.orderedMembers(pool, options.model)
    if (wantedEffort !== undefined) {
      // 只排除"明确不支持这档(unsupported)"的成员。未声明档位(undeclared)的保留 ——
      // 它仍参与轮转，只是下面派发时不发档位字段、走服务商默认档；容量暂时读不到
      // (capacity-unknown)的也保留容错。整池都明确不支持时才报错，不静默降级。
      const usable = candidates.filter((member) => {
        const relation = this.plugin.effortRelation(member, wantedEffort)
        return relation !== 'unsupported'
      })
      if (usable.length === 0) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'UNSUPPORTED_REASONING_EFFORT',
              message: `号池"${pool.route}"里没有任何成员支持思考档位 ${wantedEffort}`,
            },
          },
        }
        return
      }
      candidates = usable
    }
    // 图文：请求里带图片时，只派给「声明支持图片」的成员；容量未知/没声明输入的成员照旧
    // 放行（它们历史上就能收图）。池对外声明了「也收图片」但池里全是纯文字成员时，
    // 这里会筛空 —— 明确报 UNSUPPORTED_CONTENT，而不是把图丢给纯文字成员白撞一轮。
    // 注意 UNSUPPORTED_CONTENT 在 CONFIG_CODES 里归 config 类（allowedFails.config=0），
    // 走正常失败路径会把成员立刻冷却；所以全池不收图必须在派发前拦掉，不碰冷却账本。
    if (contentHasImage(options.messages)) {
      const usable = candidates.filter((member) => {
        const capacity = this.plugin.capacityFor(member)
        if (capacity === undefined || capacity.unknown === true) return true
        if (!Array.isArray(capacity.input)) return true
        return capacity.input.includes('image')
      })
      if (usable.length === 0) {
        // 已经被取消的请求照旧走下面的 ABORTED 分支，不冒充内容错误。
        if (signal?.aborted) candidates = []
        else {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'UNSUPPORTED_CONTENT',
                message: `号池"${pool.route}"里没有任何成员声明支持图片（纯文字成员收不了图）。可以把手动声明里的「也收图片」关掉，或给池里加一条支持图片的线路`,
              },
            },
          }
          return
        }
      } else {
        candidates = usable
      }
    }
    const limit = Math.min(this.plugin.maxAttempts(pool), Math.max(1, candidates.length))
    let attempted = 0
    let lastFailure
    let skippedCooling = 0

    // 会话粘性：同一个会话尽量派回上一条成员线，保住上游前缀缓存。
    // 只在它仍然"能派"（ready）时才粘；冷却了、抖动、不支持这档就照常轮到下一个，
    // 不让一次坏的绑定把整个会话卡死。
    if (this.plugin.stickyOn && typeof options.sessionId === 'string' && options.sessionId.length > 0) {
      const pinned = this.plugin.stickyMember(pool, options.sessionId)
      if (pinned !== undefined) {
        const index = candidates.findIndex(item => item.label === pinned)
        if (index > 0 && this.plugin.memberState(pool, candidates[index]) === 'ready') {
          const [hit] = candidates.splice(index, 1)
          candidates = [hit, ...candidates]
        }
      }
    }

    // 半开探测：先把这条线分成"现在就能派"和"只是冷却到期"两组。
    // 只要池里还有任何一条 ready 的线，半开的就先别碰 —— 它可能额度根本没回来，
    // 碰一次就是白烧一次机会、还要再进一轮冷却。全池只剩半开的线时才放行。
    const readyMembers = []
    const halfOpenMembers = []
    for (const member of candidates) {
      const status = this.plugin.memberState(pool, member)
      if (status === 'ready') readyMembers.push(member)
      else if (status === 'half-open') halfOpenMembers.push(member)
    }
    const queue = readyMembers.length > 0 ? readyMembers : halfOpenMembers
    // 界面上"几个在冷却"只算硬挡的那批；半开的线是"随时能上，只是先让着别人"。
    skippedCooling = candidates.filter(member => this.plugin.memberState(pool, member) === 'blocked').length

    for (const member of queue) {
      if (attempted >= limit) break
      if (signal?.aborted) break
      // 一分钟错误率过高：这条线现在不稳，先跳过，让别人接。它没有进冷却账本，
      // 六十秒后样本滚出窗口就自动回到候选里。
      if (this.plugin.erratic(pool, member)) {
        skippedCooling += 1
        continue
      }
      const inner = this.plugin.innerFor(member.provider)
      if (inner === undefined) {
        this.plugin.log('warn', `[${pool.route}] 成员 ${member.label} 的路由 ${member.provider} 当前没有适配器，跳过`)
        continue
      }
      attempted += 1

      const request = { ...options, provider: member.provider, model: member.model }
      // 档位派发按四态：
      // - 上层选了档、成员声明支持(supported)或容量暂未知(capacity-unknown)：发上层选的档；
      // - 上层选了档、但成员没声明档位(undeclared)：不发档位字段，走服务商自己的默认档，
      //   这正是修掉"未声明档位的成员被高档位反复打回"的关键；
      // - 上层没选档：退回成员自己配的默认档，也没配就不发。
      let effort
      if (wantedEffort !== undefined) {
        const relation = this.plugin.effortRelation(member, wantedEffort)
        effort = relation === 'undeclared' ? undefined : wantedEffort
      } else {
        effort = member.reasoningEffort
      }
      if (effort === undefined || effort === null || effort === '') delete request.reasoningEffort
      else request.reasoningEffort = effort

      // 只有"内容"块算已经输出；usage 之类元数据先压住，等这次尝试确认成功
      // 再补发。否则上游先发一个 usage 再报额度错误时，会被误判成"已经给了
      // 半截内容"，白白丢掉换成员的机会。
      let emitted = false
      const deferred = []
      let failure
      // 用量采样：usage 块（上游报的 token 账）、首个内容块时刻、生成结束时刻。
      const startedAt = Date.now()
      let firstChunkAt = 0
      let usageBlock

      try {
        const prepared = typeof inner.prepareCall === 'function'
          ? await inner.prepareCall(member.provider, member.model, signal)
          : undefined
        // 记在飞：并发时别的请求会看到这条线正忙着，优先挑空的那条。
        this.plugin.enter(member)
        try {
          const stream = prepared === undefined ? inner.stream(request) : prepared.stream(request)
          for await (const chunk of stream) {
            if (chunk?.type === 'finish') {
              const reason = chunk.reason
              if (reason?.kind === 'error' || reason?.kind === 'aborted') {
                failure = reason.failure ?? { message: '成员返回了空的失败原因', code: 'UNKNOWN' }
                // 终止块先不转发：只要还没吐出过内容，就还有换成员的机会。
                break
              }
              this.plugin.markHealthy(pool, member)
              this.plugin.noteSample(pool, member, true)
              // 这次会话落在谁身上：下一轮尽量还派给它，保住上游前缀缓存。
              this.plugin.pinSticky(pool, options.sessionId, member.label)
              this.plugin.recordUsage(pool, member, usageSample(usageBlock, startedAt, firstChunkAt, Date.now()))
              for (const item of deferred) yield item
              yield chunk
              return
            }
            if (chunk?.type === 'usage') {
              // 有的上游分多段报 usage（先是输入，后是输出），后到的覆盖先到的，
              // 但缺的桶要继承前一次的，不能把已经报过的输入量清零。
              usageBlock = { ...(usageBlock ?? {}), ...(chunk.usage ?? {}) }
              deferred.push(chunk)
              continue
            }
            if (CONTENT_CHUNKS.has(chunk?.type)) {
              emitted = true
              if (firstChunkAt === 0) firstChunkAt = Date.now()
              for (const item of deferred) yield item
              deferred.length = 0
              yield chunk
            } else {
              deferred.push(chunk)
            }
          }
        } finally {
          this.plugin.leave(member)
        }
      } catch (error) {
        failure = {
          message: error instanceof Error ? error.message : String(error),
          code: typeof error?.code === 'string' ? error.code : 'TRANSPORT',
        }
      }
      // 失败的那次上游照样扣了 token：有 usage 就记上，不然统计只会少算。
      this.plugin.recordUsage(pool, member, usageSample(usageBlock, startedAt, firstChunkAt, Date.now()))

      if (failure === undefined) {
        // 流结束了却没有 finish：按传输截断处理，和 dsh 自己的分类一致。
        failure = { message: `成员 ${member.label} 的流在 finish 之前结束`, code: 'STREAM_CLOSED' }
      }

      if (signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: safeFailure(failure) } }
        return
      }

      const kind = classifyFailure(failure)
      this.plugin.noteSample(pool, member, false)
      // 容忍次数：这条线还没失败到设定的次数时，先不冷却、下一次照样让它上；
      // 到了才真的停。额度类和鉴权类默认 0，所以它们还是第一次就停。
      const streak = this.plugin.failStreak(pool, member)
      if (streak <= this.plugin.allowedFails(kind)) {
        this.plugin.log('warn', `[${pool.route}] 成员 ${member.label} 失败（${kind}/${failure.code}）第 ${streak} 次，还在容忍范围内，不冷却：${scrubSecrets(failure.message)}`)
        lastFailure = failure
        continue
      }
      const cooldownMs = this.plugin.cool(pool, member, kind, failure)
      this.plugin.log('warn', `[${pool.route}] 成员 ${member.label} 失败（${kind}/${failure.code}），冷却 ${Math.round(cooldownMs / 1000)}s：${scrubSecrets(failure.message)}`)

      if (emitted) {
        // 已经把半截内容给了用户，不能重来；这次失败交给上层，下一轮换成员。
        yield { type: 'finish', reason: { kind: 'error', failure: safeFailure(failure) } }
        return
      }
      lastFailure = failure
    }

    // 一个成员都没试就被取消：宿主关闭 / 用户按停止 / 上层超时都会走这里。
    // 这跟额度毫无关系，报成 QUOTA 503 会让上层以为「配额用尽、等一段时间再来」，
    // 于是在关机流程里反复退避重试，把最后那点时间全烧在无谓的重试上。
    //
    // kind 必须是 aborted，不能是 error。DSH 自己的 adapterFailureChunk 对
    // 「signal 已中止」或「code === 'ABORTED'」一律收成 aborted；本适配器上面那条
    // 已派出成员后被中止的路径（signal?.aborted 那一支）同样是 aborted。标成 error
    // 会让这次取消在会话里记成一次真实失败，跟宿主约定不一致。
    if (attempted === 0 && signal?.aborted) {
      yield {
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: safeFailure({ code: 'ABORTED', message: `请求在派出任何成员之前就被取消（号池 "${pool.displayName}" 没有成员被尝试）` }),
        },
      }
      return
    }

    const dead = pool.members.filter(member => member.enabled !== false && !this.plugin.available(member.provider))
    // 全池都没得派时，这次请求一个上游都没碰到，唯一有价值的信息是「还要等多久」。
    // 不说这个，界面上只剩一句「没有可用成员」，看着像插件坏了而不是额度用尽。
    const earliest = this.plugin.earliestRecovery(pool)
    const recoveryHint = earliest === undefined ? '' : `（最早 ${humanSpan(earliest - Date.now())}后恢复）`
    // 这里不能说「其余没有匹配 model 的成员」：候选由 orderedMembers 排出，而它
    // 只按「停用 / 服务商已被删除」过滤，从不按 model 过滤。2026-12-17 的崩溃日志里
    // 就抓到过这句假话——池里 4 个启用的成员全都认得那个 model，却被报成「不匹配」，
    // 让人顺着 model 方向白查一轮。真正被跳过的是下面这两类，各自计过数：
    //   - skippedCooling：冷却中 / 一分钟错误率过高被临时让开；
    //   - dead：服务商已被删除，适配器不在了。
    // attempted > 0 时一定带 lastFailure 走上面那条路，所以这里只会是「一个都没派」。
    const finalFailure = lastFailure ?? {
      message: `号池 "${pool.displayName}" 里没有可用成员：${skippedCooling} 个在冷却${dead.length === 0 ? '' : `、${dead.length} 个的服务商已被删除（${dead.map(m => m.provider).join('、')}）`}${recoveryHint}`,
      // code 保持 QUOTA：这里确实是额度用尽，不是限流。DSH 的 code 表里
      // RATE_LIMIT 挂着 retryChoice，但那只是「允许被配成可重试」，默认并不重试，
      // 现有消费者也没有按 QUOTA/RATE_LIMIT 分流；改成 RATE_LIMIT 换不来重试，
      // 反而丢掉「额度用尽」这个准确结论。可重试语义改用下面两个结构化字段表达。
      code: 'QUOTA',
      // 503 是 HTTP 语义上的「服务暂不可用、可以过会儿再来」，one-api / new-api 在
      // 没有可用渠道时也回 503；providerRetryAfterMs 则对标 OpenRouter 的
      // X-RateLimit-Reset 与 LiteLLM 的「最近一次冷却还剩几秒」。上层想退避就照这个
      // 等，不想退避也至少能从错误里读出到底是几分钟还是几天。
      // 注意 LlmError 的构造器要求 providerRetryAfterMs 是正的有限数，给 0 会让它
      // 抛错并盖掉真实原因，所以这里兜一个下限。
      status: 503,
      ...(earliest === undefined ? {} : { providerRetryAfterMs: Math.max(1, earliest - Date.now()) }),
    }
    // 最后这条 finish 同样要过出口规范化：lastFailure 来自成员适配器，可能带
    // 第三方字段，直接往上传会让上层写 llm/retry 时整条事件被拒收。
    yield { type: 'finish', reason: { kind: 'error', failure: safeFailure(finalFailure) } }
  }
}

// ---------- 插件本体 ----------

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const state = readState(config.statePath)
  /** 强制落盘的入口；createStateWriter 建好之后才有值。 */
  let pluginFlush = () => {}

  /** 路由 → 该池的注册句柄（registerAdapter 返回的可调用 disposer）。 */
  const handles = new Map()
  /** 因路由名被别的适配器占用而挂不上的池。 */
  const blocked = new Map()
  /** 上一次同步失败的原因，给状态工具和面板看。 */
  let lastSyncError
  /** 已注册路由的快照，避免每次同步都重排。 */
  let registeredRoutes = []
  /** 真正挂到 tools 服务上的工具名，给管理页当诊断用。 */
  const registeredToolNames = []

  // ---- 号池存储 ----

  /** 状态文件里有号池就用它；否则用配置种一遍并落盘。 */
  function seedPools() {
    const stored = Object.entries(state.pools)
      .map(([route, record]) => ({ route, record }))
      .sort((a, b) => (a.record?.order ?? 0) - (b.record?.order ?? 0))
    if (stored.length > 0 && !config.reseed) {
      const pools = []
      for (const { route, record } of stored) {
        const pool = poolFromRecord({ ...record, route })
        if (pool.members.length === 0) continue
        pools.push(pool)
      }
      if (pools.length > 0) return pools
    }
    return config.pools.map(pool => ({
      route: pool.route,
      displayName: pool.displayName,
      model: pool.model,
      ...(pool.shell === undefined ? {} : { shell: pool.shell }),
      shareCooldown: pool.shareCooldown,
      rotation: pool.rotation === true,
      ...(pool.declaredContextWindow === undefined ? {} : { declaredContextWindow: pool.declaredContextWindow }),
      ...(pool.declaredInputs === undefined ? {} : { declaredInputs: [...pool.declaredInputs] }),
      members: pool.members.map(member => ({ ...member })),
    }))
  }

  let pools = seedPools()

  /**
   * 一次性纠正历史账本：旧版本把上游给的恢复时刻按「默认值两倍」截短过，
   * 盘上留着的是截短后的 `blockedUntil`。这里按账本里存的原始错误文案重新解析
   * 上游时刻，只往长了补（绝不缩短 —— 缩短等于提前放回，就是那个 402 循环）。
   *
   * 为什么必须在读盘后立刻做：这些成员到点放回轮转，上游照样 402，白撞一轮。
   * 只改内存不改写法：真正落盘由 persist() 负责，一次性同步完就不再动。
   *
   * 第二件事，方向相反但同样必要：**把写得太长的收回来**。0.6.6 及以前按
   * `Math.max(默认时长, 上游时刻)` 算冷却，weekly 的默认 7 天会盖过上游说的更早
   * 时刻 —— doubao 实测被钉到 12-23 02:29，而上游原文写的是「reset at 2026-12-21
   * 00:00:00 +0800」，白等 58.5 小时。算法改对以后，那条已经写进状态文件的偏长
   * 记录不会自己变短（没有新失败就不重算），用户只会看到号还在被封。
   *
   * 两个方向都只信同一件东西：账本里存着的上游原文。读不出恢复时刻就一律不动 ——
   * 把一个真没额度的号提前放回轮转，代价是一整轮正式请求白撞，比多等几小时糟得多。
   */
  function repairTruncatedCooldowns() {
    const now = Date.now()
    const kinds = new Set(['weekly', 'window', 'quota', 'rateLimit', 'auth'])
    let repaired = 0
    for (const entry of Object.values(state.groups)) {
      if (entry === null || typeof entry !== 'object') continue
      if (!kinds.has(entry.kind)) continue
      const until = typeof entry.blockedUntil === 'number' ? entry.blockedUntil : 0
      // 只处理「还在冷却中」的账本：已经到期的交给半开探测去判断。
      if (until <= now) continue
      const resetAt = resetAtFromMessage(entry.message)
      if (resetAt === undefined || resetAt <= now) continue
      const wanted = Math.min(resetAt + 60_000, now + MAX_TRUSTED_RESET_MS)
      // 两个方向都纠正，判据是同一个 `wanted`：
      //   wanted > until → 旧版本按「默认值两倍」截短过，按上游补回来；
      //   wanted < until → 旧版本按 `Math.max` 让默认时长盖过上游，按上游收回来。
      // 相等时不动，避免每次读盘都白改一遍。
      if (wanted !== until) {
        entry.blockedUntil = wanted
        repaired += 1
      }
    }
    return repaired
  }
  repairTruncatedCooldowns()

  // 写盘：定义类变更（号池、成员、冷却）立刻落盘；纯统计类变更走一秒合并。
  const writeState = createStateWriter(config.statePath, state)
  // 给外部（测试、退出钩子）一个强制落盘的入口。
  pluginFlush = () => writeState.flush()

  function persist() {
    state.pools = {}
    pools.forEach((pool, index) => { state.pools[pool.route] = poolRecord(pool, index) })
    writeState(true)
  }
  persist()

  function poolOf(route) {
    return pools.find(pool => pool.route === route)
  }

  /**
   * 界面上的"壳子"：同名的池归到一组显示。这只影响排版，不影响注册成几条 provider
   * 路由 —— 每条池仍然是自己的路由。没显式写 shell 时按路由根推：克隆出来的
   * pool-2 / pool-3 自动和 pool 落在一起。
   */
  function shellKeyOf(pool) {
    const explicit = asString(pool.shell, undefined)
    if (explicit !== undefined) return explicit
    const root = String(pool.route).replace(/-\d+$/, '')
    return root.length > 0 ? root : pool.route
  }

  /** 壳子标题用根池的名字；没有根池就用路由名。 */
  function shellTitleOf(key) {
    const root = pools.find(pool => pool.route === key)
    if (root !== undefined) return root.displayName
    const first = pools.find(pool => shellKeyOf(pool) === key)
    return first === undefined ? key : first.displayName
  }

  /** 号池之间默认不共享冷却；keyGroup 里塞进池路由做命名空间。 */
  function groupKeyOf(pool, member) {
    const base = typeof member.keyGroup === 'string' && member.keyGroup.length > 0 ? member.keyGroup : member.label
    return pool.shareCooldown === true ? `\u0001shared\u0000${base}` : `${pool.route}\u0000${base}`
  }

  function maxAttempts(pool) {
    const own = asPositiveNumber(pool.maxAttemptsPerRequest, undefined)
    return Math.max(1, Math.trunc(own ?? Math.min(config.maxAttemptsPerRequest, Math.max(1, pool.members.length))))
  }

  /**
   * 轮转游标：池路由 → 下一个该排第一的成员位置。
   *
   * 为什么要有它：以前 orderedMembers 永远原样返回配置顺序，所有请求都先压第 1 位，
   * 第 1 位没额度就逐个往后撞，等于「名义上 6 个成员、实际只有 1 个在干活」。
   * 有了游标之后，每次派工把「轮到的那个成员」转成新的第 1 位，其余成员按原顺序
   * 跟在后面兜底。这样负载会平均落到每一条还活着的线上。
   *
   * 游标落盘（state.cursors）：以前它只活在内存里，每次重启 DS Bot 所有池的轮转
   * 位置都归零，第一条线连吃头几发。现在跟着状态文件走，重启接着上次的位置。
   * 只在内存里先改、由统一写盘节流器合并落盘 —— 推进游标不该触发一次同步磁盘写。
   */
  const rotationCursor = new Map()

  function rotationEnabled(pool) {
    return pool.rotation === true
  }

  /** 启动时把落盘的游标读回内存；坏值一律归零。 */
  function loadCursors() {
    for (const [route, value] of Object.entries(state.cursors ?? {})) {
      const raw = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
      if (raw > 0) rotationCursor.set(route, raw)
    }
  }
  loadCursors()

  /** 取出游标并按池成员数取模，防止成员增删后越界。 */
  function takeCursor(pool, size) {
    if (size <= 0) return 0
    const key = pool.route
    const raw = rotationCursor.get(key) ?? 0
    const cursor = ((raw % size) + size) % size
    const next = (cursor + 1) % size
    rotationCursor.set(key, next)
    // 跟着状态一起落盘（合并写入，不阻塞事件循环）。
    state.cursors = state.cursors ?? {}
    state.cursors[key] = next
    writeState()
    return cursor
  }

  /**
   * 按"轮转起点 + 权重表"排出候选。过滤：停用的、服务商已经被删掉的。
   *
   * model 是池的对外模型号时（常态），所有成员都是候选 —— 每个成员用自己的真实
   * 模型 id 发请求，上层只认一个号。
   *
   * 请求里带的是某个成员自己的模型号时（老会话、老配置里存着的号），把认得它的
   * 成员排在前面、其余成员跟在后面兜底：既尊重"点名"，又不会因为号对不上就把
   * 半个池子搁在那儿不用。这种"点名"请求不参与轮转（用户就是要那个号）。
   *
   * @param {object} pool - 池定义。
   * @param {string} [model] - 请求里带的模型号。
   * @param {boolean} [advance] - 是否推进游标。只读查询（界面/状态）传 false，
   *        否则浏览一次页面就把派工顺序带偏了。
   */
  function orderedMembers(pool, model, advance = true) {
    const all = pool.members.filter(member => member.enabled !== false && plugin.available(member.provider))
    const wanted = asString(model, undefined)
    // "点名"只在真正点名时才生效：请求里的模型号落在部分成员身上，才把那些成员提到
    // 前面。如果每个成员的模型号都等于请求里那个号，那等于没点名（上层拿到的是池内
    // 统一的模型号，认不出是哪一个）—— 这种情况必须照常轮转，不能退化成永远第 1 位。
    if (wanted !== undefined && wanted !== pool.model) {
      const matching = all.filter(member => member.model === wanted)
      if (matching.length > 0 && matching.length < all.length) {
        const rest = all.filter(member => member.model !== wanted)
        return [...matching, ...rest]
      }
    }
    if (all.length <= 1) return [...all]
    // 关掉轮转就是彻底回到旧行为：不但不铺权重表，连游标都不动、不做旋转。
    if (!rotationEnabled(pool)) return sortByPriority(pool, [...all])
    const table = weightedOrder(all, all.map(m => m.weight))
    if (table.length === 0) return [...all]
    const cursor = advance ? takeCursor(pool, table.length) : 0
    return sortByPriority(pool, rotateDedup(table, cursor))
  }

  /**
   * 在一份已经排好的候选序上做两件事：
   *
   *  1. 并发优先（least-busy，默认开）：当前有请求正在跑的成员往后放。不做这件事
   *     时，两个并发请求会都被轮转游标推到相邻线上、其中一个照样排队；做了之后
   *     第二个请求自然落到还空着的那条线上。只在"同样可选"的成员之间调整次序，
   *     不动轮转给出的均摊比例（稳定排序，忙闲相同的保持原序）。
   *  2. 延迟优先（preferFast，默认关）：按最近一次首字延迟从小到大排。默认关是
   *     因为它会让最慢的那条线几乎永远轮不到；用户明确想要"最快"时才开。
   *
   * 两者都只重排本次派工的顺序，不改任何成员的额度账本。
   */
  function sortByPriority(pool, members) {
    if (members.length <= 1) return members
    let list = members
    if (config.leastBusy) {
      list = list
        .map((member, index) => ({ member, index, busy: plugin.inflightOf(member) }))
        .sort((a, b) => (a.busy - b.busy) || (a.index - b.index))
        .map(item => item.member)
    }
    if (config.preferFast) {
      list = list
        .map((member, index) => ({ member, index, first: plugin.firstChunkOf(pool, member) }))
        .sort((a, b) => (a.first - b.first) || (a.index - b.index))
        .map(item => item.member)
    }
    return list
  }

  /**
   * 加权轮转：把 weight 真正接上。
   *
   * weight 表示「这个成员在一次完整轮转里被排到第一位的次数」。weight=1 的成员
   * 排 1 次，weight=2 排 2 次，weight=0.5 排 0.5 次（折算成每两轮排一次）。
   * 这样 deepseek-official 这类额度小的线可以写 0.5，open-design 这类主力写 2，
   * 派工比例就真是 1:4，而不是靠人工反复调顺序。
   *
   * 折算方式：把所有人的 weight 乘 2 再取整当"名额"，铺成一张长表，游标在这张
   * 长表上走 —— 比记浮点累加器简单，也不会因为浮点误差越走越偏。
   */
  function weightedOrder(all, weightList) {
    const quotas = all.map((_member, i) => {
      const w = Number.isFinite(weightList[i]) && weightList[i] > 0 ? weightList[i] : 1
      // 每单位权重给 2 格，最小 1 格：weight 0.5 → 1 格，weight 1 → 2 格，weight 2 → 4 格。
      return Math.max(1, Math.round(w * 2))
    })
    // 交错铺开，不能一个成员的名额连着排：连着排的话游标走一步还在同一个成员身上，
    // 轮转等于没生效（第一版就是这么错的）。按"每人先分一格、分完再看谁还欠"的顺序
    // 铺，得到 a,b,c,a,b,c… 这种既保住比例、又保证相邻两步一定换人的长表。
    const slots = []
    let remaining = quotas.reduce((sum, n) => sum + n, 0)
    while (remaining > 0) {
      for (let i = 0; i < all.length; i += 1) {
        if (quotas[i] <= 0) continue
        quotas[i] -= 1
        remaining -= 1
        slots.push(i)
      }
    }
    if (slots.length === 0) return [...all]
    return slots.map(index => all[index])
  }

  /**
   * 在一张"候选长表"上取轮转起点：游标走一步，返回从该位置开始、去重后的候选序。
   * 重复出现的成员第一次出现的位置生效，后面重复的跳过 —— 保证一个成员在一次
   * 请求里只被安排一次机会（真正的重试由 maxAttempts 控制，不靠这张表重复）。
   */
  function rotateDedup(table, cursor) {
    if (table.length === 0) return []
    const start = ((cursor % table.length) + table.length) % table.length
    const out = []
    const seen = new Set()
    for (let i = 0; i < table.length; i += 1) {
      const member = table[(start + i) % table.length]
      const key = `${member.provider}\u0000${member.label}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(member)
    }
    return out
  }

  /**
   * 容量信息缓存：provider|model → { at, value }。上游的上下文窗口、最大输出、
   * 输入类型都是元数据。首选来源是服务商的模型目录（配置里就写着 contextWindow），
   * 目录里没有才退回 resolveModel。读一次记十分钟，读不到就记成 unknown。
   */
  const capacityCache = new Map()
  const modelMetaCache = new Map()
  const CAPACITY_TTL_MS = 10 * 60 * 1000
  const CAPACITY_TIMEOUT_MS = 1500

  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), ms)
        if (typeof timer?.unref === 'function') timer.unref()
      }),
    ])
  }

  /** 一个服务商的模型目录（带缓存）。 */
  async function modelMetaOf(provider) {
    const hit = modelMetaCache.get(provider)
    if (hit !== undefined && Date.now() - hit.at < CAPACITY_TTL_MS) return hit.map
    const inner = plugin.innerFor(provider)
    if (inner === undefined) return new Map()
    const map = new Map()
    try {
      const list = await withTimeout(Promise.resolve(inner.listModels(provider)), CAPACITY_TIMEOUT_MS)
      for (const item of Array.isArray(list) ? list : []) {
        if (typeof item?.id === 'string' && item.id.length > 0) map.set(item.id, item)
      }
    } catch {
      // 读不到就当没有目录，下面会退回 resolveModel。
    }
    modelMetaCache.set(provider, { at: Date.now(), map })
    return map
  }

  /**
   * 从一条模型元数据里挑出容量字段。适配器之间的形状不一样，这里把见过的几种都认：
   * 目录里是扁平的 `contextWindow` / `maxTokens`，pi-ai 的 resolveModel 把窗口嵌在
   * `context.contextWindow`，输出上限叫 `maxTokens` 或 `defaultMaxTokens`。
   *
   * 推理档位也在这里一起抠出来：dsh 的模型元信息是
   * `reasoning: { efforts: [{ id, name }], defaultEffort? }`，池要把它原样宣告上去，
   * 上层才会在会话设置里给出档位选择。
   */
  function capacityFromMeta(meta) {
    const value = {}
    const contextWindow = typeof meta?.contextWindow === 'number'
      ? meta.contextWindow
      : typeof meta?.context?.contextWindow === 'number' ? meta.context.contextWindow : undefined
    if (contextWindow !== undefined && contextWindow > 0) value.contextWindow = contextWindow
    const maxTokens = typeof meta?.maxTokens === 'number'
      ? meta.maxTokens
      : typeof meta?.defaultMaxTokens === 'number' ? meta.defaultMaxTokens : undefined
    if (maxTokens !== undefined && maxTokens > 0) value.maxTokens = maxTokens
    const inputs = Array.isArray(meta?.inputModalities)
      ? meta.inputModalities
      : Array.isArray(meta?.input) ? meta.input : undefined
    if (inputs !== undefined) value.input = inputs

    if (meta?.reasoning !== undefined) {
      const reasoning = meta.reasoning
      if (reasoning === false || reasoning === null) {
        value.reasoning = { efforts: [] }
      } else if (Array.isArray(reasoning.efforts)) {
        const efforts = reasoning.efforts
          .map(item => (typeof item === 'string' ? item : item?.id))
          .filter(item => typeof item === 'string' && item.length > 0)
        value.reasoning = {
          efforts,
          ...(typeof reasoning.defaultEffort === 'string' ? { defaultEffort: reasoning.defaultEffort } : {}),
        }
      }
    }
    return value
  }

  /** 尽力补齐成员的能力信息（上下文窗口 / 最大输出 / 输入类型）。 */
  async function warmCapacity(pools) {
    const providers = [...new Set(pools.flatMap(pool => pool.members.map(member => member.provider)))]
    const metas = new Map()
    await Promise.allSettled(providers.map(async (provider) => {
      metas.set(provider, await modelMetaOf(provider))
    }))

    const jobs = []
    for (const pool of pools) {
      for (const member of pool.members) {
        if (plugin.innerFor(member.provider) === undefined) continue
        const key = `${member.provider}|${member.model}`
        const hit = capacityCache.get(key)
        if (hit !== undefined && Date.now() - hit.at < CAPACITY_TTL_MS) continue
        // 目录给的是"这个服务商宣告了哪些模型"，通常只有输入类型；窗口、输出上限
        // 和推理档位要在 resolveModel 里才有。两边都取，合起来。
        const fromCatalog = capacityFromMeta(metas.get(member.provider)?.get(member.model))
        const complete = fromCatalog.contextWindow !== undefined
          && fromCatalog.maxTokens !== undefined
          && fromCatalog.reasoning !== undefined
        if (complete) {
          capacityCache.set(key, { at: Date.now(), value: fromCatalog })
          continue
        }
        const inner = plugin.innerFor(member.provider)
        jobs.push((async () => {
          let merged = { ...fromCatalog }
          try {
            const info = await withTimeout(Promise.resolve(inner.resolveModel(member.provider, member.model)), CAPACITY_TIMEOUT_MS)
            merged = { ...capacityFromMeta(info), ...merged }
          } catch {
            // 读不到就保留目录里那一半。
          }
          const value = Object.keys(merged).length === 0 ? { unknown: true } : merged
          capacityCache.set(key, { at: Date.now(), value })
        })())
      }
    }
    if (jobs.length > 0) await Promise.allSettled(jobs)
  }

  function capacityFor(member) {
    const hit = capacityCache.get(`${member.provider}|${member.model}`)
    return hit === undefined ? undefined : hit.value
  }

  /**
   * 池对外宣告的「上下文窗口 / 输入类型」怎么算出来。
   *
   * poolModelInfo（真正报给 DSH 的那份）、界面快照、Bot 工具三处共用这一份，
   * 避免「界面写 1M、实际报 200K」这种口径打架。
   *
   * 两条路：
   *  - 池上有人工声明（declaredContextWindow / declaredInputs）→ 以声明为准。
   *    窗口只被一道真实能力夹住：成员自己报的最小窗口（成员确实跑不了那么大时
   *    不能替它吹牛）。夹到了会比声明值小，用 clamped + requested 告诉界面
   *    「你填的 1M 被夹到了 X」，不假装能跑 1M。输入类型直接按声明报，带图的请求
   *    由 streamFor 挑成员兜底。
   *    **配置里的 contextWindowCap 不夹声明值**：cap 是「没声明时替你保守一点」的
   *    全局默认；池上明确声明的是人对自己这条线路的真实判断，应当压过默认。
   *    （否则用户在界面上声明了 1M、对外却仍报 200K，等于这个开关没开。）
   *  - 没声明 → 和以前完全一样：窗口取成员最小（再封顶），输入类型取全员交集。
   */
  function publicInfoOf(pool, members) {
    const list = Array.isArray(members) ? members : pool.members.filter(member => member.enabled !== false && plugin.available(member.provider))
    const windows = []
    const inputSets = []
    for (const member of list) {
      const capacity = capacityFor(member)
      const known = capacity !== undefined && capacity.unknown !== true
      if (known && typeof capacity.contextWindow === 'number' && capacity.contextWindow > 0) windows.push(capacity.contextWindow)
      if (known && Array.isArray(capacity.input) && capacity.input.length > 0) inputSets.push(capacity.input)
    }
    const declaredWindow = asDeclaredWindow(pool.declaredContextWindow)
    const declaredInputs = asDeclaredInputs(pool.declaredInputs)
    const cap = config.contextWindowCap
    const out = {}
    if (declaredWindow !== undefined) {
      out.source = 'declared'
      out.requested = declaredWindow
      let effective = declaredWindow
      if (windows.length > 0) effective = Math.min(effective, Math.min(...windows))
      out.contextWindow = effective
      if (effective < declaredWindow) out.clamped = true
    } else if (windows.length > 0) {
      out.source = 'derived'
      const smallest = Math.min(...windows)
      out.contextWindow = typeof cap === 'number' && cap > 0 ? Math.min(smallest, cap) : smallest
    }
    if (declaredInputs !== undefined) {
      out.inputModalities = [...declaredInputs]
    } else if (inputSets.length > 0) {
      // 只用"每个成员都声明了"的交集；有成员没声明就不宣称输入类型。
      const declared = inputSets.length === list.length ? inputSets : []
      if (declared.length > 0) {
        const shared = declared.reduce((acc, current) => acc.filter(item => current.includes(item)))
        out.inputModalities = shared.length > 0 ? shared : ['text']
      }
    }
    return out
  }

  /** 池上的人工声明（没声明就不带字段），给快照 / 工具 / HTTP 返回用。 */
  function declarationOf(pool) {
    return {
      ...(asDeclaredWindow(pool.declaredContextWindow) === undefined ? {} : { declaredContextWindow: asDeclaredWindow(pool.declaredContextWindow) }),
      ...(asDeclaredInputs(pool.declaredInputs) === undefined ? {} : { declaredInputs: [...asDeclaredInputs(pool.declaredInputs)] }),
    }
  }

  /**
   * 池对外能提供哪些思考档位 = 可用成员的**并集**，但 `off` 有额外门槛：
   * 只有所有声明了档位的可用成员都支持 `off` 时才宣告它。
   *
   * 为什么不是交集：池里常混着"支持档位"和"没声明档位"的服务商（比如某些中转线
   * 没声明档位、而另一些声明了四档）。取交集会让整池一个档位都宣告不出来，用户根本选
   * 不到。取并集才让人能选，选完由 streamFor 把请求只派给支持该档位的成员。
   *
   * 两处不能照搬并集：
   *  - DSH 0.3 起会把这里的 defaultEffort 真正填进请求。若默认档只有部分成员支持，
   *    所有没显式选档的请求都会被它筛到那一两条线上，其余活线永远轮不到。因此默认档
   *    必须所有声明了档位的可用成员都支持，否则不宣告默认，让各成员走自己的默认。
   *  - DS Bot 的后台摘要看到池宣告 `off` 就优先选它。若只有豆包声明 `off`，它一冷却，
   *    整个号池连摘要都跑不了。`off` 只有全员声明时才代表这个池能稳定提供，才宣告。
   *    （完全没声明 reasoning 的成员原本就能接任何档位、只是不带该字段，不计入门槛。）
   */
  function aggregateReasoning(members) {
    const found = new Set()
    const defaults = []
    for (const member of members) {
      const capacity = capacityFor(member)
      const efforts = Array.isArray(capacity?.reasoning?.efforts) ? capacity.reasoning.efforts : []
      for (const id of efforts) found.add(id)
      if (typeof capacity?.reasoning?.defaultEffort === 'string') defaults.push(capacity.reasoning.defaultEffort)
    }
    // 只有声明了数组的成员才会被某个具体档位筛掉；未声明/容量未知的成员照旧保留。
    const declared = members
      .map(member => capacityFor(member)?.reasoning?.efforts)
      .filter(Array.isArray)
    const everyoneDeclares = id => declared.every(efforts => efforts.includes(id))
    if (found.has('off') && !everyoneDeclares('off')) found.delete('off')
    if (found.size === 0) return undefined
    const ordered = EFFORT_ORDER.filter(id => found.has(id))
    const extra = [...found].filter(id => !EFFORT_ORDER.includes(id))
    const efforts = [...ordered, ...extra]
    const defaultEffort = defaults.find(item => found.has(item) && everyoneDeclares(item))
    return {
      efforts: efforts.map(id => ({ id, name: id })),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    }
  }

  // 手动探针（「检测」按钮）的运行态：key = 池路由\u0000成员标签。只活在内存里，
  // 不落盘 —— 探针结论是一次性的"现在通不通"，重启后没有意义。
  const probeState = new Map()
  // 正在跑的探针，防止对同一个成员并发发两发。
  const probeInflight = new Map()

  /**
   * 一分钟错误率窗口：key = 池路由\u0000密钥组，值是这条线最近的成败事件。
   * 只活在内存里 —— 它回答的是"这条线现在稳不稳"，进程重启后重新观察。
   */
  const sampleLog = new Map()
  // 当前在飞的请求数：并发时挑最闲的那条线（LiteLLM 的 least-busy）。
  const inflight = new Map()
  /**
   * 会话粘性：key = 池路由\u0000sessionId，值是最近落到的成员标签和时间。
   * 只活在内存 —— 重启后重新观察即可，错了也只是第一轮不粘。
   */
  const sticky = new Map()

  /** 取一个成员最近一分钟的成败计数。 */
  function recentSamples(pool, member) {
    const key = groupKeyOf(pool, member)
    const now = Date.now()
    const list = (sampleLog.get(key) ?? []).filter(item => now - item.at < ERROR_RATE_WINDOW_MS)
    sampleLog.set(key, list)
    let ok = 0
    let fail = 0
    for (const item of list) {
      if (item.ok) ok += 1
      else fail += 1
    }
    return { ok, fail }
  }

  const plugin = {
    /** 这两个开关给 streamFor 用（类方法拿不到模块里的 config）。 */
    stickyOn: config.stickyEnabled !== false,
    halfOpenOn: config.halfOpenEnabled !== false,
    /** 从内部路由表里取某个成员 provider 的适配器实例。 */
    innerFor(provider) {
      try {
        // dsh-llm 没有公开这条查询，但适配器实例挂在内部表上；注册顺序由
        // llm/adapters-updated 事件保证，拿不到就等下一次拓扑变化再试。
        return ctx.llm.registration?.(provider)?.adapter
      } catch {
        return undefined
      }
    },
    /**
     * 把成员适配器上的可选能力转发出去。dsh 调其中几个时**不走可选链**，池适配器
     * 上缺一个方法就是 TypeError（压缩、用量统计会撞上）。按池的顺序取第一个实现
     * 了该方法的成员的返回值；谁都没实现就返回 undefined，让平台退回默认行为。
     */
    delegateCapability(route, method, ...rest) {
      const pool = plugin.pool(route)
      if (pool === undefined) return undefined
      // 转发能力也是只读，不推进轮转游标。
      for (const member of orderedMembers(pool, pool.model, false)) {
        const inner = plugin.innerFor(member.provider)
        const fn = inner === undefined ? undefined : inner[method]
        if (typeof fn !== 'function') continue
        try {
          // 把 provider/model 换成成员的，其余参数原样带过去。
          return fn.call(inner, member.provider, member.model, ...rest)
        } catch {
          // 某个成员的实现炸了不该连累整池，继续找下一个。
        }
      }
      return undefined
    },
    log(level, message) {
      const logger = ctx.logger
      if (logger === undefined) return
      const fn = typeof logger[level] === 'function' ? logger[level] : logger.info
      fn.call(logger, `[llm-key-pool] ${message}`)
    },
    pool: poolOf,
    pools: () => [...pools],
    firstRoute: () => (pools.length === 0 ? undefined : pools[0].route),
    /** 这个服务商现在还在不在（被删掉之后就是 false）。 */
    available(provider) {
      return plugin.innerFor(provider) !== undefined
    },
    orderedMembers,
    maxAttempts,
    warmCapacity,
    capacityFor,
    /**
     * 成员与某个思考档位的关系，分四态（档位派发只认这个判据）：
     * - 'supported'        容量读到了，且它声明的 efforts 里含这一档 → 发这一档。
     * - 'unsupported'      容量读到了、它声明了档位，但不含这一档（比如只支持 low）
     *                      → 上层选这档时不派给它，避免被上游拒收。
     * - 'undeclared'       容量读到了（窗口/输出都在），但根本没声明 reasoning。
     *                      典型是某些中转线：号有额度、链路通，只是不认
     *                      reasoningEffort 字段。选了档位也**保留它当候选、但不发档位
     *                      字段**，走上游自己的默认档 —— 这就是"未声明不发档位"修法。
     * - 'capacity-unknown' 容量还没读进来（缓存未命中/读失败）。沿用旧容错：不轻易把
     *                      成员踢出，照常发档位，真被上游拒了还有失败冷却兜底。
     * 旧实现把 undeclared 也当成放行（照发档位），于是 high 被发给不声明档位的中转，
     * 上游回 UNSUPPORTED_REASONING_EFFORT、成员被 config 类冷却，放出来再被打回，死循环。
     * 这里把 undeclared 单独拆出来，不再给它发档位。
     */
    effortRelation(member, effort) {
      const capacity = capacityFor(member)
      if (capacity === undefined || capacity.unknown === true) return 'capacity-unknown'
      const efforts = capacity.reasoning?.efforts
      if (!Array.isArray(efforts)) return 'undeclared'
      return efforts.includes(effort) ? 'supported' : 'unsupported'
    },
    /**
     * 宽松布尔：仅"明确不支持 unsupported"或"未声明 undeclared（发了会被拒）"算 false；
     * 容量暂时读不到时仍放行，避免缓存没热就把成员误降级。需要区分"未声明但可走默认档"
     * 的场合，直接用 effortRelation，不要只看这个布尔。
     */
    supportsEffort(member, effort) {
      const relation = this.effortRelation(member, effort)
      return relation === 'supported' || relation === 'capacity-unknown'
    },
    /** 这个会话上次落在哪条成员线上（没有就 undefined）。 */
    stickyMember(pool, sessionId) {
      const hit = sticky.get(`${pool.route}\u0000${sessionId}`)
      if (hit === undefined) return undefined
      if (Date.now() - hit.at > STICKY_TTL_MS) {
        sticky.delete(`${pool.route}\u0000${sessionId}`)
        return undefined
      }
      return hit.label
    },
    /** 记下这次会话落在了谁身上；成功后调用。 */
    pinSticky(pool, sessionId, label) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      if (sticky.size >= STICKY_MAX_ENTRIES) {
        // 表满了先清掉已经过期的；还满就丢掉最早那条（Map 保序，第一条最老）。
        const now = Date.now()
        for (const [key, value] of sticky) {
          if (now - value.at > STICKY_TTL_MS) sticky.delete(key)
        }
        if (sticky.size >= STICKY_MAX_ENTRIES) {
          const oldest = sticky.keys().next()
          if (!oldest.done) sticky.delete(oldest.value)
        }
      }
      sticky.set(`${pool.route}\u0000${sessionId}`, { label, at: Date.now() })
    },
    /**
     * 池对外那一个模型号的元信息：上下文窗口取最小、输入类型取交集、推理档位取并集。
     * 拿不准就不宣称 —— 上层以为能发图片/能选 high，结果打给一个不支持的成员，
     * 那是必然失败。
     *
     * 关键形状：dsh 的 `LlmResolvedModelInfo` 把窗口嵌在 `context.contextWindow`，
     * 请求里**没有**平铺的 `contextWindow` 字段。平铺报上去会被 `normalizeModelInfo`
     * 静默丢掉，压缩器读到 `info.context === undefined` 就拒绝压缩（报
     * "no context capacity ... configure contextWindow on that adapter model"），
     * 上下文用量也算不出百分比。所以这里必须按 dsh 的嵌套形状报。
     *
     * 输出上限只在**每个成员都声明了**的时候报最小值。只有部分成员声明就报上去，
     * dsh 会拿它当这一发的 `max_tokens` 发给随便哪个成员，遇到上限更小的成员必 400。
     */
    async poolModelInfo(pool, signal) {
      const members = pool.members.filter(member => member.enabled !== false && plugin.available(member.provider))
      if (members.length === 0) return {}
      await warmCapacity([pool])

      const caps = []
      let everyCapDeclared = true
      for (const member of members) {
        const capacity = capacityFor(member)
        const known = capacity !== undefined && capacity.unknown !== true
        if (known && typeof capacity.maxTokens === 'number' && capacity.maxTokens > 0) {
          caps.push(capacity.maxTokens)
        } else {
          everyCapDeclared = false
        }
      }

      const info = {}
      // 对外窗口 / 输入类型：人工声明优先，其次按成员推导（含封顶与夹取），三处共用一份。
      const pub = publicInfoOf(pool, members)
      if (typeof pub.contextWindow === 'number' && pub.contextWindow > 0) {
        // 形状必须是 dsh 认的嵌套 context.contextWindow（见上面的说明）。
        info.context = { contextWindow: pub.contextWindow }
      }
      if (everyCapDeclared && caps.length === members.length) info.defaultMaxTokens = Math.min(...caps)
      if (Array.isArray(pub.inputModalities) && pub.inputModalities.length > 0) info.inputModalities = pub.inputModalities

      // 推理档位：每个成员都支持的档位才算池支持。
      const reasoning = aggregateReasoning(members)
      if (reasoning !== undefined) info.reasoning = reasoning
      void signal
      return info
    },
    /**
     * 这条线现在还能不能派。三种状态：
     *
     *  - `ready`    —— 不在冷却里，正常参与轮转。
     *  - `blocked`  —— 冷却期内，硬挡，谁都不能碰。
     *  - `half-open`—— 冷却刚到期、但这条线此前被撞回来过（probeFails > 0）。
     *    上游额度很可能还没回来，直接满额放回轮转就会再烧一次机会。这时它是
     *    「备胎里的备胎」：只要池里还有任何别的可用成员，就先跳过它；只有全池
     *    只剩它一个时才放行。放行这次成功就清零 probeFails，失败则按 2 的幂续冷。
     *
     * 这一条正是 LiteLLM 的 cooldown 恢复带验证、one-api 的 channel 健康检查
     * 在做的事：别让"刚解封"等于"立刻挨打"。
     */
    memberState(pool, member) {
      const entry = state.groups[groupKeyOf(pool, member)]
      if (entry === undefined) return 'ready'
      const until = typeof entry.blockedUntil === 'number' ? entry.blockedUntil : 0
      const now = Date.now()
      if (until > now) return config.skipCoolingMembers ? 'blocked' : 'ready'
      if (!plugin.halfOpenOn) return 'ready'
      const fails = typeof entry.probeFails === 'number' ? entry.probeFails : 0
      // 冷却到期且此前半开失败过：先当半开。
      if (until > 0 && fails > 0) return 'half-open'
      return 'ready'
    },
    /** 只需要"能不能现在就派"时用这个；半开不算能派。 */
    cooling(pool, member) {
      const status = plugin.memberState(pool, member)
      return status === 'blocked' || status === 'half-open'
    },
    /** 这条线此刻是不是半开（冷却到期但此前被撞回来过）。给界面用。 */
    halfOpen(pool, member) {
      return plugin.memberState(pool, member) === 'half-open'
    },
    /**
     * 池里最早恢复的时刻（毫秒）。没有成员在冷却就返回 undefined。
     *
     * 只给「全池都没有可用成员」那条收尾错误用：那次请求一个上游都没碰到，用户和
     * 上层唯一能得到的有效信息就是「还要等多久」。不说这个，界面只剩一句
     * 「没有可用成员」，看起来像插件坏了。
     */
    earliestRecovery(pool) {
      const now = Date.now()
      let earliest
      for (const member of pool.members) {
        if (member.enabled === false) continue
        const entry = state.groups[groupKeyOf(pool, member)]
        if (entry === undefined) continue
        const until = typeof entry.blockedUntil === 'number' ? entry.blockedUntil : 0
        if (until > now && (earliest === undefined || until < earliest)) earliest = until
      }
      return earliest
    },
    /**
     * 一分钟错误率：最近 60 秒内这条线的失败占比超过阈值就不派它。
     *
     * 和冷却的区别很重要：冷却是一次失败后的"停一段"，这里只是"现在这条线在抖，
     * 先让别人接"，不进冷却账本、不改任何持久状态，六十秒后样本滚出窗口就自动
     * 回到候选里。LiteLLM 的 error-rate 规则就是这个意思。
     */
    erratic(pool, member) {
      if (!config.skipCoolingMembers) return false
      const recent = recentSamples(pool, member)
      const total = recent.ok + recent.fail
      // 样本太少时不判断：只跑过一两次就判死，反而把好好的线剔掉。
      if (total < ERROR_RATE_MIN_SAMPLES) return false
      return recent.fail / total > config.errorRateThreshold
    },
    /** 这条线当前连续失败了几次。成功后归零。 */
    failStreak(pool, member) {
      const entry = state.groups[groupKeyOf(pool, member)]
      return typeof entry?.failStreak === 'number' ? entry.failStreak : 0
    },
    /** 这一类失败容忍几次才真冷却。0 = 不容忍，第一次就停。 */
    allowedFails(kind) {
      const value = config.allowedFails[kind]
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
    },
    /**
     * 当前在飞的请求数。并发时用它挑"最闲的那条线"（LiteLLM 的 least-busy）。
     * 只活在内存：进程重启归零，反正重启时也没有在飞的请求了。
     */
    enter(member) {
      const key = `${member.provider}\u0000${member.label}`
      inflight.set(key, (inflight.get(key) ?? 0) + 1)
    },
    leave(member) {
      const key = `${member.provider}\u0000${member.label}`
      const next = (inflight.get(key) ?? 1) - 1
      if (next <= 0) inflight.delete(key)
      else inflight.set(key, next)
    },
    inflightOf(member) {
      return inflight.get(`${member.provider}\u0000${member.label}`) ?? 0
    },
    /**
     * 这个成员最近一次的首字延迟（毫秒）；没跑过就当"不好不坏"给一个中间值，
     * 不能让新成员因为没数据被永远排到最后，也不能让它永远排第一。
     */
    firstChunkOf(pool, member) {
      const entry = state.groups[groupKeyOf(pool, member)]
      const stats = entry?.stats
      if (stats === undefined || typeof stats !== 'object') return Number.MAX_SAFE_INTEGER
      const value = stats.firstChunkMs
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Number.MAX_SAFE_INTEGER
    },
    /** 记一次「派工了、结果还行」的样本，供一分钟错误率用（只在内存，不落盘）。 */
    noteSample(pool, member, ok) {
      const key = groupKeyOf(pool, member)
      const now = Date.now()
      const list = (sampleLog.get(key) ?? []).filter(item => now - item.at < ERROR_RATE_WINDOW_MS)
      list.push({ at: now, ok })
      sampleLog.set(key, list)
      if (ok) {
        // 一次成功就把连续失败计数归零：抖动过去了。
        const entry = state.groups[key]
        if (entry !== undefined && entry.failStreak !== undefined) delete entry.failStreak
        return
      }
      const entry = state.groups[key] ?? {}
      entry.failStreak = (typeof entry.failStreak === 'number' ? entry.failStreak : 0) + 1
      state.groups[key] = entry
    },
    /** 标记一次失败，返回实际冷却时长（毫秒）。 */
    cool(pool, member, kind, failure) {
      const group = groupKeyOf(pool, member)
      const now = Date.now()
      let ms = config.cooldown[kind] ?? config.cooldown.other
      // 上游这次亲口给出的恢复时刻（毫秒时间戳）。它和「默认值猜出来的 ms」不是
      // 一个可信级别：下面「只准延长」的判断要区别对待，不能让它挡住更精确的信息。
      let upstreamResetAt = 0
      // 额度类失败优先信上游自己给的恢复时刻：中转站常在 402/429 里写 reset_at，
      // 到点就放回来，比猜"5 小时/7 天"精确。
      //
      // 这里**不再按「默认值的两倍」封顶**。以前那样做的后果是实测出来的：
      //   open-design  上游说 reset_at 12-08 16:38（约 25 小时后），被封到 3.4 小时；
      //   foooolare    上游说 12-09 11:15（约 44 小时后），被封到 10 小时；
      //   doubao       上游说 12-10 23:59（月额度），被封到 9.6 小时。
      // 三条全是「到点放回轮转 → 上游照样 402/429 → 再进冷却」，白撞一轮还把
      // 一次真请求烧在这条线上。上游既然写了恢复时刻，就按它等；封顶只防荒谬值，
      // 用 MAX_TRUSTED_RESET_MS（90 天）兜底。
      //
      // 这个分支**必须以上游为准**，不能拿默认值去 max。以前写的是 `Math.max(ms, ...)`，
      // 后果 2026-12 在 doubao 上实测到：上游说「weekly quota，reset at 2026-12-21
      // 00:00 +0800」（距今约 4.56 天），而 weekly 的默认冷却正好是 7 天，max 取了 7 天，
      // 把这个号钉到 12-23 02:29 —— 白等 58.5 小时。默认值只是「上游什么都没说」时的
      // 猜测，一旦上游给了精确时刻，猜测就该让位，否则等得比上游承诺的还久。
      // `fromUpstream` 已含 +60 秒余量，且被 MAX_TRUSTED_RESET_MS 夹住，
      // 所以这里的下限天然 >= 60 秒，不会因为上游写出一个近点就疯狂重试。
      if (kind === 'weekly' || kind === 'window' || kind === 'quota' || kind === 'rateLimit' || kind === 'auth') {
        const resetAt = resetAtFromMessage(failure?.message)
        if (resetAt !== undefined && resetAt > now) {
          const fromUpstream = Math.min(resetAt - now + 60_000, MAX_TRUSTED_RESET_MS)
          ms = fromUpstream
          upstreamResetAt = resetAt
        }
      }
      // 上游给了 Retry-After 就尊重它，同样不超两倍封顶。
      const retryAfter = typeof failure?.providerRetryAfterMs === 'number' && failure.providerRetryAfterMs > 0
        ? failure.providerRetryAfterMs
        : undefined
      if (retryAfter !== undefined) ms = Math.min(Math.max(ms, retryAfter), ms * 2)
      const previous = state.groups[group] ?? {}
      const at = now
      // 冷却只准延长、不准缩短。一次 30 秒的瞬时抖动如果能把「周额度耗尽到 7 号」
      // 覆盖成「半分钟后就能用」，成员会被错误地放回轮转，正式请求一连上又是 429，
      // 整轮就卡在那儿。所以新算出的时长比原有剩余冷却短时，保留原有的那条，
      // 连同它的 kind/code/message 一起保留 —— 否则界面会显示「瞬时抖动」却挂着
      // 一个一周后的恢复时间，自相矛盾。
      //
      // 有一个例外：这次失败**自带上游的恢复时刻**（upstreamResetAt > 0）。那时新的
      // 记录不是猜测，而是上游的最新说法，比旧记录权威。不加这个例外，旧版本按
      // `Math.max` 写下的那条过长冷却会永久钉住 —— doubao 被钉到 12-23（比上游多
      // 58.5 小时），之后哪怕采用新算法，失败一次仍会被 keepPrevious 保回 12-23，
      // 自己永远走不出这个偏长的坑。收紧方向允许被上游覆盖，放宽方向仍然只准延长。
      const previousUntil = typeof previous.blockedUntil === 'number' && previous.blockedUntil > now
        ? previous.blockedUntil
        : 0
      const upstreamOverrides = upstreamResetAt > 0 && previousUntil > upstreamResetAt + 60_000
      // 统计必须原样带过来。以前这里重建记录时只保留失败字段，导致「攒了九千次
      // 成功、统计里还是 requests=1」这种假数字 —— 统计和冷却账本同住一条记录，
      // 谁重建这条记录，谁就得负责把统计搬过去。
      const stats = rollDay(normalizeStats(previous.stats), at)
      stats.fail += 1
      stats.today.fail += 1
      stats.causes[kind] = (stats.causes[kind] ?? 0) + 1

      // 半开探测的失败计数：只有「已经解封后又被撞回来」才算连续探失败，下限翻倍。
      // 判据是「之前那条冷却已经到期了」（到期的冷却意味着它已经进过半开状态），
      // 那么这次失败就是半开探测失败 → probeFails + 1，续冷按 2 的幂拉长。
      // 冷却期内又来一次失败（比如探测手动点了、或者并发的另一条请求撞上）不算，
      // 否则一个本来就要等一天的号会被几次并发撞成几何级数。
      const hadExpired = typeof previous.blockedUntil === 'number' && previous.blockedUntil <= now && previous.blockedUntil > 0
      const previousProbeFails = typeof previous.probeFails === 'number' && previous.probeFails > 0 ? previous.probeFails : 0
      const probeFails = hadExpired ? Math.min(previousProbeFails + 1, 10) : previousProbeFails
      let effectiveMs = ms
      if (probeFails > 0) {
        // 第 1 次半开失败不多罚（ms 本身已经是这类失败的默认时长），从第 2 次起翻倍。
        const factor = Math.pow(2, Math.max(0, probeFails - 1))
        effectiveMs = Math.min(ms * factor, Math.max(ms, HALF_OPEN_MAX_BACKOFF_MS))
      }
      const keepPrevious = previousUntil > now + effectiveMs && !upstreamOverrides
      state.groups[group] = keepPrevious
        ? {
            ...previous,
            failCount: (typeof previous.failCount === 'number' ? previous.failCount : 0) + 1,
            lastFailureAt: now,
            // 半开失败计数要跟着一起搬，否则一直在"第 1 次"，退避永远不生效。
            ...(probeFails > 0 ? { probeFails } : {}),
            stats,
          }
        : {
            blockedUntil: now + effectiveMs,
            kind,
            code: typeof failure?.code === 'string' ? failure.code : 'UNKNOWN',
            message: scrubSecrets(failure?.message).slice(0, 400),
            label: member.label,
            pool: pool.route,
            failCount: (typeof previous.failCount === 'number' ? previous.failCount : 0) + 1,
            okCount: typeof previous.okCount === 'number' ? previous.okCount : 0,
            lastFailureAt: now,
            // 半开探测失败次数：冷却到期后被撞回来的次数。成功一次就清零。
            ...(probeFails > 0 ? { probeFails } : {}),
            ...(typeof previous.lastOkAt === 'number' ? { lastOkAt: previous.lastOkAt } : {}),
            stats,
          }
      writeState(true)
      // 保留原冷却时，返回的必须是「实际上还会被挡多久」，否则界面会按这次
      // 短失败显示一个 30 秒的倒计时，跟真实的恢复时刻对不上。
      return keepPrevious ? previousUntil - now : effectiveMs
    },
    /**
     * 一次成功：清掉冷却，保留最后一次失败的痕迹便于排查。
     *
     * `options.keepQuota` 给探针用：探针发的是极小请求，能穿过的额度限制
     * 不等于正式请求也能穿过。doubao 实测过这一条 —— 周额度耗尽后，探针
     * 偶尔还能拿到一次 117 字的正常应答，但正式请求仍然 429。所以探针成功
     * 只证明「链路通、推理在跑」，不代表额度回来了，遇到额度类冷却就不解。
     */
    markHealthy(pool, member, options = {}) {
      const group = groupKeyOf(pool, member)
      const previous = state.groups[group] ?? {}
      const at = Date.now()
      const blocked = typeof previous.blockedUntil === 'number' && previous.blockedUntil > at
      const quotaBlocked = blocked && QUOTA_KINDS.has(previous.kind)
      const keepBlock = options.keepQuota === true && quotaBlocked
      const wasBlocked = blocked && !keepBlock
      const stats = rollDay(normalizeStats(previous.stats), at)
      stats.ok += 1
      stats.today.ok += 1
      const entry = {
        okCount: (typeof previous.okCount === 'number' ? previous.okCount : 0) + 1,
        failCount: typeof previous.failCount === 'number' ? previous.failCount : 0,
        lastOkAt: at,
        // 同上：重建记录必须把统计搬过去，否则每成功一次统计就回一次原点。
        stats,
      }
      // 保留额度冷却时，blockedUntil 必须一起搬过来，否则等于悄悄解封。
      if (keepBlock) entry.blockedUntil = previous.blockedUntil
      for (const key of ['kind', 'code', 'message', 'lastFailureAt', 'label', 'pool']) {
        if (previous[key] !== undefined) entry[key] = previous[key]
      }
      // 真恢复（没在保额度冷却）时把半开失败计数清零：下一次再被撞回来，从第 1 次
      // 重新计退避，不能让一条线一辈子背着历史包袱。保额度冷却时计数保留——它还没
      // 被真正放回轮转，谈不上"恢复"。
      if (!keepBlock && typeof previous.probeFails === 'number') entry.probeFails = 0
      state.groups[group] = entry
      // 冷却账本变动必须立刻落盘：一位已失效的成员被错误放回调度，代价是一整轮
      // 正式请求白撞。这次写入不参与统计类的合并节流。
      if (wasBlocked || keepBlock) writeState(true)
    },
    /**
     * 记一次请求的用量：token、缓存命中、首字延迟、生成速度。
     * 流真的跑完才调（成功和失败都算）：失败那次上游照样扣了 token，
     * 不记就少算钱。累加值跟着冷却记录一起存在同一个 group 里。
     */
    recordUsage(pool, member, sample) {
      if (sample === undefined) return
      const num = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0)
      const group = groupKeyOf(pool, member)
      const previous = state.groups[group] ?? {}
      const at = Date.now()
      const stats = rollDay(normalizeStats(previous.stats), at)
      const input = num(sample.input)
      const output = num(sample.output)
      const cacheRead = num(sample.cacheRead)
      const cacheWrite = num(sample.cacheWrite)
      stats.requests += 1
      stats.input += input
      stats.output += output
      stats.cacheRead += cacheRead
      stats.cacheWrite += cacheWrite
      stats.today.requests += 1
      stats.today.input += input
      stats.today.output += output
      stats.today.cacheRead += cacheRead
      stats.today.cacheWrite += cacheWrite
      if (input + output + cacheRead + cacheWrite > 0) addBucket(stats, at, input, output)
      // 速度与首字延迟只留最近一次的样本：历史平均会把"刚换号"的当下表现冲淡，
      // 而用户看这一栏正是想判断"这个号现在快不快"。
      if (num(sample.decodeMs) > 0 && num(sample.decodeTokens) > 0) {
        stats.decodeMs = num(sample.decodeMs)
        stats.decodeTokens = num(sample.decodeTokens)
      }
      if (num(sample.firstChunkMs) > 0) stats.firstChunkMs = num(sample.firstChunkMs)
      state.groups[group] = { ...previous, stats }
      // 纯统计：走合并写入。模型每答完一次就同步写一次盘，会在事件循环上堆磁盘
      // 等待，并发一上来就是肉眼可见的顿；这里合并成一秒一次。
      writeState()
    },
    /**
     * 手动检测一个成员「现在到底通不通」，并且**验证思考档位是不是真的生效**。
     * 和正式请求走同一个内部适配器，但：
     *  - 不读冷却表 —— 被冷却的成员也能被点醒；
     *  - 发一个思考档位（默认取成员自己配的档，没配就取它声明档位的中间那档），
     *    并检查上游有没有真的回思考内容 —— 只发档位不看回显是测不出「推理到底
     *    开没开」的：上游可以收下档位却按非思考模式答；
     *  - 只发一句最小请求，成功就清掉它的冷却（额度恢复了就立刻放回调度）。
     * 结果只存在内存里，界面据此显示，不落盘。
     */
    async probeMember(pool, member, options = {}) {
      const key = `${pool.route}\u0000${member.label}`
      const now = Date.now()
      const inflight = probeInflight.get(key)
      if (inflight !== undefined) return inflight
      const previous = probeState.get(key)
      if (previous?.status === 'running') return previous
      if (previous !== undefined && now - previous.at < PROBE_MIN_GAP_MS && options.force !== true) {
        return previous
      }

      const running = { status: 'running', at: now }
      probeState.set(key, running)
      probeInflight.set(key, Promise.resolve().then(() => plugin.runProbe(pool, member, key, now, options)))
      try {
        return await probeInflight.get(key)
      } finally {
        probeInflight.delete(key)
      }
    },
    async runProbe(pool, member, key, startedAt, options = {}) {
      const inner = plugin.innerFor(member.provider)
      const finish = (result) => {
        const record = { at: Date.now(), ...result }
        probeState.set(key, record)
        return record
      }
      if (inner === undefined) {
        return finish({ status: 'error', code: 'NO_ADAPTER', message: '这个服务商当前没有适配器（可能已被删除）' })
      }

      // 探针要按「这个成员声明了哪些档位」挑一档发出去，先把它自己的能力取回来。
      // 正式请求会提前预热整池，但探针可能在池还没被请求过时就被点（比如刚装完插件、
      // 或刚加进来的新成员），这时 capacityCache 是空的、挑不出档位，就会退化成
      // 「不发档位」——那正好是这次要修掉的、测不出推理的旧行为。
      await warmCapacity([{ members: [member] }])

      // 探针请求：一句话、带上思考档位、压到最低输出、带上超时。
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
      if (typeof timer?.unref === 'function') timer.unref()
      const request = {
        provider: member.provider,
        model: member.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        maxTokens: PROBE_MAX_TOKENS,
        signal: controller.signal,
      }
      // 探针要验证的就是思考档位，所以这一档必须发出去。优先用成员自己配的档，
      // 没配就取它声明支持档位里偏中间的那一档（off 不算思考，跳过）。
      const probeEffort = pickProbeEffort(member, capacityFor(member))
      if (probeEffort === undefined) delete request.reasoningEffort
      else request.reasoningEffort = probeEffort

      let text = ''
      let reasoning = ''
      let sawFinish = false
      let failure
      try {
        const prepared = typeof inner.prepareCall === 'function'
          ? await inner.prepareCall(member.provider, member.model, request.signal)
          : undefined
        const stream = prepared === undefined ? inner.stream(request) : prepared.stream(request)
        for await (const chunk of stream) {
          if (chunk?.type === 'finish') {
            const reason = chunk.reason
            if (reason?.kind === 'error' || reason?.kind === 'aborted') {
              failure = reason.failure ?? { code: 'UNKNOWN', message: '成员返回了空的失败原因' }
            } else {
              // 与正式请求同一判据：非 error/aborted 的 finish 就算这次调用成功。
              sawFinish = true
            }
            break
          }
          // 思考模型会把 maxTokens 花在推理上、来不及吐正文，所以两种 delta 都收下。
          if (typeof chunk?.text === 'string') {
            if (chunk.type === 'text-delta') text += chunk.text
            else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
          }
        }
      } catch (error) {
        failure = {
          message: error instanceof Error ? error.message : String(error),
          code: typeof error?.code === 'string' ? error.code : 'TRANSPORT',
        }
      } finally {
        clearTimeout(timer)
      }

      const elapsedMs = Date.now() - startedAt
      if (failure === undefined && sawFinish) {
        // 正常结束说明链路、鉴权、推理都通，可以清掉「抖动类」冷却让它回到轮转。
        // 但额度类冷却默认不清：探针是极小请求，能穿过去不等于正式请求也能穿过去。
        // doubao 上实测过 —— 周额度耗尽后探针照样拿到 117 字正常应答，正式请求
        // 仍然 429。清了就等于把一个用不了的成员放回调度，整轮又要卡住。
        //
        // 但「我刚给这个号充了钱」是另一种情况：额度确实回来了，用户就是要它立刻
        // 参与调度，没有别的办法让插件知道。所以「刷新额度」那条路径显式传
        // releaseQuota: true，才把额度类冷却一起清掉。普通「检测」永远走默认值。
        plugin.markHealthy(pool, member, { keepQuota: options.releaseQuota !== true })
        const sample = (text.length > 0 ? text : reasoning).slice(0, 24)
        // 推理验证：发了档位却一点思考内容都没回来 → 上游收下了档位但没真按思考
        // 模式跑。这不影响连通性（照样算健康、清抖动冷却），但必须如实告诉用户，
        // 否则「检测通过」会被误读成「推理开了」。
        const reasoningState = probeEffort === undefined
          ? 'not-applicable'
          : (reasoning.length > 0 ? 'observed' : 'silent')
        return finish({
          status: 'ok',
          elapsedMs,
          ...(sample.length > 0 ? { sample } : {}),
          ...(probeEffort === undefined ? {} : { effort: probeEffort }),
          reasoning: reasoningState,
          ...(reasoning.length > 0 ? { reasoningChars: reasoning.length } : {}),
        })
      }
      if (failure === undefined) {
        // 流在 finish 之前就断了：按传输截断处理，不当成额度耗尽。
        failure = { code: 'STREAM_CLOSED', message: `成员 ${member.label} 的流在 finish 之前结束` }
      }
      const kind = classifyFailure(failure)
      // 检测失败也记账：用户正是想知道它恢复没有，没恢复就按类别刷新冷却，
      // 避免一个已经失效的成员因为旧冷却到期又被排进正式请求。
      const cooldownMs = plugin.cool(pool, member, kind, failure)
      return finish({
        status: 'fail',
        kind,
        code: typeof failure.code === 'string' ? failure.code : 'UNKNOWN',
        message: scrubSecrets(typeof failure.message === 'string' ? failure.message : String(failure)).slice(0, 300),
        cooldownMs,
        elapsedMs,
        ...(probeEffort === undefined ? {} : { effort: probeEffort }),
      })
    },
    /** 读一个成员最近一次探针结论；过期或没探过返回 undefined。 */
    probeResult(pool, member) {
      const record = probeState.get(`${pool.route}\u0000${member.label}`)
      if (record === undefined) return undefined
      if (record.status !== 'running' && Date.now() - record.at > PROBE_RESULT_TTL_MS) return undefined
      return record
    },
    /**
     * 服务商在 DSH 里登记的真名，按路由 id 索引。
     *
     * 号池内部一直拿路由 id 当成员的 label（`open-design-lili`），因为它是稳定的键：
     * 操作接口、冷却账本、持久化都靠它定位。但人看卡片要的是服务商名
     * （`Opendesign-LILI`）—— 两个名字对不上，用户就会问「为什么号池显示的名字和
     * 我的服务商不一样」。所以显示归显示：这里把真名单独查出来给界面用，label
     * 仍然是键，一个字都不动，免得把已有账本和操作全打散。
     *
     * 查不到（服务商已被删、拓扑还没稳定）就回落成路由 id，绝不让卡片出现空名字。
     */
    providerNames() {
      const map = new Map()
      try {
        for (const info of ctx.llm.listProviders()) {
          const id = typeof info?.id === 'string' ? info.id : ''
          if (id.length === 0) continue
          map.set(id, typeof info?.name === 'string' && info.name.length > 0 ? info.name : id)
        }
      } catch {
        // 拓扑还没就绪：给空表，下面逐个回落成路由 id，比让整个快照抛错强。
      }
      return map
    },
    /** 一个池的成员快照。 */
    snapshot(route) {
      const pool = poolOf(route)
      if (pool === undefined) return []
      const now = Date.now()
      // 一次快照只查一遍服务商名单，不要每个成员查一次。
      const names = plugin.providerNames()
      return pool.members.map((member, index) => {
        const group = groupKeyOf(pool, member)
        const entry = state.groups[group] ?? {}
        const until = typeof entry.blockedUntil === 'number' ? entry.blockedUntil : 0
        const coolingNow = until > now
        const available = plugin.available(member.provider)
        const row = {
          label: member.label,
          provider: member.provider,
          model: member.model,
          // 服务商真名：界面拿它当卡片标题，label 只当内部键和服务商已被删时的兜底。
          // 删掉的服务商查不到真名，这里回落成路由 id —— 卡片照样有名字，只是
          // 悬停里会写明它已经被删除。
          providerName: names.get(member.provider) ?? member.provider,
          enabled: member.enabled !== false,
          keyGroup: member.keyGroup,
          // 优先级：1 最优先，数值越小越先被派。它就是成员在池里的位置 + 1 ——
          // 改数字等于重排数组，不需要另存一份「优先级」字段，也就不会出现
          // 「数字说第 2、实际排在第 5」这种两处打架的情况。
          priority: index + 1,
          // 轮转份数：1 = 正常，0.5 = 两轮才轮到一次，2 = 每轮抢两格。
          // 只在「轮流分流」模式下生效；「按优先级」模式看 priority。
          weight: Number.isFinite(member.weight) && member.weight > 0 ? member.weight : 1,
          // available=false：这个服务商已经从 DSH 里删掉了，池子里还留着它。
          available,
          cooling: coolingNow,
          // ready 说的是"现在就会被派"：还在冷却、或者半开让着别人，都不算 ready。
          ready: available && member.enabled !== false && plugin.memberState(pool, member) === 'ready',
          failCount: typeof entry.failCount === 'number' ? entry.failCount : 0,
          okCount: typeof entry.okCount === 'number' ? entry.okCount : 0,
        }
        if (coolingNow) {
          row.coolingUntil = new Date(until).toISOString()
          row.coolingSecondsLeft = Math.max(0, Math.ceil((until - now) / 1000))
        }
        // 半开：冷却刚到期、但这条线此前被撞回来过。它随时能被派，但只要有别的
        // 可用成员就先让着别人。界面要如实显示，否则用户会以为"已经好了"。
        row.halfOpen = plugin.memberState(pool, member) === 'half-open'
        if (typeof entry.probeFails === 'number' && entry.probeFails > 0) row.probeFails = entry.probeFails
        if (typeof entry.kind === 'string') row.lastKind = entry.kind
        if (typeof entry.code === 'string') row.lastCode = entry.code
        if (typeof entry.message === 'string' && entry.message.length > 0) row.lastMessage = scrubSecrets(entry.message)
        if (typeof entry.lastOkAt === 'number') row.lastOkAt = new Date(entry.lastOkAt).toISOString()
        if (typeof entry.lastFailureAt === 'number') row.lastFailureAt = new Date(entry.lastFailureAt).toISOString()
        const capacity = capacityFor(member)
        if (capacity !== undefined) row.capacity = capacity
        // 成员自己配的默认档位（没有就跟随服务商默认），以及它支持哪些档位。
        if (typeof member.reasoningEffort === 'string' && member.reasoningEffort.length > 0) {
          row.reasoningEffort = member.reasoningEffort
        }
        if (Array.isArray(capacity?.reasoning?.efforts)) row.reasoningEfforts = capacity.reasoning.efforts
        // 档位声明的三态，给界面解释"为什么这个号不接 high"：
        // declared = 明确声明了档位；undeclared = 没声明、选了档位也不会把档位发给它
        // （走上游默认）；unknown = 容量还没读到，暂时按老规矩放行。
        row.effortMode = capacity === undefined || capacity.unknown === true
          ? 'unknown'
          : (Array.isArray(capacity.reasoning?.efforts) ? 'declared' : 'undeclared')
        const probe = plugin.probeResult(pool, member)
        if (probe !== undefined) row.probe = probe
        // 会员到期：只把"登记了哪天到期"和"还剩几天"报给界面，界面不自己算时间。
        // memberUntil 是登记值，memberDaysLeft 已经按当地自然日折算成整天数 ——
        // 今天到期算 0，过期是负数，界面直接判 <= 0 就能标红。
        if (typeof member.memberUntil === 'number' && member.memberUntil > 0) {
          row.memberUntil = member.memberUntil
          row.memberUntilDate = formatLocalDate(member.memberUntil)
          row.memberDaysLeft = daysUntil(member.memberUntil, now)
          // 登记依据：从哪天开始、买了多久。界面用它回显「2026-01-01 起 · 一个月」，
          // 用户改周期时也知道现在是按什么算的。
          if (typeof member.memberFrom === 'number' && member.memberFrom > 0) {
            row.memberFromDate = formatLocalDate(member.memberFrom)
          }
          if (memberPeriod(member.memberPeriod) !== undefined) {
            row.memberPeriod = memberPeriod(member.memberPeriod)
          }
        }
        // 用量：累计 token、今日 token、失败原因分布、最近 24 小时直方、最近一次
        // 的速度与首字延迟。没跑过就不给字段，界面据此显示 —，不写 0。
        const stats = entry.stats === undefined ? undefined : normalizeStats(entry.stats)
        if (stats !== undefined) {
          const usage = {}
          if (stats.input > 0) usage.input = stats.input
          if (stats.output > 0) usage.output = stats.output
          if (stats.cacheRead > 0) usage.cacheRead = stats.cacheRead
          if (stats.cacheWrite > 0) usage.cacheWrite = stats.cacheWrite
          if (stats.requests > 0) usage.requests = stats.requests
          if (stats.ok > 0) usage.ok = stats.ok
          if (stats.fail > 0) usage.fail = stats.fail
          if (stats.firstChunkMs > 0) usage.firstChunkMs = stats.firstChunkMs
          if (stats.decodeMs > 0 && stats.decodeTokens > 0) {
            usage.decodeMs = stats.decodeMs
            usage.decodeTokens = stats.decodeTokens
          }
          if (Object.keys(usage).length > 0) row.usage = usage

          // 今日一栏：跨天自动归零，界面拿它显示"今天烧了多少"。
          const rolled = rollDay(stats, now)
          const today = rolled.today
          if (today.requests > 0 || today.input + today.output + today.cacheRead + today.cacheWrite > 0) {
            const daily = {}
            if (today.input > 0) daily.input = today.input
            if (today.output > 0) daily.output = today.output
            if (today.cacheRead > 0) daily.cacheRead = today.cacheRead
            if (today.cacheWrite > 0) daily.cacheWrite = today.cacheWrite
            daily.requests = today.requests
            if (today.ok > 0) daily.ok = today.ok
            if (today.fail > 0) daily.fail = today.fail
            row.today = daily
          }

          // 失败原因分布：哪一类失败最多，一眼看出是"额度不够"还是"网络抖"。
          const causes = Object.entries(rolled.causes).filter(([, count]) => count > 0)
          if (causes.length > 0) {
            row.causes = Object.fromEntries(causes.sort((a, b) => b[1] - a[1]))
          }

          // 最近 24 小时直方：按真实时钟对齐到小时，缺的小时补 0，界面直接画线。
          const series = []
          const newest = hourKey(now)
          for (let slot = newest - BUCKET_HOURS + 1; slot <= newest; slot += 1) {
            const pair = rolled.buckets[String(slot)] ?? { in: 0, out: 0 }
            series.push({ at: new Date(slot * 3_600_000).toISOString(), in: pair.in, out: pair.out })
          }
          if (series.some(point => point.in + point.out > 0)) row.series = series
        }
        return row
      })
    },
    /** 所有池的快照（带池级汇总：几个真能用、几个服务商已被删、最近什么时候恢复）。 */
    snapshotAll() {
      const now = Date.now()
      return pools.map((pool) => {
        const members = plugin.snapshot(pool.route)
        const dead = members.filter(member => member.available === false)
        const cooling = members.filter(member => member.cooling && member.available !== false)
        const ready = members.filter(member => member.ready)
        const recoveries = cooling
          .map(member => Date.parse(member.coolingUntil ?? ''))
          .filter(value => Number.isFinite(value))
        // 池级汇总：把成员上已经算好的 token / 今日 / 成功率加起来，界面顶部
        // 那条状态带直接用，不用逐行再加一遍。
        const total = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ok: 0, fail: 0 }
        const todayTotal = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ok: 0, fail: 0 }
        const causes = {}
        for (const member of members) {
          if (member.usage !== undefined) {
            for (const key of Object.keys(total)) total[key] += member.usage[key] ?? 0
          }
          if (member.today !== undefined) {
            for (const key of Object.keys(todayTotal)) todayTotal[key] += member.today[key] ?? 0
          }
          if (member.causes !== undefined) {
            for (const [kind, count] of Object.entries(member.causes)) {
              causes[kind] = (causes[kind] ?? 0) + count
            }
          }
        }
        const usage = {}
        if (total.requests > 0) usage.requests = total.requests
        if (total.input + total.output + total.cacheRead + total.cacheWrite > 0) {
          usage.input = total.input
          usage.output = total.output
          usage.cacheRead = total.cacheRead
          if (total.cacheWrite > 0) usage.cacheWrite = total.cacheWrite
        }
        if (total.ok + total.fail > 0) { usage.ok = total.ok; usage.fail = total.fail }
        const daily = {}
        if (todayTotal.requests > 0) daily.requests = todayTotal.requests
        if (todayTotal.input + todayTotal.output + todayTotal.cacheRead + todayTotal.cacheWrite > 0) {
          daily.input = todayTotal.input
          daily.output = todayTotal.output
          daily.cacheRead = todayTotal.cacheRead
          if (todayTotal.cacheWrite > 0) daily.cacheWrite = todayTotal.cacheWrite
        }
        if (todayTotal.ok + todayTotal.fail > 0) { daily.ok = todayTotal.ok; daily.fail = todayTotal.fail }
        const sortedCauses = Object.entries(causes).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1])
        return {
          route: pool.route,
          displayName: pool.displayName,
          // 池对外只有这一个模型号；成员的真实模型 id 在 members 里。
          model: pool.model,
          // 界面按 shell 归类显示；空串表示这个池自己一个壳子。
          shell: shellKeyOf(pool),
          shellTitle: shellTitleOf(shellKeyOf(pool)),
          shareCooldown: pool.shareCooldown === true,
          // 轮转开关要进快照：面板与工具能直接看见当前是分流还是顺序模式。
          rotation: pool.rotation === true,
          // 人工「对外声明」：原始值 + 实际对外会怎么报（含夹取结果）。没声明就不带前两项。
          ...declarationOf(pool),
          publicInfo: publicInfoOf(pool, pool.members.filter(member => member.enabled !== false && plugin.available(member.provider))),
          registered: registeredRoutes.includes(pool.route),
          readyCount: ready.length,
          coolingCount: cooling.length,
          deadCount: dead.length,
          nextRecoveryAt: recoveries.length === 0 ? null : new Date(Math.min(...recoveries)).toISOString(),
          nextRecoverySeconds: recoveries.length === 0 ? null : Math.max(0, Math.ceil((Math.min(...recoveries) - now) / 1000)),
          // 池对外能提供的推理档位（可用成员的并集；off 与默认档需全员支持）。
          // undefined = 不支持档位。
          reasoning: aggregateReasoning(
            pool.members.filter(member => member.enabled !== false && plugin.available(member.provider)),
          ),
          // 池级汇总：顶部状态带直接用这两个，不用逐行加。
          ...(Object.keys(usage).length > 0 ? { usage } : {}),
          ...(Object.keys(daily).length > 0 ? { today: daily } : {}),
          ...(sortedCauses.length > 0 ? { causes: Object.fromEntries(sortedCauses) } : {}),
          members,
        }
      })
    },
    /** 手动清零冷却。labels 省略表示全清。 */
    reset(route, labels) {
      const wanted = Array.isArray(labels) ? labels.filter(item => typeof item === 'string' && item.length > 0) : []
      const targets = (route === undefined ? pools : pools.filter(pool => pool.route === route))
      const cleared = []
      for (const pool of targets) {
        for (const member of pool.members) {
          const matched = wanted.length === 0
            || wanted.includes(member.label)
            || wanted.includes(member.provider)
            || wanted.includes(member.keyGroup)
            || wanted.includes(pool.route)
          if (!matched) continue
          const group = groupKeyOf(pool, member)
          const entry = state.groups[group]
          if (entry === undefined) continue
          delete entry.blockedUntil
          delete entry.kind
          delete entry.code
          delete entry.message
          // 半开计数也要一起清。否则用户点了「清冷却」，界面从"冷却"变成"待观察"，
          // 看着像没生效 —— 它仍然排在别人后面不让派。用户点这一下就是要它立刻回来。
          delete entry.probeFails
          if (Object.keys(entry).length === 0) delete state.groups[group]
          else state.groups[group] = entry
          cleared.push(pool.route === route ? member.label : `${pool.route}/${member.label}`)
        }
      }
      writeState(true)
      return cleared
    },
    /**
     * 刷新额度：给号充了钱之后，让插件重新认一次额度，而不是干等冷却到期。
     *
     * 为什么不直接清冷却就完事：上游报「额度用尽」时给的恢复时刻可能是几天后，
     * 而用户刚充了钱、现在就能用。但反过来，盲目清冷却会让一个真没额度的号被
     * 塞回调度，正式请求一连上又 429，整轮白撞一次 —— 这正是半开机制要防的事。
     *
     * 所以这里走「先验证、再解封」：对每个目标成员真发一句最小请求，
     *   - 通了 → 连同额度类冷却一起清掉（releaseQuota），它立刻回到轮转；
     *   - 没通 → 不清，按上游这次新报的恢复时刻续冷（比原来的更准）。
     * 结果逐个回报，界面能说清「哪个回来了、哪个还没」。
     *
     * 默认只捞「正在额度冷却里」的成员：它们才是充值的目标；其余成员本来就在跑，
     * 再探一遍只是白烧额度。labels 显式指定时不看冷却状态，照样探。
     */
    async refreshQuota(route, labels) {
      const wanted = Array.isArray(labels) ? labels.filter(item => typeof item === 'string' && item.length > 0) : []
      const targets = route === undefined ? pools : pools.filter(pool => pool.route === route)
      const jobs = []
      for (const pool of targets) {
        for (const member of pool.members) {
          const picked = wanted.length > 0
            && (wanted.includes(member.label) || wanted.includes(member.provider) || wanted.includes(member.keyGroup))
          if (wanted.length > 0 && !picked) continue
          if (member.enabled === false) continue
          if (plugin.innerFor(member.provider) === undefined) continue
          if (wanted.length === 0) {
            // 没点名就只捞在额度类冷却里的：别的成员没有可"刷"的东西。
            const entry = state.groups[groupKeyOf(pool, member)] ?? {}
            const blockedUntil = typeof entry.blockedUntil === 'number' ? entry.blockedUntil : 0
            if (blockedUntil <= Date.now() || !QUOTA_KINDS.has(entry.kind)) continue
          }
          jobs.push((async () => {
            const result = await plugin.probeMember(pool, member, { force: true, releaseQuota: true })
            return {
              pool: pool.route,
              label: member.label,
              providerName: plugin.providerNames().get(member.provider) ?? member.provider,
              status: result?.status ?? 'unknown',
              ...(result?.kind === undefined ? {} : { kind: result.kind }),
              ...(result?.elapsedMs === undefined ? {} : { elapsedMs: result.elapsedMs }),
              ...(result?.reasoning === undefined ? {} : { reasoning: result.reasoning }),
              ...(typeof result?.message === 'string' && result.message.length > 0 ? { message: result.message } : {}),
            }
          })())
        }
      }
      const results = await Promise.allSettled(jobs)
      const rows = results.map(item => (item.status === 'fulfilled'
        ? item.value
        : { status: 'error', message: String(item.reason?.message ?? item.reason) }))
      const released = rows.filter(row => row.status === 'ok').map(row => row.label)
      const kept = rows.filter(row => row.status !== 'ok').map(row => row.label)
      return { results: rows, released, kept }
    },
  }

  // ---- 注册 / 注销路由（一条路由一个句柄，增删即时生效） ----

  /** 这个池现在能不能挂上去：至少一个成员真的拿到了适配器。 */
  function poolReady(pool) {
    return pool.members.length > 0 && pool.members.some(member => plugin.innerFor(member.provider) !== undefined)
  }

  function desiredRoutes() {
    return pools.filter(pool => !blocked.has(pool.route) && poolReady(pool)).map(pool => pool.route)
  }

  let syncing = false
  function syncRoutes() {
    if (syncing) return
    syncing = true
    try {
      const want = new Set(desiredRoutes())
      for (const [route, handle] of [...handles]) {
        if (want.has(route)) continue
        try {
          handle()
        } catch (error) {
          plugin.log('warn', `卸下路由 ${route} 时出错：${error?.message ?? error}`)
        }
        handles.delete(route)
        plugin.log('info', `路由 "${route}" 已卸下（号池被删掉或没有可用成员）`)
      }
      for (const route of want) {
        if (handles.has(route)) continue
        try {
          handles.set(route, ctx.llm.registerAdapter([route], adapter))
          blocked.delete(route)
          lastSyncError = undefined
          const pool = poolOf(route)
          plugin.log('info', `号池 "${pool.displayName}"（${route}）已挂上 ${pool.members.length} 个成员：${pool.members.map(m => m.label).join('、')}`)
        } catch (error) {
          if (error?.code === 'DUPLICATE_ADAPTER') {
            blocked.set(route, '路由名已被别的适配器占用')
          } else {
            lastSyncError = `${route}: ${error?.message ?? error}`
          }
          plugin.log('warn', `注册路由 ${route} 失败：${error?.message ?? error}`)
        }
      }
      registeredRoutes = [...handles.keys()]
    } finally {
      syncing = false
    }
  }

  const adapter = new KeyPoolAdapter(plugin)
  syncRoutes()
  // 成员的适配器可能比本插件晚挂上（拓扑变化），事件来了再试一次。
  ctx.on('llm/adapters-updated', syncRoutes)

  // ---- 号池的增删改（面板和工具共用这一套） ----

  function nextRouteId() {
    const used = new Set(pools.map(pool => pool.route))
    // 第一个池就叫 pool（和配置文件里的默认路由名一致），之后才是 pool-2、pool-3。
    let index = pools.length === 0 ? 1 : pools.length + 1
    let candidate = index === 1 ? DEFAULT_ROUTE : `${DEFAULT_ROUTE}-${index}`
    while (used.has(candidate)) {
      index += 1
      candidate = `${DEFAULT_ROUTE}-${index}`
    }
    return candidate
  }

  function nextDisplayName(base) {
    const used = new Set(pools.map(pool => pool.displayName))
    if (!used.has(base)) return base
    let index = 2
    while (used.has(`${base} ${index}`)) index += 1
    return `${base} ${index}`
  }

  const ops = {
    create({ name, from, members, model } = {}) {
      const source = from === undefined ? undefined : poolOf(from)
      if (from !== undefined && source === undefined) throw new Error(`没有号池 "${from}"`)
      const route = nextRouteId()
      const displayName = nextDisplayName(asString(name, source === undefined ? '新号池' : `${source.displayName} 副本`))
      let nextMembers
      if (Array.isArray(members) && members.length > 0) {
        nextMembers = resolvePool({ route, displayName, members }, 0, new Set()).members
      } else if (source !== undefined) {
        // 复制号池：成员、顺序、keyGroup 全部照抄一份，连 enable 状态一起。
        nextMembers = source.members.map(member => ({ ...member }))
      } else {
        throw new Error('新建号池要么给 members，要么给 from（从哪个池复制）')
      }
      const pool = {
        route,
        displayName,
        model: asString(model, source?.model ?? DEFAULT_PUBLIC_MODEL),
        ...(source?.shell === undefined ? {} : { shell: source.shell }),
        shareCooldown: source?.shareCooldown === true,
        // 新建默认按优先级；从已有池复制时把它的调度方式、对外声明一起抄过来。
        rotation: source?.rotation === true,
        ...(asDeclaredWindow(source?.declaredContextWindow) === undefined ? {} : { declaredContextWindow: asDeclaredWindow(source?.declaredContextWindow) }),
        ...(asDeclaredInputs(source?.declaredInputs) === undefined ? {} : { declaredInputs: asDeclaredInputs(source?.declaredInputs) }),
        members: nextMembers,
      }
      pools.push(pool)
      persist()
      syncRoutes()
      return { route, displayName, model: pool.model, members: nextMembers.length }
    },
    /** 改池对外的模型编号。改了以后，原来指向旧编号的会话要重新选一次。 */
    setModel(route, model) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const clean = asString(model, undefined)
      if (clean === undefined) throw new Error('对外的模型编号不能为空')
      const previous = pool.model
      pool.model = clean
      persist()
      // 模型列表变了，重新宣告一次，前端下拉里立刻是新号。
      const handle = handles.get(route)
      if (handle !== undefined && typeof handle.replace === 'function') {
        try {
          handle.replace([route])
        } catch (error) {
          plugin.log('warn', `更新对外模型号失败：${error?.message ?? error}`)
        }
      }
      return { route, model: clean, previous }
    },
    rename(route, name) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const clean = asString(name, undefined)
      if (clean === undefined) throw new Error('名字不能为空')
      pool.displayName = clean
      persist()
      // 名字变了要重新宣告一次 providerInfo，不换路由也能更新显示名。
      const handle = handles.get(route)
      if (handle !== undefined && typeof handle.replace === 'function') {
        try {
          handle.replace([route])
        } catch (error) {
          plugin.log('warn', `更新显示名失败：${error?.message ?? error}`)
        }
      }
      syncRoutes()
      return { route, displayName: clean }
    },
    remove(route) {
      if (pools.length <= 1) throw new Error('至少要留一个号池，不能全删')
      const index = pools.findIndex(pool => pool.route === route)
      if (index < 0) throw new Error(`没有号池 "${route}"`)
      const [removed] = pools.splice(index, 1)
      for (const key of Object.keys(state.groups)) {
        if (key.startsWith(`${removed.route}\u0000`)) delete state.groups[key]
      }
      persist()
      syncRoutes()
      return { removed: removed.route, displayName: removed.displayName }
    },
    move(route, dir) {
      const index = pools.findIndex(pool => pool.route === route)
      if (index < 0) throw new Error(`没有号池 "${route}"`)
      const target = index + (dir < 0 ? -1 : 1)
      if (target < 0 || target >= pools.length) return { route, moved: false }
      const [moved] = pools.splice(index, 1)
      pools.splice(target, 0, moved)
      persist()
      return { route, moved: true }
    },
    setShare(route, share) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      pool.shareCooldown = share === true
      persist()
      return { route, shareCooldown: pool.shareCooldown }
    },
    /** 开关轮转分流（默认关 = 按优先级，永远先试第 1 位）；true 才是轮流分流。 */
    setRotation(route, on) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      pool.rotation = on === true
      rotationCursor.delete(route)
      if (state.cursors !== undefined) delete state.cursors[route]
      persist()
      return { route, rotation: pool.rotation }
    },
    /** 改这个池归属的壳子（纯显示分组，不影响路由）。空串 = 恢复按路由根自动归组。 */
    setShell(route, shell) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const clean = asString(shell, '')
      if (clean.length === 0) delete pool.shell
      else pool.shell = clean
      persist()
      return { route, shell: shellKeyOf(pool), shellTitle: shellTitleOf(shellKeyOf(pool)) }
    },
    /**
     * 人工「对外声明」：池对外报的上下文窗口 / 输入类型。
     * contextWindow 传空 / 0 / null = 清除窗口声明；inputs 传空数组 = 清除输入声明。
     * 声明优先于配置里的 contextWindowCap；只有成员真实最小窗口比声明更小时才会被夹小。
     */
    setDeclaration(route, patch = {}) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      if (patch === null || typeof patch !== 'object') throw new Error('声明内容格式不对')
      if ('contextWindow' in patch) {
        const raw = patch.contextWindow
        if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0') {
          delete pool.declaredContextWindow
        } else {
          const value = typeof raw === 'number' ? raw : Number(String(raw).trim())
          if (!Number.isFinite(value) || value <= 0) throw new Error('对外上下文窗口要填正整数（token 数），例如 1000000')
          pool.declaredContextWindow = Math.trunc(value)
        }
      }
      if ('inputs' in patch) {
        const inputs = patch.inputs === null || patch.inputs === undefined ? undefined : asDeclaredInputs(patch.inputs)
        if (patch.inputs !== null && patch.inputs !== undefined && Array.isArray(patch.inputs) && patch.inputs.length > 0 && inputs === undefined) {
          throw new Error('输入类型只认 text 和 image')
        }
        if (inputs === undefined) delete pool.declaredInputs
        else pool.declaredInputs = inputs
      }
      persist()
      // 对外宣告变了：让 DSH 重新问一遍这个池的模型信息（和改对外模型号同一个入口）。
      const handle = handles.get(route)
      if (handle !== undefined && typeof handle.replace === 'function') {
        try {
          handle.replace([route])
        } catch (error) {
          plugin.log('warn', `更新对外声明失败：${error?.message ?? error}`)
        }
      }
      return {
        route,
        ...declarationOf(pool),
        publicInfo: publicInfoOf(pool, pool.members.filter(member => member.enabled !== false && plugin.available(member.provider))),
      }
    },
    replaceMembers(route, members) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const resolved = resolvePool({ route, displayName: pool.displayName, members }, 0, new Set())
      pool.members = resolved.members
      persist()
      syncRoutes()
      return { route, members: pool.members.length }
    },
    addMember(route, member) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const resolved = resolvePool(
        { route, displayName: pool.displayName, members: [...pool.members, member] },
        0,
        new Set(),
      )
      pool.members = resolved.members
      persist()
      syncRoutes()
      return { route, members: pool.members.length, added: pool.members.at(-1).label }
    },
    removeMember(route, label) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const index = pool.members.findIndex(member => member.label === label)
      if (index < 0) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      if (pool.members.length <= 1) throw new Error('每个号池至少要留一个成员')
      pool.members.splice(index, 1)
      persist()
      syncRoutes()
      return { route, members: pool.members.length }
    },
    moveMember(route, label, dir) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const index = pool.members.findIndex(member => member.label === label)
      if (index < 0) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const target = index + (dir < 0 ? -1 : 1)
      if (target < 0 || target >= pool.members.length) return { route, moved: false }
      const [moved] = pool.members.splice(index, 1)
      pool.members.splice(target, 0, moved)
      persist()
      return { route, moved: true }
    },
    /** 把成员挪到指定的第几位（0 起）。拖动排序用这一条，比连点上/下移稳。 */
    moveMemberTo(route, label, toIndex) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const index = pool.members.findIndex(member => member.label === label)
      if (index < 0) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const target = Math.max(0, Math.min(pool.members.length - 1, Math.trunc(Number(toIndex))))
      if (!Number.isFinite(target) || target === index) return { route, moved: false, index }
      const [moved] = pool.members.splice(index, 1)
      pool.members.splice(target, 0, moved)
      persist()
      return { route, moved: true, index: target }
    },
    /** 把整个号池挪到列表的第几位（0 起），拖动池子排序用。 */
    movePoolTo(route, toIndex) {
      const index = pools.findIndex(pool => pool.route === route)
      if (index < 0) throw new Error(`没有号池 "${route}"`)
      const target = Math.max(0, Math.min(pools.length - 1, Math.trunc(Number(toIndex))))
      if (!Number.isFinite(target) || target === index) return { route, moved: false, index }
      const [moved] = pools.splice(index, 1)
      pools.splice(target, 0, moved)
      persist()
      syncRoutes()
      return { route, moved: true, index: target }
    },
    toggleMember(route, label, enabled) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const member = pool.members.find(item => item.label === label)
      if (member === undefined) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      member.enabled = enabled !== false
      persist()
      syncRoutes()
      return { route, label, enabled: member.enabled }
    },
    /**
     * 给某个成员设默认思考档位；传空串表示清掉（跟随服务商自己的默认）。
     * 这个档位只在"上层没有当场选档位"时生效 —— 会话里选了就以会话为准。
     */
    setMemberReasoning(route, label, effort) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const member = pool.members.find(item => item.label === label)
      if (member === undefined) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const clean = asString(effort, '')
      if (clean.length === 0) {
        delete member.reasoningEffort
      } else {
        // 这个成员认不认这个档位，当场拦下来 —— 别等到真发请求才在会话里报错。
        const supported = capacityFor(member)?.reasoning?.efforts
        if (Array.isArray(supported) && supported.length > 0 && !supported.includes(clean)) {
          throw new Error(`成员 ${label} 不支持档位 "${clean}"，它支持：${supported.join('、')}`)
        }
        member.reasoningEffort = clean
      }
      persist()
      return { route, label, reasoningEffort: member.reasoningEffort ?? null }
    },
    /**
     * 设定某个成员的优先级：1 最优先，数值越小越先被派。
     *
     * 优先级不单独存字段，它就是成员在池里的位置 —— 这里直接把成员挪到目标位置，
     * 于是「改数字」和「拖动排序」落到同一件事上，界面怎么排、调度就怎么试，不会
     * 出现两套顺序对不上的情况。
     *
     * 越界一律夹到 [1, 成员数]：用户手动输入 99 时不该报错，挪到末尾就行。
     */
    setMemberPriority(route, label, priority) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const from = pool.members.findIndex(item => item.label === label)
      if (from < 0) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const raw = typeof priority === 'number' ? priority : Number(priority)
      if (!Number.isFinite(raw)) throw new Error(`优先级必须是数字，收到的是 ${String(priority)}`)
      const to = Math.min(pool.members.length - 1, Math.max(0, Math.trunc(raw) - 1))
      if (to !== from) {
        const [moved] = pool.members.splice(from, 1)
        pool.members.splice(to, 0, moved)
        persist()
      }
      return { route, label, priority: to + 1 }
    },
    /**
     * 给某个成员设轮转权重：一次完整轮转里它被排到第一位的份数。
     *
     * 只在「轮流分流」（rotation=true）下生效。「按优先级」模式下调度只看位置，
     * 权重留着不删 —— 用户切回分流时原来的配比还在。
     */
    setMemberWeight(route, label, weight) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const member = pool.members.find(item => item.label === label)
      if (member === undefined) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const raw = typeof weight === 'number' ? weight : Number(weight)
      if (!Number.isFinite(raw) || raw <= 0) throw new Error(`权重必须是大于 0 的数字，收到的是 ${String(weight)}`)
      const clean = Math.min(10, Math.max(0.1, Math.round(raw * 100) / 100))
      member.weight = clean
      persist()
      return { route, label, weight: clean }
    },
    /**
     * 登记某个成员的会员到期日；传 null / 空串 = 清掉登记。
     *
     * 这是纯登记，不影响调度：一个号会员到期了，上游自然会在请求上拒它，
     * 冷却机制会接住。这里只负责让用户在界面上提前看到「还剩 3 天」，
     * 有机会在断供之前把续费办好。所以到期后**不自动停用成员** ——
     * 自作主张停掉一个可能已经续过费的号，比多试一次失败更亏。
     */
    setMemberUntil(route, label, until) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const member = pool.members.find(item => item.label === label)
      if (member === undefined) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const cleared = until === null || until === undefined || (typeof until === 'string' && until.trim().length === 0)
      if (cleared) {
        delete member.memberUntil
        delete member.memberFrom
        delete member.memberPeriod
        persist()
        return { route, label, memberUntil: null }
      }
      const parsed = memberExpiry(until)
      if (parsed === undefined) {
        throw new Error(`到期日要写成 2026-12-31 这种日期，收到的是 ${String(until)}`)
      }
      member.memberUntil = parsed
      delete member.memberFrom
      delete member.memberPeriod
      persist()
      return {
        route,
        label,
        memberUntil: parsed,
        memberUntilDate: formatLocalDate(parsed),
        memberDaysLeft: daysUntil(parsed, Date.now()),
      }
    },
    /**
     * 登记会员「开始日 + 周期」，到期日由插件算。
     *
     * 为什么不让用户直接填到期日：填到期日要先自己心算"今天买的年费到哪天"，
     * 算错一天就看着假数字做决定。填开始日和周期是买的时候手上就有的两个事实，
     * 到期日是推导出来的，不该要人算。
     *
     * 只填了一半（日期框的年月日还没选完、或周期没选）就**不动存量**，安静返回
     * `pending` —— 界面上正在填的人不该被一个中间态打成报错。这是之前那个
     * 「点月份箭头就弹错」的根因：日期框三段没拼完就把空值发过来了。
     */
    setMemberTerm(route, label, startValue, periodValue) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const member = pool.members.find(item => item.label === label)
      if (member === undefined) throw new Error(`号池 "${route}" 里没有成员 "${label}"`)
      const blank = value => value === null || value === undefined || (typeof value === 'string' && value.trim().length === 0)
      const blankStart = blank(startValue)
      const blankPeriod = blank(periodValue)
      // 两个都空 = 取消登记。
      if (blankStart && blankPeriod) {
        delete member.memberFrom
        delete member.memberPeriod
        delete member.memberUntil
        persist()
        return { route, label, memberUntil: null, memberFromDate: null, memberPeriod: null }
      }
      // 只空一个 = 还没填完。不动存量，也不报错。
      if (blankStart || blankPeriod) {
        return { route, label, pending: true, memberUntil: member.memberUntil ?? null }
      }
      const startDay = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(startValue).trim())
      if (startDay === null) {
        throw new Error(`会员开始日要写成 2026-12-31 这种日期，收到的是 ${String(startValue)}`)
      }
      const span = memberPeriod(periodValue)
      if (span === undefined) {
        throw new Error(`会员周期只有「一个月」和「一年」两种，收到的是 ${String(periodValue)}`)
      }
      const parsed = memberExpiryFrom(startValue, span)
      if (parsed === undefined) {
        throw new Error(`会员开始日 ${String(startValue)} 不是一个存在的日期`)
      }
      member.memberFrom = new Date(Number(startDay[1]), Number(startDay[2]) - 1, Number(startDay[3]), 0, 0, 0, 0).getTime()
      member.memberPeriod = span
      member.memberUntil = parsed
      persist()
      return {
        route,
        label,
        memberFrom: member.memberFrom,
        memberFromDate: formatLocalDate(member.memberFrom),
        memberPeriod: span,
        memberUntil: parsed,
        memberUntilDate: formatLocalDate(parsed),
        memberDaysLeft: daysUntil(parsed, Date.now()),
      }
    },
    /** 把服务商已经被删掉的成员一次性清出去。 */
    pruneDead(route) {
      const pool = poolOf(route)
      if (pool === undefined) throw new Error(`没有号池 "${route}"`)
      const dead = pool.members.filter(member => !plugin.available(member.provider))
      if (dead.length === 0) return { route, removed: [] }
      if (dead.length >= pool.members.length) {
        throw new Error(`号池 "${route}" 的成员全部指向已被删除的服务商，清完就空了；要么重新加成员，要么删掉这个号池`)
      }
      pool.members = pool.members.filter(member => plugin.available(member.provider))
      persist()
      syncRoutes()
      return { route, removed: dead.map(member => member.label) }
    },
  }

  // ---- 自更新：查新版 / 下载校验 / 换文件 / 回滚 ----

  /**
   * 插件自己所在的目录。装上之后就是 C:\Users\Administrator\.dsh\plugins\llm-key-pool
   * 这一类路径 —— 换文件换的是"下次启动会加载的那份"，不是内存里的这份。
   */
  const pluginDir = dirname(fileURLToPath(import.meta.url))

  /** 运行中进程的版本（内存里的这份，不是磁盘上的）。 */
  const runningVersion = (() => {
    try {
      return JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version
    } catch {
      return undefined
    }
  })()

  const packageName = (() => {
    try {
      return JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).name
    } catch {
      return 'dsh-llm-key-pool'
    }
  })()

  /**
   * 更新状态。只活在内存里：这是"这一次进程看到过什么"，不该落盘 ——
   * 落盘之后重启会读到上一次的旧结论，反而骗人。
   */
  const updateState = {
    /** 最近一次检查的结论（checkUpdate 的返回值）。 */
    lastCheck: undefined,
    /** 正在下载/安装时为 true，避免连点两下同时换目录。 */
    busy: false,
    /** 最近一次安装的结果或错误。 */
    lastResult: undefined,
    /** 磁盘上的版本（每次读，不缓存 —— 装完要立刻反映出来）。 */
    installedVersion: undefined,
    /** 自动检查的定时器。 */
    timer: undefined,
  }

  function diskVersion() {
    return readVersionAt(pluginDir) ?? runningVersion
  }

  function updateSnapshot() {
    const running = runningVersion
    const installed = diskVersion()
    return {
      enabled: config.autoUpdateCheck,
      indexUrl: config.updateIndexUrl,
      allowHosts: [...config.updateAllowHosts],
      runningVersion: running,
      installedVersion: installed,
      /**
       * 磁盘上已经是新版、但进程还在跑旧代码 —— 这时候界面上要明说
       * 「重启 DS Bot 才生效」，不能让用户以为已经用上了。
       */
      pendingRestart: installed !== undefined && running !== undefined && installed !== running,
      busy: updateState.busy,
      lastCheck: updateState.lastCheck,
      lastResult: updateState.lastResult,
    }
  }

  /** 查一次。不改任何东西，纯粹拿结论。 */
  async function runUpdateCheck() {
    const result = await checkUpdate({
      packageName,
      currentVersion: diskVersion() ?? runningVersion ?? '0.0.0',
      indexUrl: config.updateIndexUrl,
      allowHosts: config.updateAllowHosts,
    })
    updateState.lastCheck = result
    updateState.installedVersion = diskVersion()
    return result
  }

  /**
   * 装新版：下载 → 校验 SHA256 → 解包 → 备份 → 换目录。
   *
   * 只换磁盘上的文件，不动正在跑的代码。换完 pendingRestart 会变成 true，
   * 界面提示用户重启 DS Bot。重启是停机动作，插件不自己做。
   */
  async function runUpdateInstall(requestedVersion) {
    if (updateState.busy) throw new Error('已经有一次更新在进行中，等它结束')
    updateState.busy = true
    updateState.lastResult = undefined
    try {
      const check = updateState.lastCheck ?? await runUpdateCheck()
      if (check.ok !== true) throw new Error(check.error ?? '查不到更新源')
      const target = typeof requestedVersion === 'string' && requestedVersion.length > 0
        ? requestedVersion
        : check.latestVersion
      if (target === undefined) throw new Error('不知道要装哪个版本')
      if (compareUpdateVersions(target, diskVersion() ?? runningVersion) <= 0) {
        throw new Error(`磁盘上已经是 ${diskVersion()}，不往回装 ${target}`)
      }
      // 本地修补保护（+sumiline 后缀）：这份安装带不能丢的修补（client.js 的 iframe 壳、
      // 以及号池对外声明功能），自动更新会整包覆盖成上游原版，把修补静默抹掉。
      // 所以只要磁盘/运行中的版本带 "+" 后缀，就直接拒绝自动覆盖，改为手动升级。
      const patched = diskVersion() ?? runningVersion
      if (typeof patched === 'string' && patched.includes('+')) {
        throw new Error(`当前装的是本地修补版 ${patched}，自动更新会整包覆盖、把本地修补抹掉；已拒绝安装 ${target}。请手动升级（或先关掉自动检查）`)
      }
      const downloaded = await downloadVerified(
        // 边车 .sha256 要跟着同一个地址走，所以主/备两个都试。
        [check.tarballUrl, check.tarballUrlFallback],
        { allowHosts: config.updateAllowHosts },
      )
      const installed = await installBundle({
        targetDir: pluginDir,
        buffer: downloaded.buffer,
        expectName: packageName,
        expectVersion: target,
      })
      updateState.installedVersion = installed.installedVersion
      updateState.lastCheck = { ...check, currentVersion: installed.installedVersion, newer: false }
      updateState.lastResult = {
        ok: true,
        version: installed.installedVersion,
        from: check.currentVersion,
        sha256: downloaded.sha256,
        source: downloaded.url,
        backupPath: installed.backupPath,
        removed: installed.removed,
        /** 换完必须重启宿主才生效。 */
        restartRequired: true,
      }
      plugin.log('info', `号池插件已更新到 ${installed.installedVersion}（重启 DS Bot 后生效）`)
      return updateState.lastResult
    } catch (error) {
      updateState.lastResult = { ok: false, error: String(error?.message ?? error) }
      throw error
    } finally {
      updateState.busy = false
    }
  }

  /** 本地比较版本用的小包装：和更新器同一套规则。 */
  function compareUpdateVersions(left, right) {
    const parse = value => String(value ?? '').trim().replace(/^v/i, '').split(/[.+-]/).map(part => Number.parseInt(part, 10))
    const a = parse(left)
    const b = parse(right)
    for (let index = 0; index < 3; index += 1) {
      const x = Number.isFinite(a[index]) ? a[index] : 0
      const y = Number.isFinite(b[index]) ? b[index] : 0
      if (x !== y) return x < y ? -1 : 1
    }
    return 0
  }

  /** 排上自动检查：启动 90 秒后第一次，之后每 updateCheckIntervalMs 一次。 */
  function scheduleUpdateCheck() {
    if (!config.autoUpdateCheck) return
    const tick = async () => {
      try {
        const result = await runUpdateCheck()
        if (result.ok && result.newer) {
          plugin.log('info', `号池插件有新版本 ${result.latestVersion}（当前 ${result.currentVersion}）`)
        }
      } catch (error) {
        // 自动检查失败不打扰任何人：可能只是没网。用户手动点「检查」才需要看到错。
        plugin.log('info', `自动检查更新没成功：${String(error?.message ?? error)}`)
      }
    }
    const kickoff = setTimeout(() => { void tick() }, UPDATE_FIRST_CHECK_DELAY_MS)
    const repeating = setInterval(() => { void tick() }, config.updateCheckIntervalMs)
    if (typeof kickoff?.unref === 'function') kickoff.unref()
    if (typeof repeating?.unref === 'function') repeating.unref()
    if (typeof ctx.effect === 'function') {
      ctx.effect(function* disposeUpdateCheck() {
        yield () => {
          clearTimeout(kickoff)
          clearInterval(repeating)
        }
      })
    } else {
      // 没有 effect 通道时至少别把定时器挂着跑 —— 进程退出时清掉。
      process.once('exit', () => { clearTimeout(kickoff); clearInterval(repeating) })
    }
  }

  scheduleUpdateCheck()

  // ---- 本地管理页：复制 / 改名 / 排序 / 增删成员 ----

  if (config.panelEnabled) {
    const server = createServer((req, res) => {
      handlePanelRequest(req, res).catch((error) => {
        sendJson(res, 500, { ok: false, error: scrubSecrets(String(error?.message ?? error)).slice(0, 300) })
      })
    })
    server.on('error', (error) => {
      plugin.log('warn', `管理页起不来（端口 ${config.panelPort}）：${error?.message ?? error}`)
    })
    try {
      server.listen(config.panelPort, '127.0.0.1', () => {
        plugin.log('info', `号池管理页：http://127.0.0.1:${config.panelPort}/`)
      })
    } catch (error) {
      plugin.log('warn', `管理页监听失败：${error?.message ?? error}`)
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(function* disposePanel() {
        yield () => {
          try { server.close() } catch { /* 已经关掉了 */ }
        }
      })
    }
  }

  // 只放行两类本机页面读这个管理接口，不回 '*'：
  //   1. 回环 http 页面（浏览器里打开的独立面板、dsh web）
  //   2. 桌面端渲染进程的 dsh-app://app —— Electron 桌面版把界面挂在自定义协议下，
  //      它不是 http 来源，上面的回环正则匹配不到，会连自己的设置页都被 403 挡掉。
  // 外站网页伪造不了这个 Origin（浏览器禁止页面自定义 Origin 头），所以放行它是安全的。
  const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
  // 桌面端把界面挂在自定义协议下：设置页在 dsh-app://app，壳层页面在 dsh-app://shell。
  const DESKTOP_ORIGIN = /^dsh-app:\/\/(app|shell)$/i
  const OWN_ORIGIN = origin =>
    typeof origin === 'string' && (LOOPBACK_ORIGIN.test(origin) || DESKTOP_ORIGIN.test(origin))

  function corsHeaders(req) {
    const headers = {
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      vary: 'origin',
    }
    const origin = req?.headers?.origin
    if (OWN_ORIGIN(origin)) {
      headers['access-control-allow-origin'] = origin
    }
    return headers
  }

  // 带 Origin 的请求必须是本机页面发起的；没有 Origin（本机命令行、curl、真机探针）放行。
  function originAllowed(req) {
    const origin = req?.headers?.origin
    if (origin === undefined || origin === '') return true
    return OWN_ORIGIN(origin)
  }

  function sendJson(res, code, value) {
    const body = `${JSON.stringify(value)}\n`
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      // 管理接口一条请求一条连接：keep-alive 复用会在 Windows 上偶发 ECONNRESET，
      // 表现成"点按钮偶尔失败"。
      connection: 'close',
      'cache-control': 'no-store',
      ...corsHeaders(res.req),
    })
    res.end(body)
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 1_000_000) {
          reject(new Error('请求体太大'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (chunks.length === 0) { resolve({}); return }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(new Error(`请求体不是合法 JSON：${error.message}`))
        }
      })
      req.on('error', reject)
    })
  }

  async function candidates() {
    const poolRoutes = new Set(pools.map(pool => pool.route))
    let providers = []
    try {
      providers = ctx.llm.listProviders().map(info => ({ id: info.id, name: info.name }))
    } catch {
      providers = []
    }
    const list = []
    for (const provider of providers) {
      if (poolRoutes.has(provider.id)) continue
      if (plugin.innerFor(provider.id) === undefined) continue
      let models = []
      try {
        models = (await ctx.llm.listModels(provider.id)).map(model => ({
          id: model.id,
          ...capacityFromMeta(model),
        }))
      } catch {
        models = []
      }
      // 一个模型都报不出来的路由加不进号池（加进去也用不了），直接不列。
      if (models.length === 0) continue
      list.push({ route: provider.id, name: provider.name ?? provider.id, models })
    }
    return list
  }

  async function handlePanelRequest(req, res) {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${config.panelPort}`)
    const path = url.pathname

    if (req.method === 'OPTIONS') {
      // 跨域预检：DSH 设置页里的号池区块发 JSON 前会先来这一下。
      res.writeHead(204, { connection: 'close', ...corsHeaders(req) })
      res.end()
      return
    }

    // 非本机页面发起的跨站请求一律拒掉（防别的网页借你浏览器动号池）。
    if (!originAllowed(req)) {
      sendJson(res, 403, { ok: false, error: '只接受本机页面访问' })
      return
    }

    if (req.method === 'GET' && path === '/favicon.ico') {
      // 没有图标就明确说没有，别让页面控制台一直挂一个 405。
      res.writeHead(204, { connection: 'close' })
      res.end()
      return
    }

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
        connection: 'close',
        'cache-control': 'no-store',
      })
      res.end(html)
      return
    }

    if (req.method === 'GET' && path === '/api/state') {
      // 顺带把成员的能力信息（上下文窗口 / 最大输出 / 输入类型）补齐；读不到就
      // 标 unknown，不阻塞页面。
      await plugin.warmCapacity(pools)
      // 顺带报出每条路由**实际**宣告了哪些模型号 —— 池应当只有一个。
      const advertised = {}
      for (const pool of pools) {
        try {
          advertised[pool.route] = (await adapter.listModels(pool.route)).map(model => model.id)
        } catch {
          advertised[pool.route] = []
        }
      }
      sendJson(res, 200, {
        ok: true,
        panelPort: config.panelPort,
        tools: [...registeredToolNames],
        advertised,
        registered: registeredRoutes,
        blocked: [...blocked.entries()].map(([route, why]) => ({ route, why })),
        syncError: lastSyncError ?? null,
        // 宿主现在用的是哪套主题（含深浅），独立面板照着它上色。读不到就是 known:false。
        theme: hostAppearance(),
        pools: plugin.snapshotAll(),
      })
      return
    }

    if (req.method === 'GET' && path === '/api/update') {
      // 更新状态：磁盘版本、内存版本、上次检查结论、是否在忙。
      sendJson(res, 200, { ok: true, update: updateSnapshot() })
      return
    }

    if (req.method === 'GET' && path === '/api/selfcheck') {
      // 把 dsh **直接调到适配器上**的那几个方法各跑一遍。平台里这些调用没有可选链，
      // 少了任何一个方法就是 TypeError —— 用户看到的是"切换模型时无法压缩对话"。
      const report = {}
      for (const pool of pools) {
        const entry = {}
        const registration = (() => {
          try { return ctx.llm.registration?.(pool.route) } catch { return undefined }
        })()
        const target = registration?.adapter
        entry.methods = ['imageRequestPricing', 'imageRequestTarget', 'providerInfo', 'providerRetryPolicy']
          .map(name => `${name}=${typeof target?.[name]}`)
          .join(' ')
        try {
          entry.imagePricing = ctx.llm.imageRequestPricing(pool.route, pool.model) ?? null
        } catch (error) {
          entry.imagePricingError = error instanceof Error ? error.message : String(error)
        }
        try {
          entry.imageTarget = ctx.llm.imageRequestTarget(pool.route, pool.model, {
            attachmentId: 'selfcheck', mediaType: 'image/png', bytes: 1024, width: 32, height: 32,
          })
        } catch (error) {
          entry.imageTargetError = error instanceof Error ? error.message : String(error)
        }
        report[pool.route] = entry
      }
      sendJson(res, 200, { ok: true, report })
      return
    }

    if (req.method === 'GET' && path === '/api/candidates') {
      sendJson(res, 200, { ok: true, providers: await candidates() })
      return
    }

    if (req.method === 'GET' && path === '/api/modelinfo') {
      // 报的是"就绪给 dsh 的那一份元信息"本身：压缩器判容量、上下文用量算百分比，
      // 读的都是它。排查"无法压缩上下文"先看这里有没有 context.contextWindow。
      const wanted = url.searchParams.get('pool')
      const target = wanted === null || wanted.length === 0 ? pools[0] : poolOf(wanted)
      if (target === undefined) {
        const why = pools.length === 0 && (wanted === null || wanted.length === 0)
          ? '还没有任何号池'
          : `没有这个号池：${String(wanted)}`
        sendJson(res, 404, { ok: false, error: why })
        return
      }
      let info
      try {
        info = await adapter.resolveModel(target.route, target.model)
      } catch (error) {
        sendJson(res, 500, { ok: false, error: scrubSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300) })
        return
      }
      const window = info?.context?.contextWindow
      sendJson(res, 200, {
        ok: true,
        route: target.route,
        model: target.model,
        resolved: info,
        // dsh 的 normalizeModelInfo 只认 context.contextWindow；平铺字段会被静默丢掉。
        compaction: typeof window === 'number' && window > 0
          ? { canCompact: true, contextWindow: window }
          : { canCompact: false, why: 'dsh 读不到 context.contextWindow，会拒绝压缩上下文' },
      })
      return
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '只支持 GET / POST' })
      return
    }

    const body = await readJsonBody(req)
    try {
      switch (path) {
        case '/api/pool/create':
          sendJson(res, 200, { ok: true, result: ops.create({ name: body.name, from: body.from, members: body.members }) })
          return
        case '/api/pool/rename':
          sendJson(res, 200, { ok: true, result: ops.rename(String(body.route ?? ''), body.name) })
          return
        case '/api/pool/delete':
          sendJson(res, 200, { ok: true, result: ops.remove(String(body.route ?? '')) })
          return
        case '/api/pool/move':
          sendJson(res, 200, { ok: true, result: ops.move(String(body.route ?? ''), Number(body.dir) < 0 ? -1 : 1) })
          return
        case '/api/pool/share':
          sendJson(res, 200, { ok: true, result: ops.setShare(String(body.route ?? ''), body.shareCooldown === true) })
          return
        case '/api/pool/model':
          sendJson(res, 200, { ok: true, result: ops.setModel(String(body.route ?? ''), body.model) })
          return
        case '/api/pool/shell':
          sendJson(res, 200, { ok: true, result: ops.setShell(String(body.route ?? ''), body.shell) })
          return
        case '/api/pool/declare':
          sendJson(res, 200, {
            ok: true,
            result: ops.setDeclaration(String(body.route ?? ''), {
              ...('contextWindow' in body ? { contextWindow: body.contextWindow } : {}),
              ...('inputs' in body ? { inputs: body.inputs } : {}),
            }),
          })
          return
        case '/api/member/add':
          sendJson(res, 200, {
            ok: true,
            result: ops.addMember(String(body.route ?? ''), {
              provider: String(body.provider ?? ''),
              model: String(body.model ?? ''),
              ...(typeof body.label === 'string' && body.label.length > 0 ? { label: body.label } : {}),
              ...(typeof body.keyGroup === 'string' && body.keyGroup.length > 0 ? { keyGroup: body.keyGroup } : {}),
            }),
          })
          return
        case '/api/member/remove':
          sendJson(res, 200, { ok: true, result: ops.removeMember(String(body.route ?? ''), String(body.label ?? '')) })
          return
        case '/api/member/move':
          sendJson(res, 200, { ok: true, result: ops.moveMember(String(body.route ?? ''), String(body.label ?? ''), Number(body.dir) < 0 ? -1 : 1) })
          return
        case '/api/member/move-to':
          sendJson(res, 200, { ok: true, result: ops.moveMemberTo(String(body.route ?? ''), String(body.label ?? ''), body.to) })
          return
        case '/api/pool/move-to':
          sendJson(res, 200, { ok: true, result: ops.movePoolTo(String(body.route ?? ''), body.to) })
          return
        case '/api/member/toggle':
          sendJson(res, 200, { ok: true, result: ops.toggleMember(String(body.route ?? ''), String(body.label ?? ''), body.enabled !== false) })
          return
        case '/api/member/reasoning':
          sendJson(res, 200, { ok: true, result: ops.setMemberReasoning(String(body.route ?? ''), String(body.label ?? ''), body.reasoningEffort) })
          return
        case '/api/member/weight':
          sendJson(res, 200, { ok: true, result: ops.setMemberWeight(String(body.route ?? ''), String(body.label ?? ''), body.weight) })
          return
        case '/api/member/until':
          sendJson(res, 200, { ok: true, result: ops.setMemberTerm(String(body.route ?? ''), String(body.label ?? ''), body.memberFromDate, body.memberPeriod) })
          return
        case '/api/member/priority':
          sendJson(res, 200, { ok: true, result: ops.setMemberPriority(String(body.route ?? ''), String(body.label ?? ''), body.priority) })
          return
        case '/api/pool/rotation':
          sendJson(res, 200, { ok: true, result: ops.setRotation(String(body.route ?? ''), body.rotation === true) })
          return
        case '/api/member/probe': {
          const route = String(body.route ?? '')
          const label = String(body.label ?? '')
          const targetPool = poolOf(route)
          if (targetPool === undefined) throw new Error(`没有这个号池：${route}`)
          const target = targetPool.members.find(member => member.label === label)
          if (target === undefined) throw new Error(`池「${targetPool.displayName}」里没有成员：${label}`)
          const result = await plugin.probeMember(targetPool, target, { force: body.force === true })
          sendJson(res, 200, { ok: true, result })
          return
        }
        case '/api/member/replace':
          sendJson(res, 200, { ok: true, result: ops.replaceMembers(String(body.route ?? ''), body.members) })
          return
        case '/api/pool/prune':
          sendJson(res, 200, { ok: true, result: ops.pruneDead(String(body.route ?? '')) })
          return
        case '/api/reset': {
          const route = typeof body.route === 'string' && body.route.length > 0 ? body.route : undefined
          const cleared = plugin.reset(route, body.labels)
          sendJson(res, 200, { ok: true, result: { cleared } })
          return
        }
        // 「刷新额度」：给号充了钱之后，先真发一句最小请求验证，通了才解除额度冷却。
        // 和 /api/reset 的区别是它不盲清 —— 没通的号继续等上游给的恢复时刻。
        case '/api/refresh-quota': {
          const route = typeof body.route === 'string' && body.route.length > 0 ? body.route : undefined
          const result = await plugin.refreshQuota(route, body.labels)
          sendJson(res, 200, { ok: true, result })
          return
        }
        case '/api/update/check': {
          const result = await runUpdateCheck()
          sendJson(res, 200, { ok: true, result, update: updateSnapshot() })
          return
        }
        case '/api/update/apply': {
          const result = await runUpdateInstall(body.version)
          sendJson(res, 200, { ok: true, result, update: updateSnapshot() })
          return
        }
        case '/api/update/settings': {
          // 只改内存里的开关，不写回宿主配置 —— 这类的持久化交给 patch 文件，
          // 插件不擅自改用户的 profile 配置。
          if (typeof body.autoUpdateCheck === 'boolean') config.autoUpdateCheck = body.autoUpdateCheck
          sendJson(res, 200, { ok: true, update: updateSnapshot() })
          return
        }
        default:
          sendJson(res, 404, { ok: false, error: `没有这个接口：${path}` })
      }
    } catch (error) {
      plugin.log('warn', `管理页操作失败 ${path}：${scrubSecrets(String(error?.message ?? error))}`)
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }

  // ---- 给模型几个工具：查 / 清 / 建 / 改 ----

  const jsonOutput = (properties, required = []) => ({
    schema: { type: 'object', properties, required, additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  })

  const toolsPatch = (toolCtx) => {
    // 通过注入拿到的 ctx 上才有 tools；profile 里没装 dsh-tools 时这段安静跳过。
    const tools = toolCtx.tools
    if (tools === undefined || typeof tools.register !== 'function') return

    const define = (definition) => {
      tools.register(definition)
      registeredToolNames.push(definition.name)
    }

    define({
      name: 'llm_pool_list',
      description: '列出所有号池：每个池的名字、路由、成员顺序、各自的可用量。用户问"我有几个号池""这个池里都有谁"时用它。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: jsonOutput({
        pools: { type: 'array', items: { type: 'object' } },
        registered: { type: 'array', items: { type: 'string' } },
        panel: { type: 'string' },
      }),
      async execute() {
        await plugin.warmCapacity(pools)
        return {
          pools: plugin.snapshotAll().map(pool => ({
            route: pool.route,
            displayName: pool.displayName,
            model: pool.model,
            shell: pool.shell,
            shellTitle: pool.shellTitle,
            registered: pool.registered,
            shareCooldown: pool.shareCooldown,
            rotation: pool.rotation,
            // 「对外声明」的原始值（没声明就没有这两个字段）+ 实际对外会报成什么。
            ...(pool.declaredContextWindow === undefined ? {} : { declaredContextWindow: pool.declaredContextWindow }),
            ...(pool.declaredInputs === undefined ? {} : { declaredInputs: pool.declaredInputs }),
            publicInfo: pool.publicInfo,
            ready: pool.readyCount,
            cooling: pool.coolingCount,
            dead: pool.deadCount,
            nextRecoverySeconds: pool.nextRecoverySeconds,
            // 池能提供哪些思考档位；undefined 表示不宣告档位。
            ...(pool.reasoning === undefined ? {} : { reasoning: pool.reasoning }),
            members: pool.members.map((member, index) => ({
              order: index + 1,
              label: member.label,
              provider: member.provider,
              model: member.model,
              enabled: member.enabled,
              available: member.available,
              ready: member.ready,
              ...(member.cooling ? { coolingSecondsLeft: member.coolingSecondsLeft } : {}),
              ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
              ...(member.reasoningEfforts === undefined ? {} : { reasoningEfforts: member.reasoningEfforts }),
              ...(member.capacity === undefined ? {} : { capacity: member.capacity }),
            })),
          })),
          registered: registeredRoutes,
          panel: config.panelEnabled ? `http://127.0.0.1:${config.panelPort}/` : '',
        }
      },
    })

    define({
      name: 'llm_pool_status',
      description: '查看号池里每个成员的健康状态：是否在冷却、为什么冷却、还有多久恢复、成功与失败次数。省略 pool 时返回所有池。用户问"哪个 key 用完了""还要等多久"时用它。',
      parameters: {
        type: 'object',
        properties: {
          pool: { type: 'string', description: '号池路由名或显示名；省略表示所有号池' },
        },
        additionalProperties: false,
      },
      output: jsonOutput({
        pools: { type: 'array', items: { type: 'object' } },
        members: { type: 'array', items: { type: 'object' } },
      }),
      async execute(args) {
        const wanted = typeof args?.pool === 'string' && args.pool.length > 0 ? args.pool : undefined
        await plugin.warmCapacity(wanted === undefined ? pools : pools.filter(pool => pool.route === wanted))
        if (wanted === undefined) return { pools: plugin.snapshotAll() }
        const pool = poolOf(wanted) ?? pools.find(item => item.displayName === wanted)
        if (pool === undefined) throw new Error(`没有号池 "${wanted}"`)
        return {
          route: pool.route,
          displayName: pool.displayName,
          registered: registeredRoutes.includes(pool.route),
          providers: (() => { try { return ctx.llm.listProviders().map(info => info.id) } catch { return [] } })(),
          models: await (async () => { try { return (await ctx.llm.listModels(pool.route)).map(model => model.id) } catch { return [] } })(),
          members: plugin.snapshot(pool.route),
        }
      },
    })

    define({
      name: 'llm_pool_reset',
      description: '立刻清除号池成员的冷却，让它们重新参与调度。用户说"这个 key 又能用了""别等了直接试"时用它；省略 pool 表示所有池一起清。',
      parameters: {
        type: 'object',
        properties: {
          pool: { type: 'string', description: '号池路由名或显示名；省略表示所有号池' },
          labels: {
            type: 'array',
            items: { type: 'string' },
            description: '成员标签、provider 名或密钥组名；省略表示这个池里全部清除',
          },
        },
        additionalProperties: false,
      },
      output: jsonOutput({
        cleared: { type: 'array', items: { type: 'string' } },
        pools: { type: 'array', items: { type: 'object' } },
      }),
      async execute(args) {
        const wanted = typeof args?.pool === 'string' && args.pool.length > 0 ? args.pool : undefined
        const pool = wanted === undefined ? undefined : (poolOf(wanted) ?? pools.find(item => item.displayName === wanted))
        if (wanted !== undefined && pool === undefined) throw new Error(`没有号池 "${wanted}"`)
        const labels = Array.isArray(args?.labels) ? args.labels.filter(item => typeof item === 'string') : undefined
        const cleared = plugin.reset(pool?.route, labels)
        return { cleared, pools: plugin.snapshotAll() }
      },
    })

    define({
      name: 'llm_pool_create',
      description: '新建一个号池。给 from 时直接复制那个池的全部成员和顺序（"复制这个壳子再改名"）；也可以给 members 自己列成员。新池和旧池的额度、冷却完全互不干扰。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '新号池的名字（显示在模型选择器里）' },
          from: { type: 'string', description: '从哪个号池复制：路由名或显示名' },
          members: {
            type: 'array',
            description: '不复制、直接指定成员时用：每项 { provider, model, label?, keyGroup? }',
            items: { type: 'object' },
          },
        },
        additionalProperties: false,
      },
      output: jsonOutput({ route: { type: 'string' }, displayName: { type: 'string' }, members: { type: 'number' } }, ['route']),
      async execute(args) {
        const from = typeof args?.from === 'string' && args.from.length > 0
          ? (poolOf(args.from) ?? pools.find(item => item.displayName === args.from))?.route
          : undefined
        if (args?.from !== undefined && from === undefined) throw new Error(`没有号池 "${args.from}"`)
        return ops.create({ name: args?.name, from, members: args?.members })
      },
    })

    define({
      name: 'llm_pool_edit',
      description: '改一个号池：改名、改"冷却是否与其他池共享"、开关轮转分流、设置对外声明（上下文窗口 / 图片支持）、整表替换成员（含顺序）、或者删掉这个号池。默认按优先级：永远先试第 1 位，用不了才往后；rotation=true 才轮流分流，每个请求把轮到的成员转成第一位。',
      parameters: {
        type: 'object',
        properties: {
          pool: { type: 'string', description: '要改的号池：路由名或显示名' },
          name: { type: 'string', description: '新的名字' },
          model: { type: 'string', description: '对外的模型编号（池只暴露这一个号；改它会让原来指向旧号的会话需要重新选一次）' },
          shell: { type: 'string', description: '壳子名（纯界面分组，不影响路由）；空串表示恢复按路由自动归组' },
          shareCooldown: { type: 'boolean', description: 'true = 这个池与同 keyGroup 的其他池共享冷却；默认 false，各记各的' },
          rotation: { type: 'boolean', description: 'true = 开轮转分流（每个请求换一条线，按权重分份额）；false（默认）= 按优先级，永远从第 1 位开始试' },
          declaredContextWindow: { type: 'number', description: '池对外宣告的上下文窗口（token 数，如 1000000）。不填/0 = 清掉声明、按成员自己报的最小窗口算（并受 contextWindowCap 封顶）。声明优先于 contextWindowCap，但仍不会超过成员真实的最小窗口' },
          declaredInputs: { type: 'array', items: { type: 'string' }, description: '池对外宣告的输入类型，只认 text / image。例如 ["text","image"] 表示对外支持图片；空数组 = 清掉声明（回到成员交集）' },
          members: {
            type: 'array',
            description: '整表替换成员，顺序即优先级：每项 { provider, model, label?, keyGroup?, enabled?, reasoningEffort?, weight? }。weight 是轮转时当头的份数，默认 1；额度小的线写 0.5，主力写 2',
            items: { type: 'object' },
          },
          reasoningLabel: { type: 'string', description: '要改哪个成员的默认档位（配合 reasoningEffort）' },
          reasoningEffort: { type: 'string', description: '这个成员的默认思考档位（如 off/low/medium/high）；空串表示清掉，跟随服务商默认' },
          weightLabel: { type: 'string', description: '要改哪个成员的轮转权重（配合 weight）' },
          weight: { type: 'number', description: '轮转权重：一次完整轮转里当头几次。默认 1；额度小的线 0.5，主力 2。范围 0.1~10' },
          priorityLabel: { type: 'string', description: '要改哪个成员的优先级（配合 priority）' },
          priority: { type: 'number', description: '优先级：1 最优先，数字越小越先派给它。改成 N 等于把这个成员挪到第 N 位；超出范围夹到两端' },
          delete: { type: 'boolean', description: 'true = 删掉这个号池（至少要留一个）' },
          pruneDead: { type: 'boolean', description: 'true = 把指向"已经被删掉的服务商"的成员一次清出去' },
        },
        additionalProperties: false,
      },
      output: jsonOutput({ route: { type: 'string' }, result: { type: 'object' } }, ['route']),
      async execute(args) {
        const wanted = String(args?.pool ?? '')
        const pool = poolOf(wanted) ?? pools.find(item => item.displayName === wanted)
        if (pool === undefined) throw new Error(`没有号池 "${wanted}"`)
        const changes = []
        if (args?.delete === true) {
          const removed = ops.remove(pool.route)
          return { route: removed.removed, result: { deleted: true } }
        }
        if (args?.pruneDead === true) {
          const pruned = ops.pruneDead(pool.route)
          changes.push(`pruneDead:${pruned.removed.length}`)
        }
        if (typeof args?.name === 'string' && args.name.length > 0) {
          ops.rename(pool.route, args.name)
          changes.push('name')
        }
        if (typeof args?.model === 'string' && args.model.length > 0 && args.model !== pool.model) {
          ops.setModel(pool.route, args.model)
          changes.push('model')
        }
        if (typeof args?.shareCooldown === 'boolean') {
          ops.setShare(pool.route, args.shareCooldown)
          changes.push('shareCooldown')
        }
        if (typeof args?.rotation === 'boolean') {
          ops.setRotation(pool.route, args.rotation)
          changes.push('rotation')
        }
        if (typeof args?.shell === 'string') {
          ops.setShell(pool.route, args.shell)
          changes.push('shell')
        }
        if (args?.declaredContextWindow !== undefined || args?.declaredInputs !== undefined) {
          ops.setDeclaration(pool.route, {
            ...(args?.declaredContextWindow !== undefined ? { contextWindow: args.declaredContextWindow } : {}),
            ...(args?.declaredInputs !== undefined ? { inputs: args.declaredInputs } : {}),
          })
          changes.push('declaration')
        }
        if (typeof args?.reasoningLabel === 'string' && args.reasoningLabel.length > 0) {
          ops.setMemberReasoning(pool.route, args.reasoningLabel, args.reasoningEffort)
          changes.push('reasoningEffort')
        }
        if (typeof args?.weightLabel === 'string' && args.weightLabel.length > 0 && typeof args?.weight === 'number') {
          ops.setMemberWeight(pool.route, args.weightLabel, args.weight)
          changes.push('weight')
        }
        if (typeof args?.priorityLabel === 'string' && args.priorityLabel.length > 0 && args?.priority !== undefined) {
          ops.setMemberPriority(pool.route, args.priorityLabel, args.priority)
          changes.push('priority')
        }
        if (Array.isArray(args?.members) && args.members.length > 0) {
          ops.replaceMembers(pool.route, args.members)
          changes.push('members')
        }
        return { route: pool.route, result: { changed: changes, displayName: pool.displayName, model: pool.model, members: pool.members.length } }
      },
    })
  }

  if (typeof ctx.inject === 'function') {
    // ctx.inject 会把一个子上下文传给回调；工具必须注册在那上面，注册在
    // 本插件的 ctx 上会拿到 undefined。
    ctx.inject(['tools'], function registerPoolTools(toolCtx) {
      toolsPatch(toolCtx)
    })
  } else {
    toolsPatch(ctx)
  }

  // 给外部一个强制落盘的入口：测试要立刻读回状态文件时用，退出钩子也走同一个。
  plugin.flush = () => pluginFlush()

  // 返回内部句柄，供离线测试直接驱动探针等不经过 HTTP 的方法；线上不依赖它。
  return plugin
}
