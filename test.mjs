// 离线自测：不启动 DSH，用假的成员适配器验证号池的核心行为。
// 跑法：$env:ELECTRON_RUN_AS_NODE=1; & "H:\Apps\Deepseek\DeepSeek Harness.exe" test.mjs

import { classifyFailure, daysUntil, formatLocalDate, humanSpan, memberExpiry, memberExpiryFrom, memberPeriod, resolveConfig, resolvePool, resetAtFromMessage, safeFailure, scrubSecrets } from './index.js'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
const failures = []

function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

function eq(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function threw(name, fn) {
  try { fn() } catch { pass += 1; return }
  fail += 1
  failures.push(`${name} — expected a throw`)
}

// ---------- 1. 失败分类 ----------

const cases = [
  ['quota 码 + weekly 文案', { code: 'QUOTA', message: 'Weekly quota exceeded' }, 'weekly'],
  ['zh 周额度', { code: 'HTTP_429', message: '本周额度已用完，请下周再试' }, 'weekly'],
  ['ACCOUNT_QUOTA weekly', { code: 'ACCOUNT_QUOTA', message: 'you have reached your weekly limit' }, 'weekly'],
  ['5 小时窗口', { code: 'QUOTA', message: '5-hour window limit reached' }, 'window'],
  ['zh 5 小时', { code: 'HTTP_403', message: '5 小时窗口额度已用尽' }, 'window'],
  ['zh 小时额度', { code: 'UNKNOWN', message: '每小时限额已达上限' }, 'window'],
  ['泛额度不足', { code: 'QUOTA', message: 'insufficient_quota' }, 'quota'],
  ['zh 余额不足', { code: 'HTTP_402', message: '账户余额不足' }, 'quota'],
  ['402 无文案', { code: 'HTTP_402', message: 'payment required' }, 'quota'],
  ['限流 429', { code: 'RATE_LIMIT', message: 'rate limited' }, 'rateLimit'],
  ['zh 频繁', { code: 'HTTP_429', message: '请求过于频繁' }, 'rateLimit'],
  ['鉴权 401', { code: 'AUTH', message: 'unauthorized' }, 'auth'],
  ['zh 密钥无效', { code: 'UNKNOWN', message: '密钥无效，请检查' }, 'auth'],
  ['模型名不存在', { code: 'UNKNOWN_MODEL', message: 'model not found' }, 'config'],
  ['400 无文案', { code: 'HTTP_400', message: 'bad request' }, 'config'],
  ['5xx', { code: 'SERVER', message: 'internal error' }, 'transient'],
  ['超时', { code: 'TIMEOUT', message: 'timed out' }, 'transient'],
  ['认不出', { code: 'WHATEVER', message: 'something odd happened' }, 'other'],
  ['周额度优先于限流', { code: 'RATE_LIMIT', message: 'weekly limit reached' }, 'weekly'],
]

for (const [name, failure, expected] of cases) {
  eq(`classify/${name}`, classifyFailure(failure), expected)
}

// ---------- 1b. 上游给的恢复时刻 ----------

eq(
  'resetAt/ISO reset_at',
  resetAtFromMessage('{"details":{"reset_at":"2026-11-28T04:17:39Z"}}'),
  Date.parse('2026-11-28T04:17:39Z'),
)
eq(
  'resetAt/没有时区按 UTC',
  resetAtFromMessage('quota resets at 2026-11-28T04:17:39'),
  Date.parse('2026-11-28T04:17:39Z'),
)
eq('resetAt/读不出返回 undefined', resetAtFromMessage('rate limited, try later'), undefined)

// 带时区偏移的写法必须按它自己声明的时区解析，不能被当成 UTC 再补一个 Z。
// 这是真实踩过的坑：豆包写 "reset at 2026-12-01 15:53:35 +0800 CST"，
// 把偏移丢掉就等于把恢复时刻往后推 8 小时，额度白废大半天。
eq(
  'resetAt/带 +0800 偏移按偏移解析',
  resetAtFromMessage('You have exceeded the 5-hour usage quota. It will reset at 2026-12-01 15:53:35 +0800 CST.'),
  Date.parse('2026-12-01T15:53:35+08:00'),
)
eq(
  'resetAt/带 +08:00 冒号偏移按偏移解析',
  resetAtFromMessage('reset at 2026-12-01T15:53:35+08:00'),
  Date.parse('2026-12-01T15:53:35+08:00'),
)
eq(
  'resetAt/带负偏移按偏移解析',
  resetAtFromMessage('reset_at 2026-12-01 07:00:00 -0500'),
  Date.parse('2026-12-01T12:00:00Z'),
)
eq(
  'resetAt/Z 结尾仍按 UTC',
  resetAtFromMessage('{"reset_at":"2026-12-01T09:15:31Z"}'),
  Date.parse('2026-12-01T09:15:31Z'),
)
check(
  'resetAt/偏移不会被当成 UTC（差 8 小时）',
  resetAtFromMessage('reset at 2026-12-01 15:53:35 +0800') !== Date.parse('2026-12-01T15:53:35Z'),
)

// ---------- 1c. 上游原话里的密钥必须被抹掉 ----------

const secretCases = [
  ['sk 形态', 'invalid api key: sk-abcd1234efgh5678ijkl'],
  ['sk-proj 形态', '401 Incorrect API key provided: sk-proj-abcdefghijklmnop1234'],
  ['Bearer JWT', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVm'],
  ['api_key= 形式', 'bad request: api_key=ABCDEFGH12345678XYZ'],
  ['ghp 形态', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzAB 已失效'],
  ['32 位混合串', 'quota exceeded for account abcdef1234567890abcdef1234567890'],
]
const SECRET_LEFTOVER = /sk-[A-Za-z0-9]{6,}|ghp_[A-Za-z0-9]{6,}|eyJ[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._-]{10,}|api_key=[A-Za-z0-9]{8,}/i
for (const [name, raw] of secretCases) {
  const out = scrubSecrets(raw)
  check(`scrub/${name} 不再含密钥`, SECRET_LEFTOVER.test(out) === false)
  check(`scrub/${name} 保留了说明`, out.length > 0)
}
// 不误伤：正常报错文案必须原样留下
eq(
  'scrub/正常文案不动',
  scrubSecrets('pi-ai provider "r" model "m" does not support reasoning effort "high"'),
  'pi-ai provider "r" model "m" does not support reasoning effort "high"',
)
check('scrub/空值安全', scrubSecrets(undefined) === '' && scrubSecrets(null) === '')
eq('resetAt/空串返回 undefined', resetAtFromMessage(''), undefined)

// ---------- 2. 配置校验 ----------

const cfg = resolveConfig({
  route: 'pool',
  members: [
    { provider: 'a', model: 'm1' },
    { provider: 'b', model: 'm1', label: 'b', keyGroup: 'shared' },
  ],
})
eq('config/一个池', cfg.pools.length, 1)
eq('config/池路由', cfg.pools[0].route, 'pool')
eq('config/成员数', cfg.pools[0].members.length, 2)
eq('config/keyGroup 默认等于 label', cfg.pools[0].members[0].keyGroup, 'a')
eq('config/keyGroup 显式', cfg.pools[0].members[1].keyGroup, 'shared')
eq('config/冷却共享默认关', cfg.pools[0].shareCooldown, false)
eq('config/cooldown weekly 默认 7 天', cfg.cooldown.weekly, 7 * 24 * 3600 * 1000)
eq('config/cooldown window 默认 5 小时', cfg.cooldown.window, 5 * 3600 * 1000)
eq('config/管理页端口默认 4111', cfg.panelPort, 4111)

const multi = resolveConfig({
  route: 'pool',
  displayName: '个人用',
  members: [{ provider: 'a', model: 'm' }],
  pools: [
    { route: 'pool-2', displayName: '产品用', members: [{ provider: 'b', model: 'm' }] },
  ],
})
eq('config/两个池', multi.pools.length, 2)
eq('config/第二个池的名字', multi.pools[1].displayName, '产品用')
eq('config/池顺序按配置', multi.pools.map(p => p.route).join(','), 'pool,pool-2')

threw('config/空成员报错', () => resolveConfig({ members: [] }))
threw('config/成员不能指向自己', () => resolveConfig({ route: 'pool', members: [{ provider: 'pool', model: 'm' }] }))
threw('config/缺 model 报错', () => resolveConfig({ route: 'pool', members: [{ provider: 'a' }] }))
threw('config/成员不能是另一个号池', () => resolveConfig({
  route: 'pool',
  members: [{ provider: 'pool-2', model: 'm' }],
  pools: [{ route: 'pool-2', members: [{ provider: 'a', model: 'm' }] }],
}))
threw('config/路由名重复', () => resolveConfig({
  route: 'pool',
  members: [{ provider: 'a', model: 'm' }],
  pools: [{ route: 'pool', members: [{ provider: 'b', model: 'm' }] }],
}))
threw('config/路由名不合法', () => resolvePool({ route: '号池', members: [{ provider: 'a', model: 'm' }] }, 0))
// 一个池都没有是合法配置（新装用户就是这种），插件安静装起来，等用户去设置页建池。
eq('config/没有池也能装起来', resolveConfig({}).pools.length, 0)

const labelFix = resolvePool({ route: 'p', members: [{ provider: 'a', model: 'm' }, { provider: 'a', model: 'm' }] }, 0)
eq('config/重名成员自动加后缀', labelFix.members[1].label, 'a#2')

// ---------- 2b. 会员到期登记 ----------
// 这一段只验纯函数和配置往返：日期怎么解析、跨重启怎么保留、垃圾输入怎么挡。
// 为什么值得单独测：日期是全项目里最容易「差一天」的地方（时区、跨月、闰年），
// 而算错一天意味着用户可能看着「还剩 1 天」把续费拖过去。

// 纯日期：按当地那一天最后一毫秒算 —— 人说的"12-31 到期"是那天还能用。
{
  const at = memberExpiry('2026-12-31')
  check('会员/纯日期解析出当天末刻', typeof at === 'number' && at > 0)
  eq('会员/纯日期落在当地 12-31', formatLocalDate(at), '2026-12-31')
  const d = new Date(at)
  eq('会员/纯日期是当天 23:59:59.999', `${d.getHours()}:${d.getMinutes()}:${d.getSeconds()}`, '23:59:59')
  eq('会员/纯日期毫秒 999', d.getMilliseconds(), 999)
}
// 垃圾输入一律当没登记，不能变成 NaN 或滚到别的月份。
check('会员/空串不登记', memberExpiry('') === undefined)
check('会员/纯空白不登记', memberExpiry('   ') === undefined)
check('会员/文字不登记', memberExpiry('月底') === undefined)
check('会员/非日期对象不登记', memberExpiry({}) === undefined)
check('会员/null 不登记', memberExpiry(null) === undefined)
// 2026-13-45 会被 Date 悄悄滚成 2027-02-14，必须挡掉而不是接受。
check('会员/13 月 45 日不登记', memberExpiry('2026-13-45') === undefined)
check('会员/2 月 30 日不登记', memberExpiry('2026-02-30') === undefined)
// 闰年该收的收：2028 是闰年。
eq('会员/闰年 2 月 29 日收下', formatLocalDate(memberExpiry('2028-02-29')), '2028-02-29')
check('会员/非闰年 2 月 29 日不登记', memberExpiry('2027-02-29') === undefined)
// 完整时间戳与毫秒数直接收。
eq('会员/ISO 时间戳收下', formatLocalDate(memberExpiry('2026-12-31T10:00:00Z')), formatLocalDate(Date.parse('2026-12-31T10:00:00Z')))
check('会员/毫秒数收下', memberExpiry(1798732799999) === 1798732799999)
check('会员/0 不登记', memberExpiry(0) === undefined)
check('会员/负数不登记', memberExpiry(-1) === undefined)

// 倒计时按当地自然日：今天到期 = 0，明天 = 1，昨天 = -1。
// 直接拿毫秒差除 86400000 会在"今天 23:59 到期、现在下午"时算出 0.x 再取整成 0 或 1，
// 所以必须两边都归零点再减。
{
  const now = new Date(2026, 11, 10, 15, 0, 0).getTime() // 当地 12-10 15:00
  eq('会员/今天到期算 0 天', daysUntil(memberExpiry('2026-12-10'), now), 0)
  eq('会员/明天到期算 1 天', daysUntil(memberExpiry('2026-12-11'), now), 1)
  eq('会员/昨天到期算 -1 天', daysUntil(memberExpiry('2026-12-09'), now), -1)
  eq('会员/下周同一天算 7 天', daysUntil(memberExpiry('2026-12-17'), now), 7)
  // 上午刚过零点也算今天，不能因为「不到 24 小时」就报 0 天以外的数。
  eq('会员/凌晨也算当天', daysUntil(memberExpiry('2026-12-10'), new Date(2026, 11, 10, 0, 5, 0).getTime()), 0)
}

// 「还要等多久」这句话：全池都没得派时它进收尾错误，用户和上层都靠它判断。
// 三档都要对——天、小时、分钟；而且不能出现「0 分钟」这种等于没说的。
{
  eq('时长/三天多写成天加小时', humanSpan(307081000), '3 天 13 小时')
  eq('时长/整整一天不拖小时', humanSpan(86400000), '1 天')
  eq('时长/一小时整不拖分钟', humanSpan(3600000), '1 小时')
  eq('时长/一小时多写成小时加分钟', humanSpan(3900000), '1 小时 5 分钟')
  eq('时长/不足一分钟也说一分钟', humanSpan(5000), '1 分钟')
  eq('时长/零也至少说一分钟', humanSpan(0), '1 分钟')
}

// 配置往返：填了日期要跨重启保留，没填就不要凭空造出一个字段。
{
  const withUntil = resolvePool({
    route: 'p',
    members: [{ provider: 'a', model: 'm', memberUntil: '2026-12-31' }],
  }, 0)
  check('会员/配置里登记了到期日', typeof withUntil.members[0].memberUntil === 'number')
  eq('会员/配置里到期日保留到日', formatLocalDate(withUntil.members[0].memberUntil), '2026-12-31')
  const without = resolvePool({ route: 'p', members: [{ provider: 'a', model: 'm' }] }, 0)
  check('会员/没填就不造字段', without.members[0].memberUntil === undefined)
  const junk = resolvePool({
    route: 'p',
    members: [{ provider: 'a', model: 'm', memberUntil: '不是日期' }],
  }, 0)
  check('会员/垃圾日期等于没填', junk.members[0].memberUntil === undefined)
}

// 会员「开始日 + 周期」→ 到期日。
// 这是全项目最容易算错一天的地方，也是用户明确点名的口径：别让他填到期日，
// 让他填买的时候手上有的两个事实（哪天开始、买了多久），到期日自己算。
{
  // 一个月：正常跨月。
  eq('会员/1-15 起一个月到 2-15',
    formatLocalDate(memberExpiryFrom('2026-01-15', 'month')), '2026-02-15')
  eq('会员/12-15 起一个月跨年到 1-15',
    formatLocalDate(memberExpiryFrom('2026-12-15', 'month')), '2027-01-15')
  // 月末必须**夹住**，不能滚。JS 的 setMonth 会把 1-31 往后推到 3-03，
  // 那等于白送两天，跟人对「一个月会员」的理解不一样。
  eq('会员/1-31 起一个月夹到 2-28', formatLocalDate(memberExpiryFrom('2026-01-31', 'month')), '2026-02-28')
  eq('会员/1-31 起一个月闰年夹到 2-29', formatLocalDate(memberExpiryFrom('2028-01-31', 'month')), '2028-02-29')
  eq('会员/3-31 起一个月夹到 4-30', formatLocalDate(memberExpiryFrom('2026-03-31', 'month')), '2026-04-30')
  eq('会员/8-31 起一个月夹到 9-30', formatLocalDate(memberExpiryFrom('2026-08-31', 'month')), '2026-09-30')
  // 一年。
  eq('会员/1-01 起一年到次年 1-01',
    formatLocalDate(memberExpiryFrom('2026-01-01', 'year')), '2027-01-01')
  eq('会员/2-29 起一年夹到 2-28（次年非闰年）',
    formatLocalDate(memberExpiryFrom('2028-02-29', 'year')), '2029-02-28')
  eq('会员/12-31 起一年跨年', formatLocalDate(memberExpiryFrom('2026-12-31', 'year')), '2027-12-31')
  // 落在当天最后一毫秒 —— 人对"到期日"的理解是那天还能用。
  {
    const at = new Date(memberExpiryFrom('2026-03-10', 'month'))
    eq('会员/到期日算当天末刻', `${at.getHours()}:${at.getMinutes()}:${at.getSeconds()}`, '23:59:59')
  }
  // 开始日本身就不存在 → 不登记，而不是悄悄滚成别的日期。
  check('会员/开始日 2-30 不算', memberExpiryFrom('2026-02-30', 'month') === undefined)
  check('会员/开始日 13-45 不算', memberExpiryFrom('2026-13-45', 'month') === undefined)
  check('会员/开始日空串不算', memberExpiryFrom('', 'month') === undefined)
  check('会员/开始日是文字不算', memberExpiryFrom('下个月', 'month') === undefined)
  // 周期只认两种；别的值算不出来，就不能登记。
  check('会员/周期只有 month 和 year', memberExpiryFrom('2026-01-01', 'week') === undefined)
  check('会员/周期空的不算', memberExpiryFrom('2026-01-01', '') === undefined)
  eq('会员/周期写法 month 归一', memberPeriod('month'), 'month')
  eq('会员/周期写法中文字归一', memberPeriod('月'), 'month')
  eq('会员/周期写法 year 归一', memberPeriod('year'), 'year')
  eq('会员/周期写法 1y 归一', memberPeriod('1y'), 'year')
  check('会员/周期垃圾值归一成 undefined', memberPeriod('季度') === undefined)

  // 配置往返：开始日和周期一起保留，否则界面回显不出「哪天起、买了多久」。
  const term = resolvePool({
    route: 'p',
    members: [{ provider: 'a', model: 'm', memberFromDate: '2026-01-31', memberPeriod: 'month' }],
  }, 0)
  eq('会员/配置保留开始日', formatLocalDate(term.members[0].memberFrom), '2026-01-31')
  eq('会员/配置保留周期', term.members[0].memberPeriod, 'month')
  // 到期日是推出来的，不该采信配置里可能写错的那一个。
  eq('会员/配置里到期日按开始日算', formatLocalDate(term.members[0].memberUntil), '2026-02-28')
  const noTerm = resolvePool({ route: 'p', members: [{ provider: 'a', model: 'm' }] }, 0)
  check('会员/没填就不造开始日', noTerm.members[0].memberFrom === undefined)
  const junkTerm = resolvePool({
    route: 'p',
    members: [{ provider: 'a', model: 'm', memberFromDate: '2026-02-30', memberPeriod: 'month' }],
  }, 0)
  check('会员/不存在的开始日当没填', junkTerm.members[0].memberFrom === undefined)
  // 老状态文件只有 memberUntil，没有开始日和周期 —— 照样认，不需要迁移脚本。
  const legacyTerm = resolvePool({
    route: 'p',
    members: [{ provider: 'a', model: 'm', memberUntil: '2026-12-31' }],
  }, 0)
  eq('会员/老记录只有到期日照样认', formatLocalDate(legacyTerm.members[0].memberUntil), '2026-12-31')

  // 回归：用户实测「点日期框的下一个月直接报错」。
  // 根因有两层，两边都要堵住：
  //  ① 日期框的年月日三段没拼完时，浏览器给的是空值 / 半截值；
  //  ② 旧实现 onChange 立刻发请求，后端把空值当"清空"、把半截值当非法，直接抛。
  // 现在界面只改草稿、按「存」才提交；后端遇到只填一半的输入安静返回 pending，
  // 不动存量也不报错。这里把各种中间值逐个喂给后端算法，全部不许炸。
  for (const partial of ['', '   ', '2026-13', '2026-13-01', '2026-02-30', '0002-01-01', '2026']) {
    let blew = false
    let out
    try { out = memberExpiryFrom(partial, 'month') } catch { blew = true }
    check(`会员/半截开始日 ${JSON.stringify(partial)} 不报错`, blew === false)
    check(`会员/半截开始日 ${JSON.stringify(partial)} 不算出日期`, out === undefined)
  }
}

// ---------- 3. 号池行为 ----------

/** 造一个假的成员适配器：按脚本返回 chunk 序列。 */
function fakeInner(script) {
  return {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: options => script(options),
    }),
    stream: options => script(options),
  }
}

const okInner = (text) => fakeInner(async function* () {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
})
const failInner = (code, message) => fakeInner(async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
})

