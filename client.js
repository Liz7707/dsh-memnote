window.__ModuleLoader__.load({
  id: 'dsh-memnote',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const ROUTE = 'memory-panel'
    const PAGE_SIZE = 100
    const TABS = [
      ['overview', '概览'],
      ['memory', '记忆'],
      ['ai', 'AI 成本'],
      ['trend', '趋势'],
      ['maint', '维护'],
    ]
    const KIND_LABEL = { fact: '事实', decision: '决策', lesson: '教训', preference: '偏好', reference: '参考' }
    const STATUS_LABEL = { confirmed: '已确认', draft: '待确认', deprecated: '已替换', archived: '已归档' }

    /** Same-origin URL: a leading slash would escape reverse-proxy prefixes. */
    const routeUrl = (path) => new URL(`${ROUTE}/${path}`, document.baseURI).href

    async function api(path, body) {
      const isWrite = body !== undefined
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15_000)
      try {
        const response = await fetch(routeUrl(path), {
          method: isWrite ? 'POST' : 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: isWrite ? { 'content-type': 'application/json', 'x-dshmem': 'panel' } : undefined,
          body: isWrite ? JSON.stringify(body) : undefined,
        })
        const text = await response.text()
        let payload
        try {
          payload = text === '' ? undefined : JSON.parse(text)
        } catch {
          payload = undefined
        }
        if (!response.ok || payload?.ok === false) {
          throw new Error(`${path} → HTTP ${response.status}${payload?.error ? `：${payload.error}` : ''}`)
        }
        return payload.data
      } finally {
        clearTimeout(timer)
      }
    }

    const fmtInt = (value) => Number(value ?? 0).toLocaleString('zh-CN')
    const fmtTokens = (value) => {
      const number = Number(value ?? 0)
      if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(2)}M`
      if (number >= 1_000) return `${(number / 1_000).toFixed(1)}k`
      return String(number)
    }
    const fmtMoney = (value) => {
      const number = Number(value ?? 0)
      return number >= 1 ? `$${number.toFixed(2)}` : `$${number.toFixed(4)}`
    }
    const fmtPct = (value) => (value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`)
    const fmtTime = (at) => (at === undefined || at === 0 ? '—' : new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))
    const dayLabel = (day) => String(day ?? '').slice(5)
    const shortId = (id) => String(id ?? '').slice(0, 8)

    const css = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14 },
      head: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
      headTitle: { fontSize: 15, fontWeight: 600 },
      headMeta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #888)' },
      spacer: { flex: 1 },
      tabs: { display: 'flex', gap: 4, padding: 4, borderRadius: 10, background: 'var(--dsw-alias-bg-skeleton, #00000010)' },
      tab: {
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, #888)',
        borderRadius: 7,
        padding: '5px 12px',
        fontSize: 13,
        cursor: 'pointer',
      },
      tabActive: { background: 'var(--dsw-alias-settings-card-fill, #ffffff1a)', color: 'var(--dsw-alias-label-primary, inherit)', fontWeight: 600 },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 10 },
      card: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, #3336))',
        background: 'var(--dsw-alias-settings-card-fill, transparent)',
        borderRadius: 10,
        padding: '12px 14px',
      },
      hero: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        background: 'var(--dsw-alias-settings-card-fill, transparent)',
        borderRadius: 12,
        padding: '16px 18px',
        display: 'flex',
        gap: 20,
        flexWrap: 'wrap',
        alignItems: 'stretch',
      },
      heroMain: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 170 },
      heroValue: { fontSize: 30, fontWeight: 700, lineHeight: 1.15 },
      heroCols: { display: 'flex', gap: 22, flexWrap: 'wrap', alignItems: 'flex-end' },
      heroCol: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 92 },
      key: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #888)' },
      value: { fontSize: 20, fontWeight: 600, marginTop: 2 },
      valueSmall: { fontSize: 16, fontWeight: 600, marginTop: 2 },
      note: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #888)', marginTop: 2 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      section: { display: 'flex', flexDirection: 'column', gap: 8 },
      sectionHead: { display: 'flex', alignItems: 'center', gap: 8 },
      sectionTitle: { fontSize: 13, fontWeight: 600 },
      muted: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #888)' },
      delta: { fontSize: 11, color: 'var(--dsw-alias-label-secondary, #888)' },
      bar: { height: 6, borderRadius: 3, background: 'var(--dsw-alias-bg-skeleton, #00000012)', overflow: 'hidden', marginTop: 8 },
      barFill: { display: 'block', height: '100%', borderRadius: 3, background: 'var(--dsw-alias-brand-primary, #4f8cff)' },
      chart: { display: 'flex', alignItems: 'flex-end', gap: 4, height: 110, padding: '8px 2px 0' },
      chartCol: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: 4, minWidth: 0 },
      chartStack: { width: '100%', display: 'flex', flexDirection: 'column-reverse', borderRadius: 3, overflow: 'hidden', background: 'var(--dsw-alias-bg-skeleton, #00000012)' },
      chartLabel: { fontSize: 9, color: 'var(--dsw-alias-label-secondary, #888)', whiteSpace: 'nowrap' },
      legend: { display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11, color: 'var(--dsw-alias-label-secondary, #888)', marginTop: 6 },
      legendDot: { display: 'inline-block', width: 8, height: 8, borderRadius: 2, marginRight: 5 },
      list: { display: 'flex', flexDirection: 'column', gap: 8 },
      item: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        borderRadius: 10,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      },
      title: { fontSize: 14, fontWeight: 600 },
      sub: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #888)' },
      body: { fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      btn: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, inherit)',
        borderRadius: 8,
        padding: '4px 10px',
        fontSize: 12,
        cursor: 'pointer',
      },
      primary: { background: 'var(--dsw-alias-brand-primary, #4f8cff)', color: 'var(--dsw-alias-label-primary-foreground, #fff)', borderColor: 'transparent' },
      danger: { color: 'var(--dsw-alias-state-error-primary, #f85149)', borderColor: 'var(--dsw-alias-state-error-primary, #f85149)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        background: 'var(--dsw-alias-settings-card-fill, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        borderRadius: 8,
        padding: '6px 8px',
        fontSize: 13,
        fontFamily: 'inherit',
      },
      switchRow: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer', padding: '3px 8px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)' },
      pre: {
        margin: 0,
        padding: 10,
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-skeleton, #00000012)',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        maxHeight: 220,
        overflow: 'auto',
      },
      error: { color: 'var(--dsw-alias-state-error-primary, #f85149)', fontSize: 13, whiteSpace: 'pre-wrap' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12, display: 'block', overflowX: 'auto', maxWidth: '100%' },
      th: { textAlign: 'left', padding: '6px 8px', color: 'var(--dsw-alias-label-secondary, #888)', fontWeight: 500, borderBottom: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)', whiteSpace: 'nowrap' },
      td: { padding: '6px 8px', borderBottom: '0.5px solid var(--dsw-alias-settings-card-stroke, #2222)', verticalAlign: 'top', wordBreak: 'break-word' },
      tdNum: { padding: '6px 8px', borderBottom: '0.5px solid var(--dsw-alias-settings-card-stroke, #2222)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
    }

    function Card({ label, value, note, children }) {
      return h('div', { style: css.card }, [
        h('div', { key: 'k', style: css.key }, label),
        h('div', { key: 'v', style: css.value }, value),
        note === undefined ? null : h('div', { key: 'n', style: css.note }, note),
        children === undefined ? null : h('div', { key: 'c' }, children),
      ])
    }

    function Pill({ text, tone }) {
      const color = tone === 'ok' ? 'var(--dsw-alias-state-success-primary, #3fb950)' : tone === 'warn' ? 'var(--dsw-alias-state-warn-primary, #d29922)' : 'var(--dsw-alias-label-secondary, #888)'
      return h('span', {
        style: { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: `0.5px solid ${color}`, color, whiteSpace: 'nowrap' },
      }, text)
    }

    function Delta({ value }) {
      if (value === null || value === undefined) return h('span', { style: css.delta }, '—')
      if (value === 0) return h('span', { style: css.delta }, '持平')
      const up = value > 0
      return h('span', { style: css.delta }, `${up ? '▲' : '▼'} ${Math.abs(value * 100).toFixed(1)}%`)
    }

    function Progress({ value, max }) {
      const ratio = max > 0 ? Math.min(1, value / max) : 0
      return h('div', { style: css.bar }, h('span', { style: { ...css.barFill, width: `${Math.round(ratio * 100)}%` } }))
    }

    function EventChart({ daily, range }) {
      const rows = range === '7' ? daily.slice(-7) : daily
      const max = Math.max(0, ...rows.map((row) => row.injects + row.captures + row.pushes))
      if (rows.length === 0 || max === 0) return h('div', { style: css.muted }, '该时间范围内没有事件。')
      const colors = {
        injects: 'var(--dsw-alias-brand-primary, #4f8cff)',
        captures: 'var(--dsw-alias-state-warn-primary, #d29922)',
        pushes: 'var(--dsw-alias-state-success-primary, #3fb950)',
      }
      return h('div', null, [
        h('div', { key: 'peak', style: css.muted }, `峰值 ${max} 次/天`),
        h('div', { key: 'c', style: css.chart }, rows.map((row, index) => h('div', {
          key: row.day,
          style: css.chartCol,
          title: `${row.day} · 注入 ${row.injects} · 捕获 ${row.captures} · 推送 ${row.pushes}`,
        }, [
          h('div', { key: 's', style: { ...css.chartStack, height: Math.round(((row.injects + row.captures + row.pushes) / max) * 96) } }, [
            h('i', { key: 'a', style: { flex: Math.max(row.injects, 0.001), background: colors.injects } }),
            h('i', { key: 'b', style: { flex: Math.max(row.captures, 0.001), background: colors.captures } }),
            h('i', { key: 'c', style: { flex: Math.max(row.pushes, 0.001), background: colors.pushes } }),
          ]),
          h('span', { key: 'l', style: css.chartLabel }, rows.length > 8 && index % 2 === 1 ? '' : dayLabel(row.day)),
        ]))),
        h('div', { key: 'g', style: css.legend }, [
          h('span', { key: 'i' }, [h('i', { key: 'd', style: { ...css.legendDot, background: colors.injects } }), '注入']),
          h('span', { key: 'c' }, [h('i', { key: 'd', style: { ...css.legendDot, background: colors.captures } }), '捕获']),
          h('span', { key: 'p' }, [h('i', { key: 'd', style: { ...css.legendDot, background: colors.pushes } }), '推送']),
        ]),
      ])
    }

    function CostChart({ daily, range }) {
      const rows = range === '7' ? daily.slice(-7) : daily
      const max = Math.max(0, ...rows.map((row) => row.aiCostUsd))
      if (rows.length === 0 || max === 0) return h('div', { style: css.muted }, '该时间范围内没有 AI 调用。')
      return h('div', null, [
        h('div', { key: 'peak', style: css.muted }, `峰值 ${fmtMoney(max)}/天（USD 估算）`),
        h('div', { key: 'c', style: css.chart }, rows.map((row, index) => h('div', {
          key: row.day,
          style: css.chartCol,
          title: `${row.day} · ${row.aiCalls} 次 · ${fmtTokens(row.aiTokens)} token · ${fmtMoney(row.aiCostUsd)}`,
        }, [
          h('div', { key: 's', style: { ...css.chartStack, height: Math.round((row.aiCostUsd / max) * 96) } }, [
            h('i', { key: 'a', style: { flex: 1, background: 'var(--dsw-alias-brand-primary, #4f8cff)' } }),
          ]),
          h('span', { key: 'l', style: css.chartLabel }, rows.length > 8 && index % 2 === 1 ? '' : dayLabel(row.day)),
        ]))),
      ])
    }

    function MemoryItem({ record, onAct, onEdit, onPromote }) {
      const source = record.resolutionSource === 'ai' ? 'AI 复盘' : record.resolutionSource === 'manual' ? '手写' : record.resolutionSource === 'observed' ? '失败→成功' : ''
      return h('div', { style: css.item }, [
        h('div', { key: 'head', style: css.row }, [
          h(Pill, { key: 'k', text: KIND_LABEL[record.kind] ?? record.kind }),
          h(Pill, {
            key: 's',
            text: STATUS_LABEL[record.status] ?? record.status,
            tone: record.status === 'confirmed' ? 'ok' : record.status === 'draft' ? 'warn' : 'muted',
          }),
          source.length > 0 ? h(Pill, { key: 'src', text: source }) : null,
          h('span', { key: 'u', style: css.muted }, `复发 ${record.recurrence}`),
          record.pinned === true ? h('span', { key: 'p', style: css.muted }, '· 置顶') : null,
          record.promotedTo ? h('span', { key: 'pr', style: css.muted }, '· 已晋升') : null,
        ]),
        h('div', { key: 'title', style: css.title }, record.title),
        record.oneLiner ? h('div', { key: 'one', style: css.sub }, record.oneLiner) : null,
        h('div', { key: 'meta', style: css.muted }, `置信 ${Math.round((record.confidence ?? 0) * 100)}% · 更新 ${fmtTime(record.updatedAt)}${record.scope === 'user' ? ' · 用户级' : ''}`),
        h('div', { key: 'body', style: css.body }, record.body),
        h('div', { key: 'ops', style: css.row }, [
          record.status !== 'confirmed'
            ? h('button', { key: 'c', style: { ...css.btn, ...css.primary }, onClick: () => onAct(record.status === 'draft' ? 'confirm' : 'restore', record) }, record.status === 'draft' ? '确认' : '恢复')
            : null,
          record.status === 'draft' || record.status === 'confirmed'
            ? h('button', { key: 'r', style: css.btn, onClick: () => onAct('reject', record) }, '拒绝')
            : null,
          h('button', { key: 'e', style: css.btn, onClick: () => onEdit(record) }, '编辑'),
          h('button', {
            key: 'p',
            style: css.btn,
            onClick: () => onAct('pin', record, { pinned: record.pinned !== true }),
          }, record.pinned === true ? '取消置顶' : '置顶'),
          record.status === 'confirmed' && (record.scope === 'project' || record.scope === 'user')
            ? h('button', { key: 'prom', style: css.btn, onClick: () => onPromote(record) }, record.scope === 'user' ? '晋升到全局 AGENTS.md' : '晋升到 AGENTS.md')
            : null,
          h('button', {
            key: 'd',
            style: { ...css.btn, ...css.danger },
            onClick: () => {
              if (window.confirm(`删除「${record.title}」？正文会被销毁，只留审计墓碑。`)) onAct('remove', record)
            },
          }, '删除'),
        ]),
      ])
    }

    function Editor({ record, onSave, onCancel }) {
      const [title, setTitle] = useState(record.title)
      const [oneLiner, setOneLiner] = useState(record.oneLiner ?? '')
      const [body, setBody] = useState(record.body)
      return h('div', { style: css.item }, [
        h('div', { key: 't', style: css.sub }, '编辑记忆'),
        h('input', { key: 'i1', style: css.input, value: title, onChange: (event) => setTitle(event.target.value) }),
        h('input', { key: 'i2', style: css.input, value: oneLiner, placeholder: '一句话补充（索引里显示）', onChange: (event) => setOneLiner(event.target.value) }),
        h('textarea', { key: 'i3', style: { ...css.input, minHeight: 90 }, value: body, onChange: (event) => setBody(event.target.value) }),
        h('div', { key: 'ops', style: css.row }, [
          h('button', { key: 's', style: { ...css.btn, ...css.primary }, onClick: () => onSave({ title, oneLiner, body }) }, '保存'),
          h('button', { key: 'c', style: css.btn, onClick: onCancel }, '取消'),
        ]),
      ])
    }

    function Tabs({ tab, onChange }) {
      return h('div', { style: css.tabs }, TABS.map(([key, label]) => h('button', {
        key,
        style: { ...css.tab, ...(tab === key ? css.tabActive : {}) },
        onClick: () => onChange(key),
      }, label)))
    }

    function MemorySection() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [tab, setTab] = useState('overview')
      const [range, setRange] = useState('14')
      const [budgetDraft, setBudgetDraft] = useState(null)
      const [status, setStatus] = useState('all')
      const [query, setQuery] = useState('')
      const [editing, setEditing] = useState(null)
      const [plan, setPlan] = useState(null)
      const [notice, setNotice] = useState('')
      const [statusLine, setStatusLine] = useState('')
      const [promotion, setPromotion] = useState(null)
      const mounted = useRef(true)

      useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])

      const fetchPage = useCallback(async ({ offset = 0, append = false, q = query, st = status } = {}) => {
        const params = new URLSearchParams({ q, status: st, offset: String(offset), limit: String(PAGE_SIZE) })
        const next = await api(`state?${params.toString()}`)
        if (!mounted.current) return next
        setData((previous) => (append && previous !== null
          ? { ...next, records: [...previous.records, ...next.records] }
          : next))
        return next
      }, [query, status])

      const loadFirst = useCallback(async () => {
        try {
          await fetchPage({ offset: 0 })
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
      }, [fetchPage])

      useEffect(() => {
        const timer = setTimeout(() => { void loadFirst() }, 250)
        return () => clearTimeout(timer)
      }, [loadFirst])

      const guard = useCallback(async (operation) => {
        setBusy(true)
        setNotice('')
        setStatusLine('处理中…')
        try {
          await operation()
          setStatusLine((current) => (current === '处理中…' ? '完成' : current))
        } catch (failure) {
          const message = String(failure.message ?? failure)
          setError(message)
          setStatusLine(`失败：${message}`)
        } finally {
          setBusy(false)
        }
      }, [])

      const act = useCallback((type, record, extra = {}) => guard(async () => {
        await api('action', { type, id: record?.id, ...extra })
        await loadFirst()
        setEditing(null)
      }), [guard, loadFirst])

      const saveEdit = useCallback((record, patch) => guard(async () => {
        await api('action', { type: 'edit', id: record.id, patch })
        await loadFirst()
        setEditing(null)
      }), [guard, loadFirst])

      const setConfig = useCallback((patch) => guard(async () => {
        const result = await api('action', { type: 'setConfig', patch })
        setData((previous) => (previous === null ? previous : { ...previous, config: result.state.config }))
      }), [guard])

      const promote = useCallback((record) => guard(async () => {
        const outcome = await api('action', { type: 'promotePreview', id: record.id })
        const preview = outcome.result
        setPromotion({ record, ...preview })
        setStatusLine(`待审内容已生成：${preview.file}${preview.create ? '（文件不存在，确认后将新建）' : ''}`)
      }), [guard])

      const confirmPromotion = useCallback(() => guard(async () => {
        if (promotion === null) return
        const outcome = await api('action', {
          type: 'promoteApply',
          id: promotion.record.id,
          content: promotion.content,
          create: promotion.create,
        })
        const result = outcome.result
        setPromotion(null)
        await loadFirst()
        setStatusLine(`已写入 ${result.file}${result.created ? '（新建）' : '（原文件已备份）'}`)
      }), [guard, loadFirst, promotion])

      const runPlan = useCallback(() => guard(async () => {
        setPlan(await api('gc/plan', {}))
      }), [guard])

      const runGc = useCallback(() => {
        if (!window.confirm('执行 GC？会先备份，再按设计合并/归档/墓碑；confirmed 永不直接删除。')) {
          setStatusLine('已取消')
          return
        }
        void guard(async () => {
          const result = await api('gc/run', {})
          setPlan(null)
          setStatusLine(`GC 完成：合并 ${result.report.applied.merge} · 归档 ${result.report.applied.archive} · 墓碑 ${result.report.applied.tombstone} · 封存 ${result.report.sealed.length}`)
          await loadFirst()
        })
      }, [guard, loadFirst])

      const makeReport = useCallback(() => guard(async () => {
        const result = await api('report', {})
        setStatusLine(`看板已生成：${result.path}`)
      }), [guard])

      if (data === null) {
        return h('div', { style: css.wrap }, [
          h('div', { key: 'l', style: css.muted }, error.length > 0 ? `加载失败：${error}` : '正在加载记忆…'),
        ])
      }

      const m = data.metrics ?? {}
      const cost = m.cost ?? {}
      const push = m.push ?? {}
      const quality = m.quality ?? {}
      const llm = m.llm ?? {}
      const activity = m.activity ?? { daily: [] }
      const growth = m.growth ?? {}
      const daily = activity.daily ?? []
      const today = activity.today ?? {}
      const aiToday = llm.today ?? {}
      const aiYesterday = llm.yesterday ?? {}
      const stats = data.stats ?? {}
      const config = data.config ?? {}
      const shown = data.records ?? []
      const recordTitle = new Map()
      for (const record of shown) recordTitle.set(record.id, record.title)
      const recentCalls = data.llmRecent ?? (llm.recent ?? []).map((entry) => ({ ...entry, title: recordTitle.get(entry.recordId) ?? '' }))
      const drafts = shown.filter((record) => record.status === 'draft')
      const budget = data.index?.budget ?? 0
      const pressure = budget > 0 ? Math.min(1, (data.index?.chars ?? 0) / budget) : 0
      const budgetValue = budgetDraft ?? config.maxIndexChars ?? 600
      const commitBudget = () => {
        const value = budgetDraft
        if (value === null) return
        setBudgetDraft(null)
        if (value !== config.maxIndexChars) void setConfig({ maxIndexChars: value })
      }
      const aiCalls = llm.calls ?? 0
      const aiOk = llm.ok ?? 0
      const aiRate = aiCalls === 0 ? null : aiOk / aiCalls
      const maxCalls = config.aiMaxCallsPerDay ?? 0
      const maxTokens = config.aiMaxTokensPerDay ?? 0
      const recurrenceRows = (push.recurrence ?? [])
        .slice()
        .sort((left, right) => right.count - left.count)
        .slice(0, 6)

      const rangeTabs = h('div', { key: 'range', style: css.row }, [
        h('span', { key: 'l', style: css.muted }, '统计范围'),
        h('div', { key: 't', style: css.tabs }, [['7', '近 7 天'], ['14', '近 14 天']].map(([key, label]) => h('button', {
          key,
          style: { ...css.tab, ...(range === key ? css.tabActive : {}) },
          onClick: () => setRange(key),
        }, label))),
      ])

      const overview = h('div', { key: 'overview', style: css.wrap }, [
        h('div', { key: 'hero', style: css.hero }, [
          h('div', { key: 'main', style: css.heroMain }, [
            h('div', { key: 'k', style: css.key }, '累计记忆'),
            h('div', { key: 'v', style: css.heroValue }, `${fmtInt(stats.confirmed)} 条`),
            h('div', { key: 'n', style: css.note }, `共 ${fmtInt(stats.total)} 条 · 草稿 ${fmtInt(stats.draft)} · 7 日新增 ${fmtInt(growth.added7d)}`),
          ]),
          h('div', { key: 'cols', style: css.heroCols }, [
            h('div', { key: 'i', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '注入'),
              h('div', { key: 'v', style: css.valueSmall }, `${fmtInt(cost.injections)} 次`),
              h('div', { key: 'n', style: css.note }, `${fmtInt(cost.sessions)} 个会话`),
            ]),
            h('div', { key: 'c', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '平均注入'),
              h('div', { key: 'v', style: css.valueSmall }, `${fmtInt(cost.avgChars)} 字`),
              h('div', { key: 'n', style: css.note }, `最近 ${fmtInt(cost.latestChars)} / 预算 ${fmtInt(budget)}`),
            ]),
            h('div', { key: 'a', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, 'AI 成本'),
              h('div', { key: 'v', style: css.valueSmall }, fmtMoney(llm.costUsd)),
              h('div', { key: 'n', style: css.note }, `${fmtInt(aiCalls)} 次 · ${fmtTokens(llm.totalTokens)} token`),
            ]),
            h('div', { key: 'p', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '推送'),
              h('div', { key: 'v', style: css.valueSmall }, `${fmtInt(push.count)} 次`),
              h('div', { key: 'n', style: css.note }, `有效 ${fmtInt(push.effective)} 次`),
            ]),
          ]),
        ]),
        h('div', { key: 'cards', style: css.cards }, [
          h(Card, { key: 'cost', label: '注入成本', value: `${fmtInt(cost.avgChars)} 字/次`, note: `索引压力 ${Math.round(pressure * 100)}%`, children: h(Progress, { value: cost.latestChars ?? 0, max: budget }) }),
          h(Card, {
            key: 'push',
            label: '推送有效率',
            value: push.efficacy === null || push.efficacy === undefined ? '—' : fmtPct(push.efficacy),
            note: `${fmtInt(push.effective)}/${fmtInt(push.count)} 次推送后 30 分钟未复发${push.count > 0 && push.count < 20 ? ' · 样本不足 20' : ''}`,
          }),
          h(Card, {
            key: 'ai',
            label: '今日 AI 成本',
            value: fmtMoney(aiToday.costUsd),
            note: `${fmtInt(aiToday.calls)} 次 · ${fmtTokens(aiToday.tokens)} token · USD 估算`,
            children: h('div', { style: css.delta }, ['较昨日全天 ', h(Delta, { value: llm.delta?.costPct })]),
          }),
          h(Card, { key: 'dup', label: '重复交代', value: fmtInt(quality.duplicateRemembers), note: `自动重复 ${fmtInt(quality.duplicateAuto)} 对 · 复发 ${fmtInt((push.recurrence ?? []).reduce((sum, item) => sum + item.count, 0))}` }),
        ]),
        h('div', { key: 'trend', style: css.section }, [
          h('div', { key: 'h', style: css.sectionHead }, [h('div', { key: 't', style: css.sectionTitle }, '近 14 天事件'), h('div', { key: 's', style: css.spacer }), rangeTabs]),
          h('div', { key: 'c', style: css.card }, h(EventChart, { daily, range })),
        ]),
        (stats.draft ?? 0) > 0 ? h('div', { key: 'queue', style: css.card }, [
          h('div', { key: 'h', style: css.row }, [
            h('div', { key: 't', style: css.sectionTitle }, `待确认 ${fmtInt(stats.draft)} 条`),
            h('div', { key: 'm', style: css.muted }, '草稿不注入，确认后才进索引'),
          ]),
          drafts.length === 0
            ? h('div', { key: 'empty', style: { ...css.row, marginTop: 8 } }, [
              h('span', { key: 'm', style: css.muted }, '当前筛选下没有草稿，'),
              h('button', { key: 'a', style: css.btn, onClick: () => { setStatus('draft'); setTab('memory') } }, '去记忆页处理'),
            ])
            : h('div', { key: 'l', style: { ...css.list, marginTop: 8 } }, drafts.slice(0, 3).map((record) => h('div', { key: record.id, style: { ...css.item, padding: '8px 10px' } }, [
            h('div', { key: 't', style: css.title }, record.title),
            h('div', { key: 'o', style: css.sub }, record.oneLiner ?? ''),
            h('div', { key: 'b', style: css.row }, [
              h('button', { key: 'c', style: { ...css.btn, ...css.primary }, onClick: () => void act('confirm', record) }, '确认'),
              h('button', { key: 'r', style: css.btn, onClick: () => void act('reject', record) }, '拒绝'),
              h('button', { key: 'a', style: css.btn, onClick: () => { setStatus('draft'); setTab('memory') } }, '去记忆页处理'),
            ]),
          ]))),
        ]) : null,
      ])

      const memoryTab = h('div', { key: 'memory', style: css.wrap }, [
        h('div', { key: 'counts', style: css.cards }, [
          h(Card, { key: 'c', label: '已确认', value: fmtInt(stats.confirmed), note: '注入索引的候选' }),
          h(Card, { key: 'd', label: '待确认', value: fmtInt(stats.draft), note: '草稿不注入' }),
          h(Card, { key: 'a', label: '归档', value: fmtInt(stats.archived), note: '恢复后重新候选' }),
          h(Card, { key: 'r', label: '已替换', value: fmtInt(stats.deprecated), note: '不参与检索与注入' }),
        ]),
        h('div', { key: 'kinds', style: css.row }, Object.entries(data.kindCounts ?? {}).map(([kind, count]) => h('span', { key: kind, style: css.muted }, `${KIND_LABEL[kind] ?? kind} ${fmtInt(count)}`))),
        h('div', { key: 'toggles', style: css.row }, [
          ['autoCapture', '自动捕获失败'],
          ['pushOnFailure', '失败时推送解法'],
          ['promptHint', '注入使用提示'],
          ['aiEnabled', '启用 AI 复盘'],
          ['aiAuto', '复发时自动复盘'],
        ].map(([key, label]) => h('label', { key, style: css.switchRow }, [
          h('input', {
            key: 'i',
            type: 'checkbox',
            checked: config[key] === true,
            disabled: busy,
            onChange: (event) => void setConfig({ [key]: event.target.checked }),
          }),
          label,
        ]))),
        h('div', { key: 'budget', style: css.row }, [
          h('span', { key: 'l', style: css.muted }, `项目索引预算 ${fmtInt(budgetValue)} 字`),
          h('input', {
            key: 'i',
            type: 'range',
            min: 400,
            max: 4000,
            step: 100,
            value: budgetValue,
            disabled: busy,
            onChange: (event) => setBudgetDraft(Number(event.target.value)),
            onPointerUp: commitBudget,
            onKeyUp: commitBudget,
            onBlur: commitBudget,
          }),
          h('span', { key: 'p', style: css.muted }, `压力 ${Math.round(pressure * 100)}%`),
        ]),
        h('div', { key: 'tools', style: css.row }, [
          h('input', {
            key: 'q',
            style: { ...css.input, flex: 1, minWidth: 160 },
            placeholder: '搜索标题/正文（服务端过滤）',
            value: query,
            onChange: (event) => setQuery(event.target.value),
          }),
          h('div', { key: 'tabs', style: css.tabs }, [
            ['all', '全部'], ['draft', '待确认'], ['confirmed', '已确认'], ['archived', '归档/替换'],
          ].map(([key, label]) => h('button', {
            key,
            style: { ...css.tab, ...(status === key ? css.tabActive : {}) },
            onClick: () => setStatus(key),
          }, label))),
        ]),
        h('div', { key: 'list', style: css.list }, shown.map((record) => (
          editing?.id === record.id
            ? h(Editor, { key: record.id, record, onSave: (patch) => void saveEdit(record, patch), onCancel: () => setEditing(null) })
            : h(MemoryItem, {
              key: record.id,
              record,
              onAct: (type, item, extra) => void act(type, item, extra),
              onEdit: setEditing,
              onPromote: (item) => void promote(item),
            })
        ))),
        shown.length === 0 ? h('div', { key: 'empty', style: css.muted }, '没有匹配的记忆。') : null,
        shown.length < (data.page?.total ?? 0)
          ? h('button', {
            key: 'more',
            style: { ...css.btn, alignSelf: 'center' },
            disabled: busy,
            onClick: () => void guard(async () => {
              await fetchPage({ offset: shown.length, append: true })
            }),
          }, `加载更多（${shown.length}/${data.page.total}）`)
          : null,
      ])

      const aiTab = h('div', { key: 'ai', style: css.wrap }, [
        h('div', { key: 'hero', style: css.hero }, [
          h('div', { key: 'main', style: css.heroMain }, [
            h('div', { key: 'k', style: css.key }, '累计 AI 成本（估算 USD，非账单）'),
            h('div', { key: 'v', style: css.heroValue }, fmtMoney(llm.costUsd)),
            h('div', { key: 'n', style: css.note }, `${fmtInt(aiCalls)} 次 · 输入 ${fmtTokens(llm.inputTokens)} · 输出 ${fmtTokens(llm.outputTokens)} · 缓存读 ${fmtTokens(llm.cacheReadTokens)}`),
          ]),
          h('div', { key: 'cols', style: css.heroCols }, [
            h('div', { key: 't', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '今日'),
              h('div', { key: 'v', style: css.valueSmall }, fmtMoney(aiToday.costUsd)),
              h('div', { key: 'n', style: css.note }, ['较昨日全天 ', h(Delta, { value: llm.delta?.costPct })]),
            ]),
            h('div', { key: 'y', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '昨日'),
              h('div', { key: 'v', style: css.valueSmall }, fmtMoney(aiYesterday.costUsd)),
              h('div', { key: 'n', style: css.note }, `${fmtInt(aiYesterday.calls)} 次 · ${fmtTokens(aiYesterday.tokens)} token`),
            ]),
            h('div', { key: 'a', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '平均每次'),
              h('div', { key: 'v', style: css.valueSmall }, fmtMoney(aiCalls === 0 ? 0 : (llm.costUsd ?? 0) / aiCalls)),
              h('div', { key: 'n', style: css.note }, `成功 ${fmtInt(aiOk)} / 失败 ${fmtInt(llm.failed)}`),
            ]),
            h('div', { key: 'r', style: css.heroCol }, [
              h('div', { key: 'k', style: css.key }, '成功率'),
              h('div', { key: 'v', style: css.valueSmall }, aiRate === null ? '—' : fmtPct(aiRate)),
              h('div', { key: 'n', style: css.note }, `均耗时 ${fmtInt(llm.avgMs)} ms`),
            ]),
          ]),
        ]),
        h('div', { key: 'caps', style: css.card }, [
          h('div', { key: 't', style: css.sectionTitle }, '今日预算'),
          h('div', { key: 'c', style: { ...css.row, marginTop: 8, alignItems: 'stretch', gap: 18 } }, [
            h('div', { key: 'calls', style: { flex: 1, minWidth: 180 } }, [
              h('div', { key: 'l', style: css.row }, [
                h('span', { key: 'k', style: css.muted }, `调用 ${fmtInt(aiToday.calls)} / ${fmtInt(maxCalls)}`),
              ]),
              h(Progress, { value: aiToday.calls ?? 0, max: maxCalls }),
            ]),
            h('div', { key: 'tokens', style: { flex: 1, minWidth: 180 } }, [
              h('div', { key: 'l', style: css.row }, [
                h('span', { key: 'k', style: css.muted }, `Token ${fmtTokens(aiToday.tokens)} / ${fmtTokens(maxTokens)}`),
              ]),
              h(Progress, { value: aiToday.tokens ?? 0, max: maxTokens }),
            ]),
          ]),
          h('div', { key: 'n', style: { ...css.muted, marginTop: 6 } }, `单价 ${config.aiPriceInputPerM ?? 0}/${config.aiPriceOutputPerM ?? 0}/${config.aiPriceCacheReadPerM ?? 0} USD/百万 token（输入/输出/缓存读）· 金额为估算，不是账单`),
        ]),
        h('div', { key: 'recent', style: css.card }, [
          h('div', { key: 't', style: css.sectionTitle }, '最近调用'),
          recentCalls.length === 0
            ? h('div', { key: 'e', style: { ...css.muted, marginTop: 8 } }, '还没有 AI 调用。错误类复发且有成功样本时才会触发复盘。')
            : h('table', { key: 'tbl', style: { ...css.table, marginTop: 8 } }, [
              h('thead', { key: 'h' }, h('tr', null, [
                h('th', { key: 't', style: css.th }, '时间'),
                h('th', { key: 'm', style: css.th }, '记忆'),
                h('th', { key: 'k', style: css.th }, 'token'),
                h('th', { key: 'c', style: css.th }, '成本'),
                h('th', { key: 'd', style: css.th }, '耗时'),
                h('th', { key: 'r', style: css.th }, '结果'),
              ])),
              h('tbody', { key: 'b' }, recentCalls.map((entry, index) => {
                const usage = entry.usage ?? {}
                const tokens = Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)
                return h('tr', { key: `${entry.recordId ?? 'x'}-${entry.at ?? index}` }, [
                  h('td', { key: 't', style: css.td }, fmtTime(entry.at)),
                  h('td', { key: 'm', style: css.td }, entry.title || recordTitle.get(entry.recordId) || shortId(entry.recordId)),
                  h('td', { key: 'k', style: css.tdNum }, fmtTokens(tokens)),
                  h('td', { key: 'c', style: css.tdNum }, fmtMoney(entry.costUsd)),
                  h('td', { key: 'd', style: css.tdNum }, `${fmtInt(entry.ms)} ms`),
                  h('td', { key: 'r', style: css.td }, entry.ok === true ? h(Pill, { text: '成功', tone: 'ok' }) : h(Pill, { text: entry.error ?? '失败', tone: 'warn' })),
                ])
              })),
            ]),
        ]),
        (llm.byModel ?? []).length > 0 ? h('div', { key: 'models', style: css.card }, [
          h('div', { key: 't', style: css.sectionTitle }, '按模型'),
          h('table', { key: 'tbl', style: { ...css.table, marginTop: 8 } }, [
            h('thead', { key: 'h' }, h('tr', null, [
              h('th', { key: 'm', style: css.th }, '模型'),
              h('th', { key: 'c', style: css.th }, '调用'),
              h('th', { key: 't', style: css.th }, 'token'),
              h('th', { key: 'u', style: css.th }, '估算成本'),
            ])),
            h('tbody', { key: 'b' }, (llm.byModel ?? []).map((row) => h('tr', { key: row.model }, [
              h('td', { key: 'm', style: css.td }, row.model),
              h('td', { key: 'c', style: css.tdNum }, fmtInt(row.calls)),
              h('td', { key: 't', style: css.tdNum }, fmtTokens(row.tokens)),
              h('td', { key: 'u', style: css.tdNum }, fmtMoney(row.costUsd)),
            ]))),
          ]),
        ]) : null,
      ])

      const trendTab = h('div', { key: 'trend', style: css.wrap }, [
        h('div', { key: 'h', style: css.row }, [h('div', { key: 't', style: css.sectionTitle }, '事件与成本趋势'), h('div', { key: 's', style: css.spacer }), rangeTabs]),
        h('div', { key: 'events', style: css.card }, [
          h('div', { key: 't', style: css.sub }, '事件（注入 / 捕获 / 推送）'),
          h(EventChart, { daily, range }),
        ]),
        h('div', { key: 'cost', style: css.card }, [
          h('div', { key: 't', style: css.sub }, 'AI 成本（按天，USD 估算）'),
          h(CostChart, { daily, range }),
        ]),
        h('div', { key: 'table', style: css.card }, [
          h('div', { key: 't', style: css.sectionTitle }, '明细'),
          h('table', { key: 'tbl', style: { ...css.table, marginTop: 8 } }, [
            h('thead', { key: 'h' }, h('tr', null, [
              h('th', { key: 'd', style: css.th }, '日期'),
              h('th', { key: 'i', style: css.th }, '注入'),
              h('th', { key: 'c', style: css.th }, '捕获'),
              h('th', { key: 'p', style: css.th }, '推送'),
              h('th', { key: 'a', style: css.th }, 'AI 调用'),
              h('th', { key: 't', style: css.th }, 'token'),
              h('th', { key: 'u', style: css.th }, '成本'),
            ])),
            h('tbody', { key: 'b' }, (range === '7' ? daily.slice(-7) : daily).slice().reverse().map((row) => h('tr', { key: row.day }, [
              h('td', { key: 'd', style: css.td }, row.day),
              h('td', { key: 'i', style: css.tdNum }, fmtInt(row.injects)),
              h('td', { key: 'c', style: css.tdNum }, fmtInt(row.captures)),
              h('td', { key: 'p', style: css.tdNum }, fmtInt(row.pushes)),
              h('td', { key: 'a', style: css.tdNum }, fmtInt(row.aiCalls)),
              h('td', { key: 't', style: css.tdNum }, fmtTokens(row.aiTokens)),
              h('td', { key: 'u', style: css.tdNum }, fmtMoney(row.aiCostUsd)),
            ]))),
          ]),
        ]),
        h('div', { key: 'signals', style: css.cards }, [
          h(Card, { key: 'recur', label: '复发', value: fmtInt((push.recurrence ?? []).reduce((sum, item) => sum + item.count, 0)), note: '推送后同一错误类再次失败' }),
          h(Card, { key: 'dup', label: '重复交代', value: fmtInt(quality.duplicateRemembers), note: `自动重复 ${fmtInt(quality.duplicateAuto)} 对` }),
          h(Card, { key: 'inj', label: '被注入记忆', value: fmtInt(quality.injectedRecords), note: `已确认 ${fmtInt(stats.confirmed)} 条` }),
          h(Card, { key: 'cap', label: '捕获', value: fmtInt(m.capture?.failures ?? 0), note: `去重后 ${fmtInt(m.capture?.uniqueFailures ?? 0)} 类 · 配对 ${fmtInt(m.capture?.successes ?? 0)}` }),
        ]),
        recurrenceRows.length > 0 ? h('div', { key: 'top', style: css.card }, [
          h('div', { key: 't', style: css.sectionTitle }, '复发最多的记忆'),
          h('div', { key: 'l', style: { ...css.list, marginTop: 8 } }, recurrenceRows.map((item) => h('div', { key: item.id, style: { ...css.item, padding: '8px 10px' } }, [
            h('div', { key: 't', style: css.title }, recordTitle.get(item.id) ?? shortId(item.id)),
            h('div', { key: 'n', style: css.sub }, `复发 ${item.count} 次`),
          ]))),
        ]) : null,
      ])

      const maintTab = h('div', { key: 'maint', style: css.wrap }, [
        h('div', { key: 'ops', style: css.row }, [
          h('button', { key: 'r', style: css.btn, disabled: busy, onClick: () => void makeReport() }, '生成体检看板'),
          h('button', {
            key: 'b',
            style: css.btn,
            disabled: busy,
            onClick: () => void guard(async () => {
              const result = await api('action', { type: 'rebuild' })
              setData(result.state)
              setStatusLine('索引已重算；新会话会拿到这份快照（当前会话不变）')
            }),
          }, '重建索引快照'),
          h('button', { key: 'p', style: css.btn, disabled: busy, onClick: () => void runPlan() }, 'GC 预演'),
          h('button', { key: 'g', style: { ...css.btn, ...css.danger }, disabled: busy, onClick: () => void runGc() }, '执行 GC'),
        ]),
        h('div', { key: 'status', style: css.muted }, statusLine || (data.gc?.last > 0 ? `上次 GC ${new Date(data.gc.last).toLocaleString()}` : '从未执行 GC')),
        h('div', { key: 'gcopts', style: css.row }, [
          h('label', { key: 'auto', style: css.switchRow }, [
            h('input', {
              key: 'i',
              type: 'checkbox',
              checked: config.gcAuto === true,
              disabled: busy,
              onChange: (event) => void setConfig({ gcAuto: event.target.checked }),
            }),
            '自动 GC',
          ]),
          h('span', { key: 'p', style: css.muted }, `策略 ${config.gcPolicy ?? 'standard'} · 项目上限 ${fmtInt(config.projectCap)} · 用户上限 ${fmtInt(config.userCap)} · 用户索引预算 ${fmtInt(config.maxUserChars)} 字`),
        ]),
        plan === null ? null : h('div', { key: 'plan', style: css.item }, [
          h('div', { key: 't', style: css.sub }, `预演：合并 ${plan.counts.merge} · 归一化 ${plan.counts.normalize} · 归档 ${plan.counts.archive} · 墓碑 ${plan.counts.tombstone} · 封存 ${plan.counts.seal}${plan.truncated ? '（超出单次 15% 上限，已截断）' : ''}`),
          h('div', { key: 'l', style: css.muted }, plan.actions.slice(0, 12).map((action) => `${action.type}${action.id ? ` #${String(action.id).slice(0, 8)}` : ''}${action.reason ? `（${action.reason}）` : ''}`).join(' · ') || '没有可执行的动作'),
        ]),
        h('div', { key: 'files', style: css.card }, [
          h('div', { key: 't', style: css.sectionTitle }, '数据与配置'),
          h('div', { key: 'l', style: { ...css.list, marginTop: 8 } }, [
            h('div', { key: 'd', style: css.sub }, `数据目录：${config.storeDir ?? ''}`),
            h('div', { key: 'f', style: css.sub }, `records.json · audit.jsonl · llm.jsonl · gc.jsonl · snapshots/ · report.html · 墓碑 ${fmtInt(stats.tombstones)}`),
            h('div', { key: 'ai', style: css.sub }, `AI：${config.aiEnabled === true ? '开启' : '关闭'} · 自动 ${config.aiAuto === true ? '开' : '关'} · 复发阈值 ${fmtInt(config.aiMinRecurrence)} · 日上限 ${fmtInt(config.aiMaxCallsPerDay)} 次 / ${fmtTokens(config.aiMaxTokensPerDay)} token`),
            h('div', { key: 'route', style: css.sub }, `路由：${config.aiProvider ? `${config.aiProvider}/${config.aiModel}` : '跟随捕获失败的会话'}`),
          ]),
        ]),
        h('details', { key: 'index' }, [
          h('summary', { key: 's', style: css.sub }, `索引预览（${fmtInt(data.index?.chars)} 字 · ${fmtInt(data.index?.ids?.length)} 条，下次会话生效）`),
          h('pre', { key: 'p', style: css.pre }, data.index?.text?.length > 0 ? data.index.text : '（索引为空）'),
        ]),
      ])

      const promotionBlock = promotion === null ? null : h('div', { key: 'promo', style: css.item }, [
        h('div', { key: 't', style: css.sub }, `晋升预览 · ${promotion.file}${promotion.create ? '（文件不存在，确认后将新建）' : ''}`),
        h('div', { key: 'h', style: css.muted }, '下面是完整文件内容，可以直接改；只有点“确认写入”才会落盘。'),
        h('textarea', {
          key: 'e',
          style: { ...css.input, minHeight: 220, fontFamily: 'ui-monospace,Consolas,monospace', whiteSpace: 'pre' },
          value: String(promotion.content ?? ''),
          onChange: (event) => setPromotion({ ...promotion, content: event.target.value }),
        }),
        h('div', { key: 'ops', style: css.row }, [
          h('button', {
            key: 'ok',
            style: { ...css.btn, ...css.primary },
            disabled: busy,
            onClick: () => void confirmPromotion(),
          }, promotion.create ? '创建并写入' : '确认写入'),
          h('button', { key: 'cancel', style: css.btn, onClick: () => setPromotion(null) }, '取消'),
        ]),
      ])

      const current = tab === 'memory' ? memoryTab : tab === 'ai' ? aiTab : tab === 'trend' ? trendTab : tab === 'maint' ? maintTab : overview

      return h('div', { style: css.wrap }, [
        h('div', { key: 'head', style: css.head }, [
          h('div', { key: 't', style: css.headTitle }, '跨会话记忆'),
          h('div', { key: 'm', style: css.headMeta }, `数据更新于 ${new Date(data.at).toLocaleString('zh-CN')} · ${config.storeDir ?? ''}`),
          h('div', { key: 's', style: css.spacer }),
          h('button', { key: 'refresh', style: css.btn, disabled: busy, onClick: () => void loadFirst() }, busy ? '刷新中…' : '刷新'),
        ]),
        h(Tabs, { key: 'tabs', tab, onChange: setTab }),
        error.length > 0 ? h('div', { key: 'err', style: css.error }, error) : null,
        statusLine.length > 0 ? h('div', { key: 'status', style: css.muted }, statusLine) : null,
        promotionBlock,
        current,
      ])
    }

    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: '' }
      }

      static getDerivedStateFromError(error) {
        return { error: String(error?.message ?? error) }
      }

      render() {
        if (this.state.error.length > 0) {
          return h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #f85149)', fontSize: 13, whiteSpace: 'pre-wrap' } }, `记忆面板渲染失败：${this.state.error}`)
        }
        return this.props.children
      }
    }

    const Section = () => h(ErrorBoundary, null, h(MemorySection))

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'memory-panel',
          order: 60,
          label: () => '记忆',
        }, Section))
      },
    }
  },
})