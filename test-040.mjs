// 0.4.0 新增能力的断言：统计口径、失败容忍、一分钟错误率、最闲优先、24 小时直方。
// 单独一段，挂在 test.mjs 末尾之前由 import 直接执行，不依赖 test.mjs 里的私有工具。
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, resolveConfig } from './index.js'

let pass = 0
const failures = []
function check(name, ok, detail) {
  if (ok) { pass += 1; return }
  failures.push(detail === undefined ? name : `${name} — ${detail}`)
}
function eq(name, actual, expected) {
  check(name, Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected),
    `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`)
}

const tmp = mkdtempSync(join(tmpdir(), 'klp-040-'))
process.env.DSH_HOME = tmp

/** 造一个可控的内部适配器：按脚本依次给出成败。 */
function scriptedInner(script) {
  let index = 0
  return {
    providerInfo: provider => ({ id: provider, name: provider }),
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    stream() {
      const step = script[Math.min(index, script.length - 1)]
      index += 1
      return (async function* () {
        if (step === 'fail') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'boom' } } }
          return
        }
        await new Promise(resolve => setTimeout(resolve, step.delay ?? 0))
        yield { type: 'text-delta', index: 0, text: 'hi' }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 8 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

function mount(config, inners) {
  const registered = new Map()
  const ctx = {
    llm: {
      registration(provider) {
        const inner = inners[provider]
        if (inner === undefined) throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
        return { adapter: inner }
      },
      registerAdapter(routes, adapter) {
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
      listProviders: () => [...registered.keys()].map(id => ({ id, name: id })),
      listModels: async () => [],
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on() { return () => {} },
    effect(fn) { const it = fn(); it.next(); return () => {} },
    get(name) { return name === 'tools' ? { register() {} } : undefined },
    inject(_deps, cb) { cb(this) },
    tools: { register() {} },
  }
  const statePath = join(tmp, `state-${Math.random().toString(36).slice(2)}.json`)
  const plugin = apply(ctx, { panelEnabled: false, statePath, ...config })
  lastPlugin = plugin
  const groups = () => {
    try { return JSON.parse(readFileSync(statePath, 'utf8')).groups ?? {} } catch { return {} }
  }
  return { registered, groups, statePath, plugin }
}

const collect = async it => { const out = []; for await (const c of it) out.push(c); return out }
/**
 * 让出事件循环后**强制落盘**再读。
 *
 * 统计写入现在是合并的（一秒一次），纯粹的文件读取会读不到刚记上的那几笔。
 * 这不是测试放宽，而是这一版要验证的正是"合并写盘之后数据还在"。所以这里
 * 先 flush 再读，等价于用户在进程退出时的真实路径。
 */
let lastPlugin
const tap = async () => {
  await new Promise(resolve => setTimeout(resolve, 40))
  lastPlugin?.flush?.()
}

// ---- 1. 统计跨请求累加，不被成功/失败路径重建掉 ----
{
  const { registered, groups } = mount({
    pools: [{
      route: 'pool', model: 'M', rotation: false,
      members: [{ label: 'a1', provider: 'a', model: 'm' }],
    }],
  }, { a: scriptedInner(['ok', 'ok', 'ok']) })
  const adapter = registered.get('pool').adapter
  for (let i = 0; i < 3; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
    await tap()
  }
  const stats = groups()['pool\u0000a1']?.stats
  check('统计/三次都记上了', stats !== undefined)
  eq('统计/请求数累加到 3', stats?.requests, 3)
  eq('统计/输入累加到 30', stats?.input, 30)
  eq('统计/输出累加到 6', stats?.output, 6)
  eq('统计/缓存读累加到 24', stats?.cacheRead, 24)
  eq('统计/今日请求数也是 3', stats?.today?.requests, 3)
  eq('统计/连续三次成功后计数是 3', stats?.ok, 3)
  check('统计/直方里有一格', Object.keys(stats?.buckets ?? {}).length === 1,
    JSON.stringify(stats?.buckets))
  check('统计/直方记的是 30 输入', Object.values(stats?.buckets ?? {})[0]?.in === 30,
    JSON.stringify(stats?.buckets))
}

// ---- 2. 失败不清零统计，只累加失败原因 ----
{
  const { registered, groups } = mount({
    pools: [{
      route: 'pool', model: 'M', rotation: false,
      members: [{ label: 'a1', provider: 'a', model: 'm' }],
    }],
  }, { a: scriptedInner(['ok', 'ok', 'fail', 'fail', 'fail']) })
  const adapter = registered.get('pool').adapter
  for (let i = 0; i < 5; i += 1) {
    await collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
    await tap()
  }
  const entry = groups()['pool\u0000a1']
  eq('失败后/成功过的 token 还在', entry?.stats?.input, 20)
  check('失败后/失败计数在涨', (entry?.stats?.fail ?? 0) >= 1, JSON.stringify(entry?.stats?.fail))
  check('失败后/失败原因记了 transient', (entry?.stats?.causes?.transient ?? 0) >= 1,
    JSON.stringify(entry?.stats?.causes))
}

// ---- 3. 容忍次数：瞬时失败前两次不冷却，第三次才停 ----
{
  const { registered, groups } = mount({
    pools: [{
      route: 'pool', model: 'M', rotation: false,
      members: [
        { label: 'a1', provider: 'a', model: 'm' },
        { label: 'b1', provider: 'b', model: 'm' },
      ],
    }],
    allowedFails: { transient: 2, other: 0, quota: 0, auth: 0, config: 0, rateLimit: 0, weekly: 0, window: 0 },
    errorRateThreshold: 1,
  }, { a: scriptedInner(['fail', 'fail', 'fail', 'fail']), b: scriptedInner(['ok']) })
  const adapter = registered.get('pool').adapter
  // 第一次失败：还在容忍内，不冷却 —— 下一次请求应该又轮到 a
  await collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
  await tap()
  check('容忍/第一次失败不进冷却', groups()['pool\u0000a1']?.blockedUntil === undefined,
    JSON.stringify(groups()['pool\u0000a1']))
  await collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
  await tap()
  check('容忍/第二次失败还不进冷却', groups()['pool\u0000a1']?.blockedUntil === undefined,
    JSON.stringify(groups()['pool\u0000a1']))
  await collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
  await tap()
  check('容忍/第三次失败才进冷却', typeof groups()['pool\u0000a1']?.blockedUntil === 'number',
    JSON.stringify(groups()['pool\u0000a1']))
}

// ---- 4. 额度类不容忍：第一次就停 ----
{
  const { registered, groups } = mount({
    pools: [{
      route: 'pool', model: 'M', rotation: false,
      members: [{ label: 'a1', provider: 'a', model: 'm' }],
    }],
  }, {
    a: (() => {
      const inner = scriptedInner(['ok'])
      return {
        providerInfo: p => ({ id: p, name: p }),
        async resolveModel(p, m) { return { provider: p, id: m, name: m } },
        stream: () => (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '余额不足' } } }
        })(),
      }
    })(),
  })
  await collect(registered.get('pool').adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
  await tap()
  check('额度/第一次就进冷却', typeof groups()['pool\u0000a1']?.blockedUntil === 'number',
    JSON.stringify(groups()['pool\u0000a1']))
}