/** 把一次 stream 收成数组。 */
async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')

const tmp = mkdtempSync(join(tmpdir(), 'llm-key-pool-test-'))

/**
 * 装一个最小 ctx 把插件跑起来。
 * registerAdapter 按 DSH 的语义实现：一条路由一个句柄，句柄可调用（卸下）且带 replace。
 */
async function mountPlugin(config, inners, extra = {}) {
  const statePath = config.statePath ?? join(tmp, `state-${Math.random().toString(36).slice(2)}.json`)
  const registered = new Map()
  const tools = []
  const logs = []
  const handlers = {}
  const disposers = []

  const adapters = { ...inners }
  const models = extra.models ?? {}
  // 服务商在 DSH 里登记的真名。默认跟 id 一样（老断言不受影响）；要验「卡片显示真名」
  // 才需要造出 id 与 name 不同的场景 —— 真机上两者本来就不一样
  // （open-design-lili → Opendesign-LILI）。
  const providerNames = extra.providerNames ?? {}

  const ctx = {
    llm: {
      registration(provider) {
        const inner = adapters[provider]
        if (inner === undefined) throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
        return { adapter: inner }
      },
      registerAdapter(routes, adapter) {
        for (const route of routes) {
          if (registered.has(route)) {
            throw Object.assign(new Error(`dup ${route}`), { code: 'DUPLICATE_ADAPTER' })
          }
        }
        const owned = new Set(routes)
        for (const route of routes) registered.set(route, { adapter })
        const handle = () => { for (const route of owned) registered.delete(route); owned.clear() }
        handle.replace = (next) => {
          for (const route of owned) registered.delete(route)
          owned.clear()
          for (const route of next) { registered.set(route, { adapter }); owned.add(route) }
        }
        return handle
      },
      // 真机上 listProviders 返回 DSH 里登记的全部服务商（成员那条线也在内），
      // 不只是本插件注册的池路由。装置里把 adapters 的 key 并进去，才是同一个形状。
      listProviders: () => [...new Set([...registered.keys(), ...Object.keys(adapters)])]
        .map(id => ({ id, name: providerNames[id] ?? id })),
      listModels: async (route) => (models[route] ?? []).map(id => ({ id, name: id })),
    },
    logger: {
      info: (m) => logs.push(`info ${m}`),
      warn: (m) => logs.push(`warn ${m}`),
      debug: (m) => logs.push(`debug ${m}`),
    },
    on(event, fn) { handlers[event] = fn; return () => { delete handlers[event] } },
    effect(fn) {
      const iterator = fn()
      const step = iterator.next()
      if (typeof step.value === 'function') disposers.push(step.value)
      return () => {}
    },
    get(name) { return name === 'tools' ? { register: def => tools.push(def) } : undefined },
    inject(_deps, cb) { cb(this) },
    tools: { register: def => tools.push(def) },
    adapters,
  }

  const mod = await import('./index.js')
  const plugin = mod.apply(ctx, { panelEnabled: false, ...config, statePath })
  return {
    ctx, logs, tools, statePath, registered, handlers, adapters, models, plugin,
    dispose: () => { for (const fn of disposers) fn() },
  }
}

// 会员到期跨重启：走真实读盘路径（resolveConfig），验证写进状态文件的日期能读回来。
// 只测纯函数不够：字段最容易丢在「存了没读回来」和「读了没报给界面」两段。
{
  const tmp = mkdtempSync(join(tmpdir(), 'klp-until-'))
  const statePath = join(tmp, 'state.json')
  const target = new Date()
  target.setDate(target.getDate() + 3)
  const stamp = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`
  const saved = memberExpiry(stamp)
  // 模拟插件落盘后的状态文件：成员上带 memberUntil 毫秒值。
  writeFileSync(statePath, JSON.stringify({
    version: 4,
    pools: [{
      route: 'pool',
      displayName: 'pool',
      model: 'DeepseekOGM',
      members: [
        { label: 'a', provider: 'a', model: 'm', keyGroup: 'a', weight: 1, enabled: true, memberUntil: saved },
        { label: 'b', provider: 'b', model: 'm', keyGroup: 'b', weight: 1, enabled: true },
      ],
    }],
  }), 'utf8')
  // 按插件启动时的真实入口读回：statePath 在 config 里，pools 从文件来。
  const reloaded = resolveConfig({ statePath, pools: JSON.parse(readFileSync(statePath, 'utf8')).pools })
  const a = reloaded.pools[0].members.find(member => member.label === 'a')
  const b = reloaded.pools[0].members.find(member => member.label === 'b')
  eq('会员/重启后日期读回', formatLocalDate(a.memberUntil), stamp)
  eq('会员/重启后剩余天数还准', daysUntil(a.memberUntil, Date.now()), 3)
  check('会员/没登记的成员读回来仍无字段', b.memberUntil === undefined)
  // 状态文件里塞了垃圾值，读回时应当当没登记，而不是变成 NaN 参与倒计时。
  writeFileSync(statePath, JSON.stringify({
    version: 4,
    pools: [{ route: 'pool', displayName: 'pool', model: 'DeepseekOGM', members: [
      { label: 'a', provider: 'a', model: 'm', keyGroup: 'a', weight: 1, enabled: true, memberUntil: '坏值' },
    ] }],
  }), 'utf8')
  const junk = resolveConfig({ statePath, pools: JSON.parse(readFileSync(statePath, 'utf8')).pools })
  check('会员/状态文件里的坏值当没登记', junk.pools[0].members[0].memberUntil === undefined)
  rmSync(tmp, { recursive: true, force: true })
}

// 3a. 第一个成员当场失败（没吐 chunk）→ 无缝换到第二个
{
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: failInner('QUOTA', '余额不足'), b: okInner('hello') },
  )
  eq('注册了一条池路由', registered.size, 1)
  const adapter = registered.get('pool').adapter
  const chunks = await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('换成员后拿到内容', textOf(chunks), 'hello')
  eq('只有一次 finish', chunks.filter(c => c.type === 'finish').length, 1)
  eq('finish 是成功', chunks.at(-1).reason.kind, 'stop')
  dispose()
}

// 3b. 第一个成员已经吐了内容才失败 → 不切换，原样报错
{
  const { registered } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    {
      a: fakeInner(async function* () {
        yield { type: 'text-delta', index: 0, text: '半截' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '窗口额度用尽' } } }
      }),
      b: okInner('不该出现'),
    },
  )
  const chunks = await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('半截内容保留', textOf(chunks), '半截')
  eq('没有拼上第二个成员', textOf(chunks).includes('不该出现'), false)
  eq('finish 是错误', chunks.at(-1).reason.kind, 'error')
}

// 3c. 降级后下一次直接走第二个（不需要重启，也不报错）
{
  const { registered } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: failInner('QUOTA', '周额度已用完'), b: okInner('B') },
  )
  const adapter = registered.get('pool').adapter
  eq('第一次拿到 B', textOf(await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))), 'B')
  eq('第二次仍然拿到 B', textOf(await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))), 'B')
}

// 3d. 全部成员都失败 → 一次 finish error，错误里带得出原因
{
  const { registered } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: failInner('AUTH', '密钥无效'), b: failInner('QUOTA', '周额度耗尽') },
  )
  const chunks = await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('一次 finish', chunks.filter(c => c.type === 'finish').length, 1)
  eq('finish 是错误', chunks.at(-1).reason.kind, 'error')
  check('错误信息非空', typeof chunks.at(-1).reason.failure.message === 'string' && chunks.at(-1).reason.failure.message.length > 0)
}

// 3e. 冷却状态落盘（v3），重新装载后还记得
{
  const statePath = join(tmp, 'persist.json')
  const config = { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }], statePath }
  const inners = { a: failInner('QUOTA', '周额度已用完'), b: okInner('B') }
  const first = await mountPlugin(config, inners)
  await collect(first.registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const raw = JSON.parse(readFileSync(statePath, 'utf8'))
  eq('状态文件版本是 4', raw.version, 4)
  check('状态文件写了号池定义', raw.pools?.pool?.members?.length === 2)
  const groupKey = Object.keys(raw.groups)[0]
  check('冷却按号池命名空间记账', groupKey === 'pool\u0000a', `key=${JSON.stringify(groupKey)}`)
  eq('a 的分类是 weekly', raw.groups[groupKey].kind, 'weekly')

  const second = await mountPlugin(config, inners)
  eq('重新装载后仍然直接用 B', textOf(await collect(second.registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))), 'B')
}

// 3e-2. v2 老状态文件能平滑升到 v4：号池定义和冷却账本一个不丢，游标补空对象，
// 老状态里的 rotation:true（当时是默认值，不是用户选的）翻成按优先级
{
  const statePath = join(tmp, `migrate-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(statePath, JSON.stringify({
    version: 2,
    pools: {
      pool: {
        route: 'pool', displayName: '老池子', model: 'm', rotation: true, order: 0,
        members: [{ label: 'a', provider: 'a', model: 'm', keyGroup: 'a', weight: 1, enabled: true }],
      },
    },
    groups: { 'pool\u0000a': { kind: 'quota', blockedUntil: Date.now() + 60_000 } },
  }), 'utf8')
  const { registered, plugin, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('A') },
  )
  eq('迁移后池路由照常注册', registered.size, 1)
  eq('老冷却账本被保留', plugin.memberState(plugin.pool('pool'), plugin.pool('pool').members[0]), 'blocked')
  const raw = JSON.parse(readFileSync(statePath, 'utf8'))
  eq('迁移后版本抬到 4', raw.version, 4)
  check('游标对象补出来了', raw.cursors !== null && typeof raw.cursors === 'object')
  eq('老状态的默认轮转翻成按优先级', plugin.pool('pool').rotation, false)
  dispose()
}

// 3e-3. 旧版本截短过的冷却，读盘时要按上游原始文案补回来（只往长了补）
// 实测：盘上 open-design 记着 3.4 小时后恢复，可它的错误文案里写着 reset_at 在
// 25 小时后。旧代码按"默认值两倍"截过，到点放回去上游照样 402。这条钉住读盘
// 时的一次性纠正：上游还没到点，就按上游等。
{
  const statePath = join(tmp, `repair-${Math.random().toString(36).slice(2)}.json`)
  const shortUntil = Date.now() + 3 * 3600 * 1000
  const upstreamReset = new Date(Date.now() + 25 * 3600 * 1000).toISOString()
  writeFileSync(statePath, JSON.stringify({
    version: 3,
    pools: {
      pool: {
        route: 'pool', displayName: '池子', model: 'm', rotation: true, order: 0,
        members: [{ label: 'a', provider: 'a', model: 'm', keyGroup: 'a', weight: 1, enabled: true }],
      },
    },
    groups: {
      'pool\u0000a': {
        kind: 'quota',
        blockedUntil: shortUntil,
        message: `402: {"code":"insufficient_balance","details":{"reset_at":"${upstreamReset}"}}`,
      },
    },
    cursors: {},
  }), 'utf8')
  const { tools, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('A') },
  )
  const member = (await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })).members[0]
  const hours = member.coolingSecondsLeft / 3600
  check(`读盘后冷却补到上游时刻（${hours.toFixed(1)} 小时，应 > 24）`, hours > 24, `hours=${hours}`)
  dispose()
}

// 3e-3b. 反过来：旧版本把冷却写**长**了的，读盘时要按上游收回来。
// 2026-12-16 doubao 实测：上游写「weekly quota, reset at 2026-12-21 00:00 +0800」
// （约 4.56 天后），而 weekly 默认 7 天，旧代码 `Math.max` 取了 7 天，钉到 12-23
// —— 白等 58.5 小时。这条记录已经落盘，没有新失败就不会重算，必须读盘时收回。
{
  const statePath = join(tmp, `repair-long-${Math.random().toString(36).slice(2)}.json`)
  const longUntil = Date.now() + 7 * 24 * 3600 * 1000
  const upstreamReset = new Date(Date.now() + 4.5 * 24 * 3600 * 1000).toISOString()
  writeFileSync(statePath, JSON.stringify({
    version: 4,
    pools: {
      pool: {
        route: 'pool', displayName: '池子', model: 'm', rotation: false, order: 0,
        members: [{ label: 'a', provider: 'a', model: 'm', keyGroup: 'a', weight: 1, enabled: true }],
      },
    },
    groups: {
      'pool\u0000a': {
        kind: 'weekly',
        blockedUntil: longUntil,
        message: `429: {"code":"AccountQuotaExceeded","message":"You have exceeded the weekly usage quota. It will reset at ${upstreamReset}."}`,
      },
    },
    cursors: {},
  }), 'utf8')
  const { tools, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('A') },
  )
  const member = (await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })).members[0]
  const hours = member.coolingSecondsLeft / 3600
  check(`读盘后过长的冷却收到上游时刻（${hours.toFixed(1)} 小时，应约 108 而不是 168）`, hours < 5 * 24, `hours=${hours}`)
  check(`收回后仍按上游等（${hours.toFixed(1)} 小时，应 > 100）`, hours > 4 * 24, `hours=${hours}`)
  dispose()
}

// 3e-3c. 上游文案里读不出恢复时刻，就一个字都不许动。
// 提前放回一个真没额度的号 = 一整轮正式请求白撞，比多等几小时糟得多。
{
  const statePath = join(tmp, `repair-keep-${Math.random().toString(36).slice(2)}.json`)
  const longUntil = Date.now() + 7 * 24 * 3600 * 1000
  writeFileSync(statePath, JSON.stringify({
    version: 4,
    pools: {
      pool: {
        route: 'pool', displayName: '池子', model: 'm', rotation: false, order: 0,
        members: [{ label: 'a', provider: 'a', model: 'm', keyGroup: 'a', weight: 1, enabled: true }],
      },
    },
    groups: {
      'pool\u0000a': { kind: 'weekly', blockedUntil: longUntil, message: '429: weekly usage quota exceeded.' },
    },
    cursors: {},
  }), 'utf8')
  const { tools, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('A') },
  )
  const member = (await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })).members[0]
  const hours = member.coolingSecondsLeft / 3600
  check(`读不出上游时刻时不动账本（${hours.toFixed(1)} 小时，应仍是 ~168）`, hours > 6.5 * 24, `hours=${hours}`)
  dispose()
}

// 3f. 关键：两个号池互不干扰 —— 同一个服务商在 1 号池被冷却，2 号池照常先用它
{
  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      displayName: '个人用',
      members: [{ provider: 'a', model: 'm' }],
      pools: [
        { route: 'pool-2', displayName: '产品用', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
      ],
    },
    { a: failInner('QUOTA', '周额度已用完'), b: okInner('B') },
  )
  eq('挂上两条独立路由', [...registered.keys()].join(','), 'pool,pool-2')
  eq('两条路由的显示名分开', registered.get('pool').adapter.providerInfo('pool').name, '个人用')
  eq('第二条路由的显示名', registered.get('pool').adapter.providerInfo('pool-2').name, '产品用')

  // 1 号池把 a 打到冷却
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))

  const statusTool = tools.find(t => t.name === 'llm_pool_status')
  const one = await statusTool.execute({ pool: 'pool' })
  eq('1 号池里 a 在冷却', one.members[0].cooling, true)
  const two = await statusTool.execute({ pool: 'pool-2' })
  eq('2 号池里同一个 a 没被影响', two.members[0].cooling, false)

  // 2 号池这次仍然先试 a（会失败一次），再落到 b
  const chunks = await collect(registered.get('pool-2').adapter.stream({ provider: 'pool-2', model: 'm', messages: [] }))
  eq('2 号池照样拿到 B', textOf(chunks), 'B')
  eq('a 在 2 号池也记上了自己的一次失败', (await statusTool.execute({ pool: 'pool-2' })).members[0].cooling, true)
  eq('1 号池的 a 仍然只是它自己那一次', (await statusTool.execute({ pool: 'pool' })).members[0].failCount, 1)
}

// 3g. shareCooldown：两边都开才共享，一侧开一侧不开仍然各记各的
{
  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      shareCooldown: true,
      members: [{ provider: 'a', model: 'm' }],
      pools: [
        { route: 'pool-2', shareCooldown: true, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
      ],
    },
    { a: failInner('QUOTA', '周额度已用完'), b: okInner('B') },
  )
  const adapter = registered.get('pool').adapter
  await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const status = tools.find(t => t.name === 'llm_pool_status')
  eq('共享账：2 号池里同一个 a 也在冷却', (await status.execute({ pool: 'pool-2' })).members[0].cooling, true)

  // 2 号池这次应当直接跳过 a，一次都不试它
  const started = Date.now()
  const chunks = await collect(adapter.stream({ provider: 'pool-2', model: 'm', messages: [] }))
  eq('共享账：2 号池直接给 B', textOf(chunks), 'B')
  check('共享账：没有多花一次失败的时间', Date.now() - started < 500)
}

// 3g2. 一侧开共享、一侧不开 → 不算共享（避免"假共享"）
{
  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      shareCooldown: false,
      members: [{ provider: 'a', model: 'm' }],
      pools: [{ route: 'pool-2', shareCooldown: true, members: [{ provider: 'a', model: 'm' }] }],
    },
    { a: failInner('QUOTA', '周额度已用完') },
  )
  const adapter = registered.get('pool').adapter
  await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const status = tools.find(t => t.name === 'llm_pool_status')
  eq('只开一侧时另一侧不受影响', (await status.execute({ pool: 'pool-2' })).members[0].cooling, false)
}

// 3h. 一条路由一个句柄：删池就把那条路由卸下来，不用重启
{
  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      members: [{ provider: 'a', model: 'm' }],
      pools: [{ route: 'pool-2', members: [{ provider: 'b', model: 'm' }] }],
    },
    { a: okInner('A'), b: okInner('B') },
  )
  eq('先是两条路由', registered.size, 2)
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  await edit.execute({ pool: 'pool-2', delete: true })
  eq('删掉后只剩一条', [...registered.keys()].join(','), 'pool')
}

