/**
 * dsh-tabularium —— 浏览器半端：设置里的一页「记忆」
 *
 * 约定照 dsh-yubagu：client bundle 不是 ESM，是自注册脚本。
 * 只做三件事：看统计、看条目、搜档案；唯一能改的是记忆可信度。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tabularium',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/api/tabularium'

    // v2.0.2：面板配色全部走宿主（DSH）的设计变量，浅色/深色主题一致。
    // 这里的回退值只在宿主变量缺失时生效；除本块外，client.js 不再出现固定颜色。
    const C = {
      text:   'var(--dsw-alias-label-primary, inherit)',
      dim:    'var(--dsw-alias-label-secondary, inherit)',
      faint:  'var(--dsw-alias-label-tertiary, inherit)',
      border: 'var(--dsw-alias-border-l2, rgba(127,127,127,.25))',
      borderStrong: 'var(--dsw-alias-border-l3, rgba(127,127,127,.5))',
      bg:     'var(--dsw-alias-bg-layer-1, transparent)',
      hover:  'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12))',
      danger: 'var(--dsw-alias-state-error-primary, #c33)',
      success:'var(--dsw-alias-state-success-primary, #5a9a5a)',
      warn:   'var(--dsw-alias-state-warn-primary, #b8860b)',
      successBg: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #5a9a5a) 18%, transparent)',
    }

    const jget = async (p) => {
      const res = await fetch(API + p, { credentials: 'same-origin' })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }

    const SCOPES = [
      { key: 'all', label: '全局' },
      { key: 'memory', label: '记忆卡片' },
      { key: 'relation', label: '关系' },
      { key: 'info', label: '重要信息' },
      { key: 'map', label: '路径地图' },
      { key: 'index', label: '索引' },
      { key: 'diary', label: '日记' },
      { key: 'summary', label: '摘要' },
    ]
    // v0.12.1：条目和搜索合并成一个页签
    const TABS = ['概览', '条目', '整理']
    const KINDS = ['计划', '进度', '偏好', '目标', '事件', '知识']

    const postJson = async (p, body) => {
      const res = await fetch(API + p, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      return res.json()
    }

    /**
     * 把一段文本填进当前会话的输入框，**不发送**（「自动整理」只填词，发送由人点）。
     * 宿主还没给「设置输入框」的 API，只能在 DOM 里找：先看 [data-composer-card]，
     * 里面优先 contenteditable，其次 textarea。返回 true/false；找不到就 alert 一句。
     */
    const insertIntoComposer = (text) => {
      const s = String(text ?? '')
      let card = null
      try { card = document.querySelector('[data-composer-card]') } catch { card = null }
      if (!card) {
        try { window.alert('没找到输入框') } catch { /* 没有 window 就算了 */ }
        return false
      }
      let editable = null
      let area = null
      try {
        editable = typeof card.querySelector === 'function' ? card.querySelector('[contenteditable="true"]') : null
        if (!editable) area = typeof card.querySelector === 'function' ? card.querySelector('textarea') : null
      } catch {
        editable = null
        area = null
      }
      if (editable) {
        try {
          editable.focus()
          const range = document.createRange()
          range.selectNodeContents(editable)
          range.collapse(false)
          const sel = (typeof window.getSelection === 'function' ? window.getSelection() : null)
            || (typeof document.getSelection === 'function' ? document.getSelection() : null)
          if (sel) { sel.removeAllRanges(); sel.addRange(range) }
          const ok = document.execCommand('insertText', false, s)
          if (ok === false) {
            try { window.alert('没找到输入框') } catch { /* 没有 window 就算了 */ }
            return false
          }
          return true
        } catch {
          try { window.alert('没找到输入框') } catch { /* 没有 window 就算了 */ }
          return false
        }
      }
      if (area) {
        const value = String(area.value ?? '')
        const start = Number.isInteger(area.selectionStart) ? area.selectionStart : value.length
        const end = Number.isInteger(area.selectionEnd) ? area.selectionEnd : start
        area.value = value.slice(0, start) + s + value.slice(end)
        try { area.selectionStart = start + s.length; area.selectionEnd = start + s.length } catch { /* 有些包装件是只读的 */ }
        try {
          let ev = null
          if (typeof Event === 'function') ev = new Event('input', { bubbles: true })
          else if (typeof document.createEvent === 'function') {
            ev = document.createEvent('Event')
            ev.initEvent('input', true, true)
          }
          if (ev && typeof area.dispatchEvent === 'function') area.dispatchEvent(ev)
        } catch { /* 事件发不出去也不影响文字已经进去 */ }
        try { area.focus() } catch { /* 同上 */ }
        return true
      }
      try { window.alert('没找到输入框') } catch { /* 没有 window 就算了 */ }
      return false
    }

    const box = { border: '1px solid ' + C.border, borderRadius: 8, padding: '10px 12px', marginTop: 10 }
    const mute = { color: C.dim, fontSize: 12 }
    const CARD = {
      display: 'flex', gap: 8, alignItems: 'flex-start', justifyContent: 'space-between',
      border: '1px solid ' + C.border, borderRadius: 8,
      padding: '8px 10px', marginTop: 6, background: C.bg,
    }
    const LINE = { color: C.faint, fontSize: 11, marginBottom: 3 }
    const TABS_WRAP = { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }
    const tabStyle = (on) => ({
      padding: '5px 14px', borderRadius: 7, cursor: 'pointer', fontSize: 13,
      border: '1px solid ' + (on ? C.borderStrong : C.border),
      background: on ? C.hover : 'transparent',
      fontWeight: on ? 600 : 400,
      color: C.text,
    })

    const confButtons = (conf, onPick) => h('div', { style: { display: 'flex', gap: 3, flexShrink: 0 } },
      ['A', 'B', 'C'].map((lv) => h('button', {
        key: lv,
        title: '改成 ' + lv,
        onClick: () => onPick(lv),
        style: {
          padding: '1px 7px', borderRadius: 999, fontSize: 11, cursor: 'pointer',
          border: '1px solid ' + (conf === lv ? C.borderStrong : C.border),
          background: conf === lv ? C.hover : 'transparent',
          fontWeight: conf === lv ? 700 : 400,
          color: C.text,
        },
      }, lv)))

    function Panel() {
      const [tab, setTab] = React.useState('概览')
      const [stats, setStats] = React.useState(null)
      // v1.0.0：实际记忆根从 /archive 读回来，不再写死路径
      const [rootText, setRootText] = React.useState('')
      // v1.0.1：概览「文件在哪」的数据（/overview，只读 stat）
      const [files, setFiles] = React.useState(null)
      // v1.0.2：插件代码自己的目录，跟记忆根并排看
      const [pluginDir, setPluginDir] = React.useState('')
      const [q, setQ] = React.useState('')
      const [scope, setScope] = React.useState('all')
      // v0.12.1：条目 + 搜索合并；筛选/预算都在这一页
      const [kind, setKind] = React.useState('')
      const [confFilter, setConfFilter] = React.useState('')
      const [budget, setBudget] = React.useState('4000')
      // v1.0.4：默认不搜已遗忘 / 已覆盖的卡片
      const [showClosed, setShowClosed] = React.useState(false)
      const [res, setRes] = React.useState({ mode: 'entries', rows: [] })
      const [openSrc, setOpenSrc] = React.useState('')
      // v1.3：冲突提示（只读，点开才拉 /conflicts）
      const [cfOpen, setCfOpen] = React.useState(false)
      const [cfData, setCfData] = React.useState(null)
      // v2.0：向量检索开关（默认关；关着时 /search 不带 vector）
      const [vecOn, setVecOn] = React.useState(false)
      const [vecBusy, setVecBusy] = React.useState(false)
      // v2.0.1：冲突处理（内联二次确认，不依赖 window.confirm）
      const [cfAsk, setCfAsk] = React.useState('')
      const [cfBusy, setCfBusy] = React.useState('')
      const [cfMsg, setCfMsg] = React.useState('')
      const [err, setErr] = React.useState('')

      const toggleConflicts = async () => {
        if (cfOpen) { setCfOpen(false); return }
        try {
          const r = await jget('/conflicts')
          setCfData(r)
          setCfOpen(true)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
      }

      const refreshStats = () => jget('/stats').then(setStats).catch(() => {})

      const fetchEntries = (opts = {}) => {
        const k = opts.kind !== undefined ? opts.kind : kind
        const c = opts.confidence !== undefined ? opts.confidence : confFilter
        const params = ['limit=50']
        if (k) params.push('kind=' + encodeURIComponent(k))
        if (c) params.push('confidence=' + encodeURIComponent(c))
        if (opts.showClosed !== undefined ? opts.showClosed : showClosed) params.push('all=1')
        return jget('/entries?' + params.join('&'))
          .then((r) => setRes({ mode: 'entries', rows: r.rows || [] }))
          .catch((e) => setErr(String(e && e.message ? e.message : e)))
      }

      const fetchSearch = (opts = {}) => {
        const text = opts.q !== undefined ? opts.q : q
        if (!String(text).trim()) return fetchEntries(opts)
        const params = [
          'q=' + encodeURIComponent(text),
          'scope=' + encodeURIComponent(opts.scope !== undefined ? opts.scope : scope),
          'budget=' + encodeURIComponent(opts.budget !== undefined ? opts.budget : budget),
        ]
        if (opts.vector !== undefined ? opts.vector : vecOn) params.push('vector=1')
        const k = opts.kind !== undefined ? opts.kind : kind
        const c = opts.confidence !== undefined ? opts.confidence : confFilter
        const closed = opts.showClosed !== undefined ? opts.showClosed : showClosed
        if (k) params.push('kind=' + encodeURIComponent(k))
        if (c) params.push('confidence=' + encodeURIComponent(c))
        if (closed) params.push('all=1')
        return jget('/search?' + params.join('&'))
          .then((r) => setRes({ mode: 'search', hits: r }))
          .catch((e) => setErr(String(e && e.message ? e.message : e)))
      }

      /** 空查询 → /entries；有查询 → /search。改筛选/预算也走这里 */
      const reload = (opts = {}) => (String(opts.q !== undefined ? opts.q : q).trim() ? fetchSearch(opts) : fetchEntries(opts))

      const toggleVector = async (checked) => {
        setErr('')
        setVecBusy(true)
        setVecOn(checked)
        try {
          const r = await postJson('/archive/settings', { vectorSearch: checked })
          if (!r.ok) { setErr(r.note || '存不下'); setVecOn(!checked); return }
          reload({ vector: checked })
        } catch (e) {
          setErr(String(e.message || e))
          setVecOn(!checked)
        } finally { setVecBusy(false) }
      }

      React.useEffect(() => {
        refreshStats()
        fetchEntries()
        jget('/archive')
          .then((r) => setVecOn(Boolean(r.settings && r.settings.vectorSearch)))
          .catch(() => {})
      }, [])

      const setConf = async (id, to) => {
        setErr('')
        try {
          const res = await fetch(API + '/confidence', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: id, to: to }),
          })
          const r = await res.json()
          if (!r.ok) { setErr(r.note || '改不动'); return }
          setRes((old) => (old.mode === 'search'
            ? (old.hits && Array.isArray(old.hits.hits)
              ? { ...old, hits: { ...old.hits, hits: old.hits.hits.map((x) => (x.id === id ? { ...x, confidence: to } : x)) } }
              : old)
            : { ...old, rows: (old.rows || []).map((x) => (x.id === id ? { ...x, confidence: to } : x)) }))
          refreshStats()
        } catch (e) { setErr(String(e.message || e)) }
      }

      const doSearch = () => {
        setErr('')
        return reload()
      }

      // 点路径就复制；剪贴板不可用也不影响看
      const copyText = (text) => {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(String(text == null ? '' : text))
          }
        } catch { /* 复制失败不算错 */ }
      }

      const fileNames = (files || [])
        .filter((f) => f && f.kind === 'file' && f.key !== 'settings')
        .map((f) => f.label)
      const namesText = fileNames.length ? fileNames.join('、') : '关系.md、记忆索引.md、记忆卡片'

      const HELP = [
        ['这页是什么', '我记住你的事都存在 ' + (rootText || '~/.dsh/tabularium') + ' 的文件里（' + namesText + '）。这页只是把它们读出来给你看，唯一能改的是记忆卡片的可信度。'],
        ['三个区各干什么', '概览＝看数；条目＝一条条看、顺手改可信度，搜索框空着列条目、敲字就在全档案里搜；整理＝归档和隔离区。'],
        ['类型怎么分', '计划＝还没做的；进度＝正在做的；偏好＝你的习惯喜好；目标＝方向；事件＝某天发生的事；知识＝事实、路径、配置这类不会变的东西。'],
        ['可信度 A/B/C', 'A＝你亲口说过或原文能查到；B＝我多次观察出来的；C＝我推测的。C 不能当事实说出去，你点头才算数。点条目右边的 A/B/C 就能改。'],
        ['清晰度是什么', '0 到 1 之间的数，越久没被提到越低。掉到很低会淡出（置顶的不会），这不是删除，是让旧事自己安静下去。'],
        ['★ 和状态', '★ 是置顶，不衰减；「已遗忘」是标了不用，行还在，能恢复；「已覆盖」是被新事实替代，旧文本保留。'],
      ]

      const fileSize = (n) => {
        const v = Number(n)
        if (!Number.isFinite(v) || v < 0) return ''
        if (v < 1024) return v + ' B'
        if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
        return (v / 1024 / 1024).toFixed(1) + ' MB'
      }

      const filesBlock = h('div', { style: box },
        h('div', { style: { fontWeight: 600, color: C.text, marginBottom: 4 } }, '文件在哪'),
        files === null
          ? h('div', { style: mute }, '读取中…')
          : (files.length
            ? files.map((f) => h('div', {
              key: f.key,
              style: {
                display: 'flex', gap: 10, alignItems: 'baseline', marginTop: 3,
                opacity: f.exists ? 1 : 0.5,
              },
            },
              h('div', { style: { flex: '0 0 150px', fontSize: 12, wordBreak: 'break-all' } }, f.label),
              h('div', {
                title: '点一下复制路径',
                onClick: () => copyText(f.path),
                style: {
                  flex: '1 1 auto', minWidth: 0, cursor: 'pointer',
                  fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11.5,
                  wordBreak: 'break-all', textDecoration: 'underline dotted',
                },
              }, f.path),
              h('div', { style: { flex: '0 0 auto', fontSize: 11, opacity: 0.7, whiteSpace: 'nowrap' } },
                f.exists ? fileSize(f.bytes) : '还没建'),
            ))
            : h('div', { style: mute }, '读不到文件清单。')),
        pluginDir ? h('div', { style: { ...mute, marginTop: 6, fontSize: 11, lineHeight: 1.5 } },
          '插件代码在 ' + pluginDir + '（这里只放代码；记忆都在上面记忆根里）') : null,
        h('div', { style: { ...mute, marginTop: 10, lineHeight: 1.5 } },
          '这些文件就是全部记忆。如果你之前装在别的目录（比如旧版本的默认路径），让 AI 把它们挪到上面这个记忆根里就行——它会先列清单再搬。'),
        h('div', { style: { ...mute, marginTop: 6, lineHeight: 1.5 } },
          '插件目录里只有代码，这些文件都在记忆根里——卸载或重装插件不会动它们；重装后指回同一个目录（或保持默认）就能接着用。'),
      )

      const overview = h('div', null,
        filesBlock,
        h('div', { style: box },
          h('div', { style: { fontWeight: 600, color: C.text, marginBottom: 6 } }, '一眼看懂'),
          HELP.map(([t, d]) => h('div', { key: t, style: { marginBottom: 8 } },
            h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 2 } }, t),
            h('div', { style: { fontSize: 13, lineHeight: 1.5 } }, d),
          )),
        ),
        stats ? h('div', { style: box },
          h('div', { style: { fontWeight: 600, color: C.text, marginBottom: 4 } }, '现在有多少'),
          h('div', null, '共 ' + stats.total + ' 条 ｜ 有效 ' + stats.active + ' ｜ 已遗忘 ' + (stats.forgotten || 0) + ' ｜ 已覆盖 ' + (stats.superseded || 0)),
          h('div', { style: mute }, '类型：' + Object.entries(stats.byKind || {}).map(([k, v]) => k + ' ' + v).join(' · ')),
          h('div', { style: mute }, '可信度：' + Object.entries(stats.byConf || {}).map(([k, v]) => k + ' ' + v).join(' · ') + ' ｜ 平均清晰度 ' + stats.avgClarity),
        ) : h('div', { style: mute }, '读取中…'),
      )

      // v0.12.1：条目 + 搜索合成一条流。空着列条目，有字搜全档案
      const inputStyle = {
        padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.border,
        color: C.text, background: 'transparent',
      }
      const selectStyle = { ...inputStyle, minWidth: 108 }

      const sourceLine = (hit, i) => {
        const key = (hit.source || '') + '|' + (hit.line || '') + '|' + (hit.date || '') + '|' + i
        const label = (hit.source || '') + (hit.line ? ' · 第 ' + hit.line + ' 行' : '') + (hit.date ? ' · ' + hit.date : '') + (hit.kindLabel ? ' · ' + hit.kindLabel : '')
        const open = openSrc === key
        return h('div', null,
          h('div', {
            style: { ...LINE, cursor: 'pointer', textDecoration: 'underline dotted' },
            title: '点一下展开出处',
            onClick: () => setOpenSrc(open ? '' : key),
          }, label + (open ? '  ▴' : '  ▾')),
          open ? h('div', { style: { ...mute, fontSize: 11, marginTop: 2 } },
            h('div', null, '出处：' + (hit.source || '（无）') + (hit.line ? ' 第 ' + hit.line + ' 行' : '') + (hit.date ? ' · ' + hit.date : '')),
            h('button', {
              onClick: (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); copyText(hit.source || '') },
              style: { marginTop: 4, padding: '2px 8px', borderRadius: 6, fontSize: 11, color: C.text },
            }, '复制出处'),
          ) : null,
        )
      }

      const entryRows = (res.rows || []).map((r) => h('div', { key: r.id, style: CARD },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: LINE }, (r.pinned ? '★ ' : '') + r.id + ' · ' + r.kind + ' ',
            h('span', {
              style: {
                fontSize: 10, padding: '0 4px', marginRight: 2, borderRadius: 4,
                border: '1px solid ' + C.borderStrong, opacity: 0.8,
              },
            }, r.tier || '—'),
            ' · 清晰 ' + r.clarity),
          h('div', { style: { lineHeight: 1.45 } }, r.text)),
        confButtons(r.confidence, (lv) => setConf(r.id, lv)),
      ))

      const searchResults = res.mode === 'search' && res.hits ? h('div', null,
        (res.hits.hits || []).slice(0, 30).map((hit, i) => h('div', { key: hit.id || i, style: CARD },
          h('div', { style: { flex: 1, minWidth: 0 } },
            sourceLine(hit, i),
            h('div', { style: { lineHeight: 1.45 } }, hit.text)),
          hit.id ? confButtons(hit.confidence, (lv) => setConf(hit.id, lv)) : null,
        )),
        h('div', { style: mute },
          '命中 ' + (res.hits.hits || []).length + ' 条'
            + (res.hits.truncated ? '（预算不够，还有 ' + (res.hits.remaining == null ? '?' : res.hits.remaining) + ' 个文件）' : '')
            + (res.hits.vectorUsed ? ' · 向量已参与' : '')),
      ) : null

      const CF_LABEL = { fact_update: '事实更新', preference_change: '偏好变化', contradiction: '疑似矛盾', project_progress: '进度推进' }
      const CF_ASK = {
        supersede: '旧卡会标为已覆盖（文本保留，默认搜索看不到），新卡保持有效。',
        'keep-both': '不改数据，只把这一对记为已忽略，以后不再提示。',
        'forget-old': '旧卡会标为已遗忘（可恢复），默认搜索不再出现。',
      }
      const cfPair = (it) => {
        const at = Number(it.a && it.a.createdAt) || 0
        const bt = Number(it.b && it.b.createdAt) || 0
        return at <= bt ? { old: it.a, new: it.b } : { old: it.b, new: it.a }
      }
      const doResolveConflict = async (it, action) => {
        const key = it.a.id + '|' + it.b.id + '|' + action
        setCfBusy(key)
        setCfMsg('')
        try {
          const pair = cfPair(it)
          const r = await postJson('/conflicts/resolve', { oldId: pair.old.id, newId: pair.new.id, action })
          if (!r.ok) { setCfMsg(r.note || '处理失败'); return }
          setCfAsk('')
          setCfMsg(r.note || '已处理')
          try { setCfData(await jget('/conflicts')) } catch { /* 列表刷新失败不算写失败 */ }
          refreshStats()
          reload()
        } catch (e) {
          setCfMsg(String(e && e.message ? e.message : e))
        } finally { setCfBusy('') }
      }

      const conflictCount = stats && stats.conflicts ? Number(stats.conflicts.total || 0) : 0
      const conflictBox = conflictCount > 0 ? h('div', { style: { ...box, borderColor: C.danger, marginTop: 10 } },
        h('div', {
          style: { cursor: 'pointer', color: C.danger, fontSize: 12, textDecoration: 'underline dotted' },
          onClick: toggleConflicts,
        }, conflictCount + ' 条可能是冲突，点这里看' + (cfOpen ? '  ▴' : '  ▾')),
        cfOpen && cfData ? h('div', { style: { marginTop: 8 } },
          cfMsg ? h('div', { style: { fontSize: 11, color: /失败|不存在|不能|只能/.test(cfMsg) ? C.danger : C.text, marginBottom: 4 } }, cfMsg) : null,
          (cfData.groups || []).length === 0 ? h('div', { style: mute }, '没有需要处理的冲突。') : null,
          (cfData.groups || []).map((g) => h('div', { key: g.category, style: { marginTop: 6 } },
            h('div', { style: { fontSize: 12, fontWeight: 600, color: C.text } }, g.label + '（' + g.items.length + ' 对）'),
            g.items.map((it, i) => {
              const pair = cfPair(it)
              const cat = it.category || g.category
              const actions = [
                { key: 'supersede', label: '用新的覆盖旧的' },
                { key: 'keep-both', label: '都保留' },
                { key: 'forget-old', label: '忘掉旧的' },
              ]
              return h('div', {
                key: i,
                style: { marginTop: 4, paddingLeft: 8, borderLeft: '2px solid ' + C.danger },
              },
                h('div', { style: { ...mute, fontSize: 11 } },
                  it.a.id + ' ↔ ' + it.b.id + ' · 相似 ' + it.similarity
                    + ' · ' + (CF_LABEL[cat] || cat || '冲突')
                    + (it.needs_human || cat === 'contradiction' ? ' · 建议先自己看一眼' : '')),
                h('div', { style: { fontSize: 12 } }, it.suggestion),
                h('div', { style: { fontSize: 11, opacity: 0.8, marginTop: 2 } }, 'A：' + it.a.text),
                h('div', { style: { fontSize: 11, opacity: 0.8 } }, 'B：' + it.b.text),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
                  actions.map((a) => {
                    const key = it.a.id + '|' + it.b.id + '|' + a.key
                    return h('button', {
                      key: a.key,
                      disabled: Boolean(cfBusy),
                      style: { padding: '2px 8px', borderRadius: 6, fontSize: 11, color: C.text },
                      onClick: () => { setCfMsg(''); setCfAsk(key) },
                    }, a.label)
                  })),
                cfAsk === it.a.id + '|' + it.b.id + '|supersede' || cfAsk === it.a.id + '|' + it.b.id + '|keep-both' || cfAsk === it.a.id + '|' + it.b.id + '|forget-old'
                  ? (() => {
                    const action = cfAsk.split('|').pop()
                    return h('div', { style: { marginTop: 6, padding: 6, border: '1px dashed ' + C.danger, borderRadius: 6 } },
                      h('div', { style: { fontSize: 11 } }, CF_ASK[action] + ' 旧：' + pair.old.id.slice(0, 8) + ' → 新：' + pair.new.id.slice(0, 8)),
                      h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
                        h('button', {
                          disabled: Boolean(cfBusy),
                          style: { padding: '2px 8px', borderRadius: 6, fontSize: 11, color: C.danger },
                          onClick: () => doResolveConflict(it, action),
                        }, cfBusy ? '处理中…' : '确认执行'),
                        h('button', {
                          disabled: Boolean(cfBusy),
                          style: { padding: '2px 8px', borderRadius: 6, fontSize: 11, color: C.text },
                          onClick: () => setCfAsk(''),
                        }, '取消')))
                  })() : null,
              )
            }),
          )),
        ) : null,
      ) : null

      const entriesTab = h('div', null,
        conflictBox,
        h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 10, fontSize: 12, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: vecOn,
            disabled: vecBusy,
            onChange: (e) => toggleVector(e.target.checked),
          }),
          '向量检索（本地，默认关）',
          h('span', { style: { ...mute, fontSize: 11 } }, 'hashing 词面相似；关着时和 1.3 完全一致')),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            value: q,
            placeholder: '搜关键词（空着就列出条目）',
            onChange: (e) => { const v = e.target.value; setQ(v); setErr(''); reload({ q: v }) },
            onKeyDown: (e) => { if (e.key === 'Enter') doSearch() },
            style: { ...inputStyle, flex: '2 1 220px' },
          }),
          h('select', {
            value: kind,
            title: '类型',
            onChange: (e) => { const v = e.target.value; setKind(v); reload({ kind: v }) },
            style: selectStyle,
          }, [h('option', { key: '__all', value: '' }, '全部类型')].concat(
            KINDS.map((k) => h('option', { key: k, value: k }, k)),
          )),
          h('select', {
            value: confFilter,
            title: '可信度',
            onChange: (e) => { const v = e.target.value; setConfFilter(v); reload({ confidence: v }) },
            style: { ...selectStyle, minWidth: 96 },
          }, [h('option', { key: '__all', value: '' }, '全部可信度')].concat(
            ['A', 'B', 'C'].map((c) => h('option', { key: c, value: c }, c)),
          )),
          h('input', {
            value: budget,
            title: '搜索预算（字）',
            onChange: (e) => { const v = e.target.value; setBudget(v); reload({ budget: v }) },
            style: { ...inputStyle, width: 96 },
          }),
          h('label', { title: '把已遗忘 / 已覆盖的旧卡片也搜出来', style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.8 } }, [
            h('input', {
              type: 'checkbox',
              checked: showClosed,
              onChange: (e) => { const v = e.target.checked; setShowClosed(v); reload({ showClosed: v }) },
            }),
            '含旧记忆',
          ]),
          h('button', { onClick: doSearch, style: { padding: '6px 14px', borderRadius: 6, color: C.text } }, '搜'),
        ),
        q.trim() ? h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
          SCOPES.map((s) => h('button', {
            key: s.key,
            onClick: () => { setScope(s.key); reload({ scope: s.key }) },
            style: tabStyle(scope === s.key),
          }, s.label)),
        ) : null,
        h('div', { style: { ...mute, marginTop: 6 } },
          q.trim()
            ? '有字＝全档案搜索，出处点一下能展开、复制；类型/可信度只筛记忆卡片，预算只作用于搜索；默认不含已遗忘 / 已覆盖的卡片，勾「含旧记忆」才带上。'
            : '空着＝列出记忆卡片，点右边的 A/B/C 能改可信度；在搜索框敲字就切成全档案搜索。'),
        res.mode === 'search' ? searchResults
          : (entryRows.length ? entryRows : h('div', { style: mute }, '没有条目。')),
      )

      // ── 整理页 ──────────────────────────────────────────────
      const [stg, setStg] = React.useState(null)
      const [plan, setPlan] = React.useState(null)
      const [arMsg, setArMsg] = React.useState('')
      const [arErr, setArErr] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [sel, setSel] = React.useState([])
      const [typed, setTyped] = React.useState('')
      const [incPatch, setIncPatch] = React.useState(false)
      const [dryRes, setDryRes] = React.useState(null)
      const [runRes, setRunRes] = React.useState(null)
      const [archived, setArchived] = React.useState({})
      const [qb, setQb] = React.useState(null)
      const [qBusy, setQBusy] = React.useState('')
      const [qConfirm, setQConfirm] = React.useState('')
      const [qRes, setQRes] = React.useState(null)
      const [qErr, setQErr] = React.useState('')

      const [tidy, setTidy] = React.useState(null)
      // v0.11.0：整理用的模型列表（来自 /models，source 写清探测来源）
      const [models, setModels] = React.useState(null)
      const [modelsSource, setModelsSource] = React.useState('')
      const [effortsSource, setEffortsSource] = React.useState('')
      // v2.1.0：工作区列表（来自 /workspaces；宿主没挂 workspaceRegistry 就是空数组）
      const [workspaces, setWorkspaces] = React.useState(null)
      const loadArchive = () => jget('/archive').then((r) => {
        if (r && r.root) setRootText(String(r.root))
        setStg(r.settings || null)
      }).catch(() => {})
      const loadOverview = () => jget('/overview').then((r) => {
        if (r && r.root) setRootText(String(r.root))
        if (r && r.pluginDir) setPluginDir(String(r.pluginDir))
        setFiles(Array.isArray(r.files) ? r.files : [])
      }).catch(() => setFiles([]))
      const loadQuarantine = () => jget('/quarantine').then((r) => setQb(r.batches || [])).catch(() => setQb([]))
      // v0.9.1：每个会话「现在能不能整理」看的是 /auto-tidy 的判定结果
      const loadTidy = () => jget('/auto-tidy').then((r) => setTidy(r || null)).catch(() => setTidy(null))
      const loadModels = () => jget('/models')
        .then((r) => {
          setModels(Array.isArray(r.models) ? r.models : [])
          setModelsSource(String(r.source || ''))
          setEffortsSource(String(r.effortsSource || ''))
        })
        .catch(() => { setModels([]); setModelsSource('none'); setEffortsSource('none') })
      const loadWorkspaces = () => jget('/workspaces')
        .then((r) => setWorkspaces(Array.isArray(r) ? r : (Array.isArray(r && r.workspaces) ? r.workspaces : [])))
        .catch(() => setWorkspaces([]))
      React.useEffect(() => { loadArchive(); loadOverview(); loadQuarantine(); loadTidy(); loadModels(); loadWorkspaces() }, [])

      const patchStg = (k, v) => setStg((old) => ({ ...(old || {}), [k]: v }))

      // ── v0.10.0：保留会话是多选（数组），不再是「当前会话永远保留」 ──
      const [keepOpen, setKeepOpen] = React.useState(false)
      const [keepList, setKeepList] = React.useState(null)
      const [keepErr, setKeepErr] = React.useState('')
      const keepIds = (stg && Array.isArray(stg.keepSessionIds)) ? stg.keepSessionIds : []
      const loadKeepList = () => jget('/sessions').then((r) => { setKeepErr(''); setKeepList(r.sessions || []) })
        .catch((e) => { setKeepErr(String(e && e.message ? e.message : e)); setKeepList([]) })
      const toggleKeep = () => {
        const next = !keepOpen
        setKeepOpen(next)
        if (next && keepList === null) loadKeepList()
      }
      const toggleKeepId = (id) => patchStg('keepSessionIds', keepIds.includes(id)
        ? keepIds.filter((x) => x !== id)
        : [...keepIds, id])

      const saveStg = async () => {
        setArErr(''); setArMsg(''); setBusy('save')
        try {
          const r = await postJson('/archive/settings', {
            sessionsRoot: stg && stg.sessionsRoot,
            projcacheRoot: stg && stg.projcacheRoot,
            keepSessionIds: keepIds,
            digestBudget: stg && stg.digestBudget,
            autoTidyOn: Boolean(stg && stg.autoTidyOn),
            autoTidyPercent: stg && stg.autoTidyPercent,
            autoTidyCooldownMin: stg && stg.autoTidyCooldownMin,
            autoTidyByVolume: Boolean(stg && stg.autoTidyByVolume),
            autoTidyMinMB: stg && stg.autoTidyMinMB,
            autoTidyMinTurns: stg && stg.autoTidyMinTurns,
            autoTidyMinTotalTokens: stg && stg.autoTidyMinTotalTokens,
            autoTidyNewSession: Boolean(stg && stg.autoTidyNewSession),
            autoTidyEffort: (stg && stg.autoTidyEffort) || 'low',
            autoTidyProvider: (stg && stg.autoTidyProvider) || '',
            autoTidyModel: (stg && stg.autoTidyModel) || '',
            // v2.1.0：整理会话挂到哪个工作区（空 = 不挂）
            autoTidyWorkspaceId: (stg && stg.autoTidyWorkspaceId) || '',
            tidyAllOthers: Boolean(stg && stg.tidyAllOthers),
            // v1.0.6：默认开；关掉后 apply 不再自动保护执行中的会话
            autoProtectCurrent: stg ? stg.autoProtectCurrent !== false : true,
            // v1.1.1：危险区开关，默认关
            autoQuarantineArchived: Boolean(stg && stg.autoQuarantineArchived),
          })
          if (!r.ok) { setArErr(r.note || '存不下'); return }
          setStg(r.settings)
          // 保留集合变了，分类跟着变：列表下回展开时重新拉
          setKeepList(null)
          setArMsg('设置已保存')
        } catch (e) { setArErr(String(e.message || e)) } finally { setBusy('') }
      }

      const scan = async () => {
        setArErr(''); setArMsg(''); setBusy('scan'); setPlan(null); setSel([]); setDryRes(null)
        try {
          if (!keepIds.length) { setArErr('先勾至少一个「保留会话」再扫'); return }
          const r = await jget('/archive/plan?keepSessionIds=' + encodeURIComponent(keepIds.join(',')))
          if (!r.ok) { setArErr(r.note || '扫不动'); return }
          setPlan(r)
        } catch (e) { setArErr(String(e.message || e)) } finally { setBusy('') }
      }

      const archiveOne = async (id) => {
        setArErr(''); setArMsg(''); setBusy(id)
        try {
          const r = await postJson('/archive/session', { sessionId: id, confirm: true })
          if (!r.ok) { setArErr(r.note || '归档不了'); return }
          setArchived((old) => ({ ...old, [id]: true }))
          setSel((old) => (old.includes(id) ? old : [...old, id]))
          setArMsg(r.autoQuarantined
            ? '已归档并移进隔离区 ' + (r.title || id) + '：原文还在；要找回得去隔离区还原'
            : '已归档 ' + (r.title || id) + '：' + (r.files || []).length + ' 个文件，事件 ' + r.events + '（已自动勾选，可进危险区）')
        } catch (e) { setArErr(String(e.message || e)) } finally { setBusy('') }
      }

      const field = (key, label, hint) => h('div', { style: { marginTop: 8 } },
        h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 2 } }, label),
        h('input', {
          value: (stg && stg[key]) || '',
          onChange: (e) => patchStg(key, e.target.value),
          style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.border, color: C.text, background: 'transparent' },
        }),
        hint ? h('div', { style: { ...mute, fontSize: 11, marginTop: 2 } }, hint) : null,
      )

      const numField = (key, label, min, max, hint) => h('div', { style: { marginTop: 8, flex: '1 1 160px', minWidth: 140 } },
        h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 2 } }, label),
        h('input', {
          type: 'number',
          min: min,
          max: max,
          value: (stg && stg[key] != null) ? stg[key] : '',
          onChange: (e) => patchStg(key, e.target.value),
          style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.border, color: C.text, background: 'transparent' },
        }),
        hint ? h('div', { style: { ...mute, fontSize: 11, marginTop: 2 } }, hint) : null,
      )

      // v0.9.1：判定原因 → 人话（跟后端 lib/auto-tidy.js 的 REASON_TEXT 同义）
      // v0.9.4：只剩机械条件；忙闲 / 已有整理在跑由新会话里的模型自己判断
      // v0.9.5：task-in-progress = 会话里还有大任务在跑，得等本人确认
      const REASON_TEXT = {
        ok: '可以',
        'below-threshold': '没到阈值',
        'task-in-progress': '有大任务在跑，等你确认',
        cooldown: '冷却中',
        'no-context-window': '读不到占用',
        volume: '按体积触发',
      }
      // v0.10.0：保留会话多选（可展开）；数据来自只读 /sessions
      const keepBlock = () => h('div', { style: { marginTop: 10 } },
        h('div', {
          onClick: toggleKeep,
          style: {
            display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer',
            padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.border,
          },
        },
          h('div', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, (keepOpen ? '▾ ' : '▸ ') + '保留会话（勾选的不动）'),
          h('div', { style: { ...mute, fontSize: 12 } }, '已选 ' + keepIds.length + ' 个'),
        ),
        h('div', { style: { ...mute, fontSize: 11, marginTop: 4 } },
          '勾选的会话不会被整理；开了「整理除整理会话外的所有会话」时，没勾的都会进归档和删除清单，包括当前会话。'),
        keepOpen ? h('div', {
          style: { marginTop: 6, border: '1px solid ' + C.border, borderRadius: 6, maxHeight: 260, overflowY: 'auto' },
        },
          keepErr ? h('div', { style: { color: C.danger, fontSize: 12, padding: '6px 8px' } }, keepErr) : null,
          keepList === null ? h('div', { style: { ...mute, padding: 8 } }, '读取会话列表…')
            : keepList.length === 0 ? h('div', { style: { ...mute, padding: 8 } }, '没扫到会话目录。')
              : keepList.map((s) => h('label', {
                key: s.id,
                style: {
                  display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 8px',
                  borderBottom: '1px solid ' + C.border, cursor: 'pointer',
                },
              },
                h('input', { type: 'checkbox', checked: keepIds.includes(s.id), onChange: () => toggleKeepId(s.id) }),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { style: { fontSize: 12, lineHeight: 1.45 } }, s.title || '（无标题）'),
                  h('div', { style: { ...mute, fontSize: 11 } },
                    s.shortId + ' ｜ ' + s.class + ' ｜ ' + (s.turns || 0) + ' 轮 · ' + bytesText(s.bytes)),
                ),
              )),
        ) : null,
      )

      // v0.11.0：整理用哪个模型；v0.12.0：推理等级并到同一行，两个下拉并排
      const modelField = () => {
        const provider = (stg && stg.autoTidyProvider) || ''
        const model = (stg && stg.autoTidyModel) || ''
        const value = (provider && model) ? provider + '/' + model : ''
        const list = Array.isArray(models) ? models : []
        const manual = models !== null && list.length === 0
        const current = list.find((m) => m.provider === provider && m.model === model)
        const modelEfforts = current && Array.isArray(current.efforts)
          ? current.efforts.filter((x) => typeof x === 'string' && x)
          : []
        const effort = String((stg && stg.autoTidyEffort) || 'low')
        const fallback = ['low', 'medium', 'high']
        const known = modelEfforts.length ? modelEfforts : fallback
        // 当前值不在候选里也保留，免得下拉显示跟保存的值对不上
        const effortOptions = known.includes(effort) ? known : [...known, effort]
        const inputStyle = {
          flex: '1 1 180px', minWidth: 140, boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6,
          border: '1px solid ' + C.border, color: C.text, background: 'transparent',
        }
        const effortSelect = h('select', {
          value: effort,
          title: '推理等级',
          onChange: (e) => patchStg('autoTidyEffort', e.target.value),
          style: { ...inputStyle, flex: '1 1 120px' },
        }, effortOptions.map((v) => h('option', { key: v, value: v }, v)))
        const pick = (v) => {
          if (!v) { patchStg('autoTidyProvider', ''); patchStg('autoTidyModel', ''); return }
          const i = v.indexOf('/')
          const p = v.slice(0, i)
          const m = v.slice(i + 1)
          patchStg('autoTidyProvider', p)
          patchStg('autoTidyModel', m)
          // 换模型时等级跟着切：该模型的默认，否则 low
          const hit = list.find((x) => x.provider === p && x.model === m)
          const def = hit && typeof hit.defaultEffort === 'string' ? hit.defaultEffort : ''
          const ids = hit && Array.isArray(hit.efforts) ? hit.efforts : []
          patchStg('autoTidyEffort', def && (!ids.length || ids.includes(def)) ? def : 'low')
        }
        const effortSrc = effortsSource === 'listModels' ? '模型条目自带'
          : effortsSource === 'resolveModelInfo' ? 'resolveModelInfo'
            : '没给（用 low/medium/high）'
        return h('div', { style: { marginTop: 10 } },
          h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 2 } }, '整理用的模型 · 推理等级'),
          manual
            ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('input', {
                value: provider,
                placeholder: 'provider（空 = 沿用旧会话）',
                onChange: (e) => patchStg('autoTidyProvider', e.target.value),
                style: inputStyle,
              }),
              h('input', {
                value: model,
                placeholder: 'model',
                onChange: (e) => patchStg('autoTidyModel', e.target.value),
                style: inputStyle,
              }),
              effortSelect,
            )
            : h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('select', {
                value,
                title: '整理用的模型',
                onChange: (e) => pick(e.target.value),
                style: { ...inputStyle, flex: '2 1 220px' },
              }, [h('option', { key: '__inherit', value: '' }, '沿用旧会话')].concat(
                list.map((m) => h('option', { key: m.provider + '/' + m.model, value: m.provider + '/' + m.model }, m.provider + '/' + m.model)),
              )),
              effortSelect,
            ),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 2 } },
            models === null ? '读模型列表…'
              : (manual ? '没探到模型列表（来源 ' + (modelsSource || 'none') + '），手填 provider / model；' : '来源 ' + (modelsSource || 'none') + '；')
                + '等级来源 ' + effortSrc + '，选模型会自动切到该模型的默认等级或 low。'),
        )
      }

      // v2.1.0：整理会话挂到哪个工作区（空 = 不挂，落「未分组」）
      const workspaceField = () => {
        const value = (stg && stg.autoTidyWorkspaceId) || ''
        const list = Array.isArray(workspaces) ? workspaces : []
        const known = list.some((w) => w && w.id === value)
        const label = (w) => String(w.title || '').trim() || String(w.path || '').trim() || w.id
        const options = [h('option', { key: '__none', value: '' }, '不挂（未分组）')]
        // 设置里的 id 不在列表里（工作区被删了 / 换了机器）也要回显，别显示成「不挂」骗人
        if (value && !known) {
          options.push(h('option', { key: '__stale', value }, value + '（列表里没有，会退回旧会话 cwd）'))
        }
        for (const w of list) {
          if (!w || !w.id) continue
          options.push(h('option', { key: w.id, value: w.id },
            label(w) + (w.path ? ' — ' + w.path : '')
              + (Number(w.sessionCount) > 0 ? '（' + Number(w.sessionCount) + ' 个会话）' : '')))
        }
        return h('div', { style: { marginTop: 10 } },
          h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 2 } }, '整理会话挂到哪个工作区'),
          h('select', {
            value,
            title: '整理会话挂到哪个工作区',
            onChange: (e) => patchStg('autoTidyWorkspaceId', e.target.value),
            style: {
              width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6,
              border: '1px solid ' + C.border, color: C.text, background: 'transparent',
            },
          }, options),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 2, lineHeight: 1.5 } },
            workspaces === null ? '读工作区列表…'
              : list.length === 0
                ? '宿主没给出工作区列表（没挂 workspaceRegistry，或一个工作区都还没建），新会话会落在「未分组」。'
                : '只在「新开会话跑」开着时生效：新会话按这个工作区的路径建（cwd = path），建完再登记进去；'
                  + 'attach 失败会隔一下重试一次，仍失败只写日志、整理照跑。'),
        )
      }

      const classChip = (cls) => h('span', {
        style: {
          padding: '1px 7px', borderRadius: 999, fontSize: 11, marginRight: 6,
          border: '1px solid ' + C.border,
          background: cls === '保留' ? C.successBg : cls === '空会话' ? C.hover : 'transparent',
        },
      }, cls)

      const bytesText = (n) => {
        const v = Number(n) || 0
        if (v < 1024) return v + ' B'
        if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
        return (v / 1048576).toFixed(2) + ' MB'
      }

      const toggleSel = (id) => {
        setSel((old) => (old.includes(id) ? old.filter((x) => x !== id) : [...old, id]))
        setDryRes(null)
      }

      const canPreview = Boolean(stg && keepIds.length) && sel.length > 0
      const previewKey = JSON.stringify([sel, incPatch, stg])
      const preview = dryRes?.key === previewKey ? dryRes.result : null
      const hasPreview = Boolean(preview?.ok && preview.dryRun && (preview.actions || []).length)
      const canExec = canPreview && hasPreview && typed.trim() === '删除'

      const summaryLine = (r, dry) => {
        const s = r.summary || {}
        return (dry ? '预演' : '执行') + '：移动目录 ' + (s.movedDirs || 0) + ' / projcache ' + (s.movedProjcache || 0)
          + ' / 改引用 ' + (s.changedRefs || 0) + (s.failed ? ' / 失败 ' + s.failed : '')
          + (s.needRestart ? ' / 需要重启' : '')
      }

      const actionLines = (r) => h('div', { style: { marginTop: 8 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: C.text } }, summaryLine(r, r.dryRun)),
        (r.actions || []).map((a, i) => h('div', {
          key: i,
          style: {
            fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11, lineHeight: 1.5,
            wordBreak: 'break-all', marginTop: 3, color: a.ok ? C.text : C.danger,
          },
        },
          (a.ok ? '✓ ' : '✗ ') + a.kind + ' · ' + a.path,
          h('div', { style: { opacity: 0.65, paddingLeft: 14 } }, a.detail),
        )),
        h('div', { style: { ...mute, fontSize: 11, marginTop: 4 } }, '隔离区：' + (r.quarantineDir || '—')),
      )

      const runApply = async (real) => {
        setArErr(''); setArMsg('')
        if (!canPreview || (real && !canExec)) { setArErr('请先勾选会话并预演，再输入「删除」执行'); return }
        setBusy(real ? 'apply' : 'dry')
        try {
          const r = await postJson('/archive/apply', {
            sessionIds: sel,
            confirm: real ? '删除' : '',
            includePatch: incPatch,
          })
          if (!real) {
            setDryRes({ key: previewKey, result: r })
            if (!r.ok) setArErr(r.note || '预演失败')
            return
          }
          setRunRes(r)
          if (!r.ok) { setArErr(r.note || '执行失败'); return }
          const msg = '执行完成：' + summaryLine(r, false)
          setSel([]); setDryRes(null)
          await scan()
          await loadQuarantine()
          setArMsg(msg)
        } catch (e) { setArErr(String(e.message || e)) } finally { setBusy('') }
      }

      // 隔离区：批次 → 会话 → 还原（点一次变「再点一次确认」，第二次才调接口）
      const restoreOne = async (stamp, sessionId) => {
        const key = stamp + '/' + sessionId
        setQErr(''); setQRes(null)
        if (qConfirm !== key) { setQConfirm(key); return }
        setQConfirm('')
        setQBusy(key)
        try {
          const r = await postJson('/quarantine/restore', { stamp, sessionId, confirm: '恢复' })
          setQRes(r)
          if (!r.ok) setQErr(r.note || '还原失败')
          else setArMsg('已还原 ' + sessionId + ' → ' + (r.targetDir || '原位'))
          await loadQuarantine()
        } catch (e) { setQErr(String(e.message || e)) } finally { setQBusy('') }
      }

      const restoreLines = (r) => h('div', { style: { marginTop: 8 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: C.text } },
          r.dryRun ? '预演（confirm 不是「恢复」）：没有动' : (r.ok ? '还原完成' : '还原失败')),
        (r.actions || []).map((a, i) => h('div', {
          key: i,
          style: {
            fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11, lineHeight: 1.5,
            wordBreak: 'break-all', marginTop: 3, color: a.ok ? C.text : C.danger,
          },
        },
          (a.ok ? '✓ ' : '✗ ') + a.kind + ' · ' + a.path,
          h('div', { style: { opacity: 0.65, paddingLeft: 14 } }, a.detail),
        )),
      )

      const quarantineBox = h('div', { style: box },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' } },
          h('div', { style: { fontWeight: 600, color: C.dim } }, '隔离区 · v0.7 还原'),
          h('button', {
            onClick: () => loadQuarantine(),
            style: { padding: '3px 10px', borderRadius: 6, color: C.text, fontSize: 12 },
          }, '刷新'),
        ),
        h('div', { style: { ...mute, marginTop: 4 } },
          '被移进 _quarantine 的会话还在这里，日志一个字节没少。点「还原」把会话目录和 projcache 搬回原位；'
          + '目标已存在会被拒绝，不会覆盖。'),
        qb === null ? h('div', { style: mute }, '读取中…')
          : qb.length === 0 ? h('div', { style: mute }, '隔离区是空的。')
            : qb.map((b) => h('div', { key: b.stamp, style: { marginTop: 10 } },
              h('div', { style: { fontSize: 12, fontWeight: 600, color: C.text } },
                b.stamp + ' ｜ ' + b.sessions.length + ' 个会话 / ' + bytesText(b.bytes)),
              b.sessions.map((s) => h('div', { key: s.id, style: CARD },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { style: LINE }, bytesText(s.bytes) + ' · ' + s.files + ' 个文件' + (s.projcache ? ' · 含 projcache' : '')),
                  h('div', { style: { lineHeight: 1.45, wordBreak: 'break-all' } }, s.id),
                ),
                h('button', {
                  onClick: () => restoreOne(b.stamp, s.id),
                  disabled: qBusy === b.stamp + '/' + s.id,
                  style: {
                    flexShrink: 0, padding: '3px 10px', borderRadius: 6, fontSize: 12, color: C.text,
                  },
                }, qBusy === b.stamp + '/' + s.id ? '还原中…'
                  : qConfirm === b.stamp + '/' + s.id ? '再点一次确认' : '还原'),
              )),
            )),
        qErr ? h('div', { style: { color: C.danger, marginTop: 8, fontSize: 12 } }, qErr) : null,
        qRes ? restoreLines(qRes) : null,
      )

      const archive = h('div', null,
        h('div', { style: box },
          h('div', { style: { fontWeight: 600, color: C.text, marginBottom: 6 } }, '整理是什么'),
          h('div', { style: { fontSize: 13, lineHeight: 1.55 } },
            '把已经结束的会话压成档案：原文事件流、可读转写、写摘要用的素材，再从会话列表里清掉。'),
          h('div', { style: { fontSize: 13, lineHeight: 1.55, marginTop: 4 } },
            'v0.6 起，危险区可以真删：会话目录和 projcache 会移进记忆根的 _quarantine（不是硬删），再把旧引用改到「保留会话」。要先预演，再手打「删除」两个字。'),
          h('div', { style: { fontSize: 13, lineHeight: 1.55, marginTop: 4 } },
            'v0.7 起，最下面的「隔离区」能看、能还原：把会话目录和 projcache 搬回原位，只清空目录，不删日志。'),
          h('div', { style: { fontSize: 13, lineHeight: 1.55, marginTop: 4 } },
            'v0.8 起，到阈值会自动排一条整理提示词（只排，不删；删仍要你手打「删除」）。'),
          h('div', { style: { fontSize: 13, lineHeight: 1.55, marginTop: 4 } },
            'v0.10 起，「保留会话」是多选：勾着的不动，没勾的才进归档和删除清单（当前会话也一样，除非你勾上它）。'),
          h('div', { style: { ...mute, marginTop: 6 } },
            '设置存在记忆根的 整理设置.json；清单在 .work\\plan-*.json；归档产物在 原文\\ 和 .work\\。'),
        ),
        stg ? h('div', { style: box },
          h('div', { style: { fontWeight: 600, color: C.text, marginBottom: 2 } }, '设置'),
          keepBlock(),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 10, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: stg.autoProtectCurrent !== false,
              onChange: (e) => patchStg('autoProtectCurrent', e.target.checked),
            }),
            '自动保护正在运行的会话（关掉后可以删自己所在的会话）'),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 2, lineHeight: 1.5 } },
            '开着时，mem_archive_apply 会把执行它的会话自动加进保护集，sessionIds 里带上它就整次拒绝；关掉后只认显式传的保护集合——把当前会话列进去会把正在写的日志一起搬进隔离区，风险自负。'),
          field('sessionsRoot', '会话日志根', '默认 ~/.dsh/sessions'),
          field('projcacheRoot', '会话元数据根', '默认 ~/.dsh/storages/session_projcache/sessions'),
          field('digestBudget', '摘要素材上限（字节）', '默认 204800，超了会截断并写明「余下未收录」。'),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
            h('button', { onClick: saveStg, disabled: busy === 'save', style: { padding: '6px 14px', borderRadius: 6, color: C.text } },
              busy === 'save' ? '保存中…' : '保存设置'),
            h('button', { onClick: scan, disabled: busy === 'scan', style: { padding: '6px 14px', borderRadius: 6, color: C.text } },
              busy === 'scan' ? '扫描中…' : '扫描会话'),
          ),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 6 } }, '文件：' + (stg.file || '') + (stg.exists ? '' : '（还没建，保存后生成）')),
        ) : h('div', { style: mute }, '读取设置中…'),
        stg ? h('div', { style: box },
          h('div', { style: { fontWeight: 600, color: C.dim, marginBottom: 2 } }, '自动整理 · v0.10'),
          h('div', { style: { ...mute, lineHeight: 1.55 } },
            '每 60 秒看一次根会话的上下文占用：到阈值就排一条「做一次记忆整理」的提示词，不自动删任何东西。'
            + '比例 = pressureTokens / contextWindow，缺 pressureTokens 时退到 surfaceTokens；缺 contextWindow 的会话跳过。'),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 10, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(stg.autoTidyOn),
              onChange: (e) => patchStg('autoTidyOn', e.target.checked),
            }),
            '到阈值时自动排一条整理提示词（关掉就一次都不触发）'),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(stg.autoTidyNewSession),
              onChange: (e) => patchStg('autoTidyNewSession', e.target.checked),
            }),
            '新开会话跑（整理在另一个会话里做，当前这个 85% 的会话不用再背一条；关掉就退回排给当前会话）'),
          workspaceField(),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(stg.tidyAllOthers),
              onChange: (e) => patchStg('tidyAllOthers', e.target.checked),
            }),
            '整理除整理会话外的所有会话（含当前会话）（勾上：plan 里列出的全部归档，旧会话也会进隔离区；关着只归档主线）'),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
            numField('autoTidyPercent', '阈值（%）', 1, 99, '默认 85；到 85% 就排，刚好等于也算到。'),
            numField('autoTidyCooldownMin', '冷却（分钟）', 5, 1440, '同一个会话两次触发至少隔这么久，默认 180。'),
          ),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: stg.autoTidyByVolume !== false,
              onChange: (e) => patchStg('autoTidyByVolume', e.target.checked),
            }),
            '按日志体积也触发（压缩后占比低、但日志很大时）'),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
            numField('autoTidyMinMB', '日志 ≥（MB）', 1, 10240, '默认 8；压缩后大小，刚好等于也算到。'),
            numField('autoTidyMinTurns', '轮数 ≥（轮）', 1, 100000, '默认 150；刚好等于也算到。'),
            h('div', { style: { marginTop: 8, flex: '1 1 160px', minWidth: 140 } },
              h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 2 } }, '累计 token ≥（万）'),
              h('input', {
                type: 'number',
                min: 0,
                step: 1,
                value: (stg && stg.autoTidyMinTotalTokens != null) ? Math.round(Number(stg.autoTidyMinTotalTokens) / 10000) : '',
                onChange: (e) => {
                  const v = e.target.value
                  patchStg('autoTidyMinTotalTokens', v === '' ? 0 : Number(v) * 10000)
                },
                style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.border, color: C.text, background: 'transparent' },
              }),
              h('div', { style: { ...mute, fontSize: 11, marginTop: 2 } },
                '默认 150 万；0 = 不按累计 token 判。累计 = uncachedInput + output，压缩不会清零。'),
            ),
          ),
          modelField(),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
            h('button', { onClick: saveStg, disabled: busy === 'save', style: { padding: '6px 14px', borderRadius: 6, color: C.text } },
              busy === 'save' ? '保存中…' : '保存自动整理'),
          ),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 6 } },
            '保存后下一轮巡检就按新值跑，不用重启。冷却只记在进程里，重启后会从零算。'),
          // ── v0.9.1：每个会话现在能不能整理 ──
          h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid ' + C.border } },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' } },
              h('div', { style: { fontSize: 12, fontWeight: 600, color: C.text } }, '每个会话现在能不能整理'),
              h('button', {
                onClick: () => loadTidy(),
                style: { padding: '3px 10px', borderRadius: 6, color: C.text, fontSize: 12 },
              }, '刷新'),
            ),
            tidy === null ? h('div', { style: { ...mute, marginTop: 4 } }, '读取中…（插件刚起来要先巡检一轮）')
              : (tidy.sessions || []).length === 0 ? h('div', { style: { ...mute, marginTop: 4 } }, '还没有巡检数据。')
                : h('div', null,
                  h('div', { style: { ...mute, fontSize: 11, marginTop: 4 } },
                    '整理会话：' + (tidy.runningTidySession || '现在没有')),
                  tidy.sessions.map((s) => h('div', { key: s.sessionId, style: { ...LINE, marginTop: 5, lineHeight: 1.5 } },
                    (s.shortId || s.sessionId) + ' ｜ ' + (s.percent >= 0 ? s.percent.toFixed(1) + '%' : '—')
                      + ' ｜ ' + (s.canTidy
                        ? '能不能整理：可以'
                        : '能不能整理：不行（' + (REASON_TEXT[s.reason] || s.reason || '未知') + '）')
                      + (s.logBytes > 0 ? ' ｜ 日志 ' + (s.logBytes / 1024 / 1024).toFixed(1) + ' MB' : '')
                      + (s.turns > 0 ? ' ｜ ' + s.turns + ' 轮' : '')
                      + (s.totalTokens > 0 ? ' ｜ 累计 ' + (s.totalTokens / 1e6).toFixed(1) + 'M token' : '')
                      + (s.compactCount > 0 ? ' ｜ 压缩 ~' + s.compactCount + ' 次' : '')
                      + (s.volumeTrigger ? ' ｜ 按体积触发' + (s.volumeWhy ? '（' + s.volumeWhy + '）' : '') : '')
                      + (s.busy ? ' ｜ 会话在跑（仅供参考）' : '')
                      + (s.busyKnown === false ? ' ｜ 忙闲未知（仅供参考）' : '')
                      + (s.task ? ' ｜ 大任务在跑（等你确认）' : ''),
                  )),
                ),
          ),
        ) : null,
        plan ? h('div', { style: box },
          h('div', { style: { fontWeight: 600, color: C.text, marginBottom: 6 } },
            '清单 ｜ 共 ' + plan.plan.counts.total + ' 个会话，日志合计 ' + bytesText(plan.plan.counts.bytes)),
          (plan.plan.sessions || []).map((r) => h('div', { key: r.id, style: { ...CARD, marginTop: 6 } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: LINE },
                classChip(r.class), (archived[r.id] ? '已归档 · ' : '') + (r.turns || 0) + ' 轮 · ' + bytesText(r.bytes) + ' · ' + r.reason),
              h('div', { style: { lineHeight: 1.45 } }, r.title),
              h('div', { style: { ...mute, fontSize: 11 } }, r.id),
            ),
            r.class === '保留' ? h('span', { style: { ...mute, fontSize: 11 } }, '不动')
              : h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 } },
                h('label', { style: { ...mute, fontSize: 11, display: 'flex', gap: 4, alignItems: 'center', cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: sel.includes(r.id), onChange: () => toggleSel(r.id) }),
                  '选'),
                h('button', {
                  onClick: () => archiveOne(r.id),
                  disabled: busy === r.id,
                  style: { padding: '3px 10px', borderRadius: 6, color: C.text, fontSize: 12 },
                }, busy === r.id ? '归档中…' : '归档'),
              ),
          )),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 6 } }, '清单文件：' + plan.planPath),
        ) : null,
        h('div', { style: { ...box, borderColor: C.danger } },
          h('div', { style: { fontWeight: 600, color: C.dim, marginBottom: 4 } }, '危险区 · v0.6 删除与引用清理'),
          h('div', { style: mute },
            '「执行」会把勾选的会话目录和 projcache 整体移进 记忆根的 _quarantine\\<时间戳>\\（不是硬删），'
            + '再把 workspace.json / schedule.json / 五个插件配置里的旧引用改到「保留会话」。'
            + 'cordis.patch.yml 默认不动，勾了才改，改完要重启。'),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: 10, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(stg && stg.autoQuarantineArchived),
              style: { marginTop: 2 },
              onChange: (e) => patchStg('autoQuarantineArchived', e.target.checked),
            }),
            h('span', null,
              '整理完自动把会话移进隔离区（不再等我说「删」）',
              h('div', { style: { color: C.danger, fontSize: 11, lineHeight: 1.5, marginTop: 2 } },
                '归档仍在，但会话会立刻从列表消失；要找回得去隔离区还原。'))),
          h('div', { style: { marginTop: 8, fontSize: 12 } },
            '已选 ' + sel.length + ' 个：' + (sel.length ? sel.join('、') : '（先在清单里勾；「保留」永远不会被勾）')),
          h('input', {
            value: typed,
            placeholder: '手打「删除」两个字才能解锁',
            onChange: (e) => setTyped(e.target.value),
            style: {
              width: '100%', boxSizing: 'border-box', marginTop: 8, padding: '6px 8px', borderRadius: 6,
              border: '1px solid ' + C.danger, color: C.text, background: 'transparent',
            },
          }),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, fontSize: 12 } },
            h('input', {
              type: 'checkbox',
              checked: incPatch,
              onChange: (e) => { setIncPatch(e.target.checked); setDryRes(null) },
            }),
            '同时改 cordis.patch.yml（需要重启；运行中改有 HMR 致命恢复风险）'),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
            h('button', {
              onClick: () => runApply(false),
              disabled: !canPreview || busy !== '',
              style: { padding: '6px 14px', borderRadius: 6, color: C.text, opacity: canPreview ? 1 : 0.45 },
            }, busy === 'dry' ? '预演中…' : '预演（只算不动）'),
            h('button', {
              onClick: () => runApply(true),
              disabled: !canExec || busy !== '',
              style: {
                padding: '6px 14px', borderRadius: 6, color: C.danger,
                borderColor: C.danger, opacity: canExec ? 1 : 0.4,
              },
            }, busy === 'apply' ? '执行中…' : '执行（真的移走 / 改引用）')),
          h('div', { style: { ...mute, fontSize: 11, marginTop: 6 } },
            hasPreview ? '核对下方预演结果后，输入「删除」并执行。' : '勾选会话并预演，核对后输入「删除」再执行。'),
          runRes ? actionLines(runRes) : null,
          preview ? actionLines(preview) : null,
        ),
        quarantineBox,
      )

      return h('div', { style: { color: C.text } },
        h('div', { style: { fontWeight: 600, color: C.text } }, '记忆'),
        h('div', { style: mute }, '条目和搜索结果上点 A/B/C 可改可信度；其余只读，文件仍是真相源。搜索框空着列条目，敲字切成全档案搜索。'),
        h('div', { style: TABS_WRAP },
          TABS.map((t) => h('button', { key: t, onClick: () => setTab(t), style: tabStyle(tab === t) }, t)),
        ),
        err ? h('div', { style: { color: C.danger, marginTop: 8 } }, err) : null,
        tab === '概览' ? overview : null,
        tab === '条目' ? entriesTab : null,
        tab === '整理' ? archive : null,
        tab === '整理' && arErr ? h('div', { style: { color: C.danger, marginTop: 8 } }, arErr) : null,
        tab === '整理' && arMsg ? h('div', { style: { color: C.success, marginTop: 8 } }, arMsg) : null,
      )
    }

    return {
      inject: ['slots'],
      // 冒烟测试会直接调它；宿主只读 inject / apply，多余的键不影响加载
      insertIntoComposer,
      apply(ctx) {
        // 「记忆整理」：客户端贡献项，菜单里显示中文标签；点一下只把「记忆整理」四个字填进输入框。
        if (typeof ctx.inject === 'function') {
          ctx.inject(['commandUi'], (scope) => {
            const ui = (typeof scope.get === 'function' ? scope.get('commandUi') : undefined) || scope.commandUi
            if (!ui || typeof ui.register !== 'function') return
            scope.effect(() => ui.register({
              name: 'tidy',
              label: () => '记忆整理',
              description: () => '把「记忆整理」填进输入框，发送由你点',
              available: () => true,
              ui: {
                kind: 'action',
                // v2.2.0：只填触发词，长提示词留给自动整理那条路（新会话没有上下文才需要）
                run: async () => {
                  try {
                    insertIntoComposer('记忆整理')
                  } catch (e) {
                    try { window.alert('没填进去：' + String(e && e.message ? e.message : e)) } catch { /* 没有 window 就算了 */ }
                  }
                },
              },
            }), 'tabularium: 记忆整理')
          })
        }

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'tabularium', order: 37, label: '记忆' },
          () => h(Panel),
        ))
      },
    }
  },
})