// ---- 5. 并发时挑最闲的那条线 ----
{
  const slow = {
    providerInfo: p => ({ id: p, name: p }),
    async resolveModel(p, m) { return { provider: p, id: m, name: m } },
    stream() {
      return (async function* () {
        await new Promise(resolve => setTimeout(resolve, 120))
        yield { type: 'text-delta', index: 0, text: 'x' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const { registered } = mount({
    pools: [{
      route: 'pool', model: 'M', rotation: false,
      members: [
        { label: 'a1', provider: 'a', model: 'm' },
        { label: 'b1', provider: 'b', model: 'm' },
      ],
    }],
  }, { a: slow, b: slow })
  const adapter = registered.get('pool').adapter
  // 两个请求同时发起：第一个占住 a1，第二个应该落到 b1，而不是排队等 a1。
  const first = collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
  await new Promise(resolve => setTimeout(resolve, 20))
  const second = collect(adapter.stream({ provider: 'pool', model: 'M', messages: [] }))
  const started = Date.now()
  await Promise.all([first, second])
  const elapsed = Date.now() - started
  check('最闲优先/两个并发是并行跑的，不是排队', elapsed < 200, `用了 ${elapsed}ms`)
}

// ---- 6. 配置解析：新字段有合理默认 ----
{
  const config = resolveConfig({ pools: [{ route: 'p', members: [{ provider: 'a', model: 'm' }] }] })
  eq('配置/默认开最闲优先', config.leastBusy, true)
  eq('配置/默认不开延迟优先', config.preferFast, false)
  eq('配置/瞬时容忍 2 次', config.allowedFails.transient, 2)
  eq('配置/额度不容忍', config.allowedFails.quota, 0)
  eq('配置/鉴权不容忍', config.allowedFails.auth, 0)
  eq('配置/默认错误率阈值 0.6', config.errorRateThreshold, 0.6)
  const custom = resolveConfig({
    pools: [{ route: 'p', members: [{ provider: 'a', model: 'm' }] }],
    allowedFails: { transient: 5, quota: 3 },
    errorRateThreshold: 0.9,
    preferFast: true,
    leastBusy: false,
  })
  eq('配置/自定义瞬时容忍', custom.allowedFails.transient, 5)
  eq('配置/自定义额度容忍', custom.allowedFails.quota, 3)
  eq('配置/自定义阈值', custom.errorRateThreshold, 0.9)
  eq('配置/自定义延迟优先', custom.preferFast, true)
  eq('配置/自定义关最闲', custom.leastBusy, false)
  // 越界的阈值要夹回 0～1，不能让一个 5 把所有线都判死
  eq('配置/阈值上限夹到 1', resolveConfig({ errorRateThreshold: 5 }).errorRateThreshold, 1)
  eq('配置/阈值下限夹到 0', resolveConfig({ errorRateThreshold: -1 }).errorRateThreshold, 0)
}

console.log(`\nPASS ${pass}  FAIL ${failures.length}`)
if (failures.length > 0) {
  console.log('\n失败明细：')
  for (const item of failures) console.log(`  - ${item}`)
  process.exit(1)
}