// 3i. 复制号池：成员和顺序照抄，得到一条新路由
{
  const { registered, tools } = await mountPlugin(
    { route: 'pool', displayName: '个人用', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: okInner('A'), b: okInner('B') },
  )
  const create = tools.find(t => t.name === 'llm_pool_create')
  const made = await create.execute({ name: '产品用', from: '个人用' })
  eq('复制出了 2 个成员', made.members, 2)
  eq('新路由挂上了', registered.has(made.route), true)
  const list = tools.find(t => t.name === 'llm_pool_list')
  const snapshot = await list.execute({})
  eq('现在两个池', snapshot.pools.length, 2)
  eq('副本名字正确', snapshot.pools[1].displayName, '产品用')
  eq('副本成员顺序一致', snapshot.pools[1].members.map(m => m.label).join(','), 'a,b')
  check('两个池路由不同', snapshot.pools[0].route !== snapshot.pools[1].route)
}

// 3j. 改名与成员排序都即时生效
{
  const { registered, tools } = await mountPlugin(
    { route: 'pool', displayName: '老名字', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: okInner('A'), b: okInner('B') },
  )
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  await edit.execute({ pool: '老名字', name: '新名字' })
  eq('改名后 providerInfo 跟着变', registered.get('pool').adapter.providerInfo('pool').name, '新名字')

  await edit.execute({ pool: 'pool', members: [{ provider: 'b', model: 'm' }, { provider: 'a', model: 'm' }] })
  const chunks = await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('顺序改了，先试 b', textOf(chunks), 'B')
}

// 3k. 冷却时长按上游给的 reset_at 走，而不是死用默认的 5 小时
{
  const { registered, tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: failInner('QUOTA', '{"details":{"reset_at":"2026-11-28T04:17:39Z"},"message":"余额不足"}') },
  )
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const info = await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })
  const member = info.members[0]
  eq('按上游时刻冷却', member.cooling, true)
  const hours = member.coolingSecondsLeft / 3600
  check(`冷却时长跟上游时刻走（现在 ${hours.toFixed(1)} 小时，应小于 12）`, hours < 12, `hours=${hours}`)
}

// 3k-2. 上游给的恢复时刻不能被「默认值两倍」截短
// 实测过的真实案例：open-design 上游写 reset_at 约 25 小时后回来，doubao 月额度写
// 12-10 回来；旧代码把它们封到 3.4 小时 / 9.6 小时，到点放回轮转上游照样 402，
// 白撞一轮。这条钉住「上游说的时刻就是时刻」。
{
  const farOut = new Date(Date.now() + 40 * 3600 * 1000).toISOString()
  const { registered, tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: failInner('QUOTA', `{"code":"insufficient_balance","details":{"reset_at":"${farOut}"}}`) },
  )
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const member = (await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })).members[0]
  eq('仍按上游时刻冷却', member.cooling, true)
  const hours = member.coolingSecondsLeft / 3600
  check(`上游说 40 小时就等 40 小时（现在 ${hours.toFixed(1)} 小时，应 > 39）`, hours > 39, `hours=${hours}`)
}

// 3k-3. 荒谬的恢复时刻要封顶，不能把成员永久钉死
{
  const absurd = new Date(Date.now() + 400 * 24 * 3600 * 1000).toISOString()
  const { registered, tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: failInner('QUOTA', `{"details":{"reset_at":"${absurd}"}}`) },
  )
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const member = (await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })).members[0]
  const days = member.coolingSecondsLeft / 86400
  check(`离谱时刻封顶到 90 天内（现在 ${days.toFixed(1)} 天）`, days <= 90.1, `days=${days}`)
}

// 3l. reset 能按池清，不会连累别的池
{  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      members: [{ provider: 'a', model: 'm' }],
      pools: [{ route: 'pool-2', members: [{ provider: 'a', model: 'm' }] }],
    },
    { a: failInner('QUOTA', '周额度已用完') },
  )
  const adapter = registered.get('pool').adapter
  await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  await collect(adapter.stream({ provider: 'pool-2', model: 'm', messages: [] }))
  const reset = tools.find(t => t.name === 'llm_pool_reset')
  const cleared = await reset.execute({ pool: 'pool' })
  eq('只清了 1 号池一个成员', cleared.cleared.length, 1)
  const status = tools.find(t => t.name === 'llm_pool_status')
  eq('1 号池已放回', (await status.execute({ pool: 'pool' })).members[0].cooling, false)
  eq('2 号池仍在冷却', (await status.execute({ pool: 'pool-2' })).members[0].cooling, true)
}

// 3m. 成员路由还没挂上时不注册，等拓扑事件再试
{
  const handlers = {}
  const registered = new Map()
  const mod = await import('./index.js')
  const ctx = {
    llm: {
      registration() { throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' }) },
      registerAdapter(routes, adapter) {
        for (const route of routes) registered.set(route, { adapter })
        return () => { for (const route of routes) registered.delete(route) }
      },
      listProviders: () => [...registered.keys()].map(id => ({ id, name: id })),
      listModels: async () => [],
    },
    logger: { info() {}, warn() {}, debug() {} },
    on(event, fn) { handlers[event] = fn; return () => {} },
    get() { return undefined },
    inject(_d, cb) { cb(this) },
  }
  mod.apply(ctx, { panelEnabled: false, route: 'pool', members: [{ provider: 'a', model: 'm' }], statePath: join(tmp, 'lazy.json') })
  eq('没有成员时不注册', registered.size, 0)
  check('订了 llm/adapters-updated', typeof handlers['llm/adapters-updated'] === 'function')
  // 成员适配器后到：事件一来就该挂上
  const inner = okInner('A')
  let live = false
  ctx.llm.registration = (provider) => {
    if (provider !== 'a' || !live) throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
    return { adapter: inner }
  }
  live = true
  handlers['llm/adapters-updated']()
  eq('拓扑事件后挂上了', registered.has('pool'), true)
}

// 3n. 最后一个号池不许删（删了模型选择器里就没这条线路了）
{
  const { tools } = await mountPlugin({ route: 'pool', members: [{ provider: 'a', model: 'm' }] }, { a: okInner('A') })
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  let blocked = false
  try { await edit.execute({ pool: 'pool', delete: true }) } catch { blocked = true }
  check('删最后一个池被拒', blocked)
}

// 3o. 管理页：页面能出来，接口能建池、能加成员
{
  const port = 4177
  const { dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }], panelPort: port, panelEnabled: true },
    { a: okInner('A') },
    { models: { a: ['m'] } },
  )
  // 给 http 一点启动时间
  await new Promise(resolve => setTimeout(resolve, 300))
  const base = `http://127.0.0.1:${port}`

  const page = await fetch(`${base}/`)
  const html = await page.text()
  eq('页面 200', page.status, 200)
  check('页面里有「新建号池」', html.includes('新建号池'))
  check('页面里有「复制」', html.includes('复制'))

  const stateRes = await fetch(`${base}/api/state`)
  const stateJson = await stateRes.json()
  eq('状态接口 ok', stateJson.ok, true)
  eq('状态里一个池', stateJson.pools.length, 1)

  const created = await fetch(`${base}/api/pool/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '第二个', from: 'pool' }),
  })
  const createdJson = await created.json()
  eq('建池成功', createdJson.ok, true)
  eq('副本成员数', createdJson.result.members, 1)

  const candidates = await (await fetch(`${base}/api/candidates`)).json()
  eq('候选服务商接口 ok', candidates.ok, true)
  check('候选里不含号池自己', candidates.providers.every(p => p.route !== 'pool' && p.route !== createdJson.result.route))

  const bad = await fetch(`${base}/api/pool/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'nope', name: 'x' }),
  })
  eq('改不存在的池返回 400', bad.status, 400)

  // 跨站来源必须被拒：别的网页不许借本机服务读号池或改号池
  const evil = await fetch(`${base}/api/state`, { headers: { origin: 'https://evil.example' } })
  eq('外站来源读状态被拒 403', evil.status, 403)
  eq('外站来源拿不到放行头', evil.headers.get('access-control-allow-origin'), null)
  const evilPost = await fetch(`${base}/api/pool/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ route: 'pool', name: '被改了' }),
  })
  eq('外站来源改号池被拒 403', evilPost.status, 403)
  const loopback = await fetch(`${base}/api/state`, { headers: { origin: `http://127.0.0.1:${port}` } })
  eq('本机页面照常 200', loopback.status, 200)
  eq('本机页面拿到回显的来源', loopback.headers.get('access-control-allow-origin'), `http://127.0.0.1:${port}`)
  const preflight = await fetch(`${base}/api/state`, { method: 'OPTIONS', headers: { origin: `http://127.0.0.1:${port}` } })
  eq('预检 204', preflight.status, 204)
  eq('预检不回显外站来源', preflight.headers.get('access-control-allow-origin'), `http://127.0.0.1:${port}`)
  const preflightEvil = await fetch(`${base}/api/state`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })
  eq('外站预检不发放行头', preflightEvil.headers.get('access-control-allow-origin'), null)

  // 桌面版：Electron 把界面挂在自定义协议 dsh-app://app 下，它的 Origin 不是 http，
  // 早期只认回环 http 正则，会把桌面端自己的设置页 403 挡掉（页面报 Failed to fetch）。
  const desk = await fetch(`${base}/api/state`, { headers: { origin: 'dsh-app://app' } })
  eq('桌面版 dsh-app://app 能读状态', desk.status, 200)
  eq('桌面版拿到回显的来源', desk.headers.get('access-control-allow-origin'), 'dsh-app://app')
  const deskPre = await fetch(`${base}/api/state`, { method: 'OPTIONS', headers: { origin: 'dsh-app://app' } })
  eq('桌面版预检 204', deskPre.status, 204)
  eq('桌面版预检也回显来源', deskPre.headers.get('access-control-allow-origin'), 'dsh-app://app')
  const deskPost = await fetch(`${base}/api/pool/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'dsh-app://app' },
    body: JSON.stringify({ route: 'pool', name: 'pool' }),
  })
  eq('桌面版能改号池（说明整个管理接口都通了）', deskPost.status, 200)
  // 壳层页面 dsh-app://shell 也是桌面端自己的页面，同样放行
  const shell = await fetch(`${base}/api/state`, { headers: { origin: 'dsh-app://shell' } })
  eq('桌面壳层 dsh-app://shell 能读状态', shell.status, 200)
  eq('壳层拿到回显的来源', shell.headers.get('access-control-allow-origin'), 'dsh-app://shell')
  // 放行 dsh-app 不能顺带放行别的自定义协议或伪造形式
  for (const badOrigin of ['dsh-app://other', 'dsh-app://app.evil.com', 'dsh-app://app/x', 'file://', 'app://app', 'dsh-app://shell.evil']) {
    const r = await fetch(`${base}/api/state`, { headers: { origin: badOrigin } })
    eq(`非本机来源被拒：${badOrigin}`, r.status, 403)
  }

  dispose()
  await new Promise(resolve => setTimeout(resolve, 100))
}

// 3o2. 拖动排序（move-to）+ 用量统计 + 宿主主题：面板要能拿到这三样
{
  const port = 4178
  const withUsage = fakeInner(async function* () {
    // 等一下再吐首个 chunk：首字延迟要有非零的实测值，不能是 0。
    await new Promise(resolve => setTimeout(resolve, 20))
    yield { type: 'text-delta', index: 0, text: 'hi' }
    // 上游在最后给一份 usage 块：插件要把它折成面板上的「消耗 / 缓存 / 首字 / 速度」
    yield { type: 'usage', usage: { inputTokens: 600, outputTokens: 60, cacheReadTokens: 540 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    {
      route: 'pool',
      members: [
        { label: 'a1', provider: 'a', model: 'm' },
        { label: 'a2', provider: 'a', model: 'm' },
        { label: 'a3', provider: 'a', model: 'm' },
      ],
      panelPort: port,
      panelEnabled: true,
    },
    { a: withUsage },
  )
  await new Promise(resolve => setTimeout(resolve, 300))
  const base = `http://127.0.0.1:${port}`
  const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const readState = async () => (await (await fetch(`${base}/api/state`)).json())
  const labels = async () => (await readState()).pools[0].members.map(member => member.label)

  eq('拖动排序/初始顺序', (await labels()).join(','), 'a1,a2,a3')
  const moved = await (await post('/api/member/move-to', { route: 'pool', label: 'a3', to: 0 })).json()
  eq('拖动排序/成员挪到第一位', moved.result.moved, true)
  eq('拖动排序/挪完的顺序', (await labels()).join(','), 'a3,a1,a2')
  const same = await (await post('/api/member/move-to', { route: 'pool', label: 'a3', to: 0 })).json()
  eq('拖动排序/原位不动就返回 moved:false', same.result.moved, false)
  const clamp = await (await post('/api/member/move-to', { route: 'pool', label: 'a3', to: 99 })).json()
  eq('拖动排序/越界夹到末位', clamp.result.index, 2)
  eq('拖动排序/夹紧后的顺序', (await labels()).join(','), 'a1,a2,a3')
  const back = await (await post('/api/member/move-to', { route: 'pool', label: 'a1', to: 1 })).json()
  eq('拖动排序/往后挪一位', back.result.index, 1)
  eq('拖动排序/往后挪一位的顺序', (await labels()).join(','), 'a2,a1,a3')
  const nope = await post('/api/member/move-to', { route: 'pool', label: '没有这个', to: 0 })
  eq('拖动排序/成员不存在返回 400', nope.status, 400)

  // 池级排序
  await post('/api/pool/create', { name: '第二个', from: 'pool' })
  const routes = async () => (await readState()).pools.map(pool => pool.route)
  const before = await routes()
  eq('拖动排序/现在两个池', before.length, 2)
  const poolMove = await (await post('/api/pool/move-to', { route: before[1], to: 0 })).json()
  eq('拖动排序/池挪到最前', poolMove.result.moved, true)
  eq('拖动排序/池的新顺序', (await routes())[0], before[1])
  const poolClamp = await (await post('/api/pool/move-to', { route: before[1], to: 99 })).json()
  eq('拖动排序/池越界夹到末位', poolClamp.result.index, 1)

  // 用量统计：跑一次真实 stream，usage 应该落到成员的 snapshot 里
  const chunks = await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('用量/这一轮跑通', textOf(chunks), 'hi')
  check('用量/usage 块原样转发给上层', chunks.some(chunk => chunk.type === 'usage'))
  const poolState = (await readState()).pools[0]
  const used = poolState.members.find(member => member.usage !== undefined)
  check('用量/成员上带 usage', used !== undefined)
  if (used !== undefined) {
    eq('用量/输入（不含缓存）', used.usage.input, 600)
    eq('用量/输出', used.usage.output, 60)
    eq('用量/缓存读取', used.usage.cacheRead, 540)
    eq('用量/成功次数', used.usage.requests, 1)
    check('用量/记了首字延迟', typeof used.usage.firstChunkMs === 'number')
    check('用量/没有缓存写入就不写 0', used.usage.cacheWrite === undefined)
  }
  // 没跑过的成员不该凭空出现一串 0
  check('用量/没跑过的成员没有 usage', poolState.members.slice(1).every(member => member.usage === undefined))

  // 宿主主题：读不到 state.json 也得给出 known:false，不能报错
  const theme = (await readState()).theme
  check('主题/状态里带 theme 字段', theme !== undefined && typeof theme === 'object')
  check('主题/读不到时给 known:false 或读到给 known:true', typeof theme.known === 'boolean')

  dispose()
  await new Promise(resolve => setTimeout(resolve, 100))
}

// 3o. 自更新接口：能读状态、能查新版、能拒绝往回装
{
  const port = 4188
  const { dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }], panelPort: port, panelEnabled: true },
    { a: okInner('A') },
  )
  await new Promise(resolve => setTimeout(resolve, 300))
  const base = `http://127.0.0.1:${port}`
  const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  const snapshot = await (await fetch(`${base}/api/update`)).json()
  eq('更新/状态接口可用', snapshot.ok, true)
  check('更新/带运行中版本', typeof snapshot.update.runningVersion === 'string', snapshot.update.runningVersion)
  check('更新/带磁盘版本', typeof snapshot.update.installedVersion === 'string', snapshot.update.installedVersion)
  eq('更新/刚装完不需要重启', snapshot.update.pendingRestart, false)
  eq('更新/默认开着自动检查', snapshot.update.enabled, true)
  eq('更新/默认源是发布站', snapshot.update.indexUrl, 'https://mymota.pro/dsh/index.json')
  check('更新/白名单只有发布站', Array.isArray(snapshot.update.allowHosts) && snapshot.update.allowHosts.includes('mymota.pro'))

  // 查一次：这里真连发布源。连不上就当跳过，不让离线环境判红。
  const checked = await (await post('/api/update/check', {})).json()
  eq('更新/检查接口可用', checked.ok, true)
  if (checked.result.ok === true) {
    check('更新/查到最新版本号', typeof checked.result.latestVersion === 'string', checked.result.latestVersion)
    check('更新/检查后状态里有结论', checked.update.lastCheck !== null && checked.update.lastCheck !== undefined)
  } else {
    check('更新/连不上发布源也给中文原因', typeof checked.result.error === 'string' && checked.result.error.length > 0)
  }

  // 往回装必须被拒：这条防的是"点了更新反而降级"。
  const downgrade = await post('/api/update/apply', { version: '0.0.1' })
  eq('更新/拒绝往回装', downgrade.status, 400)
  const downgradeBody = await downgrade.json()
  check('更新/拒绝时说明原因', /不往回装/.test(downgradeBody.error ?? ''), downgradeBody.error)

  // 不可信的版本号不该被当成"要装的东西"直接下。
  const bogus = await post('/api/update/apply', { version: '不是版本号' })
  eq('更新/非法版本号被拒', bogus.status, 400)

  // 设置开关只改内存。
  const off = await (await post('/api/update/settings', { autoUpdateCheck: false })).json()
  eq('更新/能关掉自动检查', off.update.enabled, false)
  const on = await (await post('/api/update/settings', { autoUpdateCheck: true })).json()
  eq('更新/能再打开', on.update.enabled, true)

  dispose()
  await new Promise(resolve => setTimeout(resolve, 100))
}

// 3p. 服务商被删掉之后：成员标成「已删除」，轮转直接跳过它，能一键清出去
{
  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      members: [
        { label: 'gone', provider: 'ghost', model: 'm' },
        { label: 'alive', provider: 'a', model: 'm' },
      ],
    },
    { a: okInner('A') },
  )
  const status = tools.find(t => t.name === 'llm_pool_status')
  const info = await status.execute({ pool: 'pool' })
  eq('成员数不变', info.members.length, 2)
  eq('被删的服务商标成不可用', info.members[0].available, false)
  eq('还活着的那个仍可用', info.members[1].available, true)
  eq('被删的不算 ready', info.members[0].ready, false)

  const list = tools.find(t => t.name === 'llm_pool_list')
  const summary = await list.execute({})
  eq('池级汇总里死成员 1 个', summary.pools[0].dead, 1)
  eq('池级汇总里可用 1 个', summary.pools[0].ready, 1)

  // 轮转不能为它空转：第一次就该拿到 A
  const chunks = await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('直接跳过被删的成员', textOf(chunks), 'A')

  const edit = tools.find(t => t.name === 'llm_pool_edit')
  await edit.execute({ pool: 'pool', pruneDead: true })
  const after = await status.execute({ pool: 'pool' })
  eq('清理后只剩 1 个成员', after.members.length, 1)
  eq('留下来的是活的', after.members[0].provider, 'a')
}

