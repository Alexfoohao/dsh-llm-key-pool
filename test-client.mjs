import { readFileSync } from 'node:fs'
// 客户端插件离线自测：不打开浏览器，用最小的 React 运行时把 client.js 真跑一遍。
// 跑法：$env:ELECTRON_RUN_AS_NODE=1; & "H:\Apps\Deepseek\DeepSeek Harness.exe" test-client.mjs
//
// 验证：
//   1. 模块以正确的 id 注册进 window.__ModuleLoader__
//   2. factory 返回 { inject: ['slots'], apply }
//   3. apply 注册到 settings.models.footer（DSH 模型设置页的官方插槽）
//   4. 卡片默认收起，点箭头才展开成员表
//   5. 成员显示冷却剩余、容量（上下文/输出/输入）、成功失败次数
//   6. 服务商被删掉的成员显示成「服务商已删除」，并能一键清理
//   7. 点「复制」「停用」「清理」都真的发 POST；接口挂了给提示不白屏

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

const settle = () => new Promise(resolve => setTimeout(resolve, 25))

// ---------- 最小 React 运行时 ----------

const frames = new Map()
let frame = null

function useFrame(id) {
  if (!frames.has(id)) frames.set(id, { hooks: [], cursor: 0 })
  const entry = frames.get(id)
  entry.cursor = 0
  return entry
}

const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) }
  },
  useState(initial) {
    const entry = frame
    const index = entry.cursor
    entry.cursor += 1
    if (index >= entry.hooks.length) entry.hooks[index] = typeof initial === 'function' ? initial() : initial
    return [entry.hooks[index], (value) => {
      entry.hooks[index] = typeof value === 'function' ? value(entry.hooks[index]) : value
    }]
  },
  useEffect(fn) {
    const index = frame.cursor
    frame.cursor += 1
    if (index >= frame.hooks.length) {
      frame.hooks[index] = true
      const cleanup = fn()
      frame.hooks[index] = typeof cleanup === 'function' ? cleanup : true
    }
  },
  useCallback(fn) {
    frame.cursor += 1
    return fn
  },
  // 只要「跨渲染保留同一个对象」这一点，够 useDraft 用了。
  useRef(initial) {
    const entry = frame
    const index = entry.cursor
    entry.cursor += 1
    if (index >= entry.hooks.length) entry.hooks[index] = { current: initial }
    return entry.hooks[index]
  },
  useMemo(fn) {
    frame.cursor += 1
    return fn()
  },
}

/** 把元素树展开成只含宿主节点与文本的树；函数组件按 (位置+key) 分帧保存状态。 */
function expand(node, key) {
  if (node === null || node === undefined || node === false || node === true) return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child, index) => expand(child, `${key}.${index}`)).filter(child => child !== null)

  if (typeof node.type === 'function') {
    const instanceKey = `${key}|${node.type.name || 'anon'}|${node.props.key ?? ''}`
    const previous = frame
    frame = useFrame(instanceKey)
    let produced
    try {
      produced = node.type(node.props)
    } finally {
      frame = previous
    }
    return expand(produced, `${instanceKey}*`)
  }

  return {
    type: node.type,
    props: node.props,
    children: expand(node.children, key).filter(child => child !== null),
  }
}

function render(Component) {
  return expand({ type: Component, props: {}, children: [] }, 'root')
}

function textsOf(tree) {
  const out = []
  ;(function walk(node) {
    if (node === null || node === undefined) return
    if (typeof node === 'string') { out.push(node); return }
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    walk(node.children)
  })(tree)
  return out
}

function findAll(tree, predicate) {
  const out = []
  ;(function walk(node) {
    if (node === null || node === undefined) return
    if (typeof node === 'string') return
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (predicate(node)) out.push(node)
    walk(node.children)
  })(tree)
  return out
}

const buttonText = node => textsOf(node.children).join('')
const findButton = (tree, label) => findAll(tree, node => node.type === 'button' && buttonText(node) === label)[0]
const startsWithButton = (tree, prefix) => findAll(tree, node => node.type === 'button' && buttonText(node).startsWith(prefix))[0]

// ---------- 环境 ----------

let loads = null
globalThis.window = { __ModuleLoader__: { load(definition) { loads = definition } } }
// 最小 document 桩：右键菜单开着时会挂 mousedown / scroll 监听来收起，
// 没有它这段副作用会抛错，把后面的用例全带偏。
const listeners = []
globalThis.document = {
  addEventListener(type, fn) { listeners.push([type, fn]) },
  removeEventListener(type, fn) {
    const at = listeners.findIndex(item => item[0] === type && item[1] === fn)
    if (at >= 0) listeners.splice(at, 1)
  },
  querySelector() { return null },
  activeElement: null,
}
const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => 0
globalThis.confirm = () => true
globalThis.prompt = () => '副本池'

const state = {
  ok: true,
  panelPort: 4111,
  tools: ['llm_pool_list', 'llm_pool_status', 'llm_pool_reset', 'llm_pool_create', 'llm_pool_edit'],
  registered: ['pool'],
  blocked: [],
  pools: [
    {
      route: 'pool',
      displayName: '号池 1',
      model: 'deepseek-v4.1-flash',
      shareCooldown: false,
      registered: true,
      readyCount: 1,
      coolingCount: 1,
      deadCount: 1,
      nextRecoverySeconds: 3120,
      reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }], defaultEffort: 'low' },
      members: [
        {
          label: 'open-design-foooolare', provider: 'open-design-foooolare', model: 'deepseek-v4.1-flash',
          enabled: true, available: true, cooling: false, ready: true, okCount: 3, failCount: 0,
          // 用量样本：入 12000 + 缓存读 48000 = 60000 输入，出 3000；
          // 缓存率 48000/60000 = 80%；首字 820ms；吐 3000 token 用 2.4s = 1250 tok/s。
          usage: {
            input: 12000, output: 3000, cacheRead: 48000, cacheWrite: 0,
            requests: 3, firstChunkMs: 820, decodeMs: 2400, decodeTokens: 3000,
          },
          reasoningEfforts: ['low', 'medium'], reasoningEffort: 'low',
          capacity: { contextWindow: 1048576, maxTokens: 8192, input: ['text', 'image'] },
        },
        {
          label: 'open-design', provider: 'open-design', model: 'deepseek-v4.1-flash',
          enabled: true, available: true, cooling: true, coolingSecondsLeft: 3120, lastKind: 'quota', ready: false,
          okCount: 0, failCount: 1, lastMessage: 'insufficient_balance coding_plan_exhausted',
          capacity: { contextWindow: 1048576, input: ['text', 'image'] },
        },
        {
          label: 'linerouter', provider: 'linerouter', model: 'deepseek-v4.1-flash',
          enabled: true, available: false, cooling: false, ready: false, okCount: 0, failCount: 0,
        },
        // 半开：冷却到期但此前被撞回来过 2 次。界面要如实显示"待观察"，不能报"可用"。
        {
          label: 'halfopen-one', provider: 'halfopen-one', model: 'deepseek-v4.1-flash',
          enabled: true, available: true, cooling: false, halfOpen: true, probeFails: 2, ready: false,
          okCount: 1, failCount: 2, weight: 2,
        },
      ],
    },
    {
      route: 'pool-2',
      displayName: '备用池',
      model: 'BackupOGM',
      shell: 'pool',
      shellTitle: '号池 1',
      shareCooldown: false,
      registered: true,
      readyCount: 1,
      coolingCount: 0,
      deadCount: 0,
      nextRecoverySeconds: null,
      members: [
        {
          label: 'doubao', provider: 'doubao', model: 'doubao-seed-evolving',
          enabled: true, available: true, cooling: false, ready: true, okCount: 0, failCount: 0,
          capacity: { contextWindow: 1000000, input: ['text', 'image'] },
        },
      ],
    },
  ],
}

