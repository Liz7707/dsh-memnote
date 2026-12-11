/**
 * Self-contained HTML dashboard for the memory store.
 *
 * No external assets, no network: one file the user can open in the DSH
 * sidebar browser. The numbers come from metrics.js, so the page and the text
 * summary can never disagree.
 *
 * @module dsh-memnote/report
 */

const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function h(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPE[char])
}

function pct(value) {
  return `${Math.round(value * 100)}%`
}

function bar(value, max, color) {
  const width = max <= 0 ? 0 : Math.min(100, Math.round((value / max) * 100))
  return `<div class="bar"><span style="width:${width}%;background:${color}"></span></div>`
}

function card(label, value, note) {
  return `<div class="card"><div class="k">${h(label)}</div><div class="v">${h(value)}</div><div class="n">${h(note)}</div></div>`
}

function timeline(timelineData) {
  if (timelineData.length === 0) return '<p class="muted">还没有事件。</p>'
  const peak = Math.max(1, ...timelineData.map((day) => day.captures + day.pushes + day.injects))
  const rows = timelineData.map((day) => {
    const height = Math.max(2, Math.round(((day.captures + day.pushes + day.injects) / peak) * 120))
    return `<div class="col" title="${h(day.day)} · 捕获 ${day.captures} · 推送 ${day.pushes} · 注入 ${day.injects}">
      <div class="stack" style="height:${height}px">
        <i class="s1" style="flex:${day.injects}"></i><i class="s2" style="flex:${day.pushes}"></i><i class="s3" style="flex:${day.captures}"></i>
      </div><b>${h(day.day.slice(5))}</b></div>`
  }).join('')
  return `<div class="chart">${rows}</div>
    <div class="legend"><span><i class="s1"></i>注入</span><span><i class="s2"></i>推送</span><span><i class="s3"></i>捕获</span></div>`
}

function recordsTable(records) {
  if (records.length === 0) return '<p class="muted">还没有记忆。</p>'
  const rows = records.slice().sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)).map((record) => {
    const when = record.updatedAt === undefined ? '' : new Date(record.updatedAt).toISOString().slice(0, 10)
    return `<tr>
      <td><code>${h(String(record.id).slice(0, 8))}</code></td>
      <td><span class="pill ${h(record.kind)}">${h(record.kind)}</span></td>
      <td><span class="pill st-${h(record.status)}">${h(record.status)}</span></td>
      <td class="title">${h(record.title)}${record.oneLiner === undefined ? '' : `<div class="sub">${h(record.oneLiner)}</div>`}${sourceTag(record)}</td>
      <td class="num">${h(record.recurrence ?? 1)}</td>
      <td class="muted">${h(when)}</td>
    </tr>`
  }).join('')
  return `<table><thead><tr><th>id</th><th>类型</th><th>状态</th><th>记忆</th><th>复发</th><th>更新</th></tr></thead><tbody>${rows}</tbody></table>`
}

function sourceTag(record) {
  const source = record?.resolutionSource
  const label = source === 'ai'
    ? 'AI 复盘'
    : source === 'observed'
      ? '失败→成功'
      : source === 'manual'
        ? '手写'
        : String(record?.resolution ?? '').includes('改用不同输入后成功') ? '占位解法' : ''
  return label.length === 0 ? '' : ` <span class="sub">· ${h(label)}</span>`
}