// 3q. 成员全部指向被删服务商时，清理要被拒绝（不能把池清空）
{
  const { tools } = await mountPlugin(
    { route: 'pool', members: [{ label: 'gone', provider: 'ghost', model: 'm' }] },
    {},
  )
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  let blocked = false
  try { await edit.execute({ pool: 'pool', pruneDead: true }) } catch { blocked = true }
  check('清空会被拒绝', blocked)
}

// 3r. 容量信息：目录给输入类型、resolveModel 给上下文窗口，两者要合起来
{
  const inner = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [{ id: 'm', name: 'm', inputModalities: ['text', 'image'] }],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, inputModalities: ['text', 'image'],
      context: { contextWindow: 200000 }, defaultMaxTokens: 8192,
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => okInner('A').stream(),
    }),
  }
  const { tools } = await mountPlugin({ route: 'pool', members: [{ provider: 'a', model: 'm' }] }, { a: inner })
  const info = await tools.find(t => t.name === 'llm_pool_status').execute({ pool: 'pool' })
  const capacity = info.members[0].capacity
  eq('上下文窗口读到了', capacity.contextWindow, 200000)
  eq('输出上限读到了', capacity.maxTokens, 8192)
  eq('输入类型读到了', (capacity.input || []).join(','), 'text,image')
}

// 3r2. 池对外的模型元信息必须按 dsh 的形状报（窗口嵌在 context 里）
//      平铺 contextWindow 会被 dsh 的 normalizeModelInfo 静默丢掉，压缩器就认为这条
//      路由没有容量、拒绝压缩。
{
  const innerWithCapacity = (window, cap) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, inputModalities: ['text'],
      ...(window === undefined ? {} : { context: { contextWindow: window } }),
      ...(cap === undefined ? {} : { defaultMaxTokens: cap }),
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => okInner('A'),
    }),
    stream: () => okInner('A'),
  })

  const both = await mountPlugin(
    { route: 'pool', model: 'DeepseekOGM', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: innerWithCapacity(1000000, 8192), b: innerWithCapacity(200000, 16384) },
  )
  const adapter = both.registered.get('pool').adapter
  const info = await adapter.resolveModel('pool', 'DeepseekOGM')
  eq('对外号身份对得上 dsh 的校验', `${info.provider}|${info.id}`, 'pool|DeepseekOGM')
  eq('窗口嵌在 context 里', info.context?.contextWindow, 200000)
  eq('没有平铺的 contextWindow（dsh 会丢掉它）', info.contextWindow, undefined)
  eq('每个成员都声明输出上限时报最小值', info.defaultMaxTokens, 8192)
  check(
    'dsh 的 context 校验能过（正整数）',
    Number.isInteger(info.context?.contextWindow) && info.context.contextWindow > 0,
  )

  // 只有部分成员声明输出上限：报了就会被当成这一发的 max_tokens 发给别的成员，必 400
  const partial = await mountPlugin(
    { route: 'pool', model: 'X', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: innerWithCapacity(1000000, 8192), b: innerWithCapacity(500000) },
  )
  const info2 = await partial.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('部分成员没声明就不报输出上限', info2.defaultMaxTokens, undefined)
  eq('窗口照样取最小', info2.context?.contextWindow, 500000)

  // 一个成员的容量都读不到：不编造窗口（编大了会撑爆真成员），但也不能崩
  const unknown = await mountPlugin(
    { route: 'pool', model: 'Y', members: [{ provider: 'a', model: 'm' }] },
    { a: innerWithCapacity(undefined) },
  )
  const info3 = await unknown.registered.get('pool').adapter.resolveModel('pool', 'Y')
  eq('读不到容量就不宣称窗口', info3.context, undefined)
  eq('读不到容量也不崩，身份照旧', `${info3.provider}|${info3.id}`, 'pool|Y')
}

// 3s. 池对外只暴露一个模型号：请求带这个号时，模型 id 不同的成员也会被用上
{
  const { registered, tools } = await mountPlugin(
    {
      route: 'pool',
      model: 'auto-flash',
      members: [
        { label: 'a', provider: 'a', model: 'm1' },
        { label: 'b', provider: 'b', model: 'm2' },
      ],
    },
    { a: failInner('QUOTA', '周额度已用完'), b: okInner('B 来了') },
  )
  const adapter = registered.get('pool').adapter

  const advertised = await adapter.listModels('pool')
  eq('只宣告一个模型号', advertised.length, 1)
  eq('宣告的就是池的对外号', advertised[0].id, 'auto-flash')

  const chunks = await collect(adapter.stream({ provider: 'pool', model: 'auto-flash', messages: [] }))
  eq('模型号不同的成员也被用上了', textOf(chunks), 'B 来了')

  const info = await adapter.resolveModel('pool', 'auto-flash')
  eq('元信息也按对外号报', info.id, 'auto-flash')

  // 老路径：直接点名某个成员的真实模型号 —— 点名的先试，其余成员兜底
  const direct = await collect(adapter.stream({ provider: 'pool', model: 'm1', messages: [] }))
  eq('点名成员模型号时，点名的先试、其余兜底', textOf(direct), 'B 来了')

  const list = tools.find(t => t.name === 'llm_pool_list')
  eq('状态里能看到对外模型号', (await list.execute({})).pools[0].model, 'auto-flash')
}

// 3t. 改对外模型号即时生效
{
  const { registered, tools } = await mountPlugin(
    { route: 'pool', model: 'old-id', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('A') },
  )
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  const changed = await edit.execute({ pool: 'pool', model: 'new-id' })
  eq('改号成功', changed.result.model, 'new-id')
  const advertised = await registered.get('pool').adapter.listModels('pool')
  eq('宣告的号跟着变', advertised[0].id, 'new-id')
}

// 3u. 界面壳子：克隆出来的池自动和根池归到一组，也能手动拆开（纯显示，不动路由）
{
  const { tools } = await mountPlugin(
    {
      route: 'pool',
      displayName: 'Deepseek号池',
      members: [{ provider: 'a', model: 'm' }],
      pools: [{ route: 'pool-2', displayName: '备用池', members: [{ provider: 'b', model: 'm' }] }],
    },
    { a: okInner('A'), b: okInner('B') },
  )
  const list = tools.find(t => t.name === 'llm_pool_list')
  const snapshot = await list.execute({})
  eq('pool 归到 pool 壳子', snapshot.pools[0].shell, 'pool')
  eq('pool-2 也归到 pool 壳子', snapshot.pools[1].shell, 'pool')
  eq('壳子标题用根池的名字', snapshot.pools[1].shellTitle, 'Deepseek号池')

  const edit = tools.find(t => t.name === 'llm_pool_edit')
  await edit.execute({ pool: 'pool-2', shell: 'another' })
  const split = await list.execute({})
  eq('手动拆开后单独一组', split.pools[1].shell, 'another')

  await edit.execute({ pool: 'pool-2', shell: '' })
  const back = await list.execute({})
  eq('清空后回到自动归组', back.pools[1].shell, 'pool')
}

// 3u. 思考档位：池对外只宣告"每个成员都支持"的那些档位
{
  const innerWith = (efforts, defaultEffort) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, inputModalities: ['text', 'image'],
      context: { contextWindow: 100000 },
      reasoning: { efforts: efforts.map(id => ({ id, name: id })), ...(defaultEffort === undefined ? {} : { defaultEffort }) },
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => okInner('A').stream(),
    }),
    stream: () => okInner('A').stream(),
  })

  const { tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: innerWith(['low', 'medium', 'high'], 'medium'), b: innerWith(['medium', 'high']) },
  )
  const list = tools.find(t => t.name === 'llm_pool_list')
  const res = await list.execute({})
  eq('池档位取并集', res.pools[0].reasoning.efforts.map(item => item.id).join(','), 'low,medium,high')
  eq('默认档位取第一个有默认的', res.pools[0].reasoning.defaultEffort, 'medium')

  const status = tools.find(t => t.name === 'llm_pool_status')
  const info = await status.execute({ pool: 'pool' })
  eq('成员行报出自己支持的档位', info.members[0].reasoningEfforts.join(','), 'low,medium,high')
}

// 3u2. 回归 DSH 0.3：宿主会把池宣告的默认档真正填进请求。
// 复刻 2026-12-21 更新后的真实现场：普通成员 a 只有正档，豆包类成员 b 多一个 off
// 且默认 off。旧实现把并集里的 off 当成池默认；DSH 0.3 自动把 off 塞给所有默认请求，
// 于是只要 b 冷却，明明 a 还活着也报「没有可用成员」。
// 修法：off 与非全员支持的默认档都不对外宣告，默认请求不显式选档，由各成员走自己的默认。
{
  const sink = []
  const record = (name, text, efforts, defaultEffort) => effortInner(async function* (options) {
    sink.push([name, options.reasoningEffort])
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, efforts, defaultEffort)
  const mounted = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    {
      a: record('a', 'A', ['low', 'medium', 'high', 'xhigh'], undefined),
      b: record('b', 'B', ['off', 'low', 'medium', 'high'], 'off'),
    },
  )
  const { tools, plugin, registered } = mounted
  const listed = await tools.find(t => t.name === 'llm_pool_list').execute({})
  const reasoning = listed.pools[0].reasoning
  eq('只有部分成员支持 off 时池不宣告 off', reasoning.efforts.some(item => item.id === 'off'), false)
  eq('正档仍取并集', reasoning.efforts.map(item => item.id).join(','), 'low,medium,high,xhigh')
  eq('非全员支持的默认档不抬成池默认', reasoning.defaultEffort, undefined)

  // 模拟唯一支持 off 的 b 进入额度冷却，a 仍正常。
  const poolSnap = plugin.snapshotAll()[0]
  const bSnap = plugin.snapshot('pool').find(member => member.label === 'b')
  plugin.cool(poolSnap, bSnap, 'window', { code: 'RATE_LIMIT', message: '5-hour usage quota exceeded' })
  const adapter = registered.get('pool').adapter
  // DSH 0.3 的 resolveCallWithInfo 只会在 defaultEffort 存在时补字段；这里照它补。
  const defaultCall = {
    provider: 'pool', model: 'auto', messages: [],
    ...(reasoning.defaultEffort === undefined ? {} : { reasoningEffort: reasoning.defaultEffort }),
  }
  const chunks = await collect(adapter.stream(defaultCall))
  eq('默认请求仍由另一条活线接住', textOf(chunks), 'A')
  eq('默认请求不把某个正档强加给成员', sink.at(-1)?.[1], undefined)

  // DS Bot 的后台摘要会从池宣告档位中优先挑 off，否则挑第一档。现在应挑正档 low。
  const offered = reasoning.efforts.map(item => item.id)
  const picked = offered.includes('off') ? 'off' : offered[0]
  eq('后台摘要改挑最低的正档', picked, 'low')
  sink.length = 0
  const helperChunks = await collect(adapter.stream({ ...defaultCall, reasoningEffort: picked }))
  eq('摘要请求由活着的成员接住', textOf(helperChunks), 'A')
  eq('摘要请求确实带上 low', JSON.stringify(sink), '[["a","low"]]')
  mounted.dispose()
}

// 3u3. 全员都声明 off 时，off 与默认档仍可正常宣告；停用成员不参与门槛。
{
  const declared = (efforts, defaultEffort) => effortInner(okInner('X'), efforts, defaultEffort)
  const mounted = await mountPlugin(
    {
      route: 'pool', model: 'auto',
      members: [
        { provider: 'a', model: 'm' },
        { provider: 'b', model: 'm' },
        { provider: 'c', model: 'm', enabled: false },
      ],
    },
    {
      a: declared(['off', 'low', 'high'], 'off'),
      b: declared(['off', 'low', 'high'], 'off'),
      c: declared(['high'], 'high'),
    },
  )
  const listed = await mounted.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('全部启用成员都支持 off 时保留 off', listed.pools[0].reasoning.efforts.map(item => item.id).join(','), 'off,low,high')
  eq('全员支持的默认档保留', listed.pools[0].reasoning.defaultEffort, 'off')
  mounted.dispose()
}

// 3v. 混着"没声明档位"的服务商时，池仍然宣告能用的那些（并集），不是干脆不宣告
{
  const withReasoning = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, reasoning: { efforts: [{ id: 'low' }] },
    }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  }
  const noReasoning = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, reasoning: false }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  }
  const { tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: withReasoning, b: noReasoning },
  )
  const res = await tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('混合池仍宣告支持的那档', res.pools[0].reasoning.efforts.map(item => item.id).join(','), 'low')
}

// 3w. 档位真的传到成员请求上：上层选的优先，没选就用成员自己配的
{
  const sink = []
  const okStream = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'A' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const recorder = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: (options) => { sink.push(options.reasoningEffort); return okStream() },
    }),
    stream: (options) => { sink.push(options.reasoningEffort); return okStream() },
  }
  const { registered, tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm', reasoningEffort: 'low' }] },
    { a: recorder },
  )
  const adapter = registered.get('pool').adapter

  await collect(adapter.stream({ provider: 'pool', model: 'deepseek-v4.1-flash', messages: [] }))
  eq('没选时用成员自己配的档位', sink.at(-1), 'low')

  await collect(adapter.stream({ provider: 'pool', model: 'deepseek-v4.1-flash', messages: [], reasoningEffort: 'high' }))
  eq('上层选的档位优先', sink.at(-1), 'high')

  // 清掉成员默认档位后，上层不选就不发档位
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  await edit.execute({ pool: 'pool', reasoningLabel: 'a', reasoningEffort: '' })
  await collect(adapter.stream({ provider: 'pool', model: 'deepseek-v4.1-flash', messages: [] }))
  eq('都没配就不发档位', sink.at(-1), undefined)
}

// 3x. 设一个成员不支持的档位，当场被拒
{
  const onlyLow = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, reasoning: { efforts: [{ id: 'low' }] } }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  }
  const { tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: onlyLow },
  )
  await tools.find(t => t.name === 'llm_pool_list').execute({}) // 先把容量/档位读进缓存
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  let blocked = false
  try { await edit.execute({ pool: 'pool', reasoningLabel: 'a', reasoningEffort: 'high' }) } catch { blocked = true }
  check('不支持的档位被拒', blocked)
  const ok = await edit.execute({ pool: 'pool', reasoningLabel: 'a', reasoningEffort: 'low' })
  eq('支持的档位写进去了', ok.result.changed.includes('reasoningEffort'), true)
}

// 3y. 选了档位就只派给支持这档的成员，不让不支持的人用默认档顶替
{
  const sink = []
  const okStream = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'X' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const recorderFor = (efforts, name) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model,
      reasoning: { efforts: efforts.map(id => ({ id, name: id })) },
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: (options) => { sink.push([name, options.reasoningEffort]); return okStream() },
    }),
    stream: (options) => { sink.push([name, options.reasoningEffort]); return okStream() },
  })
  const { registered, tools } = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: recorderFor(['low'], 'a'), b: recorderFor(['high'], 'b') },
  )
  await tools.find(t => t.name === 'llm_pool_list').execute({}) // 先把档位读进缓存
  const adapter = registered.get('pool').adapter

  await collect(adapter.stream({ provider: 'pool', model: 'auto', messages: [], reasoningEffort: 'high' }))
  eq('选 high 只派给支持 high 的成员', JSON.stringify(sink), '[["b","high"]]')

  sink.length = 0
  await collect(adapter.stream({ provider: 'pool', model: 'auto', messages: [] }))
  // 不开档位时不做能力过滤：membre 顺序由轮转决定，谁当头都可能，但一定不发档位字段。
  eq('不选档位时不发档位字段', sink[0][1] ?? null, null)
  check('不选档位时两个成员都仍在候选里', ['a', 'b'].includes(sink[0][0]), `got=${sink[0][0]}`)
}

// 3v. 选了池里没人支持的档位：明确报错，不静默降级（降级会让人以为档位生效了）
{
  const innerWithEfforts = (efforts) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model,
      reasoning: { efforts: efforts.map(id => ({ id, name: id })) },
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => okInner('不该被调用'),
    }),
    stream: () => okInner('不该被调用'),
  })
  const { registered, tools } = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: innerWithEfforts(['low']), b: innerWithEfforts(['high']) },
  )
  await tools.find(t => t.name === 'llm_pool_list').execute({}) // 读进档位缓存
  const chunks = await collect(registered.get('pool').adapter.stream({
    provider: 'pool', model: 'auto', messages: [], reasoningEffort: 'max',
  }))
  const finish = chunks.find(c => c.type === 'finish')
  eq('没人支持时给出明确错误码', finish?.reason?.failure?.code, 'UNSUPPORTED_REASONING_EFFORT')
  eq('没有把请求硬发给不支持的成员', textOf(chunks), '')
}

// 3z. 未声明档位(undeclared)的成员：选了 high 仍参与轮转，但请求不带档位、走服务商默认，且不被冷却
// 复刻 open-design 中转：读得到上下文窗口、却完全没有 reasoning 字段（旧实现会照发 high 被打回死循环）
{
  const sink = []
  const okStream = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'A' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const undeclaredInner = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 128000 } }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: (options) => { sink.push(options.reasoningEffort); return okStream() },
    }),
    stream: (options) => { sink.push(options.reasoningEffort); return okStream() },
  }
  const mounted = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm' }] },
    { a: undeclaredInner },
  )
  await mounted.tools.find(t => t.name === 'llm_pool_list').execute({}) // 把容量读进缓存
  const member = mounted.plugin.pool('pool').members[0]
  eq('未声明档位判成 undeclared', mounted.plugin.effortRelation(member, 'high'), 'undeclared')
  eq('undeclared 对该档的宽松布尔为 false', mounted.plugin.supportsEffort(member, 'high'), false)

  const chunks = await collect(mounted.registered.get('pool').adapter.stream({
    provider: 'pool', model: 'auto', messages: [], reasoningEffort: 'high',
  }))
  eq('undeclared 选 high 时不发档位字段', sink.at(-1), undefined)
  eq('undeclared 照常出文', textOf(chunks), 'A')
  eq('没被上游档位错误冷却', mounted.plugin.snapshot('pool')[0].cooling, false)
  mounted.dispose()
}

// 3z2. 混合池：undeclared 在第一顺位、后面才是声明支持 high 的成员 —— 选 high 时前者先用默认档接住，不被跳过
{
  const sink = []
  const okStream = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'X' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const undeclared = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 128000 } }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: (options) => { sink.push(['a', options.reasoningEffort]); return okStream() },
    }),
    stream: (options) => { sink.push(['a', options.reasoningEffort]); return okStream() },
  }
  const supportsHigh = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: (options) => { sink.push(['b', options.reasoningEffort]); return okStream() },
    }),
    stream: (options) => { sink.push(['b', options.reasoningEffort]); return okStream() },
  }
  const mounted = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: undeclared, b: supportsHigh },
  )
  await mounted.tools.find(t => t.name === 'llm_pool_list').execute({})
  await collect(mounted.registered.get('pool').adapter.stream({
    provider: 'pool', model: 'auto', messages: [], reasoningEffort: 'high',
  }))
  eq('选 high 时第一顺位 undeclared 用默认档接住、没被跳过', JSON.stringify(sink), '[["a",null]]')
  mounted.dispose()
}

