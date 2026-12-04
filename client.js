window.__ModuleLoader__.load({
  id: 'dsh-memnote',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const ROUTE = 'memory-panel'
    const PAGE_SIZE = 100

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

    const css = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14 },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10 },
      card: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border, #3336))',
        background: 'var(--dsw-alias-settings-card-fill, transparent)',
        borderRadius: 10,
        padding: '10px 12px',
      },
      key: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #888)' },
      value: { fontSize: 20, fontWeight: 600, marginTop: 2 },
      note: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #888)', marginTop: 2 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      tabs: { display: 'flex', gap: 6, flexWrap: 'wrap' },
      tab: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        background: 'transparent',
        color: 'var(--dsw-alias-text-primary, inherit)',
        borderRadius: 999,
        padding: '3px 10px',
        fontSize: 12,
        cursor: 'pointer',
      },
      tabActive: { background: 'var(--dsw-alias-accent, #4f8cff)', color: '#fff', borderColor: 'transparent' },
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
      sub: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #888)' },
      body: { fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      btn: {
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        background: 'transparent',
        color: 'var(--dsw-alias-text-primary, inherit)',
        borderRadius: 8,
        padding: '3px 10px',
        fontSize: 12,
        cursor: 'pointer',
      },
      primary: { background: 'var(--dsw-alias-accent, #4f8cff)', color: '#fff', borderColor: 'transparent' },
      danger: { color: '#f85149', borderColor: '#f8514966' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #3336)',
        background: 'var(--dsw-alias-settings-card-fill, transparent)',
        color: 'var(--dsw-alias-text-primary, inherit)',
        borderRadius: 8,
        padding: '6px 8px',
        fontSize: 13,
        fontFamily: 'inherit',
      },
      pre: {
        margin: 0,
        padding: 10,
        borderRadius: 8,
        background: 'var(--dsw-alias-code-fill, #00000012)',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        maxHeight: 220,
        overflow: 'auto',
      },
      error: { color: '#f85149', fontSize: 13, whiteSpace: 'pre-wrap' },
      muted: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #888)' },
    }

    function Card({ label, value, note }) {
      return h('div', { style: css.card }, [
        h('div', { key: 'k', style: css.key }, label),
        h('div', { key: 'v', style: css.value }, value),
        note === undefined ? null : h('div', { key: 'n', style: css.note }, note),
      ])
    }

    function Pill({ text, tone }) {
      const color = tone === 'ok' ? '#3fb950' : tone === 'warn' ? '#d29922' : 'var(--dsw-alias-text-secondary, #888)'
      return h('span', {
        style: { fontSize: 11, padding: '1px 7px', borderRadius: 999, border: `0.5px solid ${color}`, color },
      }, text)
    }

    const KIND_LABEL = { fact: '事实', decision: '决策', lesson: '教训', preference: '偏好', reference: '参考' }
    const STATUS_LABEL = { confirmed: '已确认', draft: '待确认', deprecated: '已替换', archived: '已归档' }

    function MemoryItem({ record, onAct, onEdit, onPromote }) {
      return h('div', { style: css.item }, [
        h('div', { key: 'head', style: css.row }, [
          h(Pill, { key: 'k', text: KIND_LABEL[record.kind] ?? record.kind }),
          h(Pill, {
            key: 's',
            text: STATUS_LABEL[record.status] ?? record.status,
            tone: record.status === 'confirmed' ? 'ok' : record.status === 'draft' ? 'warn' : 'muted',
          }),
          h('span', { key: 'u', style: css.muted }, `用过 ${record.usedCount} · 复发 ${record.recurrence}`),
          record.pinned === true ? h('span', { key: 'p', style: css.muted }, '· 置顶') : null,
          record.promotedTo ? h('span', { key: 'pr', style: css.muted }, '· 已晋升') : null,
        ]),
        h('div', { key: 'title', style: css.title }, record.title),
        record.oneLiner ? h('div', { key: 'one', style: css.sub }, record.oneLiner) : null,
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

    function MemorySection() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState('all')
      const [query, setQuery] = useState('')
      const [editing, setEditing] = useState(null)
      const [plan, setPlan] = useState(null)
      const [notice, setNotice] = useState('')
      const [statusLine, setStatusLine] = useState('')
      const [promotion, setPromotion] = useState(null)
      const mounted = useRef(true)

      useEffect(() => () => { mounted.current = false }, [])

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
        const preview = await api('action', { type: 'promotePreview', id: record.id })
        setPromotion({ record, ...preview })
        setStatusLine(`待审内容已生成：${preview.file}${preview.create ? '（文件不存在，确认后将新建）' : ''}`)
      }), [guard])

      const confirmPromotion = useCallback(() => guard(async () => {
        if (promotion === null) return
        const result = await api('action', {
          type: 'promoteApply',
          id: promotion.record.id,
          content: promotion.content,
          create: promotion.create,
        })
        setPromotion(null)
        await loadFirst()
        setStatusLine(`已写入 ${result.file}${result.created ? '（新建）' : '（原文件已备份）'}`)
      }), [guard, loadFirst, promotion])

      const runPlan = useCallback(() => guard(async () => {
        setPlan(await api('gc/plan', {}))
      }), [guard])

      const runGc = useCallback(() => guard(async () => {
        if (!window.confirm('执行 GC？会先备份，再按设计合并/归档/墓碑；confirmed 永不直接删除。')) return
        const result = await api('gc/run', {})
        setPlan(null)
        setStatusLine(`GC 完成：合并 ${result.report.applied.merge} · 归档 ${result.report.applied.archive} · 墓碑 ${result.report.applied.tombstone} · 封存 ${result.report.sealed.length}`)
        await loadFirst()
      }), [guard, loadFirst])

      const makeReport = useCallback(() => guard(async () => {
        const result = await api('report', {})
        setStatusLine(`看板已生成：${result.path}`)
      }), [guard])

      if (data === null) {
        return h('div', { style: css.wrap }, [
          h('div', { key: 'l', style: css.muted }, error.length > 0 ? `加载失败：${error}` : '正在加载记忆…'),
        ])
      }

      const metrics = data.metrics
      const cost = metrics?.cost ?? {}
      const push = metrics?.push ?? {}
      const quality = metrics?.quality ?? {}
      const drafts = data.page?.status === 'draft' ? data.page.total : data.stats.draft
      const shown = data.records ?? []

      return h('div', { style: css.wrap }, [
        h('div', { key: 'head', style: css.row }, [
          h('div', { key: 't', style: { fontSize: 15, fontWeight: 600 } }, '记忆'),
          h('span', { key: 'f', style: css.muted }, data.config.storeDir),
          h('button', { key: 'refresh', style: css.btn, disabled: busy, onClick: () => void loadFirst() }, '刷新'),
        ]),

        h('div', { key: 'cards', style: css.cards }, [
          h(Card, { key: 'a', label: '已确认', value: data.stats.confirmed, note: `草稿 ${data.stats.draft} · 归档 ${data.stats.archived}` }),
          h(Card, { key: 'b', label: '注入成本', value: `${cost.avgChars ?? 0} 字/次`, note: `最近 ${cost.latestChars ?? 0} / 预算 ${data.index.budget}` }),
          h(Card, { key: 'c', label: '推送有效率', value: push.efficacy === null || push.efficacy === undefined ? '—' : `${Math.round(push.efficacy * 100)}%`, note: `${push.effective ?? 0}/${push.count ?? 0} 次推送后未复发` }),
          h(Card, { key: 'd', label: '重复交代', value: quality.duplicateRemembers ?? 0, note: '标题近似重复的对数' }),
        ]),

        error.length > 0 ? h('div', { key: 'err', style: css.error }, error) : null,
        notice.length > 0 ? h('div', { key: 'notice', style: css.muted }, notice) : null,

        promotion === null ? null : h('div', { key: 'promo', style: css.item }, [
          h('div', { key: 't', style: css.sub }, `晋升预览 · ${promotion.file}${promotion.create ? '（文件不存在，确认后将新建）' : ''}`),
          h('div', { key: 'h', style: css.muted }, '下面是完整文件内容，可以直接改；只有点“确认写入”才会落盘。'),
          h('textarea', {
            key: 'e',
            style: { ...css.input, minHeight: 220, fontFamily: 'ui-monospace,Consolas,monospace', whiteSpace: 'pre' },
            value: promotion.content,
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
        ]),

        h('div', { key: 'toggles', style: css.row }, [
          ['autoCapture', '自动捕获失败'],
          ['pushOnFailure', '失败时推送解法'],
          ['promptHint', '注入使用提示'],
        ].map(([key, label]) => h('label', { key, style: { ...css.btn, cursor: 'pointer' } }, [
          h('input', {
            key: 'i',
            type: 'checkbox',
            checked: data.config[key] === true,
            disabled: busy,
            onChange: (event) => void setConfig({ [key]: event.target.checked }),
          }),
          ` ${label}`,
        ]))),

        h('div', { key: 'budget', style: css.row }, [
          h('span', { key: 'l', style: css.muted }, `项目索引预算 ${data.config.maxIndexChars} 字`),
          h('input', {
            key: 'i',
            type: 'range',
            min: 400,
            max: 4000,
            step: 100,
            value: data.config.maxIndexChars,
            disabled: busy,
            onChange: (event) => void setConfig({ maxIndexChars: Number(event.target.value) }),
          }),
        ]),

        h('div', { key: 'queue', style: css.sub }, `待确认 ${data.stats.draft} 条（草稿不注入，确认后才进索引）`),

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

        h('div', { key: 'maint', style: css.row }, [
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
          h('span', {
            key: 'status',
            style: { fontSize: 12, color: statusLine.startsWith('失败') ? '#f85149' : 'var(--dsw-alias-text-secondary, #888)' },
          }, statusLine || (data.gc.last > 0 ? `上次 GC ${new Date(data.gc.last).toLocaleString()}` : '从未执行 GC')),
        ]),
        plan === null ? null : h('div', { key: 'plan', style: css.item }, [
          h('div', { key: 't', style: css.sub }, `预演：合并 ${plan.counts.merge} · 归一化 ${plan.counts.normalize} · 归档 ${plan.counts.archive} · 墓碑 ${plan.counts.tombstone} · 封存 ${plan.counts.seal}${plan.truncated ? '（超出单次 15% 上限，已截断）' : ''}`),
          h('div', { key: 'l', style: css.muted }, plan.actions.slice(0, 12).map((action) => `${action.type}${action.id ? ` #${String(action.id).slice(0, 8)}` : ''}${action.reason ? `（${action.reason}）` : ''}`).join(' · ') || '没有可执行的动作'),
        ]),

        h('details', { key: 'index' }, [
          h('summary', { key: 's', style: css.sub }, `索引预览（${data.index.chars} 字，下次会话生效）`),
          h('pre', { key: 'p', style: css.pre }, data.index.text.length > 0 ? data.index.text : '（索引为空）'),
        ]),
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
          return h('div', { style: { color: '#f85149', fontSize: 13, whiteSpace: 'pre-wrap' } }, `记忆面板渲染失败：${this.state.error}`)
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