const candidates = {
  ok: true,
  providers: [
    { route: 'open-design-foooolare', name: 'open-design-foooolare', models: [{ id: 'deepseek-v4.1-flash', contextWindow: 1048576 }] },
    { route: 'bb-api', name: '贝贝', models: [{ id: 'gpt-6.2-sol' }] },
  ],
}

const calls = []
globalThis.fetch = async (url, options) => {
  calls.push({ url, method: options?.method ?? 'GET', body: options?.body })
  const path = String(url).replace('http://127.0.0.1:4111', '')
  const payload = path === '/api/state' ? state : path === '/api/candidates' ? candidates : { ok: true, result: {} }
  return { status: 200, json: async () => payload }
}

// ---------- 跑 ----------

await import('./client.js')

check('注册了模块', loads !== null)
eq('模块 id 是包名', loads.id, 'dsh-llm-key-pool')

const mod = loads.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})

eq('inject 只声明 slots', (mod.inject || []).join(','), 'slots')
eq('apply 是函数', typeof mod.apply, 'function')

const registered = []
const injected = []
mod.apply({
  slots: {
    inject(name, callback) {
      injected.push(name)
      callback()
      return () => {}
    },
    register(options, Component) {
      registered.push({ options, Component })
      return () => {}
    },
  },
})

// 两处都注册：DSH 原生「模型」页底部的官方座位，以及独立设置分区（DS Bot 里靠它露面）。
eq('inject 了两个插槽', injected.join(','), 'settings.models.footer,settings.section')
eq('注册了两个插槽', registered.length, 2)
eq('第一个插槽名正确', registered[0].options.name, 'settings.models.footer')
eq('第一个插槽 id 正确', registered[0].options.id, 'llm-key-pool')
eq('第二个插槽名正确', registered[1].options.name, 'settings.section')
eq('第二个插槽 id 正确', registered[1].options.id, 'llm-key-pool')
eq('第二个插槽标签是「号池」', registered[1].options.label(), '号池')
eq('组件是函数', typeof registered[0].Component, 'function')

const Component = registered[0].Component
render(Component)
await settle()
let tree = render(Component)

// ---- 收起状态 ----
const collapsed = textsOf(tree).join(' ')
check('渲染出「号池（自动切换）」', collapsed.includes('号池（自动切换）'), collapsed.slice(0, 160))
check('读到号池数量', collapsed.includes('2 个号池'), collapsed.slice(0, 160))
check('同壳子的池归到一组', collapsed.includes('2 个小池'), collapsed.slice(0, 260))
check('两个池各有一张卡', findAll(tree, node => node.type === 'button' && buttonText(node) === '复制').length === 2)
check('概要里有可用数', collapsed.includes('1 可用'), collapsed.slice(0, 220))
check('概要里有冷却数', collapsed.includes('1 冷却'), collapsed.slice(0, 220))
check('概要里单独列出待观察数', collapsed.includes('1 待观察'), collapsed.slice(0, 220))
check('概要里有已删除数', collapsed.includes('1 已删除'), collapsed.slice(0, 240))
check('概要里有最近恢复时间', collapsed.includes('52 分'), collapsed.slice(0, 260))
check('概要里露出对外唯一模型号', collapsed.includes('deepseek-v4.1-flash'), collapsed.slice(0, 300))
check('收起时提醒有失效成员', collapsed.includes('指向已经被删掉的服务商'), collapsed.slice(0, 300))
const nameInputs = findAll(tree, node => node.type === 'input' && typeof node.props.value === 'string')
check('池名显示在可编辑输入框里', nameInputs.some(input => input.props.value === '号池 1'), nameInputs.map(i => i.props.value).join(','))
check('收起时不渲染成员表', findAll(tree, node => node.type === 'table').length === 0)
check('收起时没有成员按钮', findButton(tree, '停用') === undefined)

// ---- 展开 ----
const expandButton = findButton(tree, '▸')
check('有展开箭头', expandButton !== undefined)
expandButton.props.onClick()
await settle()
tree = render(Component)

const expanded = textsOf(tree).join(' ')
check('展开后渲染成员卡片容器', findAll(tree, node => node.type === 'div' && node.props?.className === 'klp-members').length === 1)
check('每个服务商一张卡片', findAll(tree, node => node.type === 'div' && typeof node.props?.className === 'string' && node.props.className.split(' ').includes('klp-member')).length === state.pools[0].members.length)
check('展开后能看到成员', expanded.includes('open-design-foooolare'), expanded.slice(0, 400))
check('冷却显示剩余时间', expanded.includes('52 分'), expanded.slice(0, 400))
// 容量（上下文窗口 / 输出 / 输入类型）不再占版面，收进成员名的悬停。
const memberNameTitles = findAll(tree, node => typeof node.props?.className === 'string'
  && node.props.className.split(' ').includes('klp-member-name')).map(node => String(node.props.title ?? '')).join('\n')
check('悬停里能看到上下文与输出', memberNameTitles.includes('上下文 1M') && memberNameTitles.includes('输出 8K'), memberNameTitles.slice(0, 500))
check('悬停里能看到输入类型', memberNameTitles.includes('文本/图片'), memberNameTitles.slice(0, 500))
check('悬停里能看到服务商与模型', memberNameTitles.includes('open-design-foooolare / '), memberNameTitles.slice(0, 500))
check('卡片正文不再重复容量', !expanded.includes('上下文 1M'), expanded.slice(0, 500))
// 统计行只留四项：冷缺（在状态那行）、消耗 token、延迟、缓存率。
// 入出明细、吐字速度、成功/失败次数都进悬停提示，不占正文。
const usageNode = findAll(tree, node => typeof node.props?.title === 'string' && node.props.title.includes('3 次成功'))[0]
check('成功次数进悬停提示', usageNode !== undefined)
check('统计显示消耗 token', expanded.includes('消耗 61.5K'), expanded.slice(0, 600))
check('统计显示缓存率', expanded.includes('缓存 80%'), expanded.slice(0, 600))
check('统计显示首字延迟', expanded.includes('首字 0.8s'), expanded.slice(0, 600))
check('正文不再塞入出明细', !expanded.includes('入 58.6K'), expanded.slice(0, 600))
check('正文不再塞吐字速度', !expanded.includes('tok/s'), expanded.slice(0, 600))
if (usageNode !== undefined) {
  check('悬停提示里有入出明细', usageNode.props.title.includes('入 58.6K / 出 2.9K'), usageNode.props.title)
  check('悬停提示里有吐字速度', usageNode.props.title.includes('1250 tok/s'), usageNode.props.title)
}
check('没有用量时不写 0', !expanded.includes('消耗 0'), expanded.slice(0, 600))
// 上游原文不再占一行：状态里已经是人话（额度用尽），原文留在状态/统计的悬停里。
check('失败原因是人话', expanded.includes('额度用尽'), expanded.slice(0, 600))
const hoverAll = findAll(tree, node => typeof node.props?.title === 'string')
  .map(node => node.props.title).join('\n')
check('上游原文留在悬停里', hoverAll.includes('insufficient_balance') || hoverAll.includes('quota'), hoverAll.slice(0, 800))
check('被删的服务商标出来', expanded.includes('服务商已删除'), expanded.slice(0, 600))
check('找到收起箭头', findButton(tree, '▾') !== undefined)

// 拖动排序：成员卡和池卡都该是 draggable，并且挂上了拖拽处理
const draggableRows = findAll(tree, node => node.type === 'div' && node.props?.draggable === true
  && typeof node.props?.className === 'string' && node.props.className.split(' ').includes('klp-member'))