// 3z3. 容量暂时读不到(capacity-unknown)：沿用旧容错，选 high 照常把 high 发出去
{
  const sink = []
  const okStream = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'A' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  // 默认 fakeInner 的 resolveModel 不回任何容量字段 → 缓存落成 unknown
  const counting = fakeInner(async function* (options) {
    sink.push(options.reasoningEffort)
    yield { type: 'text-delta', index: 0, text: 'A' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const mounted = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm' }] },
    { a: counting },
  )
  await mounted.tools.find(t => t.name === 'llm_pool_list').execute({})
  const member = mounted.plugin.pool('pool').members[0]
  eq('读不到容量判成 capacity-unknown', mounted.plugin.effortRelation(member, 'high'), 'capacity-unknown')
  eq('capacity-unknown 宽松布尔放行', mounted.plugin.supportsEffort(member, 'high'), true)
  await collect(mounted.registered.get('pool').adapter.stream({
    provider: 'pool', model: 'auto', messages: [], reasoningEffort: 'high',
  }))
  eq('capacity-unknown 仍把 high 发出去', sink.at(-1), 'high')
  mounted.dispose()
}

// 3z4. undeclared 成员自己配了默认档 low：上层不选档时发 low；上层显式选 high 时不发任何档、走服务商默认
{
  const sink = []
  const okStream = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'A' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const undeclaredInner = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 128000 } }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: (options) => { sink.push(options.reasoningEffort); return okStream() },
    }),
    stream: (options) => { sink.push(options.reasoningEffort); return okStream() },
  }
  const mounted = await mountPlugin(
    { route: 'pool', model: 'auto', members: [{ provider: 'a', model: 'm', reasoningEffort: 'low' }] },
    { a: undeclaredInner },
  )
  await mounted.tools.find(t => t.name === 'llm_pool_list').execute({})
  const adapter = mounted.registered.get('pool').adapter
  await collect(adapter.stream({ provider: 'pool', model: 'auto', messages: [] }))
  eq('上层不选档时发成员自己配的 low', sink.at(-1), 'low')
  await collect(adapter.stream({ provider: 'pool', model: 'auto', messages: [], reasoningEffort: 'high' }))
  eq('上层选 high 时 undeclared 不发档、走服务商默认', sink.at(-1), undefined)
  mounted.dispose()
}

// 3w. 上下文窗口封顶：只往小里封，不往大里抬（封顶只影响何时压缩）
{
  const innerWindow = (window) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, context: { contextWindow: window },
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => okInner('A'),
    }),
    stream: () => okInner('A'),
  })

  const capped = await mountPlugin(
    { route: 'pool', model: 'X', contextWindowCap: 200000, members: [{ provider: 'a', model: 'm' }] },
    { a: innerWindow(1000000) },
  )
  const cappedInfo = await capped.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('封顶生效', cappedInfo.context?.contextWindow, 200000)

  const raised = await mountPlugin(
    { route: 'pool', model: 'X', contextWindowCap: 4000000, members: [{ provider: 'a', model: 'm' }] },
    { a: innerWindow(1000000) },
  )
  const raisedInfo = await raised.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('封顶值比成员窗口大时不抬高', raisedInfo.context?.contextWindow, 1000000)
}

// 3x. 适配器必须实现 dsh 直接调用的图片能力方法：缺了就是 TypeError，
//     用户看到的是"切换模型时无法压缩对话"（压缩前要测 token，测 token 要计价）。
{
  const innerWithPricing = {
    ...fakeInner(async function* () {
      yield { type: 'text-delta', index: 0, text: 'A' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }),
    imageRequestPricing: () => ({ perImage: 100 }),
    imageRequestTarget: (provider, model, image) => ({
      width: image.width / 2, height: image.height / 2, maxBytes: 123,
    }),
  }
  const withCap = await mountPlugin(
    { route: 'pool', model: 'X', members: [{ provider: 'a', model: 'm' }] },
    { a: innerWithPricing },
  )
  const adapter = withCap.registered.get('pool').adapter
  eq('实现了图片计价', typeof adapter.imageRequestPricing, 'function')
  eq('实现了图片投送目标', typeof adapter.imageRequestTarget, 'function')
  eq('计价转发给成员', JSON.stringify(adapter.imageRequestPricing('pool', 'X')), '{"perImage":100}')
  eq(
    '投送目标转发给成员',
    JSON.stringify(adapter.imageRequestTarget('pool', 'X', { width: 100, height: 50, bytes: 999 })),
    '{"width":50,"height":25,"maxBytes":123}',
  )

  // 成员压根没实现这两个方法：不能炸，退回平台默认
  const plain = await mountPlugin(
    { route: 'pool', model: 'X', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('A') },
  )
  const plainAdapter = plain.registered.get('pool').adapter
  eq('成员没有计价时返回 undefined', plainAdapter.imageRequestPricing('pool', 'X'), undefined)
  eq(
    '成员没有投送目标时原样送',
    JSON.stringify(plainAdapter.imageRequestTarget('pool', 'X', { width: 10, height: 20, bytes: 30 })),
    '{"width":10,"height":20,"maxBytes":30}',
  )
}

// ---------- 4. 手动检测（探针） ----------

// 声明了思考档位的成员适配器：listModels/resolveModel 都会报出 efforts。
function effortInner(script, efforts, defaultEffort) {
  const inner = fakeInner(script)
  inner.listModels = async () => [{
    id: 'm', name: 'm',
    reasoning: { efforts: efforts.map(id => ({ id, name: id })), ...(defaultEffort === undefined ? {} : { defaultEffort }) },
  }]
  inner.resolveModel = async (provider, model) => ({
    provider, id: model, name: model,
    reasoning: { efforts: efforts.map(id => ({ id, name: id })), ...(defaultEffort === undefined ? {} : { defaultEffort }) },
  })
  return inner
}

// 4a-0. 卡片标题要显示服务商真名，不是内部路由 id。
// 真机上的样子：路由 id 是 open-design-lili，服务商名是 Opendesign-LILI。
// 用户认的是后者，两个名字对不上他就会问「为什么号池显示的名字和我的服务商不一样」。
// 但 label 必须继续是路由 id —— 它是操作接口、冷却账本、持久化的稳定键，
// 换成真名会把已有账本全部打散，所以这里同时钉住两件事：
// 显示用 providerName，键还是 label。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'open-design-lili', model: 'm' }] },
    { 'open-design-lili': okInner('pong') },
    { providerNames: { 'open-design-lili': 'Opendesign-LILI' } },
  )
  const { plugin } = mounted
  eq('快照带上服务商真名', plugin.snapshot('pool')[0].providerName, 'Opendesign-LILI')
  eq('成员键仍然是路由 id（账本不能被打散）', plugin.snapshot('pool')[0].label, 'open-design-lili')

  // 服务商被删掉之后查不到真名：回落成路由 id，卡片不能出现空标题。
  const names = plugin.providerNames()
  eq('providerNames 按路由 id 索引', names.get('open-design-lili'), 'Opendesign-LILI')
  mounted.dispose()
}

// 4a-0b. 服务商不在登记表里时（已被删除），真名回落成路由 id。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'ghost', model: 'm' }] },
    { ghost: okInner('pong') },
  )
  const { plugin } = mounted
  eq('查不到真名时回落成路由 id', plugin.snapshot('pool')[0].providerName, 'ghost')
  mounted.dispose()
}


{
  const seen = []
  const counting = fakeInner(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', index: 0, text: 'pong' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: counting },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  plugin.cool(poolSnap, memberSnap, 'config', { code: 'X', message: '先冷却' })
  eq('检测前在冷却', plugin.snapshot('pool')[0].cooling, true)

  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('检测结论 ok', result.status, 'ok')
  eq('检测带回样例', result.sample, 'pong')
  eq('抖动类冷却检测通过后就清掉', plugin.snapshot('pool')[0].cooling, false)
  eq('未声明档位的成员，探针不发档位', seen[0].reasoningEffort, undefined)
  eq('未声明档位时推理结论是 not-applicable', result.reasoning, 'not-applicable')
  eq('探针请求压了输出上限（够跑一小段推理，不能小到把推理截断）', seen[0].maxTokens, 64)
  eq('快照行挂上探针结论', plugin.snapshot('pool')[0].probe.status, 'ok')
  mounted.dispose()
}

// 4a-2. 额度类冷却：检测通过了也不许解封。
// 探针是极小请求，能穿过去不等于正式请求也能穿过去 —— doubao 实测就是这样：
// 周额度耗尽后探针拿到 117 字正常应答，正式请求仍然 429。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('pong') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: '429: weekly usage quota exceeded, reset at 2026-12-07 00:00:00 +0800 CST',
  })
  const untilBefore = plugin.snapshot('pool')[0].coolingUntil

  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('额度冷却下探针仍判通过（链路和推理是通的）', result.status, 'ok')
  eq('额度冷却不因检测通过而解除', plugin.snapshot('pool')[0].cooling, true)
  eq('额度冷却的恢复时刻没被改动', plugin.snapshot('pool')[0].coolingUntil, untilBefore)
  mounted.dispose()
}

// 4a-2b. 充值后「刷新额度」：探通了要能解除额度冷却。
// 4a-2 卡住的是「检测不许解额度冷却」，那条规则不能破；但用户给号充了钱、
// 额度确实回来了，插件没有任何别的办法知道这件事，只能靠一条显式路径去重新验证。
// 这里钉住三件事：releaseQuota 真的解封、没通时不清、默认仍然不解封。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('pong') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: '429: weekly usage quota exceeded, reset at 2026-12-07 00:00:00 +0800 CST',
  })
  eq('先造出额度冷却', plugin.snapshot('pool')[0].cooling, true)

  const refreshed = await plugin.refreshQuota('pool')
  eq('刷新额度只挑在额度冷却里的成员', refreshed.results.length, 1)
  eq('刷新额度回报探通', refreshed.results[0].status, 'ok')
  eq('探通的进了 released', refreshed.released.join(','), 'a')
  eq('没有没恢复的', refreshed.kept.length, 0)
  eq('刷新额度后额度冷却解除了', plugin.snapshot('pool')[0].cooling, false)
  mounted.dispose()
}

// 4a-2c. 刷新额度不许盲清：探不通就留着冷却，按上游新给的时刻续。
// 这是「刷新额度」和「清冷却」的关键差别。盲清会把一个真没额度的号塞回轮转，
// 正式请求一连上又 429，整轮白撞 —— 正是用户明确否定过的做法。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: failInner('QUOTA', 'quota exceeded, reset at 2026-12-21 00:00:00 +0800') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: '429: weekly usage quota exceeded, reset at 2026-12-07 00:00:00 +0800 CST',
  })

  const refreshed = await plugin.refreshQuota('pool')
  eq('探不通时不算 released', refreshed.released.length, 0)
  eq('探不通的进 kept', refreshed.kept.join(','), 'a')
  eq('探不通后仍在冷却', plugin.snapshot('pool')[0].cooling, true)
  mounted.dispose()
}

// 4a-2d. 没有在额度冷却里的成员时，刷新额度不去白烧额度。
// 全池都好好的，点一下「刷新额度」不该真发一堆请求。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: okInner('pong'), b: okInner('pong') },
  )
  const { plugin } = mounted
  const idle = await plugin.refreshQuota('pool')
  eq('都在跑的时候刷新额度不挑人', idle.results.length, 0)

  // 点名指定时不看冷却状态，照样探（界面单卡上的按钮走这条）。
  const named = await plugin.refreshQuota('pool', ['b'])
  eq('点名时只探点到的那个', named.results.length, 1)
  eq('点名探的就是 b', named.results[0].label, 'b')
  mounted.dispose()
}


// 4a-2e. 上游给了恢复时刻，就必须按上游等，不能被默认冷却时长盖过去。
// 2026-12-16 doubao 实测：上游写「weekly quota, reset at 2026-12-21 00:00 +0800」
// （距今约 4.56 天），而 weekly 的默认冷却正好 7 天。旧代码写的是
// `ms = Math.max(ms, fromUpstream)`，max 取了 7 天，把这个号钉到 12-23 02:29 ——
// 比上游承诺的恢复时刻白等 58.5 小时。默认值只是「上游什么都没说」时的猜测，
// 一旦上游给了精确时刻，猜测必须让位。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('pong') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  // 上游恢复时刻必须是「将来」，才能进 resetAt 分支；写成 now+4.5 天并带 +0800 偏移。
  const fmt0800 = (ms) => {
    const d = new Date(ms + 8 * 3600 * 1000)
    const p = n => String(n).padStart(2, '0')
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0800`
  }
  const target = Date.now() + 4.5 * 24 * 3600 * 1000
  const before = Date.now()
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: `429: You have exceeded the weekly usage quota. It will reset at ${fmt0800(target)} CST.`,
  })
  const until = Date.parse(plugin.snapshot('pool')[0].coolingUntil)
  // 期望落在 target+60 秒附近（容差 10 分钟，抵掉取整与时区换算）。
  check('按上游恢复时刻冷却（不是默认 7 天）', Math.abs(until - (target + 60 * 1000)) < 10 * 60 * 1000)
  check('没有比上游多等两天以上', until < before + 6 * 24 * 3600 * 1000)
  mounted.dispose()
}

// 4a-2f. 旧版本按 Math.max 写下的过长冷却，要能被上游的最新时刻收回来。
// 「冷却只准延长」本来是为了挡住瞬时抖动，但如果它连「上游亲口给的更早时刻」也挡，
// 那条偏长的记录就永久钉死：每次失败都被 keepPrevious 保回旧时刻，自己走不出来。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('pong') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const fmt0800 = (ms) => {
    const d = new Date(ms + 8 * 3600 * 1000)
    const p = n => String(n).padStart(2, '0')
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0800`
  }
  // 先造一条偏长的（上游说 9 天后）冷却。
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: `429: weekly usage quota exceeded, reset at ${fmt0800(Date.now() + 9 * 24 * 3600 * 1000)} CST`,
  })
  // 再失败一次，这次上游只说到 3 天后 —— 应当收回到 3 天，而不是保着 9 天。
  const target = Date.now() + 3 * 24 * 3600 * 1000
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: `429: weekly usage quota exceeded, reset at ${fmt0800(target)} CST`,
  })
  const until = Date.parse(plugin.snapshot('pool')[0].coolingUntil)
  check('上游更早的时刻能收回旧的过长冷却', Math.abs(until - (target + 60 * 1000)) < 10 * 60 * 1000)
  mounted.dispose()
}

// 真机上发生过：周额度冷却到 7 号，一次 30 秒超时把它覆盖成「半分钟后可用」，
// 成员被放回轮转，正式请求连上又是 429。
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('pong') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  plugin.cool(poolSnap, memberSnap, 'weekly', {
    code: 'RATE_LIMIT',
    message: '429: weekly usage quota exceeded, reset at 2026-12-07 00:00:00 +0800 CST',
  })
  const weekly = plugin.snapshot('pool')[0]
  const weeklyUntil = weekly.coolingUntil

  // 随后一次瞬时失败（30 秒冷却），不得缩短上面那条周冷却。
  const returned = plugin.cool(poolSnap, memberSnap, 'other', { code: 'ABORTED', message: 'Request was aborted' })
  const after = plugin.snapshot('pool')[0]
  eq('瞬时失败没有缩短周冷却', after.coolingUntil, weeklyUntil)
  eq('瞬时失败后仍然是周冷却（不显示成抖动）', after.lastKind, 'weekly')
  eq('返回的冷却时长按实际剩余算，不是那 30 秒', returned > 60 * 1000, true)
  mounted.dispose()
}

// 4b. 检测失败：按类别刷新冷却，结论 fail 带 kind/code/cooldownMs
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: failInner('QUOTA', '还是用尽') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('检测结论 fail', result.status, 'fail')
  eq('失败归类 quota', result.kind, 'quota')
  eq('失败带 code', result.code, 'QUOTA')
  check('失败给了正数冷却时长', typeof result.cooldownMs === 'number' && result.cooldownMs > 0)
  eq('失败后成员在冷却', plugin.snapshot('pool')[0].cooling, true)
  eq('快照探针结论 fail', plugin.snapshot('pool')[0].probe.status, 'fail')
  mounted.dispose()
}

// 4c. 成员指向的服务商已被删（没有适配器）：报 NO_ADAPTER，不发请求
{
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'ghost', model: 'm' }] },
    { a: okInner('A') },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const ghost = plugin.snapshot('pool').find(member => member.provider === 'ghost')
  const result = await plugin.probeMember(poolSnap, ghost, { force: true })
  eq('无适配器报 error', result.status, 'error')
  eq('错误码 NO_ADAPTER', result.code, 'NO_ADAPTER')
  mounted.dispose()
}

// 4d. 思考模型把 maxTokens 花在推理上、没吐正文：只要是正常 finish 就算健康，样例取思考内容
{
  const reasoningOnly = fakeInner(async function* () {
    yield { type: 'reasoning-delta', index: 0, text: '思考中' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: reasoningOnly },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  plugin.cool(poolSnap, memberSnap, 'config', { code: 'X', message: '先冷却' })
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('只有思考内容也判通过', result.status, 'ok')
  eq('样例回退取思考文本', result.sample, '思考中')
  eq('通过后清掉冷却', plugin.snapshot('pool')[0].cooling, false)
  mounted.dispose()
}

// 4f. 流在 finish 之前就断了：判 STREAM_CLOSED，按传输类失败冷却
{
  const noFinish = fakeInner(async function* () {
    yield { type: 'text-delta', index: 0, text: '半截' }
    // 故意不吐 finish 就让生成器结束
  })
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: noFinish },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('无 finish 判失败', result.status, 'fail')
  eq('失败码 STREAM_CLOSED', result.code, 'STREAM_CLOSED')
  mounted.dispose()
}

// 4e. 节流窗内不重复发请求；并发两次靠 inflight 去重，只发一次
{
  let calls = 0
  const counting = fakeInner(async function* () {
    calls += 1
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: counting },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]

  const first = await plugin.probeMember(poolSnap, memberSnap)
  eq('首次探针刺了一次', calls, 1)
  const second = await plugin.probeMember(poolSnap, memberSnap)
  eq('节流窗内不重复发请求', calls, 1)
  eq('节流返回上一次结论', second.at, first.at)

  const [r1, r2] = await Promise.all([
    plugin.probeMember(poolSnap, memberSnap, { force: true }),
    plugin.probeMember(poolSnap, memberSnap, { force: true }),
  ])
  eq('并发去重只再发一次', calls, 2)
  eq('并发拿到同一条结论', r1.at, r2.at)
  mounted.dispose()
}

// ---------- 4e. 检测要真的验「推理开没开」 ----------
// 只发档位不看回显是测不出来的：上游可以收下 reasoningEffort 却按非思考模式答。
// 所以探针必须①把档位发出去，②看上游有没有真的回思考内容。

{
  // 成员声明了多档，没配默认档 → 探针挑偏中间那档（跳过 off），上游回了思考内容
  const seen = []
  const withReasoning = effortInner(async function* (options) {
    seen.push(options)
    yield { type: 'reasoning-delta', index: 0, text: '让我想想……' }
    yield { type: 'text-delta', index: 0, text: 'pong' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, ['off', 'low', 'medium', 'high'])
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: withReasoning },
  )
  const { plugin } = mounted
  await plugin.warmCapacity(plugin.snapshotAll().length === 0 ? [] : [])
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })

  eq('探针确实发了思考档位', seen[0].reasoningEffort, 'medium')
  eq('探针把发的档位记进结论', result.effort, 'medium')
  eq('上游回了思考内容 → 结论 observed', result.reasoning, 'observed')
  check('记下了思考内容长度', typeof result.reasoningChars === 'number' && result.reasoningChars > 0,
    `reasoningChars=${result.reasoningChars}`)
  eq('连通性照样判 ok', result.status, 'ok')
  mounted.dispose()
}

