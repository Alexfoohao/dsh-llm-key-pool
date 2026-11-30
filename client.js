// DSH Web 客户端部分：把「号池」管理区插到「设置 → 模型」页的服务商列表下方。
//
// 为什么走这个插槽：DSH 的模型设置页给外部插件留了 settings.models.footer
// （列表插槽，渲染在服务商行与「添加模型提供商」之后），这是官方支持的入口，
// 不需要改 DSH 源码，也不需要构建步骤（React 从页面模块表里 require）。
//
// 数据从本机管理接口 http://127.0.0.1:4111 读写（那个服务由 index.js 起），
// 两边是同一套操作，所以页面上做的事和独立面板完全等价。
window.__ModuleLoader__.load({
  id: 'dsh-llm-key-pool',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = 'http://127.0.0.1:4111'
    const LINE = 'rgba(128,128,128,.28)'
    const DIM = 'rgba(128,128,128,.95)'

    const S = {
      wrap: { marginTop: 18, paddingTop: 16, borderTop: `1px solid ${LINE}` },
      head: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' },
      title: { fontSize: 14, fontWeight: 600, margin: 0 },
      sub: { fontSize: 12, color: DIM, margin: 0 },
      card: { border: `1px solid ${LINE}`, borderRadius: 8, padding: 10, marginBottom: 10 },
      row: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      grow: { flex: 1 },
      name: {
        fontSize: 13, fontWeight: 600, color: 'inherit', background: 'transparent',
        border: `1px solid transparent`, borderRadius: 5, padding: '2px 5px', minWidth: 90, maxWidth: 220,
      },
      badge: { fontSize: 11, color: DIM, border: `1px solid ${LINE}`, borderRadius: 20, padding: '1px 7px' },
      mono: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11, color: DIM },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12, marginTop: 6 },
      th: { textAlign: 'left', fontWeight: 500, color: DIM, padding: '3px 5px', borderBottom: `1px solid ${LINE}`, whiteSpace: 'nowrap' },
      td: { padding: '3px 5px', borderBottom: '1px solid rgba(128,128,128,.14)', verticalAlign: 'middle' },
      err: { fontSize: 12, color: '#e5534b', margin: '6px 0' },
      shell: { borderLeft: `2px solid ${LINE}`, paddingLeft: 10, marginBottom: 12 },
      shellHead: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 },
      shellTitle: { fontSize: 13, fontWeight: 650 },
    }

    function btn(label, onClick, opts) {
      const o = opts || {}
      return h('button', {
        type: 'button',
        title: o.title,
        disabled: o.disabled === true,
        onClick: o.disabled === true ? undefined : onClick,
        style: {
          fontSize: 12, color: 'inherit', background: 'transparent',
          border: `1px solid ${o.danger === true ? 'rgba(229,83,75,.55)' : LINE}`,
          borderRadius: 6, padding: '2px 8px',
          cursor: o.disabled === true ? 'not-allowed' : 'pointer',
          opacity: o.disabled === true ? 0.4 : 1,
        },
      }, label)
    }

    function sel(value, options, onChange, width) {
      return h('select', {
        value,
        onChange: event => onChange(event.target.value),
        style: {
          fontSize: 12, color: 'inherit', background: 'transparent',
          border: `1px solid ${LINE}`, borderRadius: 6, padding: '2px 6px',
          maxWidth: width || 170,
        },
      }, options.map(item => h('option', { key: item.value, value: item.value, style: { color: '#111' } }, item.label)))
    }

    async function request(path, body) {
      const res = await fetch(`${API}${path}`, body === undefined ? {} : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
      if (!data.ok) throw new Error(data.error || `HTTP ${res.status}`)
      return data
    }

    function fmtLeft(seconds) {
      if (seconds === undefined || seconds === null) return ''
      const hours = Math.floor(seconds / 3600)
      const minutes = Math.floor((seconds % 3600) / 60)
      if (hours > 0) return `${hours} 小时 ${minutes} 分`
      if (minutes > 0) return `${minutes} 分`
      return `${seconds} 秒`
    }

    /** 1048576 → 1M；8192 → 8K。 */
    function fmtTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      if (value >= 1048576) return `${Math.round(value / 104857.6) / 10}M`.replace('.0M', 'M')
      if (value >= 1024) return `${Math.round(value / 102.4) / 10}K`.replace('.0K', 'K')
      return String(value)
    }

    /** 一个成员的容量摘要：上下文 / 最大输出 / 输入类型；读不到就返回空串。 */
    function capacityText(member) {
      const capacity = member.capacity
      if (capacity === undefined) return ''
      if (capacity.unknown === true) return '容量：读不到'
      const parts = []
      const context = fmtTokens(capacity.contextWindow)
      const output = fmtTokens(capacity.maxTokens)
      if (context !== '') parts.push(`上下文 ${context}`)
      if (output !== '') parts.push(`输出 ${output}`)
      if (Array.isArray(capacity.input) && capacity.input.length > 0) {
        parts.push(capacity.input.map(item => (item === 'image' ? '图片' : item === 'text' ? '文本' : item)).join('/'))
      }
      return parts.length === 0 ? '容量：未声明' : parts.join(' · ')
    }

    /** 手动检测结论一行：检测中蓝、通过绿、未恢复红；没探过返回 null。 */
    function probeText(member) {
      const probe = member.probe
      if (!probe) return null
      const when = new Date(probe.at).toLocaleTimeString()
      let color = '#58a6ff'
      let text = '检测中…'
      if (probe.status === 'ok') {
        color = '#3fb950'
        text = `检测通过 · ${when} · ${(probe.elapsedMs / 1000).toFixed(1)}s`
        if (probe.sample) text += ` · 回“${probe.sample}”`
      } else if (probe.status === 'fail' || probe.status === 'error') {
        color = '#e5534b'
        const reason = probe.message || probe.code || probe.kind || ''
        text = `检测未恢复 · ${when}${reason ? ` · ${reason.slice(0, 60)}` : ''}`
      }
      return h('div', {
        style: Object.assign({}, S.mono, { color, whiteSpace: 'normal' }),
        title: probe.message || text,
      }, text)
    }

    /** 池名输入框：独立持有草稿，回车/失焦才提交。 */
    function NameInput(props) {
      const [draft, setDraft] = React.useState(props.value)
      React.useEffect(() => { setDraft(props.value) }, [props.value])
      return h('input', {
        style: S.name,
        value: draft,
        onChange: event => setDraft(event.target.value),
        onBlur: () => {
          const next = draft.trim()
          if (next === '' || next === props.value) { setDraft(props.value); return }
          props.onSave(next)
        },
        onKeyDown: (event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') { setDraft(props.value); event.currentTarget.blur() }
        },
      })
    }

    /** 添加成员：服务商 → 模型。 */
    function AddMember(props) {
      const providers = props.candidates || []
      const [provider, setProvider] = React.useState('')
      const [model, setModel] = React.useState('')
      const [manual, setManual] = React.useState('')
      const models = (() => {
        const hit = providers.find(item => item.route === provider)
        return hit === undefined ? [] : hit.models
      })()
      React.useEffect(() => { setModel('') }, [provider])

      const providerOptions = [{ value: '', label: '选服务商…' }]
        .concat(providers.map(item => ({
          value: item.route,
          label: item.name !== undefined && item.name !== item.route ? `${item.name}（${item.route}）` : item.route,
        })))
      const modelOptions = [{ value: '', label: models.length === 0 ? '（手动填模型名）' : '选模型…' }]
        .concat(models.map(model => ({ value: model.id, label: model.id })))

      return h('div', { style: Object.assign({}, S.row, { marginTop: 8 }) },
        h('span', { style: S.sub }, '加成员：'),
        sel(provider, providerOptions, setProvider),
        sel(model, modelOptions, setModel),
        model === '' && models.length === 0
          ? h('input', {
            placeholder: '模型名',
            value: manual,
            onChange: event => setManual(event.target.value),
            style: Object.assign({}, S.mono, { border: `1px solid ${LINE}`, borderRadius: 6, padding: '2px 6px', width: 150 }),
          })
          : null,
        btn('添加', () => props.onAdd({ provider, model: model || manual.trim() }), {
          disabled: provider === '' || (model === '' && manual.trim() === ''),
        }),
      )
    }

    /** 对外模型编号：收起时只显示，展开后可改。 */
    function ModelEditor(props) {
      const [draft, setDraft] = React.useState(props.value)
      React.useEffect(() => { setDraft(props.value) }, [props.value])
      return h('span', { style: S.row },
        h('span', { style: S.sub }, '对外模型：'),
        h('input', {
          style: Object.assign({}, S.mono, { border: `1px solid ${LINE}`, borderRadius: 6, padding: '2px 6px', width: 190 }),
          value: draft,
          onChange: event => setDraft(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter') props.onSave(draft.trim()) },
        }),
        btn('保存', () => props.onSave(draft.trim()), { disabled: draft.trim() === props.value || draft.trim() === '' }),
      )
    }

    function PoolCard(props) {
      const pool = props.pool
      // 默认收起：只留一行概要，点箭头才展开成员表。
      const [open, setOpen] = React.useState(false)
      // 本地点了检测、还没等下一次 state 刷新回来的成员 label，用来即时显示“检测中”。
      const [probing, setProbing] = React.useState({})
      const probeOne = (label) => props.run(async () => {
        setProbing(prev => Object.assign({}, prev, { [label]: true }))
        try {
          await request('/api/member/probe', { route: pool.route, label, force: true })
        } finally {
          setProbing(prev => {
            const next = Object.assign({}, prev)
            delete next[label]
            return next
          })
        }
      })
      const total = pool.members.length
      const ready = pool.readyCount === undefined ? pool.members.filter(member => member.ready).length : pool.readyCount
      const cooling = pool.coolingCount ?? 0
      const dead = pool.deadCount ?? 0
      const save = (name) => props.run(() => request('/api/pool/rename', { route: pool.route, name }))

      const summary = [`${total} 成员`, `${ready} 可用`]
      if (cooling > 0) summary.push(`${cooling} 冷却`)
      if (dead > 0) summary.push(`${dead} 已删除`)
      if (cooling > 0 && pool.nextRecoverySeconds) summary.push(`最近 ${fmtLeft(pool.nextRecoverySeconds)}后恢复`)

      const head = h('div', { style: S.row },
        btn(open ? '▾' : '▸', () => setOpen(!open), { title: open ? '收起' : '展开成员' }),
        h(NameInput, { value: pool.displayName, onSave: save }),
        h('span', { style: S.badge }, pool.registered ? '在模型选择器里' : '未挂上'),
        h('span', { style: S.mono }, pool.route),
        h('span', { style: S.mono, title: '池对外只暴露这一个模型编号；前端不用换' }, pool.model),
        pool.reasoning !== undefined && Array.isArray(pool.reasoning.efforts) && pool.reasoning.efforts.length > 0
          ? h('span', {
            style: S.badge,
            title: '池对外宣告的思考档位（所有可用成员的并集）；会话里选了档位，只派给声明支持该档的成员，没声明档位的成员用默认档参与、不被打回',
          }, `思考 ${pool.reasoning.efforts.map(item => item.id).join('/')}`)
          : null,
        h('span', { style: Object.assign({}, S.badge, dead > 0 ? { borderColor: 'rgba(229,83,75,.55)' } : {}) }, summary.join(' · ')),
        h('span', { style: S.grow }),
        btn('复制', () => props.run(() => request('/api/pool/create', { from: pool.route })), {
          title: '复制这个号池的全部成员和顺序，得到一个完全独立的新池',
        }),
        btn(pool.shareCooldown ? '冷却：共享' : '冷却：独立', () => props.run(() => (
          request('/api/pool/share', { route: pool.route, shareCooldown: !pool.shareCooldown })
        )), { title: '独立 = 冷却只记在这个池；共享 = 与同样开了共享的池共用一份账' }),
        btn('↑', () => props.run(() => request('/api/pool/move', { route: pool.route, dir: -1 })), { disabled: props.index === 0 }),
        btn('↓', () => props.run(() => request('/api/pool/move', { route: pool.route, dir: 1 })), { disabled: props.index === props.total - 1 }),
        btn('清冷却', () => props.run(() => request('/api/reset', { route: pool.route }))),
        btn('删除', () => {
          if (confirm(`删除号池「${pool.displayName}」？用它当模型的地方会选不到它。`)) {
            props.run(() => request('/api/pool/delete', { route: pool.route }))
          }
        }, { disabled: props.total <= 1, danger: true }),
      )

      if (!open) {
        // 收起时把失效成员直接写出来，否则用户永远不知道池子里还挂着已删除的服务商。
        return h('div', { style: S.card }, head,
          dead > 0
            ? h('p', { style: Object.assign({}, S.err, { margin: '6px 0 0' }) },
              `${dead} 个成员指向已经被删掉的服务商，轮转时不会用它们。展开后可一键清理。`)
            : null,
        )
      }

      const rows = pool.members.map((member, index) => {
        const status = member.available === false
          ? h('span', { style: { color: '#e5534b' } }, '服务商已删除')
          : member.enabled === false
            ? h('span', { style: { color: DIM } }, '已停用')
            : member.cooling
              ? h('span', { style: { color: '#d29922' } }, `冷却 ${fmtLeft(member.coolingSecondsLeft)}${member.lastKind ? ` · ${member.lastKind}` : ''}`)
              : h('span', { style: { color: '#3fb950' } }, '可用')

        const stats = [
          `成功 ${member.okCount}`,
          member.failCount > 0 ? `失败 ${member.failCount}` : '',
          member.lastOkAt ? `上次成功 ${new Date(member.lastOkAt).toLocaleTimeString()}` : '',
        ].filter(part => part !== '').join(' · ')

        // 这个成员声明了哪些思考档位；没声明就显示 —，别给一个选了会失败的框。
        const efforts = Array.isArray(member.reasoningEfforts) ? member.reasoningEfforts : []
        const effortCell = efforts.length === 0
          ? h('span', {
            style: S.mono,
            title: '这个服务商没声明思考档位：它照常参与轮转，但会话里选了档位也不会把档位字段发给它，走它自己的默认思考强度（不会被上游以"不支持该档位"打回）',
          }, '—')
          : sel(
            member.reasoningEffort ?? '',
            [{ value: '', label: '跟随' }].concat(efforts.map(id => ({ value: id, label: id }))),
            value => props.run(() => request('/api/member/reasoning', {
              route: pool.route, label: member.label, reasoningEffort: value,
            })),
            92,
          )

        return h('tr', { key: member.label },
          h('td', { style: Object.assign({}, S.td, { color: DIM, width: 26 }) }, String(index + 1)),
          h('td', { style: S.td },
            h('div', {}, member.label),
            h('div', { style: Object.assign({}, S.mono, { whiteSpace: 'normal' }) }, capacityText(member)),
          ),
          h('td', { style: S.td },
            h('div', { style: S.mono }, member.provider),
            h('div', { style: Object.assign({}, S.mono, { opacity: .75 }) }, member.model),
          ),
          h('td', { style: S.td }, effortCell),
          h('td', { style: S.td },
            h('div', {}, status),
            h('div', { style: Object.assign({}, S.mono, { whiteSpace: 'normal' }) }, stats),
            member.cooling && member.lastMessage
              ? h('div', { style: Object.assign({}, S.mono, { whiteSpace: 'normal', opacity: .75 }) }, member.lastMessage.slice(0, 80))
              : null,
            probing[member.label]
              ? h('div', { style: Object.assign({}, S.mono, { color: '#58a6ff' }) }, '检测中…')
              : probeText(member),
          ),
          h('td', { style: Object.assign({}, S.td, { textAlign: 'right', whiteSpace: 'nowrap' }) },
            btn('↑', () => props.run(() => request('/api/member/move', { route: pool.route, label: member.label, dir: -1 })), { disabled: index === 0 }),
            ' ',
            btn('↓', () => props.run(() => request('/api/member/move', { route: pool.route, label: member.label, dir: 1 })), { disabled: index === pool.members.length - 1 }),
            ' ',
            btn(probing[member.label] ? '检测中' : '检测', () => probeOne(member.label), {
              disabled: probing[member.label] === true,
              title: '真发一句最小请求，看这个号现在通不通；通了会自动清掉它的冷却',
            }),
            ' ',
            btn(member.enabled === false ? '启用' : '停用', () => props.run(() => (
              request('/api/member/toggle', { route: pool.route, label: member.label, enabled: member.enabled === false })
            ))),
            ' ',
            btn('移除', () => props.run(() => request('/api/member/remove', { route: pool.route, label: member.label })), {
              disabled: pool.members.length <= 1, danger: true,
            }),
          ),
        )
      })

      const table = h('table', { style: S.table },
        h('thead', {}, h('tr', {},
          h('th', { style: S.th }, '序'),
          h('th', { style: S.th }, '成员 / 容量'),
          h('th', { style: S.th }, '服务商 / 模型'),
          h('th', { style: S.th }, '思考'),
          h('th', { style: S.th }, '状态 / 统计'),
          h('th', { style: S.th }, ''),
        )),
        h('tbody', {}, rows),
      )

      return h('div', { style: S.card },
        head,
        table,
        h('div', { style: Object.assign({}, S.row, { marginTop: 8 }) },
          h(AddMember, {
            candidates: props.candidates,
            onAdd: (member) => {
              if (member.provider === '' || member.model === '') return
              props.run(() => request('/api/member/add', { route: pool.route, provider: member.provider, model: member.model }))
            },
          }),
          h('span', { style: S.grow }),
          h(ModelEditor, {
            value: pool.model,
            onSave: (model) => props.run(() => request('/api/pool/model', { route: pool.route, model })),
          }),
          dead > 0
            ? btn(`清理 ${dead} 个失效成员`, () => props.run(() => request('/api/pool/prune', { route: pool.route })), { danger: true })
            : null,
        ),
      )
    }

    function PoolSection() {
      const [state, setState] = React.useState(null)
      const [candidates, setCandidates] = React.useState([])
      const [error, setError] = React.useState(null)

      const refresh = React.useCallback(async () => {
        try {
          const [next, list] = await Promise.all([
            request('/api/state'),
            request('/api/candidates').catch(() => ({ providers: [] })),
          ])
          setState(next)
          setCandidates(list.providers || [])
          setError(null)
        } catch (failure) {
          setError(failure.message)
        }
      }, [])

      React.useEffect(() => {
        refresh()
        const timer = setInterval(() => { refresh() }, 10000)
        return () => clearInterval(timer)
      }, [refresh])

      const run = React.useCallback(async (operation) => {
        try {
          await operation()
          await refresh()
        } catch (failure) {
          setError(failure.message)
        }
      }, [refresh])

      const pools = state === null ? [] : state.pools
      // 按壳子归组显示：同一个壳子下的池排在一起，不并列成一行一个池。
      // 这只影响排版 —— 每条池在后台仍然是自己的 provider 路由。
      const shells = []
      const shellIndex = new Map()
      for (const pool of pools) {
        const key = pool.shell ?? pool.route
        if (!shellIndex.has(key)) {
          const shell = { key, title: pool.shellTitle ?? key, pools: [] }
          shellIndex.set(key, shell)
          shells.push(shell)
        }
        shellIndex.get(key).pools.push(pool)
      }
      const createPool = () => {
        const source = pools[0]
        const name = prompt('新号池叫什么？（比如「个人用」「QooTa 产品」）', `号池 ${pools.length + 1}`)
        if (name === null) return
        if (source !== undefined) {
          // 有池就照抄第一个池的成员和顺序，进来再改。
          run(() => request('/api/pool/create', { name: name.trim() || undefined, from: source.route }))
          return
        }
        // 一个池都没有（刚装好）：拿第一个可用服务商的第一个模型起个头，成员进页面再加。
        const seed = (candidates || []).find(item => (item.models || []).length > 0)
        if (seed === undefined) {
          setError('这台机器上还没有可用的服务商，先去「模型」页配一个，再回来建号池。')
          return
        }
        run(() => request('/api/pool/create', {
          name: name.trim() || undefined,
          members: [{ provider: seed.route, model: seed.models[0].id }],
        }))
      }

      const head = h('div', { style: S.head },
        h('h3', { style: S.title }, '号池（自动切换）'),
        h('span', { style: S.sub }, state === null ? '读取中…' : `${pools.length} 个号池 · 已挂上 ${(state.registered || []).length} 条路由`),
        h('span', { style: S.grow }),
        btn('新建号池', createPool, { disabled: state === null }),
        btn('刷新', () => { run(async () => {}) }),
      )

      if (error !== null) {
        return h('div', { style: S.wrap }, head,
          h('p', { style: S.err }, `连不上号池服务（127.0.0.1:4111）：${error}`),
          h('p', { style: S.sub }, 'DSH 里那条 llm-key-pool 插件如果被禁用，或者端口被改过，这里就读不到。'),
        )
      }

      return h('div', { style: S.wrap },
        head,
        h('p', { style: Object.assign({}, S.sub, { marginBottom: 10 }) },
          '每个号池在模型选择器里是一条独立线路：成员、顺序、冷却各记各的。点「复制」得到一个新池，再改名即可。'),
        pools.length === 0 && state !== null
          ? h('p', { style: Object.assign({}, S.sub, { marginBottom: 10 }) },
            '还没有号池。点右上「新建号池」，进去后再挑服务商和模型往里加成员。')
          : null,
        shells.map((shell) => {
          const body = shell.pools.map(pool => h(PoolCard, {
            key: pool.route,
            pool,
            index: pools.indexOf(pool),
            total: pools.length,
            candidates,
            run,
          }))
          // 一个壳子里只有一个池时不画壳子标题，保持简洁。
          if (shell.pools.length === 1) return body[0]
          return h('div', { key: `shell-${shell.key}`, style: S.shell },
            h('div', { style: S.shellHead },
              h('span', { style: S.shellTitle }, shell.title),
              h('span', { style: S.badge }, `${shell.pools.length} 个小池`),
              h('span', { style: S.sub }, '后台仍是各自独立的线路'),
            ),
            body,
          )
        }),
        state !== null && (state.blocked || []).length > 0
          ? h('p', { style: S.err }, '这些号池挂不上去：' + state.blocked.map(item => `${item.route} — ${item.why}`).join('；'))
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // ① 官方位置：DSH 自己的「模型」页最底部（服务商列表之后）。
        //    在 DSH 原生界面里这块能显示；DS Bot 自绘设置页时不会转发这个子槽。
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'llm-key-pool',
          order: 20,
        }, PoolSection))
        // ② 兜底位置：单独注册一段设置分区「号池」。
        //    DS Bot 的设置外壳只转发它自己列表里的子槽，把 DSH 的「模型」整段换成了自绘页，
        //    所以 footer 那个座位在 DS Bot 窗口里永远空着。分段注册走的是 settings.section
        //    这个顶层列表槽，两边都认，因此在 DS Bot 里也能看到入口。
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'llm-key-pool',
          order: 25,
          label: () => '号池',
        }, PoolSection))
      },
    }
  },
})