check('成员卡可拖', draggableRows.length === state.pools[0].members.length, `draggable member = ${draggableRows.length}`)
check('成员卡有 dragstart', draggableRows.every(node => typeof node.props.onDragStart === 'function'))
const draggableCards = findAll(tree, node => node.type === 'div' && node.props?.draggable === true)
check('池卡可拖', draggableCards.length >= 2, `draggable div = ${draggableCards.length}`)
if (draggableRows.length > 0) {
  // 拖第一行到第三行下半区：应该调 move-to，把 a1 挪到末位。
  const callsBefore = calls.length
  draggableRows[0].props.onDragStart({
    target: { closest: () => null }, stopPropagation: () => {}, dataTransfer: { setData: () => {} },
  })
  const third = draggableRows[2]
  const rect = { top: 0, height: 40 }
  third.props.onDragOver({
    preventDefault: () => {}, stopPropagation: () => {},
    clientY: 39, currentTarget: { getBoundingClientRect: () => rect },
  })
  await third.props.onDrop({
    preventDefault: () => {}, stopPropagation: () => {},
    clientY: 39, currentTarget: { getBoundingClientRect: () => rect },
  })
  const moveCall = calls.slice(callsBefore).find(call => String(call.url).includes('/api/member/move-to'))
  check('拖动后调了 move-to', moveCall !== undefined)
  if (moveCall !== undefined) {
    const body = JSON.parse(moveCall.body)
    check('move-to 带上被拖的成员', body.label === 'open-design-foooolare', moveCall.body)
    check('move-to 算对了目标位置', body.to === 2, moveCall.body)
  }
}

// 对外模型号可改：展开后有个输入框带着当前号
const modelInput = findAll(tree, node => node.type === 'input' && node.props.value === 'deepseek-v4.1-flash')[0]
check('展开后有对外模型号的输入框', modelInput !== undefined, findAll(tree, node => node.type === 'input').map(i => String(i.props.value)).join(','))
if (modelInput !== undefined) {
  modelInput.props.onChange({ target: { value: 'my-model' } })
  tree = render(Component)
  const saveButton = findButton(tree, '保存')
  check('改名后出现可用的「保存」按钮', saveButton !== undefined && saveButton.props.disabled === false)
  if (saveButton !== undefined) {
    saveButton.props.onClick()
    await settle()
    const post = calls.filter(c => c.url.endsWith('/api/pool/model') && c.method === 'POST').at(-1)
    check('保存发了 POST /api/pool/model', post !== undefined)
    if (post !== undefined) eq('带上新的模型号', JSON.parse(post.body).model, 'my-model')
  }
}

// ---- 操作要真的发 POST ----
const toggleButton = findButton(tree, '停用')
check('找得到成员「停用」按钮', toggleButton !== undefined)
if (toggleButton !== undefined) {
  toggleButton.props.onClick()
  await settle()
  const post = calls.filter(c => c.url.endsWith('/api/member/toggle') && c.method === 'POST').at(-1)
  check('停用发了 POST /api/member/toggle', post !== undefined)
  if (post !== undefined) {
    const body = JSON.parse(post.body)
    eq('停用带成员标签', body.label, 'open-design-foooolare')
    eq('停用把 enabled 置假', body.enabled, false)
  }
}

tree = render(Component)
const pruneButton = startsWithButton(tree, '清理 1 个失效成员')
check('有「清理失效成员」按钮', pruneButton !== undefined, textsOf(tree).slice(0, 300).join(' | '))
if (pruneButton !== undefined) {
  pruneButton.props.onClick()
  await settle()
  const post = calls.filter(c => c.url.endsWith('/api/pool/prune') && c.method === 'POST').at(-1)
  check('清理发了 POST /api/pool/prune', post !== undefined)
  if (post !== undefined) eq('清理带上池路由', JSON.parse(post.body).route, 'pool')
}

tree = render(Component)
const copyButton = findButton(tree, '复制')
check('找得到「复制」按钮', copyButton !== undefined)
if (copyButton !== undefined) {
  copyButton.props.onClick()
  await settle()
  const post = calls.filter(c => c.url.endsWith('/api/pool/create') && c.method === 'POST').at(-1)
  check('复制发了 POST /api/pool/create', post !== undefined)
  if (post !== undefined) eq('复制用当前池当来源', JSON.parse(post.body).from, 'pool')
}

// ---- 思考档位 ----
check('卡片头显示池支持的档位', expanded.includes('思考 low/medium'), expanded.slice(0, 400))
const effortSelects = findAll(tree, node => node.type === 'select' && node.props.value === 'low')
check('成员行有档位下拉且选中当前档位', effortSelects.length >= 1, findAll(tree, node => node.type === 'select').map(s => String(s.props.value)).join(','))
if (effortSelects.length > 0) {
  const options = findAll(effortSelects[0], node => node.type === 'option').map(option => option.props.value)
  check('档位下拉有「跟随」和档位项', options.includes('') && options.includes('medium'), options.join(','))
  effortSelects[0].props.onChange({ target: { value: 'medium' } })
  await settle()
  const post = calls.filter(c => c.url.endsWith('/api/member/reasoning') && c.method === 'POST').at(-1)
  check('改档位发了 POST /api/member/reasoning', post !== undefined)
  if (post !== undefined) {
    const body = JSON.parse(post.body)
    eq('带上成员标签', body.label, 'open-design-foooolare')
    eq('带上新档位', body.reasoningEffort, 'medium')
  }
}

// ---- 优先级（1 最优先；改数字等于重排成员位置）----
{
  const prioritySelects = findAll(tree, node => node.type === 'select'
    && typeof node.props['aria-label'] === 'string'
    && node.props['aria-label'].includes('优先级'))
  check('每个成员都有优先级下拉', prioritySelects.length === state.pools[0].members.length,
    `实际 ${prioritySelects.length}`)
  // 优先级就是位置 + 1：第 1 行回显 1、第 2 行回显 2。
  const shown = prioritySelects.map(node => String(node.props.value))
  check('优先级按成员顺序回显 1,2,3', shown.join(',') === state.pools[0].members
    .map((_, i) => String(i + 1)).join(','), shown.join(','))
  const target = prioritySelects[0]
  if (target !== undefined) {
    const options = findAll(target, node => node.type === 'option').map(option => option.props.value)
    check('优先级下拉的档数等于成员数', options.length === state.pools[0].members.length, options.join(','))
    target.props.onChange({ target: { value: '3' } })
    await settle()
    const post = calls.filter(c => c.url.endsWith('/api/member/priority') && c.method === 'POST').at(-1)
    check('改优先级发了 POST /api/member/priority', post !== undefined)
    if (post !== undefined) {
      const body = JSON.parse(post.body)
      eq('优先级请求带池路由', body.route, 'pool')
      eq('优先级请求带成员标签', body.label, 'open-design-foooolare')
      eq('优先级按数字发出去', body.priority, 3)
    }
  }
}

// ---- 调度方式（默认按优先级，可切轮流分流）----
{
  const toggle = findAll(tree, node => node.type === 'button'
    && /^调度：/.test(buttonText(node)))[0]
  check('池卡片上有调度方式按钮', toggle !== undefined)
  if (toggle !== undefined) {
    check('默认显示「按优先级」', buttonText(toggle).includes('按优先级'), buttonText(toggle))
    toggle.props.onClick()
    await settle()
    const post = calls.filter(c => c.url.endsWith('/api/pool/rotation') && c.method === 'POST').at(-1)
    check('切调度发了 POST /api/pool/rotation', post !== undefined)
    if (post !== undefined) {
      const body = JSON.parse(post.body)
      eq('切调度带池路由', body.route, 'pool')
      eq('切成轮流分流', body.rotation, true)
    }
  }
}