{
  // 成员配了默认档 high → 优先验用户选的那一档，不是自己挑
  const seen = []
  const fixed = effortInner(async function* (options) {
    seen.push(options)
    yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, ['low', 'high'])
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm', reasoningEffort: 'high' }] },
    { a: fixed },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('探针优先验成员自己配的档', seen[0].reasoningEffort, 'high')
  eq('结论记下发的是 high', result.effort, 'high')
  eq('只有思考内容也算 observed', result.reasoning, 'observed')
  eq('只有思考内容也判连通 ok', result.status, 'ok')
  mounted.dispose()
}

{
  // 上游收下了档位，却一点思考内容都没回来 → 必须如实说 silent，
  // 不能因为「连通性 ok」就让人以为推理开了
  const seen = []
  const silent = effortInner(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', index: 0, text: 'pong' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, ['low', 'medium', 'high'])
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: silent },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('档位照样发出去了', seen[0].reasoningEffort, 'medium')
  eq('没回思考内容 → 结论 silent', result.reasoning, 'silent')
  eq('连通性仍是 ok（能回字就说明额度在）', result.status, 'ok')
  check('silent 时不带 reasoningChars', result.reasoningChars === undefined)
  mounted.dispose()
}

{
  // 只声明了 off（等于没开思考）→ 不发档位，结论 not-applicable，不误判成 silent
  const seen = []
  const offOnly = effortInner(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', index: 0, text: 'pong' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, ['off'])
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: offOnly },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('只支持 off 就不发档位', seen[0].reasoningEffort, undefined)
  eq('结论是 not-applicable 而不是 silent', result.reasoning, 'not-applicable')
  mounted.dispose()
}

{
  // 检测失败时也要记下当时验的是哪一档，便于排查「是不是档位被拒」
  const rejected = effortInner(async function* (options) {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: '该模型不支持 high' } },
    }
  }, ['low', 'medium', 'high'])
  const mounted = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: rejected },
  )
  const { plugin } = mounted
  const poolSnap = plugin.snapshotAll()[0]
  const memberSnap = plugin.snapshot('pool')[0]
  const result = await plugin.probeMember(poolSnap, memberSnap, { force: true })
  eq('档位被拒时结论 fail', result.status, 'fail')
  eq('失败结论也记发过的档位', result.effort, 'medium')
  eq('失败码如实带回', result.code, 'UNSUPPORTED_REASONING_EFFORT')
  mounted.dispose()
}

// ---------- 14. 轮转分流 ----------
// 这一组盯的是真实踩过的坑：以前所有请求永远从第 1 位成员开始试，名义上 6 个成员、
// 实际只有第 1 个在干活；第 1 个额度耗尽后每个请求都要先撞一次墙。

// 14a. 三个成员轮流当第一位，负载平均落开
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, plugin, dispose } = await mountPlugin(
    {
      route: 'pool',
      // 轮转现在是可选项（默认按优先级），测轮转就得显式打开。
      rotation: true,
      members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }],
    },
    { a: tick('a'), b: tick('b'), c: tick('c') },
  )
  const adapter = registered.get('pool').adapter
  for (let i = 0; i < 6; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  }
  eq('轮转：6 次请求正好每个成员各当 2 次头', calls.join(','), 'a,b,c,a,b,c')
  eq('轮转：游标按成员数转回来', plugin.orderedMembers(plugin.pool('pool'), undefined, false).map(m => m.label).join(','), 'a,b,c')
  dispose()
}

// 14b. 第一位失败时仍然按顺序兜底，不会因为轮转丢掉重试能力
{
  const calls = []
  const boom = fakeInner(async function* () {
    calls.push('a')
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '余额不足' } } }
  })
  const good = fakeInner(async function* () {
    calls.push('b')
    yield { type: 'text-delta', index: 0, text: 'B' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: boom, b: good },
  )
  const adapter = registered.get('pool').adapter
  eq('轮转：第一次轮到 a，失败后换到 b', textOf(await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))), 'B')
  eq('轮转：a 和 b 都被试过', calls.join(','), 'a,b')
  dispose()
}

// 14c. weight 真的接上了：weight 2 的成员当头的次数是 weight 1 的两倍
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    {
      route: 'pool',
      // 权重只在轮流分流下有意义，这里显式打开。
      rotation: true,
      members: [
        { provider: 'small', model: 'm', weight: 0.5 },
        { provider: 'big', model: 'm', weight: 2 },
      ],
    },
    { small: tick('small'), big: tick('big') },
  )
  const adapter = registered.get('pool').adapter
  // 权重折算：small 0.5 → 1 格，big 2 → 4 格，长表 5 格，走 10 步让两个都转满两轮
  for (let i = 0; i < 10; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  }
  const smallCount = calls.filter(n => n === 'small').length
  const bigCount = calls.filter(n => n === 'big').length
  eq('加权：weight 2 的成员当头次数是 weight 0.5 的 4 倍', bigCount / smallCount, 4)
  dispose()
}

// 14d. rotation:false 时回到旧行为（永远从第 1 位开始），给排查留后门
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', rotation: false, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: tick('a'), b: tick('b') },
  )
  const adapter = registered.get('pool').adapter
  for (let i = 0; i < 4; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  }
  eq('关掉轮转后每次都走第 1 位', calls.join(','), 'a,a,a,a')
  dispose()
}

// 14e. 只读查询不能推进游标 —— 否则看一眼界面就把派工顺序带偏
{
  const { plugin, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }] },
    { a: okInner('a'), b: okInner('b'), c: okInner('c') },
  )
  const pool = plugin.pool('pool')
  const first = plugin.orderedMembers(pool, pool.model, false).map(m => m.label).join(',')
  const second = plugin.orderedMembers(pool, pool.model, false).map(m => m.label).join(',')
  eq('只读查询两次结果一致', second, first)
  eq('只读查询不动游标，第一次派工仍从 a 开始', plugin.orderedMembers(pool, pool.model).map(m => m.label)[0], 'a')
  dispose()
}

// 14f. 冷却中的成员被跳过时，轮转不会卡在它身上
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    {
      a: fakeInner(async function* () {
        calls.push('a-fail')
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '周额度已用完' } } }
      }),
      b: tick('b'),
    },
  )
  const adapter = registered.get('pool').adapter
  await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  calls.length = 0
  // a 现在在冷却，游标即使转到它也应当被跳过、直接给 b
  for (let i = 0; i < 4; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  }
  eq('冷却的成员不再被撞', calls.filter(n => n === 'a-fail').length, 0)
  eq('全都落到还活着的 b', calls.filter(n => n === 'b').length, 4)
  dispose()
}

// 14g. 单成员池不轮转（没有意义，也不能崩）
{
  const { plugin, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('a') },
  )
  const pool = plugin.pool('pool')
  eq('单成员池返回唯一成员', plugin.orderedMembers(pool, pool.model).length, 1)
  eq('单成员池再取一次还是它', plugin.orderedMembers(pool, pool.model)[0].label, 'a')
  dispose()
}

// 14i. 优先级：1 最优先，默认就是按优先级（不再偷偷轮转）
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, tools } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }] },
    { a: tick('a'), b: tick('b'), c: tick('c') },
  )
  const adapter = registered.get('pool').adapter
  for (let i = 0; i < 3; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  }
  eq('默认按优先级：三次都先派 1 号', calls.join(','), 'a,a,a')

  // 把 c 提到第 1 位
  const edit = tools.find(t => t.name === 'llm_pool_edit')
  await edit.execute({ pool: 'pool', priorityLabel: 'c', priority: 1 })
  const status = tools.find(t => t.name === 'llm_pool_status')
  const order = (await status.execute({ pool: 'pool' })).members.map(m => `${m.priority}:${m.label}`)
  eq('改优先级等于重排成员位置', order.join(','), '1:c,2:a,3:b')

  // 越界值夹到末尾，不报错
  await edit.execute({ pool: 'pool', priorityLabel: 'c', priority: 99 })
  const after = (await status.execute({ pool: 'pool' })).members.map(m => m.label)
  eq('优先级超出范围夹到末尾', after.join(','), 'a,b,c')
}

// 14h. 调度方式：默认「按优先级」（成员顺序就是尝试顺序），显式 rotation: true 才是轮流分流
{
  const legacy = resolvePool({ route: 'p', members: [{ provider: 'a', model: 'm' }] }, 0)
  eq('默认按优先级（不轮转）', legacy.rotation, false)
  const on = resolvePool({ route: 'p', rotation: true, members: [{ provider: 'a', model: 'm' }] }, 0)
  eq('显式打开才轮转', on.rotation, true)
}

// ---------- 15. 重试策略形状（llm/retry 序列化错误的根因） ----------

// DSH 的 dsh-llm-retry 里 localDelay 原文：只读顶层三件套。
function dshLocalDelay(config, retry, random) {
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(config.initialDelayMs * 2 ** exponent, config.maxDelayMs)
  const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random()
  return Math.min(exponential * jitter, config.maxDelayMs)
}

{
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: okInner('a'), b: okInner('b') },
  )
  const policy = registered.get('pool').adapter.providerRetryPolicy('pool')

  eq('重试策略/mode 是 normal', policy.mode, 'normal')
  check('重试策略/没有嵌套 backoff 对象', policy.backoff === undefined,
    `backoff=${JSON.stringify(policy.backoff)}`)
  check('重试策略/退避三件套在顶层',
    typeof policy.initialDelayMs === 'number'
    && typeof policy.maxDelayMs === 'number'
    && typeof policy.jitterRatio === 'number')
  check('重试策略/顶层数值全部有限且合法',
    Number.isFinite(policy.initialDelayMs) && policy.initialDelayMs > 0
    && Number.isFinite(policy.maxDelayMs) && policy.maxDelayMs > 0
    && Number.isFinite(policy.jitterRatio) && policy.jitterRatio >= 0 && policy.jitterRatio <= 1,
    JSON.stringify(policy))
  check('重试策略/maxRetries 是正整数', Number.isInteger(policy.maxRetries) && policy.maxRetries > 0,
    `maxRetries=${policy.maxRetries}`)
  check('重试策略/retryableCodes 非空字符串数组',
    Array.isArray(policy.retryableCodes) && policy.retryableCodes.length > 0
    && policy.retryableCodes.every(code => typeof code === 'string' && code.length > 0))

  // 这一条是真正的护栏：把策略喂进 DSH 的算法，delayMs 必须是有限数。
  // 旧实现返回嵌套 backoff，这里会得到 NaN，而 NaN 会被会话日志判为不可序列化。
  for (const retry of [1, 2, 3, 8, 64]) {
    const delay = dshLocalDelay(policy, retry, () => 0.5)
    check(`重试策略/第 ${retry} 次的 delayMs 有限（旧实现在这里得到 NaN）`,
      Number.isFinite(delay) && delay >= 0, `delayMs=${delay}`)
  }
  const capped = dshLocalDelay(policy, 1024, () => 1)
  check('重试策略/延迟封顶不超过 maxDelayMs', capped <= policy.maxDelayMs, `capped=${capped}`)

  // 字段集合必须和 ResolvedNormalRetryPolicy 完全一致，多一个少一个都不行。
  const expectedKeys = ['initialDelayMs', 'jitterRatio', 'maxDelayMs', 'maxRetries', 'mode', 'retryableCodes']
  eq('重试策略/字段集合与 ResolvedNormalRetryPolicy 一致',
    JSON.stringify(Object.keys(policy).sort()), JSON.stringify(expectedKeys))

  // 池不存在时也要给出合法策略，不能抛、不能返回 NaN。
  const orphan = registered.get('pool').adapter.providerRetryPolicy('no-such-route')
  check('重试策略/未知路由也返回合法有限值',
    Number.isFinite(dshLocalDelay(orphan, 1, () => 0.5))
    && orphan.maxRetries > 0, JSON.stringify(orphan))
  dispose()
}

{
  // 成员很多的池：maxRetries 会放大，延迟仍必须有限。
  const members = Array.from({ length: 8 }, (_, i) => ({ provider: `p${i}`, model: 'm' }))
  const inners = Object.fromEntries(members.map((m, i) => [m.provider, okInner(`p${i}`)]))
  const { registered, dispose } = await mountPlugin({ route: 'pool', members }, inners)
  const policy = registered.get('pool').adapter.providerRetryPolicy('pool')
  eq('重试策略/8 成员池 maxRetries 放大到 16', policy.maxRetries, 16)
  check('重试策略/8 成员池延迟仍有限',
    Number.isFinite(dshLocalDelay(policy, 1, () => 0.5)), JSON.stringify(policy))
  dispose()
}

{
  // 单成员池：maxRetries 的下限 3 仍然生效。
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('a') },
  )
  const policy = registered.get('pool').adapter.providerRetryPolicy('pool')
  eq('重试策略/单成员池 maxRetries 至少 3', policy.maxRetries, 3)
  dispose()
}

// ---------- 16. 出口失败对象规范化（llm/retry 拒收的第二个入口） ----------

// 会话日志对 failure 是白名单 + 严格类型：只认这五个键，多一个就整条事件拒收。
const FAILURE_KEYS = new Set(['message', 'code', 'status', 'providerRetryAfterMs', 'requestId'])
function assertLegalFailure(failure) {
  if (failure === null || typeof failure !== 'object') return 'not an object'
  const extra = Object.keys(failure).filter(key => !FAILURE_KEYS.has(key))
  if (extra.length > 0) return `unexpected keys ${JSON.stringify(extra)}`
  if (typeof failure.message !== 'string' || failure.message.length === 0) return 'message 不是非空字符串'
  if (typeof failure.code !== 'string' || failure.code.length === 0) return 'code 不是非空字符串'
  if (failure.status !== undefined) {
    if (!Number.isInteger(failure.status) || failure.status < 100 || failure.status > 599) return `status 越界 ${failure.status}`
  }
  if (failure.providerRetryAfterMs !== undefined) {
    if (!Number.isFinite(failure.providerRetryAfterMs) || failure.providerRetryAfterMs <= 0) return 'providerRetryAfterMs 非法'
  }
  if (failure.requestId !== undefined) {
    if (typeof failure.requestId !== 'string' || failure.requestId.length === 0) return 'requestId 非法'
  }
  return undefined
}

{
  // 第三方适配器的 failure 上常挂 cause / body / data / retryable 这类字段。
  const dirty = {
    code: 'HTTP_429',
    message: '额度已用尽',
    status: 429,
    providerRetryAfterMs: 5000,
    cause: new Error('嵌套错误'),
    body: { raw: 'x'.repeat(64) },
    data: { retry_after: 5 },
    retryable: true,
    headers: { 'x-ratelimit-remaining': '0' },
  }
  const safe = safeFailure(dirty)
  check('出口/第三方多余字段被丢掉', assertLegalFailure(safe) === undefined, assertLegalFailure(safe))
  eq('出口/保留 message', safe.message, '额度已用尽')
  eq('出口/保留 code', safe.code, 'HTTP_429')
  eq('出口/保留合法 status', safe.status, 429)
  eq('出口/保留合法 providerRetryAfterMs', safe.providerRetryAfterMs, 5000)

  // 越界值与非法类型同样要挡掉，不能让它们混出去。
  const outOfRange = safeFailure({
    code: 'X', message: 'm', status: 99, providerRetryAfterMs: -1, requestId: '',
  })
  check('出口/越界 status 被丢弃', outOfRange.status === undefined)
  check('出口/负数 retryAfter 被丢弃', outOfRange.providerRetryAfterMs === undefined)
  check('出口/空 requestId 被丢弃', outOfRange.requestId === undefined)
  check('出口/越界值整体仍合法', assertLegalFailure(outOfRange) === undefined, assertLegalFailure(outOfRange))

  const nanStatus = safeFailure({ code: 'X', message: 'm', status: Number.NaN, providerRetryAfterMs: Number.NaN })
  check('出口/NaN 字段被丢弃', assertLegalFailure(nanStatus) === undefined, assertLegalFailure(nanStatus))

  // message / code 缺失或为空时补默认值，绝不能给出空串。
  for (const [name, input] of [
    ['null', null],
    ['undefined', undefined],
    ['空对象', {}],
    ['空串', { code: '', message: '' }],
    ['错误类型', { code: 42, message: { text: 'boom' } }],
    ['字符串', 'just a string'],
  ]) {
    const fixed = safeFailure(input)
    check(`出口/${name} 也给出合法对象`, assertLegalFailure(fixed) === undefined, assertLegalFailure(fixed))
  }
  eq('出口/兜底 code 是 UNKNOWN', safeFailure({}).code, 'UNKNOWN')
  check('出口/兜底 message 非空', safeFailure({}).message.length > 0)
}

{
  // 端到端：成员适配器返回带多余字段的失败，号池发出的 finish 必须干净。
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    {
      a: fakeInner(async function* () {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'QUOTA',
              message: '周额度已用完',
              status: 429,
              cause: new Error('inner'),
              body: 'raw-body',
              retryable: true,
            },
          },
        }
      }),
    },
  )
  const chunks = await collect(registered.get('pool').adapter.stream({
    provider: 'pool', model: 'm', messages: [],
  }))
  const finish = chunks.at(-1)
  eq('出口/端到端最后一块是 finish', finish.type, 'finish')
  const emitted = finish.reason.failure
  check('出口/端到端 failure 只剩合法字段', assertLegalFailure(emitted) === undefined, assertLegalFailure(emitted))
  eq('出口/端到端保留了原始 code', emitted.code, 'QUOTA')
  dispose()
}