function llmTable(metrics, records) {
  const rows = metrics.llm.recent
  if (rows.length === 0) return '<p class="muted">还没有 AI 调用。</p>'
  const byId = new Map(records.map((record) => [record.id, record]))
  const body = rows.map((entry) => {
    const usage = entry.usage !== null && typeof entry.usage === 'object' ? entry.usage : {}
    const tokens = (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
    const record = byId.get(entry.recordId)
    const when = entry.at === undefined ? '' : new Date(entry.at).toLocaleString('zh-CN')
    return `<tr>
      <td class="muted">${h(when)}</td>
      <td>${h(String(entry.model ?? ''))}</td>
      <td class="title">${h(record?.title ?? entry.recordId ?? '')}</td>
      <td class="num">${h(tokens)}</td>
      <td class="num">$${h((Number(entry.costUsd) || 0).toFixed(4))}</td>
      <td class="num">${h(entry.ms ?? 0)} ms</td>
      <td>${entry.ok === true ? '<span class="st-confirmed">成功</span>' : `<span class="st-draft">${h(entry.error ?? '失败')}</span>`}</td>
    </tr>`
  }).join('')
  return `<table><thead><tr><th>时间</th><th>模型</th><th>记忆</th><th>token</th><th>估算成本</th><th>耗时</th><th>结果</th></tr></thead><tbody>${body}</tbody></table>`
}

/**
 * Render the dashboard.
 * @param {object} input - render input.
 * @param {object} input.metrics - result of computeMetrics.
 * @param {object[]} input.records - store records.
 * @param {string} [input.storeFile] - path shown in the footer.
 * @returns {string} a complete HTML document.
 */
export function renderReport({ metrics, records, storeFile = '' }) {
  const m = metrics
  const n = m.push.count
  const sampleNote = n > 0 && n < 20 ? `；样本 n=${n}，不足 20，仅供参考` : ''
  const pushLine = m.push.efficacy === null
    ? '还没有推送'
    : `${m.push.effective}/${n} 次推送后 30 分钟内未再复发（${pct(m.push.efficacy)}${sampleNote}）`
  const dupLine = `手写重复 ${m.quality.duplicateRemembers} 对 · 自动重复 ${m.quality.duplicateAuto ?? 0} 对`

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-memnote · 记忆体检</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#262b36;--fg:#e6e8ee;--muted:#8b93a7;--accent:#4f8cff;--ok:#3fb950;--warn:#d29922;--bad:#f85149}
  @media (prefers-color-scheme:light){:root{--bg:#f6f7f9;--card:#fff;--line:#e3e6ec;--fg:#1c1f26;--muted:#5d6577}}
  body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"Segoe UI",system-ui,sans-serif}
  h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:28px 0 10px;color:var(--muted);font-weight:600;letter-spacing:.02em}
  .muted{color:var(--muted)}.sub{color:var(--muted);font-size:12px;margin-top:2px}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
  .card .k{color:var(--muted);font-size:12px}.card .v{font-size:22px;font-weight:600;margin:2px 0}.card .n{color:var(--muted);font-size:12px}
  .bar{height:6px;background:var(--line);border-radius:3px;overflow:hidden;margin-top:8px}.bar span{display:block;height:100%}
  .chart{display:flex;align-items:flex-end;gap:6px;height:150px;padding:8px 0;border-bottom:1px solid var(--line)}
  .col{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:4px}
  .col b{font-weight:400;font-size:10px;color:var(--muted)}
  .stack{width:100%;display:flex;flex-direction:column-reverse;border-radius:3px;overflow:hidden;min-height:2px}
  .stack i{display:block}.s1{background:var(--accent)}.s2{background:var(--warn)}.s3{background:var(--bad)}
  .legend{display:flex;gap:16px;margin-top:8px;color:var(--muted);font-size:12px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
  table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
  th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
  th{font-size:12px;color:var(--muted);font-weight:600}
  tr:last-child td{border-bottom:none}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .title{max-width:520px}
  code{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--muted)}
  .pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid var(--line)}
  .pill.lesson{border-color:var(--warn);color:var(--warn)}.pill.fact{border-color:var(--accent);color:var(--accent)}
  .pill.decision{border-color:#a371f7;color:#a371f7}.pill.preference{border-color:var(--ok);color:var(--ok)}
  .st-confirmed{color:var(--ok);border-color:var(--ok)}.st-draft{color:var(--warn);border-color:var(--warn)}.st-archived{color:var(--muted)}
  .notes{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 18px}
  .notes li{margin:6px 0}.footer{margin-top:28px;color:var(--muted);font-size:12px}
</style></head><body>
<h1>dsh-memnote · 记忆体检</h1>
<div class="muted">生成于 ${h(new Date(m.generatedAt).toLocaleString('zh-CN'))} ｜ 全部数字来自 audit.jsonl 与 records.json，不需要人工数</div>

<h2>总览</h2>
<div class="cards">
  ${card('已确认记忆', m.totals.confirmed, `草稿 ${m.totals.draft} · 归档 ${m.totals.archived} · 墓碑不计`)}
  ${card('注入成本', `${m.cost.avgChars} 字/次`, `最近一次 ${m.cost.latestChars} / 预算 ${m.cost.budget}`)}
  ${card('会话数', m.cost.sessions, `共注入 ${m.cost.injections} 次`)}
  ${card('推送有效率', m.push.efficacy === null ? '—' : pct(m.push.efficacy), pushLine)}
</div>

<h2>近 14 天事件</h2>
${timeline(m.timeline)}

<h2>质量信号</h2>
<div class="cards">
  ${card('重复交代', m.quality.duplicateRemembers, dupLine)}
  ${card('捕获失败', m.capture.failures, `去重后 ${m.capture.uniqueFailures} 类 · 配对成功 ${m.capture.successes}`)}
  ${card('复发', m.push.recurrence.reduce((sum, item) => sum + item.count, 0), '推送后同一错误类再次失败的次数')}
  ${card('索引压力', pct(m.cost.pressure), '注入字数 / 预算，长期接近 100% 说明该收紧排序')}
</div>

<h2>AI 成本</h2>
<div class="cards">
  ${card('AI 调用', m.llm.calls, `成功 ${m.llm.ok} · 失败 ${m.llm.failed} · 均耗时 ${m.llm.avgMs} ms`)}
  ${card('Token 用量', m.llm.totalTokens, `输入 ${m.llm.inputTokens} · 输出 ${m.llm.outputTokens} · 缓存读 ${m.llm.cacheReadTokens}`)}
  ${card('估算成本', `$${m.llm.costUsd.toFixed(4)}`, '按配置单价估算，不是供应商账单')}
  ${card('今日', `$${m.llm.today.costUsd.toFixed(4)}`, `${m.llm.today.calls} 次 · ${m.llm.today.tokens} token`)}
</div>
${llmTable(m, records)}

<h2>记忆清单</h2>
${recordsTable(records)}

<h2>怎么读这页</h2>
<div class="notes"><ul>
  <li><b>注入成本</b>：每次会话开头注入的字符数。它应该稳定在一个小数字；持续上涨说明该做 GC 或收紧预算。</li>
  <li><b>推送有效率</b>：推送后 30 分钟内同一报错没有再出现。这不是“模型学会了”，只是“这一次没再犯”——最接近可自动度量的效果。</li>
  <li><b>重复交代</b>：两条记忆标题高度相似 = 同一件事被说了两次。它比“重复纠正次数”更可测，且不需要读会话。</li>
  <li><b>复发</b>：已经推送过解法的坑又出现了。持续升高说明记忆没被用上，或者解法本身不对。</li>
  <li><b>AI 成本</b>：每次自动复盘都会写一行到 <code>llm.jsonl</code>；token 来自供应商返回，金额按配置单价估算。复盘失败也计数，方便算真实失败率。</li>
  <li><b>采纳</b>：面板不再统计“用过次数”——被注入只代表进了上下文，不代表被采纳；只能靠推送有效率与复发间接看。</li>
</ul></div>

<div class="footer">数据文件：${h(storeFile)} ｜ 由 dsh-memnote 生成，只读视图，不影响任何记忆</div>
</body></html>`
}