// ---- 卡片头布局：身份一行、状态与操作一行，不许挤成一团 ----
// 起因：头部曾经是一个 flex-wrap 容器，7 个胶囊与 7 个按钮混在一层，换行后
// 摘要独占一行贴左、按钮组独占一行贴右，中间空出一大块，看着像布局塌了。
{
  const headEl = findAll(tree, node => typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('klp-card-head'))[0]
  check('卡片头是一个容器', headEl !== undefined)
  const idRow = findAll(tree, node => typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('klp-card-id'))[0]
  const bar = findAll(tree, node => typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('klp-card-bar'))[0]
  check('卡片头分身份行', idRow !== undefined)
  check('卡片头分状态操作行', bar !== undefined)
  if (bar !== undefined) {
    // 摘要和按钮组必须是同一行的两个子节点，不能各自被挤到独立一行。
    const sum = findAll(bar, node => typeof node.props?.className === 'string'
      && node.props.className.includes('klp-card-sum'))[0]
    const acts = findAll(bar, node => typeof node.props?.className === 'string'
      && node.props.className.split(' ').includes('klp-head-acts'))[0]
    check('状态与操作在同一行', sum !== undefined && acts !== undefined)
  }
  // 常用动作常驻，其余收进「⋯」：按钮一多就折行，折行就出空白。
  const more = findAll(tree, node => node.type === 'button' && buttonText(node) === '⋯')[0]
  check('有「⋯」收起次要动作', more !== undefined)
  check('常驻按钮里仍有调度切换', startsWithButton(tree, '调度：') !== undefined)
  // 次要动作默认不占版面。
  check('默认不铺开上移下移', findButton(tree, '上移') === undefined)
  if (more !== undefined) {
    more.props.onClick()
    await settle()
    tree = render(Component)
    check('展开「⋯」后出现上移', findButton(tree, '上移') !== undefined)
    check('展开「⋯」后出现清冷却', findButton(tree, '清冷却') !== undefined)
    check('展开「⋯」后出现冷却记账', startsWithButton(tree, '冷却：') !== undefined)
    // 收回去，后面断言还在原状态下跑。
    const more2 = findAll(tree, node => node.type === 'button' && buttonText(node) === '⋯')[0]
    if (more2 !== undefined) more2.props.onClick()
    await settle()
    tree = render(Component)
  }
}

// ---- 半开状态 ----
check('半开成员显示「待观察」而不是「可用」', expanded.includes('待观察'), expanded.slice(0, 500))
check('半开成员显示已试次数', expanded.includes('已试 2 次'), expanded.slice(0, 500))

// ---- 手动检测 ----
tree = render(Component)
const probeButtons = findAll(tree, node => node.type === 'button' && buttonText(node) === '检测')
check('展开后每个成员都有检测按钮', probeButtons.length === state.pools[0].members.length, `实际 ${probeButtons.length}`)
const probeButton = findButton(tree, '检测')
if (probeButton !== undefined) {
  probeButton.props.onClick()
  await settle()
  const post = calls.filter(c => c.url.endsWith('/api/member/probe') && c.method === 'POST').at(-1)
  check('检测发了 POST /api/member/probe', post !== undefined)
  if (post !== undefined) {
    const body = JSON.parse(post.body)
    eq('检测带池路由', body.route, 'pool')
    eq('检测带成员标签', body.label, 'open-design-foooolare')
    eq('检测强制绕过节流窗', body.force, true)
  }
}

// 检测结论：通过的结论不再占版面，进「检测」按钮的悬停；只有异常（推理未生效、
// 探不通）才在卡片上冒出来占一行。三态仍然都能读到，只是收进了该在的地方。
state.pools[0].members[0].probe = {
  status: 'ok', at: Date.now(), elapsedMs: 1234, effort: 'medium', reasoning: 'observed', reasoningChars: 42, sample: 'pong',
}
state.pools[0].members[1].probe = {
  status: 'ok', at: Date.now(), elapsedMs: 900, effort: 'high', reasoning: 'silent',
}
state.pools[0].members[2].probe = {
  status: 'ok', at: Date.now(), elapsedMs: 700, reasoning: 'not-applicable',
}
tree = render(Component)
const titleAll = findAll(tree, node => typeof node.props?.title === 'string')
  .map(node => node.props.title).join('\n')
check('推理确实开着时在悬停里明说「推理已开」', titleAll.includes('推理已开'), titleAll.slice(0, 600))
check('回了思考内容的那条也说清楚', titleAll.includes('推理已开') && titleAll.includes('medium'), titleAll.slice(0, 600))
// 「推理未生效」是需要提醒的结论，直接显示在卡片上。
const probeTextAll = textsOf(tree).join(' ')
check('推理未生效直接显示在卡片上', probeTextAll.includes('推理未生效'), probeTextAll.slice(0, 600))
// 「不涉及推理」不算异常（成员行的思考档本来就显示 —），收进悬停即可。
check('不涉及推理在悬停里', titleAll.includes('不涉及推理'), titleAll.slice(0, 800))
check('检测结论仍留在数据里', state.pools[0].members[0].probe.status === 'ok')

// 检测失败也要说清楚失败原因和当时试的档位
state.pools[0].members[1].probe = {
  status: 'fail', at: Date.now(), kind: 'quota', code: 'QUOTA', message: '还是用尽', effort: 'medium',
}
tree = render(Component)
const failText = textsOf(tree).join(' ')
check('检测失败写出来', failText.includes('检测失败'), failText.slice(0, 600))
check('失败原因翻成人话', failText.includes('额度用尽'), failText.slice(0, 600))
check('失败也记下试过的档位', failText.includes('medium'), failText.slice(0, 600))

// ---- 服务商下拉 ----
const selects = findAll(tree, node => node.type === 'select')
check('有服务商与模型下拉', selects.length >= 2, `实际 ${selects.length}`)
const providerSelect = selects.find(node => {
  const options = findAll(node, item => item.type === 'option').map(option => option.props.value)
  return options.includes('bb-api')
})
check('找到服务商下拉', providerSelect !== undefined)
if (providerSelect !== undefined) {
  const options = findAll(providerSelect, node => node.type === 'option').map(option => option.props.value)
  check('服务商下拉不含号池自己', !options.includes('pool'), options.join(','))
}

// ---- 右键菜单：真渲染一遍（作用域错会在这里炸）----
// 只扫源码抓不到「会员编辑条定义在成员 map 里、菜单在 map 外面引用」这种作用域错：
// 一点右键就抛 ReferenceError，React 把整棵设置页卸载，用户看到的就是「右键黑屏」。
// 这里真开一次菜单、真读一次树；读完把菜单收掉，状态不带给后面的用例。
{
  globalThis.window.innerWidth = 1200
  globalThis.window.innerHeight = 800
  const memberCards = t => findAll(t, node => node.type === 'div' && typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('klp-member'))
  let base = render(Component)
  for (let guard = 0; guard < 3 && memberCards(base).length === 0; guard += 1) {
    const arrows = findAll(base, node => node.type === 'button' && buttonText(node) === '▸')
    if (arrows.length === 0) break
    for (const arrow of arrows) arrow.props.onClick()
    base = render(Component)
  }
  const cards = memberCards(base)
  check('右键前成员卡就在', cards.length > 0, `cards=${cards.length}`)
  check('成员卡挂了 onContextMenu', cards.length > 0 && typeof cards[0].props.onContextMenu === 'function')
  let thrown = null
  let popped = null
  try {
    if (cards.length > 0) {
      cards[0].props.onContextMenu({ preventDefault: () => {}, clientX: 120, clientY: 80 })
      popped = render(Component)
    }
  } catch (error) {
    thrown = error
  }
  check('打开右键菜单不抛错（整页不黑）', thrown === null,
    thrown === null ? '' : String((thrown && thrown.message) || thrown))
  const menus = popped === null ? [] : findAll(popped, node => typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('klp-member-menu'))
  check('右键后渲染出菜单', menus.length === 1, `menu=${menus.length}`)
  const menuText = menus.length === 0 ? '' : textsOf(menus[0]).join(' ')
  check('菜单里会员入口还在', menuText.includes('会员'), menuText.slice(0, 200))
  check('菜单里有检测与刷新额度', menuText.includes('检测') && menuText.includes('刷新额度'), menuText.slice(0, 200))
  // 收菜单：client.js 用 document 上的 mousedown 关它，这里派发一次。
  for (const [type, fn] of listeners.filter(item => item[0] === 'mousedown')) fn({})
  render(Component)
}