{
  // 全部成员都在冷却时走 lastFailure 那条路，同样必须干净。
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    {
      a: fakeInner(async function* () {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'QUOTA', message: '余额不足', status: 402,
              cause: new Error('inner'), data: { x: 1 }, extra: 'noise',
            },
          },
        }
      }),
    },
  )
  const adapter = registered.get('pool').adapter
  const first = await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const firstFailure = first.at(-1).reason.failure
  check('出口/首次失败也干净', assertLegalFailure(firstFailure) === undefined, assertLegalFailure(firstFailure))
  // 现在唯一成员在冷却，再请求一次会走"没有可用成员"那条收尾。
  const second = await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const last = second.at(-1)
  eq('出口/全冷却时也以 finish 收尾', last.type, 'finish')
  check('出口/全冷却时的 failure 干净', assertLegalFailure(last.reason.failure) === undefined,
    assertLegalFailure(last.reason.failure))
  check('出口/全冷却时报的是号池自己的原因',
    last.reason.failure.message.includes('没有可用成员') || last.reason.failure.code === 'QUOTA',
    JSON.stringify(last.reason.failure))
  // 全池都没得派时，这次请求一个上游都没碰到，唯一有用的信息是「还要等多久」。
  // 少了这句，界面只剩「没有可用成员」，看着像插件坏了，也没法判断该不该重试。
  check('出口/全冷却时说出还要等多久',
    /最早 .+后恢复/.test(last.reason.failure.message), last.reason.failure.message)
  // 光有给人看的那句话不够：上层要判断该不该退避，得读结构化字段。
  // 503 是「服务暂不可用、可以过会儿再来」的 HTTP 语义（one-api/new-api 全灭时也回 503），
  // providerRetryAfterMs 对标 OpenRouter 的 X-RateLimit-Reset。
  eq('出口/全冷却时报 503 而不是 200/500', last.reason.failure.status, 503)
  check('出口/全冷却时给出可退避的毫秒数',
    typeof last.reason.failure.providerRetryAfterMs === 'number'
    && Number.isFinite(last.reason.failure.providerRetryAfterMs)
    && last.reason.failure.providerRetryAfterMs > 0,
    JSON.stringify(last.reason.failure))
  // 这个值必须真的落在「可信的冷却终点」范围内，而不是一个随便填的正数。
  // 上限对齐 MAX_TRUSTED_RESET_MS（90 天）；下限不写死具体分钟数，
  // 免得以后有人调整测试里的冷却时长就误报。
  {
    const promised = last.reason.failure.providerRetryAfterMs
    check('出口/退避毫秒数落在可信范围（0 到 90 天）',
      promised > 0 && promised <= 90 * 24 * 3600_000,
      `providerRetryAfterMs=${promised}`)
  }
  dispose()
}

// ---------- 15. 会话粘性 ----------
// 上游的前缀缓存按「同一份前缀」命中。轮转每次重新排游标，同一段对话隔一轮就换线，
// 缓存全废。这一组钉住：同一会话尽量落回同一条线，但它一旦不可用就必须让开。

// 15a. 同一 sessionId 连续请求都落在同一条成员线上
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }] },
    { a: tick('a'), b: tick('b'), c: tick('c') },
  )
  const adapter = registered.get('pool').adapter
  const base = { provider: 'pool', model: 'm', messages: [] }
  // 第一轮不粘，落在谁身上由轮转决定；后三轮必须跟着第一轮走。
  await collect(adapter.stream({ ...base, sessionId: 'sess-X' }))
  const first = calls[0]
  for (let i = 0; i < 3; i += 1) {
    await collect(adapter.stream({ ...base, sessionId: 'sess-X' }))
  }
  eq('粘性/同一会话四次都落在同一成员', calls.join(','), `${first},${first},${first},${first}`)
  dispose()
}

// 15b. 不同会话照常各走各的轮转（粘性不能把整池压成单线）
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    {
      route: 'pool',
      rotation: true,
      members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }],
    },
    { a: tick('a'), b: tick('b'), c: tick('c') },
  )
  const adapter = registered.get('pool').adapter
  const base = { provider: 'pool', model: 'm', messages: [] }
  for (const sid of ['s1', 's2', 's3']) {
    await collect(adapter.stream({ ...base, sessionId: sid }))
  }
  eq('粘性/三个不同会话仍按轮转分散', calls.join(','), 'a,b,c')
  dispose()
}

// 15c. 粘住的那条线冷却了就立刻改派，不让一次坏绑定卡死整个会话
{
  let aShouldFail = false
  const calls = []
  const aInner = fakeInner(async function* () {
    calls.push('a')
    if (aShouldFail) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '余额不足' } } }
      return
    }
    yield { type: 'text-delta', index: 0, text: 'a' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const bInner = fakeInner(async function* () {
    calls.push('b')
    yield { type: 'text-delta', index: 0, text: 'b' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', rotation: false, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: aInner, b: bInner },
  )
  const adapter = registered.get('pool').adapter
  const base = { provider: 'pool', model: 'm', messages: [] }
  eq('粘性/第一轮落在 a', textOf(await collect(adapter.stream({ ...base, sessionId: 's' }))), 'a')
  aShouldFail = true
  // 会话粘着 a，但 a 现在会失败：这一轮必须改派到 b（粘性不能压过可用性）。
  eq('粘性/粘住的成员失败时改派成功', textOf(await collect(adapter.stream({ ...base, sessionId: 's' }))), 'b')
  eq('粘性/改派后会话跟到 b', textOf(await collect(adapter.stream({ ...base, sessionId: 's' }))), 'b')
  dispose()
}

// 15d. 关掉粘性（stickyEnabled:false）就回到纯轮转
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { registered, dispose } = await mountPlugin(
    {
      route: 'pool',
      stickyEnabled: false,
      rotation: true,
      members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }],
    },
    { a: tick('a'), b: tick('b') },
  )
  const adapter = registered.get('pool').adapter
  const base = { provider: 'pool', model: 'm', messages: [] }
  for (let i = 0; i < 4; i += 1) await collect(adapter.stream({ ...base, sessionId: 'same' }))
  eq('粘性/关掉后同一会话照常轮转', calls.join(','), 'a,b,a,b')
  dispose()
}

// ---------- 16. 半开探测 ----------

// 16a. 冷却到期但此前被撞回来过：池里还有别的可用线时，先跳过它
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const statePath = join(tmp, `halfopen-${Math.random().toString(36).slice(2)}.json`)
  // 直接构造一份"a 的冷却刚到期、但已被撞回来 2 次"的状态。
  writeFileSync(statePath, JSON.stringify({
    version: 3,
    pools: {},
    groups: { 'pool\u0000a': { blockedUntil: Date.now() - 1000, kind: 'quota', probeFails: 2 } },
    cursors: {},
  }), 'utf8')
  const { plugin, registered, dispose } = await mountPlugin(
    { route: 'pool', statePath, rotation: false, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: tick('a'), b: tick('b') },
  )
  const adapter = registered.get('pool').adapter
  const pool = plugin.pool('pool')
  eq('半开/a 的状态是 half-open', plugin.memberState(pool, pool.members[0]), 'half-open')
  eq('半开/b 仍是 ready', plugin.memberState(pool, pool.members[1]), 'ready')
  await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('半开/还有 ready 的线时先跳过它', calls.join(','), 'b')
  dispose()
}

// 16b. 全池只剩半开的线时才放行 —— 不能因为"怕挨打"把池子彻底堵死
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const statePath = join(tmp, `halfopen2-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(statePath, JSON.stringify({
    version: 3,
    pools: {},
    groups: { 'pool\u0000a': { blockedUntil: Date.now() - 1000, kind: 'quota', probeFails: 1 } },
    cursors: {},
  }), 'utf8')
  const { plugin, registered, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }] },
    { a: tick('a') },
  )
  const pool = plugin.pool('pool')
  eq('半开/单成员池里它是 half-open', plugin.memberState(pool, pool.members[0]), 'half-open')
  const text = textOf(await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] })))
  eq('半开/只剩它时放行并成功', text, 'a')
  // 成功一次要把半开计数清零，让它真回到 ready。
  eq('半开/成功后回到 ready', plugin.memberState(pool, pool.members[0]), 'ready')
  dispose()
}

// 16c. 半开再失败：续冷时长按 2 的幂翻倍
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const statePath = join(tmp, `halfopen3-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(statePath, JSON.stringify({
    version: 3,
    pools: {},
    // 已经是第 3 次半开失败：这次的续冷应当是默认的 4 倍（2^(3-1)）。
    groups: { 'pool\u0000a': { blockedUntil: Date.now() - 1000, kind: 'quota', probeFails: 2 } },
    cursors: {},
  }), 'utf8')
  const { plugin, registered, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    {
      a: fakeInner(async function* () {
        calls.push('a')
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '余额不足' } } }
      }),
      b: tick('b'),
    },
  )
  // 让 a 成为唯一候选被碰到：把 b 停用。
  plugin.pool('pool').members[1].enabled = false
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const raw = JSON.parse(readFileSync(statePath, 'utf8'))
  const entry = raw.groups['pool\u0000a']
  check('半开/失败计数涨到 3', entry.probeFails === 3, `probeFails=${entry.probeFails}`)
  // quota 默认 5 小时；第 3 次失败 → 2^2 = 4 倍，但被 6 小时上限压住。
  const blockedMs = entry.blockedUntil - Date.now()
  check('半开/续冷按幂次拉长（≥5 小时）', blockedMs > 5 * 3600 * 1000, `blockedMs=${blockedMs}`)
  check('半开/续冷不超 6 小时上限', blockedMs <= 6 * 3600 * 1000 + 5000, `blockedMs=${blockedMs}`)
  dispose()
}

// 16d. 关掉半开（halfOpenEnabled:false）就回到旧行为：到点立刻满额放回
{
  const calls = []
  const tick = (name) => fakeInner(async function* () {
    calls.push(name)
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const statePath = join(tmp, `halfopen4-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(statePath, JSON.stringify({
    version: 3,
    pools: {},
    groups: { 'pool\u0000a': { blockedUntil: Date.now() - 1000, kind: 'quota', probeFails: 2 } },
    cursors: {},
  }), 'utf8')
  const { plugin, registered, dispose } = await mountPlugin(
    {
      route: 'pool',
      statePath,
      rotation: false,
      halfOpenEnabled: false,
      members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }],
    },
    { a: tick('a'), b: tick('b') },
  )
  const pool = plugin.pool('pool')
  eq('半开/关掉后 a 直接是 ready', plugin.memberState(pool, pool.members[0]), 'ready')
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  eq('半开/关掉后照旧先派第 1 位', calls.join(','), 'a')
  dispose()
}

// 16e. 界面上点「清冷却」必须把成员真的放回轮转：半开计数也要一起清，
//      否则用户从"冷却"变成"待观察"，看着像没生效。
{
  const tick = (name) => fakeInner(async function* () {
    yield { type: 'text-delta', index: 0, text: name }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const statePath = join(tmp, `halfopen5-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(statePath, JSON.stringify({
    version: 3,
    pools: {},
    groups: { 'pool\u0000a': { blockedUntil: Date.now() - 1000, kind: 'quota', probeFails: 3 } },
    cursors: {},
  }), 'utf8')
  const { plugin, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: tick('a'), b: tick('b') },
  )
  const pool = plugin.pool('pool')
  eq('清冷却/清之前是 half-open', plugin.memberState(pool, pool.members[0]), 'half-open')
  const cleared = plugin.reset('pool')
  check('清冷却/返回被清的成员', cleared.includes('a'), JSON.stringify(cleared))
  eq('清冷却/清之后回到 ready', plugin.memberState(pool, pool.members[0]), 'ready')
  dispose()
}

// ---------- 17. 游标落盘 ----------

// 17a. 重启后轮转位置接着上次，不归零
{
  const statePath = join(tmp, `cursor-${Math.random().toString(36).slice(2)}.json`)
  const config = {
    route: 'pool',
    statePath,
    // 游标只属于「轮流分流」，测它就得显式打开。
    rotation: true,
    members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }, { provider: 'c', model: 'm' }],
  }
  const tick = () => fakeInner(async function* () {
    yield { type: 'text-delta', index: 0, text: 'x' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const first = await mountPlugin(config, { a: tick(), b: tick(), c: tick() })
  // 派两次工，游标推到 2（下一条该从 c 起）。
  for (let i = 0; i < 2; i += 1) {
    await collect(first.registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  }
  first.plugin.flush()
  const raw = JSON.parse(readFileSync(statePath, 'utf8'))
  eq('游标/写进了状态文件', raw.cursors?.pool, 2)

  const second = await mountPlugin(config, { a: tick(), b: tick(), c: tick() })
  const pool = second.plugin.pool('pool')
  eq('游标/重启后从上次的位置接着派', second.plugin.orderedMembers(pool, pool.model).map(m => m.label)[0], 'c')
  first.dispose()
  second.dispose()
}

// 17b. 合并写盘之后 flush 能立刻读回当前状态
{
  const statePath = join(tmp, `debounce-${Math.random().toString(36).slice(2)}.json`)
  const { plugin, registered, dispose } = await mountPlugin(
    { route: 'pool', statePath, members: [{ provider: 'a', model: 'm' }] },
    {
      a: fakeInner(async function* () {
        yield { type: 'text-delta', index: 0, text: 'a' }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }),
    },
  )
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  // 统计写入是合并的：此刻文件里可能还没有这一笔。
  plugin.flush()
  const raw = JSON.parse(readFileSync(statePath, 'utf8'))
  eq('写盘/flush 后用量统计读得回来', raw.groups['pool\u0000a']?.stats?.requests, 1)
  eq('写盘/flush 后输入 token 读得回来', raw.groups['pool\u0000a']?.stats?.input, 10)
  dispose()
}

// 18. 对外声明：人工填的上下文窗口 / 输入类型（图文）
//     以前池对外报多少，全看成员自己报什么、再取最小 / 交集；现在用户可以明确声明
//     「对外 1M、也收图片」，声明优先，但窗口不能超过成员真实的最小窗口，也不能超过
//     配置里的 contextWindowCap。带图请求只派给声明支持图片的成员。
{
  const ok = resolvePool({
    route: 'p', declaredContextWindow: 1000000, declaredInputs: ['text', 'image', 'image'],
    members: [{ provider: 'a', model: 'm' }],
  }, 0)
  eq('声明/窗口读得进来', ok.declaredContextWindow, 1000000)
  eq('声明/输入类型去重保序', ok.declaredInputs.join(','), 'text,image')
  const junk = resolvePool({
    route: 'p', declaredContextWindow: '一百万', declaredInputs: ['audio', 'video'],
    members: [{ provider: 'a', model: 'm' }],
  }, 0)
  check('声明/坏窗口当没填', junk.declaredContextWindow === undefined)
  check('声明/只认 text 和 image', junk.declaredInputs === undefined)
  const mixedInputs = resolvePool({
    route: 'p', declaredInputs: ['text', 'audio', 'image'],
    members: [{ provider: 'a', model: 'm' }],
  }, 0)
  eq('声明/不认识的输入类型直接忽略', mixedInputs.declaredInputs.join(','), 'text,image')
  const cleared = resolvePool({ route: 'p', declaredContextWindow: 0, declaredInputs: [], members: [{ provider: 'a', model: 'm' }] }, 0)
  check('声明/0 和空数组等于清除', cleared.declaredContextWindow === undefined && cleared.declaredInputs === undefined)
  const top = resolveConfig({
    route: 'p', declaredContextWindow: 400000, declaredInputs: ['text', 'image'],
    members: [{ provider: 'a', model: 'm' }],
  })
  eq('声明/顶层单池配置也认', top.pools[0].declaredContextWindow, 400000)
  eq('声明/顶层单池配置的输入类型', top.pools[0].declaredInputs.join(','), 'text,image')
  const untouched = resolvePool({ route: 'p', members: [{ provider: 'a', model: 'm' }] }, 0)
  check('声明/旧池不写就没有字段', untouched.declaredContextWindow === undefined && untouched.declaredInputs === undefined)
}

// 18a. 对外报的窗口：声明优先；被成员真实最小窗口夹住；cap 仍然生效
{
  const inner = (window, inputs) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model,
      ...(window === undefined ? {} : { context: { contextWindow: window } }),
      ...(inputs === undefined ? {} : { inputModalities: inputs }),
    }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  })

  // 成员都报 1M：声明 1M 照报 1M（这就是用户要的场景）
  const one = await mountPlugin(
    { route: 'pool', model: 'DeepseekOGM', declaredContextWindow: 1000000, members: [{ provider: 'a', model: 'm' }] },
    { a: inner(1000000, ['text']) },
  )
  const oneInfo = await one.registered.get('pool').adapter.resolveModel('pool', 'DeepseekOGM')
  eq('声明/成员报 1M 就对外报 1M', oneInfo.context?.contextWindow, 1000000)
  const oneSnap = await one.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('声明/快照里带原始声明值', oneSnap.pools[0].declaredContextWindow, 1000000)
  eq('声明/快照里的实际对外窗口', oneSnap.pools[0].publicInfo?.contextWindow, 1000000)
  eq('声明/快照标明来源是声明', oneSnap.pools[0].publicInfo?.source, 'declared')
  check('声明/没被夹就不带 clamped', oneSnap.pools[0].publicInfo?.clamped === undefined)

  // 成员真实只有 200K：声明 1M 也只报 200K，并标出被夹了
  const small = await mountPlugin(
    { route: 'pool', model: 'X', declaredContextWindow: 1000000, members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: inner(1000000, ['text']), b: inner(200000, ['text']) },
  )
  const smallInfo = await small.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('声明/声明大于成员真实窗口时夹到最小值', smallInfo.context?.contextWindow, 200000)
  const smallSnap = await small.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('声明/夹住后标 clamped', smallSnap.pools[0].publicInfo?.clamped, true)
  eq('声明/夹住后带 requested 让界面能解释', smallSnap.pools[0].publicInfo?.requested, 1000000)
  eq('声明/夹住后的实际窗口', smallSnap.pools[0].publicInfo?.contextWindow, 200000)

  // 配置里 contextWindowCap 只是「没声明时」的全局保守默认；人明确声明了 1M 就以声明为准。
  // 否则线上 cordis 里的 contextWindowCap: 200000 会让界面填 1M 变成摆设。
  const capped = await mountPlugin(
    { route: 'pool', model: 'X', contextWindowCap: 200000, declaredContextWindow: 1000000, members: [{ provider: 'a', model: 'm' }] },
    { a: inner(1000000, ['text']) },
  )
  const cappedInfo = await capped.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('声明/声明优先于全局 cap', cappedInfo.context?.contextWindow, 1000000)
  const cappedSnap = await capped.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('声明/没被夹不带 clamped', cappedSnap.pools[0].publicInfo?.clamped, undefined)

  // 没声明时 cap 照旧封顶（原行为一分不变）
  const capOnly = await mountPlugin(
    { route: 'pool', model: 'X', contextWindowCap: 200000, members: [{ provider: 'a', model: 'm' }] },
    { a: inner(1000000, ['text']) },
  )
  const capOnlyInfo = await capOnly.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('声明/没声明时 cap 照旧封顶', capOnlyInfo.context?.contextWindow, 200000)

  // 声明了 1M、但成员真实只有 200K：成员窗口仍然夹得住（不能替真成员吹牛）
  const declaredBig = await mountPlugin(
    { route: 'pool', model: 'X', declaredContextWindow: 1000000, members: [{ provider: 'a', model: 'm' }] },
    { a: inner(200000, ['text']) },
  )
  const declaredBigInfo = await declaredBig.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('声明/成员只有 200K 时声明 1M 仍被夹', declaredBigInfo.context?.contextWindow, 200000)

  // 没声明：原逻辑一分不变
  const derived = await mountPlugin(
    { route: 'pool', model: 'X', members: [{ provider: 'a', model: 'm' }] },
    { a: inner(1000000, ['text']) },
  )
  const derivedInfo = await derived.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('声明/没声明按成员推导', derivedInfo.context?.contextWindow, 1000000)
  const derivedSnap = await derived.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('声明/没声明来源是推导', derivedSnap.pools[0].publicInfo?.source, 'derived')
  check('声明/没声明快照不带 declared 字段', derivedSnap.pools[0].declaredContextWindow === undefined && derivedSnap.pools[0].declaredInputs === undefined)

  // 容量完全读不到 + 有声明：照声明报（用户自己知道买的是多少），不编造夹取
  const unknown = await mountPlugin(
    { route: 'pool', model: 'X', declaredContextWindow: 500000, members: [{ provider: 'a', model: 'm' }] },
    { a: inner(undefined, undefined) },
  )
  const unknownInfo = await unknown.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('声明/成员读不到容量时按声明报', unknownInfo.context?.contextWindow, 500000)
}

// 18b. 对外输入类型：没声明仍取全员交集；声明「也收图片」就照报
{
  const inner = (inputs) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, inputModalities: inputs }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  })
  const members = [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }]
  const inners = { a: inner(['text', 'image']), b: inner(['text']) }
  const plain = await mountPlugin({ route: 'pool', model: 'X', members }, inners)
  const plainInfo = await plain.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('图文/没声明时取交集，只剩文字', (plainInfo.inputModalities || []).join(','), 'text')
  eq('图文/没声明时 listModels 也不报图片', (await plain.registered.get('pool').adapter.listModels('pool'))[0].inputModalities.join(','), 'text')

  const declared = await mountPlugin(
    { route: 'pool', model: 'X', declaredInputs: ['text', 'image'], members }, inners,
  )
  const declaredInfo = await declared.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('图文/声明后对外报支持图片', (declaredInfo.inputModalities || []).join(','), 'text,image')
  const advertised = await declared.registered.get('pool').adapter.listModels('pool')
  eq('图文/声明后模型列表也带图片', (advertised[0].inputModalities || []).join(','), 'text,image')
  const snap = await declared.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('图文/快照里能看见声明的输入类型', (snap.pools[0].declaredInputs || []).join(','), 'text,image')
  eq('图文/快照 publicInfo 里也带', (snap.pools[0].publicInfo?.inputModalities || []).join(','), 'text,image')

  // 只声明文字：哪怕成员都能收图，对外也只报文字
  const textOnly = await mountPlugin(
    { route: 'pool', model: 'X', declaredInputs: ['text'], members: [{ provider: 'a', model: 'm' }] },
    { a: inner(['text', 'image']) },
  )
  const textOnlyInfo = await textOnly.registered.get('pool').adapter.resolveModel('pool', 'X')
  eq('图文/声明只收文字时不报图片', (textOnlyInfo.inputModalities || []).join(','), 'text')
}

// 18c. 带图请求：只派给声明支持图片的成员；全池纯文字时明确报错且不冷却成员
{
  const sink = []
  const receiver = (label, window, inputs) => ({
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model,
      ...(window === undefined ? {} : { context: { contextWindow: window } }),
      ...(inputs === undefined ? {} : { inputModalities: inputs }),
    }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => { sink.push(label); return okInner(label).stream() },
    }),
    stream: () => { sink.push(label); return okInner(label).stream() },
  })
  const imageMessages = [{ role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'xx' } }] }]

  const mixed = await mountPlugin(
    { route: 'pool', model: 'X', declaredInputs: ['text', 'image'], members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: receiver('A', 200000, ['text']), b: receiver('B', 200000, ['text', 'image']) },
  )
  const mixedAdapter = mixed.registered.get('pool').adapter
  // 真实链路里 dsh 先 resolveModel 再 stream；这一步会把成员的容量读进来。
  await mixedAdapter.resolveModel('pool', 'X')
  sink.length = 0
  const mixedChunks = await collect(mixedAdapter.stream({ provider: 'pool', model: 'X', messages: imageMessages }))
  eq('图文请求/跳过纯文字成员，派给能收图的', textOf(mixedChunks), 'B')
  eq('图文请求/纯文字成员一次都没被调用', sink.join(','), 'B')

  // 纯文字的请求照旧从第 1 位开始
  sink.length = 0
  const textChunks = await collect(mixedAdapter.stream({ provider: 'pool', model: 'X', messages: [{ role: 'user', content: '你好' }] }))
  eq('纯文字请求/仍按优先级派给第 1 位', textOf(textChunks), 'A')
  eq('纯文字请求/只调用第 1 位', sink.join(','), 'A')

  // 容量未知的成员照旧放行（历史上就能收图，不能因为读不到元数据就拒绝）
  const unknown = await mountPlugin(
    { route: 'pool', model: 'X', declaredInputs: ['text', 'image'], members: [{ provider: 'a', model: 'm' }] },
    { a: receiver('A', undefined, undefined) },
  )
  await unknown.registered.get('pool').adapter.resolveModel('pool', 'X')
  sink.length = 0
  const unknownChunks = await collect(unknown.registered.get('pool').adapter.stream({ provider: 'pool', model: 'X', messages: imageMessages }))
  eq('图文请求/容量未知的成员照旧放行', textOf(unknownChunks), 'A')

  // 全池都是纯文字成员：带图请求明确报 UNSUPPORTED_CONTENT，且没有把任何成员打进冷却
  const plain = await mountPlugin(
    { route: 'pool', model: 'X', declaredInputs: ['text', 'image'], members: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }] },
    { a: receiver('A', 200000, ['text']), b: receiver('B', 200000, ['text']) },
  )
  const plainAdapter = plain.registered.get('pool').adapter
  await plainAdapter.resolveModel('pool', 'X')
  sink.length = 0
  const badChunks = await collect(plainAdapter.stream({ provider: 'pool', model: 'X', messages: imageMessages }))
  const badLast = badChunks.at(-1)
  eq('图文请求/全池不收图时以 finish 收尾', badLast.type, 'finish')
  eq('图文请求/错误码是 UNSUPPORTED_CONTENT', badLast.reason?.failure?.code, 'UNSUPPORTED_CONTENT')
  check('图文请求/没有调用任何成员', sink.length === 0, sink.join(','))
  check('图文请求/文案说清池里没有成员支持图片', /图片/.test(badLast.reason?.failure?.message ?? ''), badLast.reason?.failure?.message)
  eq('图文请求/只有这一条 finish，没有重试', badChunks.filter(c => c.type === 'finish').length, 1)
  const after = await plain.tools.find(t => t.name === 'llm_pool_list').execute({})
  const m0 = after.pools[0].members
  check('图文请求/成员没有被打进冷却', m0.every(m => m.cooling !== true && m.ready === true), JSON.stringify(m0.map(m => ({ ready: m.ready, cooling: m.cooling }))))
  // 同一个池发纯文字请求照常能用
  sink.length = 0
  const okChunks = await collect(plainAdapter.stream({ provider: 'pool', model: 'X', messages: [{ role: 'user', content: '文字' }] }))
  eq('图文请求/报错后池照常可用', textOf(okChunks), 'A')

  // 带图 + 已取消：照旧报 ABORTED，不冒充内容错误
  const aborted = await mountPlugin(
    { route: 'pool', model: 'X', declaredInputs: ['text', 'image'], members: [{ provider: 'a', model: 'm' }] },
    { a: receiver('A', 200000, ['text']) },
  )
  await aborted.registered.get('pool').adapter.resolveModel('pool', 'X')
  const controller = new AbortController()
  controller.abort()
  const abortedChunks = await collect(aborted.registered.get('pool').adapter.stream({ provider: 'pool', model: 'X', messages: imageMessages, signal: controller.signal }))
  eq('图文请求/已取消时仍报 ABORTED', abortedChunks.at(-1).reason?.failure?.code, 'ABORTED')
  eq('图文请求/已取消时 kind 是 aborted', abortedChunks.at(-1).reason?.kind, 'aborted')
}

// 18d. 声明的增删改：工具 / 复制池 / 重启读回
{
  const path = join(tmp, 'declare-roundtrip.json')
  const inner = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 1000000 }, inputModalities: ['text'] }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  }
  const first = await mountPlugin(
    { statePath: path, route: 'pool', displayName: '主池', model: 'DeepseekOGM', members: [{ provider: 'a', model: 'm' }] },
    { a: inner },
  )
  const edit = first.tools.find(t => t.name === 'llm_pool_edit')
  const edited = await edit.execute({ pool: 'pool', declaredContextWindow: 1000000, declaredInputs: ['text', 'image'] })
  check('声明工具/changed 里记了 declaration', edited.result.changed.includes('declaration'), edited.result.changed.join(','))
  const afterEdit = await first.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('声明工具/窗口写进去了', afterEdit.pools[0].declaredContextWindow, 1000000)
  eq('声明工具/输入类型写进去了', (afterEdit.pools[0].declaredInputs || []).join(','), 'text,image')
  eq('声明工具/立刻对外生效', (await first.registered.get('pool').adapter.resolveModel('pool', 'DeepseekOGM')).inputModalities.join(','), 'text,image')
  first.plugin.flush()
  const onDisk = JSON.parse(readFileSync(path, 'utf8')).pools.pool
  eq('声明落盘/窗口', onDisk.declaredContextWindow, 1000000)
  eq('声明落盘/输入类型', onDisk.declaredInputs.join(','), 'text,image')
  eq('声明落盘/调度默认按优先级存成 false', onDisk.rotation, false)
  first.dispose()

  // 重启：同一份状态文件重新装一遍，声明还在
  const second = await mountPlugin(
    { statePath: path, route: 'pool', displayName: '主池', model: 'DeepseekOGM', members: [{ provider: 'a', model: 'm' }] },
    { a: inner },
  )
  const reloaded = await second.tools.find(t => t.name === 'llm_pool_list').execute({})
  eq('声明重启/窗口读回来', reloaded.pools[0].declaredContextWindow, 1000000)
  eq('声明重启/输入类型读回来', (reloaded.pools[0].declaredInputs || []).join(','), 'text,image')
  eq('声明重启/对外仍报声明值', (await second.registered.get('pool').adapter.resolveModel('pool', 'DeepseekOGM')).inputModalities.join(','), 'text,image')

  // 复制池：声明和调度方式一起抄过去
  const edit2 = second.tools.find(t => t.name === 'llm_pool_edit')
  await edit2.execute({ pool: 'pool', rotation: true })
  const made = await second.tools.find(t => t.name === 'llm_pool_create').execute({ name: '副本', from: 'pool' })
  const list2 = await second.tools.find(t => t.name === 'llm_pool_list').execute({})
  const copy = list2.pools.find(pool => pool.route === made.route)
  eq('复制池/声明窗口跟着复制', copy?.declaredContextWindow, 1000000)
  eq('复制池/输入类型跟着复制', (copy?.declaredInputs || []).join(','), 'text,image')
  eq('复制池/轮流分流跟着复制', copy?.rotation, true)

  // 新建池（不从别的池复制）：默认按优先级
  const fresh = await mountPlugin({ route: 'pool', members: [{ provider: 'a', model: 'm' }] }, { a: inner })
  const created = await fresh.tools.find(t => t.name === 'llm_pool_create').execute({ name: '新的', members: [{ provider: 'a', model: 'm' }] })
  const list3 = await fresh.tools.find(t => t.name === 'llm_pool_list').execute({})
  const newPool = list3.pools.find(pool => pool.route === created.route)
  eq('新建池/默认按优先级（不是轮流分流）', newPool?.rotation, false)
  check('新建池/没有声明字段', newPool?.declaredContextWindow === undefined && newPool?.declaredInputs === undefined)

  // 清除声明：传 0 / 空数组 → 回到按成员推导
  const edit3 = second.tools.find(t => t.name === 'llm_pool_edit')
  await edit3.execute({ pool: 'pool', declaredContextWindow: 0, declaredInputs: [] })
  const cleared = await second.tools.find(t => t.name === 'llm_pool_list').execute({})
  const main = cleared.pools.find(pool => pool.route === 'pool')
  check('清除声明/窗口和输入类型都清掉了', main?.declaredContextWindow === undefined && main?.declaredInputs === undefined, JSON.stringify({ w: main?.declaredContextWindow, i: main?.declaredInputs }))
  eq('清除声明/回到按成员推导', main?.publicInfo?.source, 'derived')
  eq('清除声明/对外输入类型回到交集', (await second.registered.get('pool').adapter.resolveModel('pool', 'DeepseekOGM')).inputModalities.join(','), 'text')
  second.plugin.flush()
  const clearedDisk = JSON.parse(readFileSync(path, 'utf8')).pools.pool
  check('清除声明/盘上也不再带这两个字段', clearedDisk.declaredContextWindow === undefined && clearedDisk.declaredInputs === undefined)
  second.dispose()
}

// 18e. 管理页接口 POST /api/pool/declare：界面上的「应用声明」就走它
{
  const port = 4198
  const inner = {
    providerInfo: p => ({ id: p, name: p }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({
      provider, id: model, name: model, context: { contextWindow: 1000000 }, inputModalities: ['text'],
    }),
    prepareCall: async (provider, model) => ({ model: { provider, id: model, name: model }, stream: () => okInner('A').stream() }),
    stream: () => okInner('A').stream(),
  }
  const { dispose } = await mountPlugin(
    { route: 'pool', model: 'DeepseekOGM', members: [{ provider: 'a', model: 'm' }], panelPort: port, panelEnabled: true },
    { a: inner },
  )
  await new Promise(resolve => setTimeout(resolve, 300))
  const base = `http://127.0.0.1:${port}`
  const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const info0 = await (await fetch(`${base}/api/modelinfo`)).json()
  eq('声明接口/没声明前只报文字', (info0.resolved?.inputModalities || []).join(','), 'text')

  const set = await (await post('/api/pool/declare', { route: 'pool', contextWindow: 1000000, inputs: ['text', 'image'] })).json()
  eq('声明接口/设置成功', set.ok, true)
  eq('声明接口/返回声明窗口', set.result.declaredContextWindow, 1000000)
  eq('声明接口/返回实际对外窗口', set.result.publicInfo?.contextWindow, 1000000)
  eq('声明接口/返回输入类型', (set.result.publicInfo?.inputModalities || []).join(','), 'text,image')

  const stateJson = await (await fetch(`${base}/api/state`)).json()
  const pool = stateJson.pools[0]
  eq('声明接口/状态接口里看得见声明窗口', pool.declaredContextWindow, 1000000)
  eq('声明接口/状态接口里 publicInfo 来源是声明', pool.publicInfo?.source, 'declared')
  eq('声明接口/advertised 仍是那一个对外模型号', (stateJson.advertised?.pool || []).join(','), 'DeepseekOGM')

  const info1 = await (await fetch(`${base}/api/modelinfo`)).json()
  eq('声明接口/modelinfo 报 1M', info1.resolved?.context?.contextWindow, 1000000)
  eq('声明接口/modelinfo 的压缩判断用的是声明后的窗口', info1.compaction?.contextWindow, 1000000)
  eq('声明接口/modelinfo 报支持图片', (info1.resolved?.inputModalities || []).join(','), 'text,image')

  // 字符串形式的数字也认（界面输入框传上来就是字符串）
  const asText = await (await post('/api/pool/declare', { route: 'pool', contextWindow: '800000', inputs: ['text'] })).json()
  eq('声明接口/字符串数字认', asText.result?.declaredContextWindow, 800000)
  eq('声明接口/改成只收文字后不再报图片', (asText.result?.publicInfo?.inputModalities || []).join(','), 'text')

  // 坏值被拒，且不覆盖原来的声明
  const bad = await post('/api/pool/declare', { route: 'pool', contextWindow: '一百万' })
  eq('声明接口/坏窗口返回 400', bad.status, 400)
  const still = await (await fetch(`${base}/api/state`)).json()
  eq('声明接口/坏值不改掉已有声明', still.pools[0].declaredContextWindow, 800000)

  // 清除：空串 / 0 / 空数组 / null
  const cleared = await (await post('/api/pool/declare', { route: 'pool', contextWindow: '', inputs: [] })).json()
  eq('声明接口/清除成功', cleared.ok, true)
  check('声明接口/清除后不再有声明字段', cleared.result?.declaredContextWindow === undefined && cleared.result?.declaredInputs === undefined)
  eq('声明接口/清除后回到推导', cleared.result?.publicInfo?.source, 'derived')

  const missing = await post('/api/pool/declare', { route: '没有这个池', contextWindow: 1000 })
  eq('声明接口/池不存在返回 400', missing.status, 400)

  dispose()
  await new Promise(resolve => setTimeout(resolve, 100))
}

rmSync(tmp, { recursive: true, force: true })

// 17c. 请求还没派给任何成员就被取消，不能报成「额度用尽」
// 宿主关闭 / 用户按停止 / 上层超时都会 abort。把它报成 QUOTA + 503，上层会按
// 「配额用尽，过一会儿再来」退避重试，等于在关机流程里反复烧时间。必须是 ABORTED。
{
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: okInner('不该被调用') },
  )
  const controller = new AbortController()
  controller.abort()
  const chunks = await collect(registered.get('pool').adapter.stream({
    provider: 'pool', model: 'm', messages: [], signal: controller.signal,
  }))
  const last = chunks.at(-1)
  eq('取消/提前 abort 也以 finish 收尾', last.type, 'finish')
  // kind 必须是 aborted。DSH 的 adapterFailureChunk 对 signal 已中止 / code 为
  // ABORTED 一律收成 aborted，本适配器上面那条「已派出成员后被中止」也用 aborted。
  // 标成 error 会让这次取消在会话里记成一次真实失败，跟宿主约定不一致。
  eq('取消/收尾 kind 是 aborted 而不是 error', last.reason.kind, 'aborted')
  eq('取消/报 ABORTED 而不是 QUOTA', last.reason.failure.code, 'ABORTED')
  check('取消/不带 503 退避语义', last.reason.failure.status === undefined,
    `status=${JSON.stringify(last.reason.failure.status)}`)
  check('取消/没有 providerRetryAfterMs', last.reason.failure.providerRetryAfterMs === undefined,
    JSON.stringify(last.reason.failure))
  check('取消/文案说清是被取消', /取消/.test(last.reason.failure.message), last.reason.failure.message)
  dispose()
}

// 17d. 一个都没派出去时，不能说「其余没有匹配 model 的成员」
// 候选由 orderedMembers 排出，只按「停用 / 服务商已被删除」过滤，从不按 model 过滤。
// 那句话在 2026-12-17 的崩溃日志里是真的出现过（池里 4 个启用成员全都认得那个 model），
// 害人顺着错误方向查。这里把「全在冷却」的收尾文案钉死在这个判据上。
{
  const { registered, dispose } = await mountPlugin(
    { route: 'pool', members: [{ provider: 'a', model: 'm' }] },
    { a: failInner('QUOTA', '余额不足') },
  )
  const adapter = registered.get('pool').adapter
  await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const second = await collect(adapter.stream({ provider: 'pool', model: 'm', messages: [] }))
  const message = second.at(-1).reason.failure.message
  check('文案/全冷却时不再谎称「没有匹配 model 的成员」',
    !message.includes('没有匹配 model'), message)
  check('文案/全冷却时说清有几个在冷却', /\d+ 个在冷却/.test(message), message)
  dispose()
}

console.log(`\nPASS ${pass}  FAIL ${fail}`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const line of failures) console.log(`  - ${line}`)
  process.exit(1)
}