// ---- 对外声明：上下文窗口 / 图文 ----
// 用户的原话：「我给的模型是 1M 上下文，现在号池对外好像不是 1M」「想新增一个号池对外
// 输出的上下文声明与图文支持」。这里钉住：池头能把对外能力说出来、展开后能改，
// 改了真的 POST /api/pool/declare，看不懂的窗口不提交。
{
  frames.clear()
  render(Component)
  await settle()
  const pool0 = state.pools[0]
  const saved = {
    publicInfo: pool0.publicInfo,
    declaredContextWindow: pool0.declaredContextWindow,
    declaredInputs: pool0.declaredInputs,
  }
  const expandAll = async (root) => {
    for (const arrow of findAll(root, node => node.type === 'button' && buttonText(node) === '▸')) arrow.props.onClick()
    await settle()
    return render(Component)
  }
  const windowInputOf = root => findAll(root, node => node.type === 'input' && node.props['aria-label'] === '对外上下文窗口')[0]
  const imageSelectOf = root => findAll(root, node => node.type === 'select' && node.props['aria-label'] === '对外图片支持')[0]

  // 1) 老状态：没有 publicInfo、也没声明 → 不出「对外 …」小标；展开后仍有声明控件，初值为空
  let t = await expandAll(render(Component))
  check('没声明也没对外窗口时不出「对外」小标', !/对外 \d/.test(textsOf(t).join(' ')), textsOf(t).join(' ').slice(0, 200))
  let winInput = windowInputOf(t)
  check('展开后有「对外上下文窗口」输入框', winInput !== undefined)
  if (winInput !== undefined) check('没声明时窗口框是空的', winInput.props.value === '', String(winInput.props.value))
  const imgSel0 = imageSelectOf(t)
  check('展开后有「对外图片支持」下拉', imgSel0 !== undefined)
  if (imgSel0 !== undefined) {
    const opts = findAll(imgSel0, node => node.type === 'option').map(o => o.props.value)
    check('图片下拉只有只收文字 / 也收图片两项', opts.join(',') === 'off,on', opts.join(','))
    check('没声明时默认「只收文字」', imgSel0.props.value === 'off', String(imgSel0.props.value))
  }
  check('有「应用声明」按钮', findButton(t, '应用声明') !== undefined)

  // 2) 声明 1M + 图文 → 池头出现「对外 1M · 图文」
  pool0.declaredContextWindow = 1000000
  pool0.declaredInputs = ['text', 'image']
  pool0.publicInfo = { source: 'declared', requested: 1000000, contextWindow: 1000000, inputModalities: ['text', 'image'] }
  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  const chipWithDecl = findAll(t, node => node.type === 'span' && typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('klp-chip') && textsOf(node).join('').includes('对外 1M'))
  check('声明后池头有「对外 1M · 图文」小标', chipWithDecl.length >= 1 && textsOf(chipWithDecl[0]).join('').includes('图文'),
    textsOf(t).join(' ').slice(0, 300))
  winInput = windowInputOf(t)
  check('声明后窗口框回填声明值', winInput !== undefined && winInput.props.value === '1000000', String(winInput?.props.value))
  check('声明后图片下拉回填「也收图片」', imageSelectOf(t)?.props.value === 'on', String(imageSelectOf(t)?.props.value))

  // 3) 被成员真实窗口 / 配置封顶夹住：池头报实际值，声明控件旁明说「被夹小」
  pool0.publicInfo = { source: 'declared', requested: 1000000, contextWindow: 200000, clamped: true, inputModalities: ['text'] }
  pool0.declaredInputs = ['text']
  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  const cardText = textsOf(t).join(' ')
  check('被夹住时池头报实际对外窗口', /对外 200K/.test(cardText), cardText.slice(0, 300))
  check('被夹住时不再宣称图文', !cardText.includes('对外 200K · 图文'), cardText.slice(0, 300))
  check('被夹住时声明控件旁标明被夹小', cardText.includes('实际对外 200K（被夹小）'), cardText.slice(0, 600))
  check('被夹住时窗口框仍显示人填的声明值', windowInputOf(t)?.props.value === '1000000', String(windowInputOf(t)?.props.value))

  // 4) 真的改：窗口填 1M、选「也收图片」→ 点「应用声明」→ POST /api/pool/declare
  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  winInput = windowInputOf(t)
  winInput.props.onChange({ target: { value: '1M' } })
  t = render(Component)
  imageSelectOf(t).props.onChange({ target: { value: 'on' } })
  t = render(Component)
  let before = calls.length
  findButton(t, '应用声明').props.onClick()
  await settle()
  let posts = calls.slice(before).filter(c => c.url.endsWith('/api/pool/declare') && c.method === 'POST')
  check('点「应用声明」发了 POST /api/pool/declare', posts.length === 1, JSON.stringify(posts.map(p => p.body)))
  if (posts.length > 0) {
    const body = JSON.parse(posts[0].body)
    eq('声明带上池路由', body.route, 'pool')
    eq('「1M」翻成 1000000', body.contextWindow, 1000000)
    eq('「也收图片」翻成 text,image', (body.inputs || []).join(','), 'text,image')
  }

  // 5) 800K / 100万 也认得；空 = 清除（0）
  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  windowInputOf(t).props.onChange({ target: { value: '800K' } })
  t = render(Component)
  before = calls.length
  findButton(t, '应用声明').props.onClick()
  await settle()
  posts = calls.slice(before).filter(c => c.url.endsWith('/api/pool/declare'))
  check('「800K」翻成 800000', posts.length === 1 && JSON.parse(posts[0].body).contextWindow === 800000, posts.map(p => p.body).join(' '))

  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  windowInputOf(t).props.onChange({ target: { value: '100万' } })
  t = render(Component)
  before = calls.length
  findButton(t, '应用声明').props.onClick()
  await settle()
  posts = calls.slice(before).filter(c => c.url.endsWith('/api/pool/declare'))
  check('「100万」翻成 1000000', posts.length === 1 && JSON.parse(posts[0].body).contextWindow === 1000000, posts.map(p => p.body).join(' '))

  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  windowInputOf(t).props.onChange({ target: { value: '' } })
  t = render(Component)
  imageSelectOf(t).props.onChange({ target: { value: 'off' } })
  t = render(Component)
  before = calls.length
  findButton(t, '应用声明').props.onClick()
  await settle()
  posts = calls.slice(before).filter(c => c.url.endsWith('/api/pool/declare'))
  const clearBody = posts.length === 1 ? JSON.parse(posts[0].body) : null
  check('留空 = 清除声明（传 0）', clearBody !== null && clearBody.contextWindow === 0, JSON.stringify(clearBody))
  check('选「只收文字」传 text', clearBody !== null && (clearBody.inputs || []).join(',') === 'text', JSON.stringify(clearBody))

  // 6) 看不懂的窗口：当场提示，不发请求
  frames.clear()
  render(Component)
  await settle()
  t = await expandAll(render(Component))
  windowInputOf(t).props.onChange({ target: { value: '一百万' } })
  t = render(Component)
  before = calls.length
  findButton(t, '应用声明').props.onClick()
  await settle()
  t = render(Component)
  check('看不懂的窗口不发请求', calls.slice(before).filter(c => c.url.endsWith('/api/pool/declare')).length === 0)
  check('看不懂的窗口当场给提示', textsOf(t).join(' ').includes('窗口要填正整数'), textsOf(t).join(' ').slice(0, 400))
  windowInputOf(t).props.onChange({ target: { value: '1000000' } })
  t = render(Component)
  check('改了窗口后错误提示消失', !textsOf(t).join(' ').includes('窗口要填正整数'))

  // 7) 没声明但有推导出来的对外窗口：池头照样报，只是来源不同
  frames.clear()
  render(Component)
  await settle()
  delete pool0.declaredContextWindow
  delete pool0.declaredInputs
  pool0.publicInfo = { source: 'derived', contextWindow: 1048576, inputModalities: ['text', 'image'] }
  t = await expandAll(render(Component))
  check('没声明时池头也报推导出来的对外窗口', textsOf(t).join(' ').includes('对外 1M · 图文'), textsOf(t).join(' ').slice(0, 300))
  check('没声明时窗口框回填推导值', windowInputOf(t)?.props.value === '1048576', String(windowInputOf(t)?.props.value))
  check('没声明时图片下拉回填推导的图文能力', imageSelectOf(t)?.props.value === 'on', String(imageSelectOf(t)?.props.value))

  // 8) 老面板（panel.html）同样要有：池头小标 + 底部声明控件 + 调同一个接口
  {
    const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    check('面板调 /api/pool/declare', /\/api\/pool\/declare/.test(panel))
    check('面板有「对外声明」控件', panel.includes('对外声明'))
    check('面板有「应用声明」按钮', panel.includes('应用声明'))
    check('面板有「对外上下文窗口」输入', panel.includes('对外上下文窗口'))
    check('面板有「对外图片支持」下拉', panel.includes('对外图片支持'))
    check('面板识别 1M / 万 这类写法', /function parseWindowText\(/.test(panel))
    check('面板池头也有对外窗口小标', /function publicChipText\(/.test(panel) && /publicChipText\(pool\)/.test(panel))
  }
  {
    const clientSrc = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
    check('client.js 有 parseWindowText', /function parseWindowText\(/.test(clientSrc))
    check('client.js 池头有公开能力小标', /function publicChip\(/.test(clientSrc) && /publicChip\(pool\)/.test(clientSrc))
    check('client.js 调 /api/pool/declare', /\/api\/pool\/declare/.test(clientSrc))
  }

  // 复原夹具，后面的用例按原样跑
  if (saved.publicInfo === undefined) delete pool0.publicInfo; else pool0.publicInfo = saved.publicInfo
  if (saved.declaredContextWindow === undefined) delete pool0.declaredContextWindow; else pool0.declaredContextWindow = saved.declaredContextWindow
  if (saved.declaredInputs === undefined) delete pool0.declaredInputs; else pool0.declaredInputs = saved.declaredInputs
}

// ---- 接口挂了 → 有提示 ----
{
  frames.clear()
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/state')) throw new Error('connection refused')
    return { status: 200, json: async () => ({ ok: true, providers: [] }) }
  }
  render(Component)
  await settle()
  const brokenText = textsOf(render(Component)).join(' ')
  check('接口挂了显示提示而不是崩溃', brokenText.includes('连不上号池服务'), brokenText.slice(0, 200))
}

// 实心按钮可读性：底色取主题强调色后，文字必须是对比度高的那一个。
// 这条防的是「白底白字」——深色模式下把浅色墨色当底色、又用固定白色当文字色。
// 做法：直接从 client.js 源码里取出 onInk / solidStyle 两个函数，用真实主题色跑。
{
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const grab = (name) => {
    const start = source.indexOf(`function ${name}(`)
    if (start < 0) return null
    let depth = 0
    let i = source.indexOf('{', start)
    const from = i
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1
      else if (source[i] === '}') { depth -= 1; if (depth === 0) break }
    }
    return source.slice(start, i + 1)
  }
  const onInkSrc = grab('onInk')
  const solidSrc = grab('solidStyle')
  const shiftSrc = grab('shift')
  const readableSrc = grab('readable')
  check('client.js 里有 onInk', onInkSrc !== null)
  check('client.js 里有 solidStyle', solidSrc !== null)
  check('client.js 里有 shift', shiftSrc !== null)
  check('client.js 里有 readable', readableSrc !== null)

  const onInk = new Function(`${onInkSrc}; return onInk`)()
  const helpers = new Function(`${shiftSrc}; ${readableSrc}; return { shift, readable }`)()

  const relativeLuminance = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '')
    if (!m) return null
    const n = parseInt(m[1], 16)
    const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255)
  }
  const contrast = (a, b) => {
    const la = relativeLuminance(a)
    const lb = relativeLuminance(b)
    if (la === null || lb === null) return null
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }

  // 用户这台机器自建主题「黑白（我的）」的两个强调色，加上默认蓝。
  // 每种底色都必须拿到「白字或深字里更高的那个」，且不低于 4.2:1
  // （WCAG AA 正文是 4.5，按钮粗体大字是 3；这里按 4.2 卡，够用且不会因四舍五入误报）。
  const cases = [
    ['深绿（深色主题）', '#0eb961'],
    ['纯黑（浅色主题）', '#0d0d0d'],
    ['默认蓝', '#4d6bfe'],
    ['亮蓝', '#1e86ff'],
    ['浅灰白', '#f4f4f4'],
    ['警示红', '#ec1313'],
    ['纯白', '#ffffff'],
  ]
  for (const [label, accent] of cases) {
    const ink = onInk(accent)
    check(`${label}：字色是黑白之一`, ink === '#ffffff' || ink === '#141414', `got ${ink}`)
    const picked = contrast(accent, ink)
    const other = contrast(accent, ink === '#ffffff' ? '#141414' : '#ffffff')
    check(`${label}：选的是对比度更高的那个`, picked !== null && other !== null && picked >= other - 0.01,
      `${accent} 选了 ${ink}（${picked?.toFixed(2)}:1），另一个是 ${other?.toFixed(2)}:1`)
    check(`${label}：对比度不低于 4.2:1`, picked !== null && picked >= 4.2,
      `${accent} 配 ${ink} 只有 ${picked === null ? '算不出' : picked.toFixed(2)}:1`)
  }

  // solidStyle 用真状态跑一遍：底色必须等于强调色，字色不能等于底色。
  const makeSolid = () => new Function('window', 'onInk', 'shift', 'readable', `${solidSrc}; return solidStyle`)(undefined, onInk, helpers.shift, helpers.readable)
  const solidStyle = makeSolid()
  const theme = {
    known: true, id: 'my-mx41z8u5pipz', mode: 'dark',
    light: { bg: '#ffffff', card: '#ffffff', text: '#0d0d0d', accent: '#0d0d0d' },
    dark: { bg: '#000000', card: '#0b0b0b', text: '#f2f2f2', accent: '#0eb961' },
  }
  const dark = solidStyle(theme)
  check('深色下算出了按钮底色', dark?.['--klp-solid-fill'] === '#0eb961', JSON.stringify(dark?.['--klp-solid-fill']))
  check('深色下按钮字色不是白色', dark?.['--klp-solid-ink'] === '#141414', JSON.stringify(dark?.['--klp-solid-ink']))
  // 优先级徽章、聚焦框、拖动落点都吃 --klp-accent；只铺给实心按钮的话，设置页的
  // 徽章会是 DS Bot 的固定业务色，和独立面板的主题强调色对不上。
  check('主题 accent 同时覆盖优先级徽章色', dark?.['--klp-accent'] === '#0eb961', JSON.stringify(dark?.['--klp-accent']))
  const light = solidStyle({ ...theme, mode: 'light' })
  check('浅色下算出了按钮底色', light?.['--klp-solid-fill'] === '#0d0d0d', JSON.stringify(light?.['--klp-solid-fill']))
  check('浅色下按钮用白字', light?.['--klp-solid-ink'] === '#ffffff', JSON.stringify(light?.['--klp-solid-ink']))
  check('浅色下徽章也跟随主题 accent', light?.['--klp-accent'] === '#0d0d0d', JSON.stringify(light?.['--klp-accent']))
  check('主题读不到时不动按钮样式', solidStyle({ known: false }) === undefined)
  check('theme 为 null 时不动按钮样式', solidStyle(null) === undefined)

  // 样式表里不能再把「墨色」当实心按钮的底色。
  check('实心按钮底色不再借用 --bt-ink', !/klp-solid\{[^}]*--bt-ink/.test(source))

  // ---- 状态文字：绿/橙/红在浅色卡、深色卡上都必须看得清 ----
  // 原色直接当文字用时，浅色模式下绿只有 2.28:1、橙 2.15:1，等于看不清。
  for (const [label, mode, card] of [['浅色', 'light', '#ffffff'], ['深色', 'dark', '#0b0b0b']]) {
    const style = solidStyle({ ...theme, mode })
    for (const [name, key] of [['绿', '--klp-ok-text'], ['橙', '--klp-warn-text'], ['红', '--klp-bad-text']]) {
      const value = style?.[key]
      check(`${label}下算出了状态${name}色`, typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value), JSON.stringify(value))
      const ratio = contrast(value, card)
      check(`${label}下状态${name}色对比度 ≥ 4.5:1`, ratio !== null && ratio >= 4.5,
        `${value} 在 ${card} 上只有 ${ratio === null ? '算不出' : ratio.toFixed(2)}:1`)
    }
  }
  // 主题完全读不到时（没 accent），状态色也得照样调 —— 否则 fallback 一直是原色。
  {
    const noAccent = {
      known: true, mode: 'light',
      light: { bg: '#ffffff', card: '#ffffff', text: '#0d0d0d' },
      dark: { bg: '#000000', card: '#0b0b0b', text: '#f2f2f2' },
    }
    const style = solidStyle(noAccent)
    check('没给 accent 时状态色仍然算出来', typeof style?.['--klp-ok-text'] === 'string')
    check('没给 accent 时不硬塞按钮底色', style?.['--klp-solid-fill'] === undefined)
  }

  // ---- 报错中文化：英文网络错误翻成中文，后端中文原样保留 ----
  {
    const friendlySrc = grab('friendlyError')
    check('client.js 里有 friendlyError', friendlySrc !== null)
    const friendly = new Function(`${friendlySrc}; return friendlyError`)()
    const cases2 = [
      ['Failed to fetch', undefined, '连不上号池服务'],
      ['NetworkError when attempting to fetch resource.', undefined, '连不上号池服务'],
      ['The operation was aborted.', undefined, '请求超时'],
      ['HTTP 403', 403, '无权访问'],
      ['HTTP 500', 500, '号池服务内部出错'],
      ['没有这个号池', undefined, '没有这个号池'],
    ]
    for (const [message, status, want] of cases2) {
      const got = friendly(new Error(message), status)
      check(`报错「${message}」翻成中文`, got.includes(want), `got ${JSON.stringify(got)}`)
      check(`报错「${message}」里没有裸英文`, !/failed to fetch|networkerror|aborted/i.test(got), `got ${JSON.stringify(got)}`)
    }
  }

  // ---- 键盘可达：行和卡片都能聚焦，且支持 Alt+↑/↓ ----
  check('成员行可聚焦', /tabIndex: 0/.test(source))
  check('成员行支持 Alt 加方向键换位', /event\.altKey !== true/.test(source))
  check('换位走有边界检查', /target < 0 \|\| target >=/.test(source))
  check('行聚焦有可见样式', /tr:focus-visible\{outline/.test(source))
  check('卡片聚焦有可见样式', /\.klp-card:focus-visible\{outline/.test(source))

  // ---- 刷新不打断输入：草稿只在后台值真的变了才回填 ----
  check('client.js 里有 useDraft', /function useDraft\(/.test(source))
  check('输入框不再无条件跟随后台值', !/React\.useEffect\(\(\) => \{ setDraft\(props\.value\) \}, \[props\.value\]\)/.test(source))

  // ---- 两个界面结构一致：设置页区块与独立面板必须同形 ----
  // 起因：卡片头挤成三行、「⋯」收起次要动作这套改法只落到一边，
  // 另一个界面就会退回旧样子。这里直接读 panel.html 的源码卡住两边同构。
  {
    const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    for (const [label, pattern] of [
      ['面板也把卡片头拆成身份行', /\.card-id\s*\{/],
      ['面板也有状态操作行', /\.card-bar\s*\{/],
      ['面板也把次要动作收进展开行', /\.head-more\s*\{/],
      ['面板的状态操作行不换行', /\.head-acts\s*\{[^}]*flex-wrap:\s*nowrap/],
    ]) check(label, pattern.test(panel), pattern.source)
    check('面板也渲染「⋯」入口', /text:\s*'⋯'/.test(panel))
    check('client.js 的状态操作行不换行', /\.klp-head-acts\{[^}]*flex-wrap:nowrap/.test(source))
  }

  // ---- 会员到期：两个界面都要有登记入口，且不写死到期后自动停用 ----
  // 为什么单独卡这条：这个字段容易只做一半 —— 界面上有框、后端没收，
  // 或者反过来。而且「到期自动停用」是个看着合理、实际很危险的顺手实现：
  // 用户可能刚续过费，插件却把号停掉。这里直接把三条口径钉住。
  {
    const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    check('client.js 有会员开始日输入框', /会员开始日/.test(source))
    check('client.js 有会员周期下拉', /会员周期/.test(source))
    check('client.js 周期只有一个月和一年', /value: 'month'/.test(source) && /value: 'year'/.test(source))
    check('client.js 默认收起只有一行小字', /＋ 会员/.test(source))
    check('client.js 收起态是可点的按钮', /klp-until-btn/.test(source))
    check('client.js 调 member/until 接口', /\/api\/member\/until/.test(source))
    check('面板也有会员开始日输入框', /会员开始日/.test(panel))
    check('面板也有会员周期下拉', /会员周期/.test(panel))
    check('面板默认收起只有一行小字', /＋ 会员/.test(panel))
    check('面板收起态是可点的按钮', /until-btn/.test(panel))
    check('面板也调 member/until 接口', /\/api\/member\/until/.test(panel))
    // 日期框不能常驻：常驻会把操作按钮挤到下一行（实测截图里就是这样）。
    check('client.js 日期框默认不渲染', /untilOpen\[member\.label\] === true/.test(source))
    check('面板日期框默认不渲染', /untilOpen\.get\(member\.label\) === true/.test(panel))
    // 快到期 / 已过期要染色，且两种状态用不同色（不能一个颜色糊过去）。
    check('client.js 到期快到与已过期分色', /klp-until-soon/.test(source) && /klp-until-over/.test(source))
    check('面板到期快到与已过期分色', /until-soon/.test(panel) && /until-over/.test(panel))
    // 回归：曾经「点日期框的月份箭头就报错」—— 三段没拼完就把值发给了后端。
    // 现在两边的日期框都只改本地草稿，按「存」才发请求。
    check('client.js 填日期只改草稿不请求', /setDraft\(\{ from: event\.target\.value \}\)/.test(source))
    check('面板填日期只改草稿不请求', /draft\.from = input\.value/.test(panel))
    check('client.js 有保存按钮', /klp-until-ok/.test(source))
    check('面板有保存按钮', /until-ok/.test(panel))
    // 后端：登记、清除、跨重启保留三条都要在。
    const backend = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
    check('后端有 setMemberTerm', /setMemberTerm\(route, label, startValue, periodValue\)/.test(backend))
    check('后端有 setMemberUntil', /setMemberUntil\(route, label, until\)/.test(backend))
    check('后端把会员字段写进持久化', /\.\.\.memberFieldsOf\(member\)/.test(backend))
    check('后端从持久化读回会员字段', /memberFieldsOf\(member\)/.test(backend))
    check('后端在快照里报剩余天数', /row\.memberDaysLeft = daysUntil/.test(backend))
    check('后端在快照里报开始日与周期', /row\.memberFromDate = formatLocalDate/.test(backend) && /row\.memberPeriod = memberPeriod/.test(backend))
    // 到期不自动停用：不该出现「过期就把 enabled 改 false」这种联动。
    check('到期不自动停用成员', !/member\.memberUntil[^]{0,200}?member\.enabled\s*=\s*false/.test(backend))
  }

  // ---- 卡片显示服务商真名，不是内部路由 id ----
  // 真机症状：号池卡片写 open-design-lili，服务商列表里叫 Opendesign-LILI，
  // 用户就问「为什么号池显示的名字和我的服务商不一样」。显示归显示：标题用真名，
  // 内部键（label）一个字不动 —— 它是冷却账本和操作接口的定位符。
  {
    const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    const backend = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
    check('后端提供 providerNames 查真名', /providerNames\(\)\s*\{/.test(backend))
    check('后端用 listProviders 建索引', /ctx\.llm\.listProviders\(\)/.test(backend))
    check('后端快照带 providerName', /providerName:\s*names\.get\(member\.provider\)/.test(backend))
    check('client.js 标题取 providerName', /member\.providerName\s*\|\|/.test(source) || /memberTitle\s*=/.test(source))
    check('client.js 悬停里仍留着成员键', /成员键 \$\{member\.label\}/.test(source))
    check('面板标题取 providerName', /member\.providerName\s*\|\|/.test(panel) || /const memberName/.test(panel))
    check('面板悬停里仍留着成员键', /成员键 \$\{member\.label\}/.test(panel))
  }

  // ---- 充值后刷新额度 ----
  // 充电了以后不能干等冷却到期。但也不能盲清冷却（真没额度时会把号塞回调度
  // 白撞一轮）—— 所以是「先真发一句请求验证，通了才解封」。
  {
    const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    const backend = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
    check('后端有 refreshQuota', /async refreshQuota\(route, labels\)/.test(backend))
    check('后端刷新走 releaseQuota', /releaseQuota:\s*true/.test(backend))
    check('后端跑探针时把 releaseQuota 传下去', /keepQuota:\s*options\.releaseQuota !== true/.test(backend))
    check('后端探针接收 options', /runProbe\(pool, member, key, startedAt, options/.test(backend))
    check('后端有 /api/refresh-quota 端点', /'\/api\/refresh-quota'/.test(backend))
    check('client.js 有刷新额度按钮', /刷新额度/.test(source))
    check('client.js 调 refresh-quota', /\/api\/refresh-quota/.test(source))
    check('client.js 有刷新中状态', /refreshing\[/.test(source))
    check('面板有刷新额度按钮', /刷新额度/.test(panel))
    check('面板调 refresh-quota', /\/api\/refresh-quota/.test(panel))
    // 面板既要有单卡的（点名 labels），也要有整池的（只给 route）。
    check('面板单卡刷新点名成员', /labels: \[member\.label\]/.test(panel))
    check('面板支持整池刷新', /refresh-quota', \{ route: pool\.route \}/.test(panel))
    // alert 弹窗只留一颗「知道了」：它是通知不是选择。
    check('client.js 的 alert 弹窗只有一颗按钮', /dialog\.spec\.kind === 'alert'/.test(source))
  }

  // ---- 成员操作收进右键菜单；更新条只在有更新时出现 ----
  // 卡面上只留「谁 / 能不能用 / 消耗多少」，思考档位、会员、检测、刷新额度、启停、
  // 移除全进右键弹窗 —— 六个控件摊在卡上会把「哪个能用」这件事淹掉。
  // 更新条反过来：它只在真有事（有新版 / 装完待重启）时出现，平时整条不渲染。
  {
    const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
    check('client.js 右键成员行开菜单', /onContextMenu:\s*\(event\)\s*=>\s*\{[^}]*setMemberMenu/.test(source))
    check('client.js 菜单用固定定位', /\.klp-member-menu\{position:fixed/.test(source))
    check('client.js 卡面操作区已隐藏', /\.klp-member-ops\{display:none\}/.test(source))
    check('client.js 菜单里仍有全部六个入口', /klp-member-menu/.test(source)
      && /刷新额度/.test(source) && /klp-until-btn/.test(source))
    check('client.js 点空白/滚动关菜单', /removeEventListener\('mousedown'/.test(source))
    check('client.js 菜单位置夹在视口内', /window\.innerWidth - 215/.test(source))
    check('面板右键成员行开菜单', /oncontextmenu:\s*\(event\)\s*=>\s*\{[^}]*memberMenu/.test(panel))
    check('面板菜单用固定定位', /\.member-menu\s*\{[^}]*position:\s*fixed/.test(panel))
    check('面板卡面操作区已隐藏', /\.member-ops\s*\{\s*display:\s*none/.test(panel))
    check('面板有收起菜单的全局入口', /const closeMemberMenu/.test(panel))
    check('面板菜单夹在视口内', /window\.innerWidth - 220/.test(panel))
    check('client.js 无更新时整条不渲染', /if \(!newer && !pending && updateNotice === null\) return null/.test(source))
    check('面板无更新时整条隐藏', /bar\.hidden = !\(newer \|\| pending\)/.test(panel))
    check('client.js 查完没新版不留提示', /setUpdateNotice\(null\)/.test(source))
    check('面板查完没新版不留提示', /updateNotice = null/.test(panel))
  }

  // ---- 空池引导 ----
  check('空池有下一步按钮', /新建第一个号池/.test(source))
  check('没有服务商时给不同说明', /先在 DS Bot 里配好至少一个模型服务商/.test(source))
}
// ---- 右键菜单：作用域检查（静态） ----
// 真正的「点开右键不黑屏」由無頭頁面实测（见 INSTALL.md「右键菜单自检」）；
// 这里只钉住那个踩过的坑：会员编辑条不能是成员 map 里的局部变量被菜单引用。
{
  const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  check('会员编辑条提成了卡片作用域的函数', /const untilControlFor = \(member\) =>/.test(code))
  check('卡面与菜单都调用同一个函数',
    /untilControlFor\(member\)/.test(code) && /untilControlFor\(menuMember\)/.test(code))
  // 菜单块里不许再出现裸的 untilCell 引用（注释里提到根因不算）。
  const from = code.indexOf('const memberPopup')
  const menuBlock = from < 0 ? '' : code.slice(from, code.indexOf('return h(\'div\', Object.assign({ className: cardClass }', from))
  check('取到了右键菜单那段代码', menuBlock.length > 0, `len=${menuBlock.length}`)
  check('菜单块里没有裸的 untilCell 引用', !/\buntilCell\b/.test(menuBlock.replace(/\/\/[^\n]*/g, '')),
    menuBlock.replace(/\/\/[^\n]*/g, '').slice(0, 300))
}

globalThis.setInterval = realSetInterval
delete globalThis.window

console.log(`\nPASS ${pass}  FAIL ${fail}`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const line of failures) console.log(`  - ${line}`)
  process.exit(1)
}
