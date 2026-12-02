/**
 * Director — Company Control Center (browser half).
 *
 * Renders inside the Settings surface as its own section and talks to the host
 * over the same-origin `/sutra-orchestra/api` routes. Every control writes through to
 * the persisted company state; nothing here is display-only.
 */
window.__ModuleLoader__.load({
  id: 'sutra-orchestra',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API = '/sutra-orchestra/api'
    const C = {
      bg: 'var(--dsw-alias-bg-elevated, #16181d)',
      panel: 'var(--dsw-alias-bg-base, #0f1115)',
      text: 'var(--dsw-alias-text-primary, #e6e7ea)',
      muted: 'var(--dsw-alias-text-secondary, #9aa0aa)',
      border: 'var(--dsw-alias-border-subtle, #2a2e37)',
      accent: 'var(--dsw-alias-brand-primary, #4c8dff)',
      ok: 'var(--dsw-alias-status-success, #2fbf71)',
      warn: 'var(--dsw-alias-status-warning, #e0a53c)',
      bad: 'var(--dsw-alias-status-danger, #e0574c)',
    }

    const card = { background: C.panel, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14 }
    const label = { fontSize: 12, color: C.muted, marginBottom: 4, display: 'block' }
    const input = { background: C.bg, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: '6px 8px', fontSize: 13, width: '100%', boxSizing: 'border-box' }
    const button = { background: C.accent, color: '#fff', border: 'none', borderRadius: 6, padding: '6px 12px', fontSize: 13, cursor: 'pointer' }
    const ghost = { ...button, background: 'transparent', color: C.text, border: `1px solid ${C.border}` }
    const pill = (color) => ({ display: 'inline-block', padding: '1px 7px', borderRadius: 99, fontSize: 11, border: `1px solid ${color}`, color })

    async function api(path, body) {
      const url = path.startsWith('/') ? path : `${API}/${path}`
      const response = await fetch(url, body === undefined ? undefined : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      let value
      try {
        value = text.length === 0 ? {} : JSON.parse(text)
      } catch {
        throw new Error(`Director API returned ${response.status} ${response.statusText}: ${text.slice(0, 200)}`)
      }
      if (!response.ok) throw new Error(value.error ?? `Director API returned ${response.status} ${response.statusText}`)
      if (!value.ok && value.error) throw new Error(value.error)
      return value
    }

    const STATUS_COLOR = {
      COMPLETED: C.ok, FAILED: C.bad, BLOCKED: C.warn, CANCELLED: C.muted,
      RUNNING: C.accent, REVIEW_REQUIRED: C.warn, QUEUED: C.muted, PENDING: C.muted, ASSIGNED: C.accent,
    }

    const BOARD_ENDPOINT = '/sutra-orchestra/api/board'
    const BOARD_POLL_MS = 15000

    // ---- board timing helpers (pure; test/client.test.js evaluates this block) ----
    const STALE_AFTER_MS = 5 * 60 * 1000
    // Elapsed time is always measured from the timestamps the board reports, so a
    // slow poll cannot make the clock drift: mm:ss under an hour, h:mm:ss above.
    function formatElapsed(ms) {
      const total = Math.max(0, Math.floor(ms / 1000))
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      const tail = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      return hours > 0 ? `${hours}:${tail}` : tail
    }

    function timestamp(value) {
      if (!value) return null
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? parsed : null
    }

    function startedAtOf(card) {
      return timestamp(card?.startedAt)
    }

    function finishedAtOf(card) {
      return timestamp(card?.finishedAt)
    }

    function elapsedOf(card, now) {
      const started = startedAtOf(card)
      if (started === null) return null
      return formatElapsed((finishedAtOf(card) ?? now) - started)
    }

    function idleMinutesOf(card, now) {
      const beat = timestamp(card?.lastHeartbeatAt)
      if (beat === null) return null
      return Math.max(0, Math.floor((now - beat) / 60000))
    }

    // A card is stale when the board says so, or when a still-running worker has
    // not sent a heartbeat for more than five minutes. A finished card is never
    // stale: its heartbeat stops by design.
    function isCardStale(card, now) {
      if (card?.stale === true) return true
      if (finishedAtOf(card) !== null) return false
      const beat = timestamp(card?.lastHeartbeatAt)
      return beat !== null && now - beat > STALE_AFTER_MS
    }

    function isRunning(card) {
      return startedAtOf(card) !== null && finishedAtOf(card) === null
    }
    // ---- end board timing helpers ----

    // The newest-answer guard lives per mounted panel (see LiveWork).

    function Stat({ title, value, hint, tone }) {
      return h('div', { style: { ...card, minWidth: 132, flex: '1 1 132px' } },
        h('div', { style: { fontSize: 12, color: C.muted } }, title),
        h('div', { style: { fontSize: 24, fontWeight: 650, color: tone ?? C.text, marginTop: 4 } }, String(value)),
        hint ? h('div', { style: { fontSize: 11, color: C.muted, marginTop: 2 } }, hint) : null)
    }

    function Section({ title, children, right }) {
      return h('div', { style: { ...card, marginBottom: 12 } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 } },
          h('div', { style: { fontSize: 14, fontWeight: 600, color: C.text } }, title), right ?? null),
        children)
    }

    function Overview({ state, onRefresh }) {
      const s = state.stats.company
      const active = state.stats.workers
      return h('div', null,
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 12 } },
          h(Stat, { title: 'Active workers', value: `${s.activeWorkers} / ${s.maxWorkers}`, hint: `${s.availableSlots} free slot(s)`, tone: s.activeWorkers >= s.maxWorkers ? C.warn : C.ok }),
          h(Stat, { title: 'Queued', value: s.queued, hint: 'waiting for a slot' }),
          h(Stat, { title: 'Running tasks', value: s.running }),
          h(Stat, { title: 'Review required', value: s.review, tone: s.review > 0 ? C.warn : C.text }),
          h(Stat, { title: 'Completed', value: s.completed, tone: C.ok }),
          h(Stat, { title: 'Failed', value: s.failed, tone: s.failed > 0 ? C.bad : C.text })),
        h(Section, { title: 'Workforce now', right: h('button', { style: ghost, onClick: onRefresh }, 'Refresh') },
          active.length === 0
            ? h('div', { style: { color: C.muted, fontSize: 13 } }, 'No worker is running. The CEO is idle.')
            : h('div', { style: { display: 'grid', gap: 6 } }, active.map(worker => h('div', {
              key: worker.id,
              style: { display: 'flex', gap: 10, alignItems: 'center', fontSize: 13, padding: '6px 8px', border: `1px solid ${C.border}`, borderRadius: 6 },
            },
            h('span', { style: pill(C.accent) }, worker.agentId ?? 'worker'),
            h('span', { style: { color: C.text, flex: 1 } }, worker.label || worker.taskId || worker.id),
            h('span', { style: { color: C.muted, fontSize: 11 } }, `since ${new Date(worker.startedAt).toLocaleTimeString()}`))))),
        h(Section, { title: 'Recent decisions and activity' },
          h('div', { style: { display: 'grid', gap: 4, maxHeight: 260, overflow: 'auto' } },
            (state.events ?? []).slice(0, 40).map(event => h('div', { key: event.id, style: { display: 'flex', gap: 8, fontSize: 12, color: C.muted } },
              h('span', { style: { color: C.muted, minWidth: 132 } }, new Date(event.at).toLocaleString()),
              h('span', { style: { color: C.text, minWidth: 150 } }, event.type),
              h('span', { style: { flex: 1 } }, JSON.stringify(event.data))))))
      )
    }

    // Live work: the timing the board cannot show by itself. It polls the same
    // board the full surface reads and lists only cards a worker has started, so
    // elapsed time and stalls stay visible while the left panel is closed.
    function LiveWork() {
      const [board, setBoard] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [now, setNow] = useState(() => Date.now())

      const seqRef = useRef(0)
      const aliveRef = useRef(true)
      useEffect(() => () => { aliveRef.current = false }, [])

      const load = useCallback(async (manual = false) => {
        // One sequence for this instance only: a slow poll that lands after a
        // newer answer must not overwrite the newer board, and a request from an
        // unmounted panel must not touch the panel that replaced it.
        const seq = ++seqRef.current
        if (manual && aliveRef.current) setBusy(true)
        try {
          const value = await api(BOARD_ENDPOINT)
          if (!aliveRef.current || seq !== seqRef.current) return
          const columns = Array.isArray(value.columns) ? value.columns : []
          setBoard({
            columns: columns.slice().sort((left, right) => (left.order ?? 0) - (right.order ?? 0)),
            fetchedAt: timestamp(value.fetchedAt) ?? Date.now(),
          })
          setError(null)
        } catch (problem) {
          if (aliveRef.current && seq === seqRef.current) setError(String(problem.message ?? problem))
        } finally {
          // A poll can outrank the manual answer, but the button belongs to the
          // manual click that started it: it must not stay spinning.
          if (manual && aliveRef.current) setBusy(false)
        }
      }, [])

      useEffect(() => { void load() }, [load])
      useEffect(() => {
        const poll = setInterval(() => { void load() }, BOARD_POLL_MS)
        return () => clearInterval(poll)
      }, [load])
      useEffect(() => {
        const tick = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(tick)
      }, [])

      const refresh = h('button', {
        type: 'button', style: ghost, disabled: busy, onClick: () => { void load(true) },
        'aria-label': 'Refresh live work',
      }, busy ? 'Refreshing…' : 'Refresh')

      if (error) {
        return h(Section, { title: 'Live work', right: refresh },
          h('div', {
            role: 'alert',
            style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', color: C.bad, fontSize: 12 },
          },
          h('span', null, `Live work unavailable: ${error}`),
          h('button', {
            type: 'button', style: ghost, onClick: () => { void load(true) },
            'aria-label': 'Retry loading live work',
          }, 'Retry')))
      }

      if (board === null) {
        return h(Section, { title: 'Live work', right: refresh },
          h('div', { style: { color: C.muted, fontSize: 13 } }, 'Loading live work…'))
      }

      const rows = []
      for (const column of board.columns) {
        for (const entry of (column.cards ?? [])) {
          if (startedAtOf(entry) !== null) rows.push({ column, card: entry })
        }
      }
      rows.sort((left, right) => {
        const runDifference = (isRunning(left.card) ? 0 : 1) - (isRunning(right.card) ? 0 : 1)
        if (runDifference !== 0) return runDifference
        return (startedAtOf(right.card) ?? 0) - (startedAtOf(left.card) ?? 0)
      })

      const running = rows.filter(row => isRunning(row.card)).length
      const stale = rows.filter(row => isCardStale(row.card, now)).length

      return h(Section, { title: 'Live work', right: refresh },
        h('div', { style: { fontSize: 12, color: C.muted, marginBottom: 8 } },
          `${running} running · ${stale} stale · board fetched ${new Date(board.fetchedAt).toLocaleTimeString()}`),
        rows.length === 0
          ? h('div', { style: { fontSize: 13, color: C.muted } }, 'No worker has started a task yet.')
          : h('div', { style: { display: 'grid', gap: 4 } }, rows.map(({ column, card: entry }) => {
            const elapsed = elapsedOf(entry, now)
            const idle = idleMinutesOf(entry, now)
            return h('div', {
              key: `${column.id}:${entry.id}`,
              style: {
                display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 132px 96px 84px', gap: 8, alignItems: 'center',
                padding: '6px 8px', border: `1px solid ${C.border}`, borderRadius: 6, fontSize: 13,
              },
            },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 } },
              h('span', {
                style: { flex: 1, minWidth: 0, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              }, entry.title || entry.id),
              isCardStale(entry, now)
                ? h('span', { style: pill(C.bad) }, idle === null ? 'stale' : `stale · ${idle}m idle`)
                : null),
            h('span', {
              style: { color: C.muted, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, entry.agentId ?? 'unassigned'),
            h('span', {
              style: { color: C.muted, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, column.title ?? column.id),
            h('span', {
              style: { color: isRunning(entry) ? C.accent : C.muted, fontVariantNumeric: 'tabular-nums', fontSize: 12, textAlign: 'right' },
            }, elapsed))
          })))
    }

    function Workforce({ state, reload }) {
      const [openId, setOpenId] = useState(null)
      const [draft, setDraft] = useState({})
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)

      const open = (agent) => {
        setOpenId(agent.id)
        setDraft({
          name: agent.name, role: agent.role, department: agent.department, description: agent.description,
          identity: agent.identity, soul: agent.soul, instructions: agent.instructions, toolsNote: agent.toolsNote,
          model: { ...agent.model }, permissions: { ...agent.permissions },
        })
      }

      const save = async () => {
        setBusy(true)
        setError(null)
        try {
          await api('agents', { action: 'update', id: openId, patch: draft })
          await reload()
          setOpenId(null)
        } catch (problem) {
          setError(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }

      const toggle = async (agent) => {
        await api('agents', { action: agent.enabled ? 'disable' : 'enable', id: agent.id })
        await reload()
      }

      return h('div', null,
        error ? h('div', { style: { color: C.bad, fontSize: 12, marginBottom: 8 } }, error) : null,
        state.agents.map(agent => {
          const activeWorker = state.stats.workers.find(worker => worker.agentId === agent.id)
          return h('div', { key: agent.id, style: { ...card, marginBottom: 8 } },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
              h('div', { style: { flex: 1 } },
                h('div', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, `${agent.name} · ${agent.role}`),
                h('div', { style: { fontSize: 12, color: C.muted } }, `${agent.id} · ${agent.department} · ${agent.model?.provider || 'session'} ${agent.model?.model || 'route'}`)),
              activeWorker ? h('span', { style: pill(C.accent) }, 'active') : null,
              agent.system ? h('span', { style: pill(C.warn) }, 'protected') : null,
              h('span', { style: pill(agent.enabled ? C.ok : C.muted) }, agent.enabled ? 'enabled' : 'disabled'),
              h('button', { style: ghost, onClick: () => open(agent) }, 'Edit'),
              agent.system ? null : h('button', { style: ghost, onClick: () => toggle(agent) }, agent.enabled ? 'Disable' : 'Enable')),
            openId === agent.id ? h('div', { style: { marginTop: 10, display: 'grid', gap: 8 } },
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
                h('div', null, h('label', { style: label }, 'Name'), h('input', { style: input, value: draft.name, onChange: event => setDraft({ ...draft, name: event.target.value }) })),
                h('div', null, h('label', { style: label }, 'Role'), h('input', { style: input, value: draft.role, onChange: event => setDraft({ ...draft, role: event.target.value }) })),
                h('div', null, h('label', { style: label }, 'Department'), h('input', { style: input, value: draft.department, onChange: event => setDraft({ ...draft, department: event.target.value }) })),
                h('div', null, h('label', { style: label }, 'Model provider'), h('input', { style: input, value: draft.model?.provider ?? '', onChange: event => setDraft({ ...draft, model: { ...draft.model, provider: event.target.value } }) })),
                h('div', null, h('label', { style: label }, 'Model id'), h('input', { style: input, value: draft.model?.model ?? '', onChange: event => setDraft({ ...draft, model: { ...draft.model, model: event.target.value } }) })),
                h('div', null, h('label', { style: label }, 'Reasoning effort'), h('input', { style: input, value: draft.model?.reasoningEffort ?? '', onChange: event => setDraft({ ...draft, model: { ...draft.model, reasoningEffort: event.target.value } }) }))),
              [['soul', 'Soul'], ['identity', 'Identity'], ['instructions', 'Operating instructions'], ['toolsNote', 'Tools and permissions note']].map(([key, title]) =>
                h('div', { key }, h('label', { style: label }, title), h('textarea', { style: { ...input, minHeight: 74, fontFamily: 'ui-monospace, monospace' }, value: draft[key] ?? '', onChange: event => setDraft({ ...draft, [key]: event.target.value }) }))),
              h('div', { style: { display: 'flex', gap: 8 } },
                h('button', { style: button, disabled: busy, onClick: save }, busy ? 'Saving…' : 'Save agent'),
                h('button', { style: ghost, onClick: () => setOpenId(null) }, 'Cancel'),
                agent.system ? null : h('button', { style: { ...ghost, color: C.bad, borderColor: C.bad }, onClick: async () => {
                  if (!window.confirm(`Delete agent "${agent.name}"? Its reports stay in the task board.`)) return
                  await api('agents', { action: 'delete', id: agent.id })
                  await reload()
                } }, 'Delete'))) : null)
        }),
        h('div', { style: { fontSize: 12, color: C.muted, marginTop: 8 } }, 'New specialists can be created by the CEO with director_agents, or through the API; the roster is read by the CEO on every assignment.')
      )
    }

    function Tasks({ state }) {
      if ((state.tasks ?? []).length === 0) return h('div', { style: { ...card, color: C.muted, fontSize: 13 } }, 'The task board is empty.')
      return h('div', { style: { display: 'grid', gap: 6 } }, state.tasks.map(task => h('div', {
        key: task.id,
        style: { ...card, display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 },
      },
      h('div', null,
        h('div', { style: { fontSize: 13, color: C.text, fontWeight: 600 } }, task.subject),
        h('div', { style: { fontSize: 11, color: C.muted, marginTop: 2 } }, `${task.id} · ${task.assignee ?? 'unassigned'} · ${task.priority}`),
        task.report ? h('div', { style: { fontSize: 12, color: C.muted, marginTop: 6, whiteSpace: 'pre-wrap', maxHeight: 140, overflow: 'auto' } }, task.report) : null,
        task.blocker ? h('div', { style: { fontSize: 12, color: C.warn, marginTop: 4 } }, `blocked: ${task.blocker}`) : null),
      h('span', { style: { ...pill(STATUS_COLOR[task.status] ?? C.muted), alignSelf: 'start' } }, task.status))))
    }

    function Memory({ state, reload }) {
      const [scope, setScope] = useState('company')
      const [id, setId] = useState('')
      const [content, setContent] = useState('')
      const [loaded, setLoaded] = useState(false)

      const load = useCallback(async () => {
        const value = await api('memory', { action: 'read', scope, id: id || undefined })
        setContent(value.content ?? '')
        setLoaded(true)
      }, [scope, id])

      useEffect(() => { setLoaded(false) }, [scope, id])

      return h(Section, { title: 'Memory scopes' },
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
          h('select', { style: { ...input, width: 160 }, value: scope, onChange: event => setScope(event.target.value) },
            ['company', 'ceo', 'agent', 'project', 'session'].map(value => h('option', { key: value, value }, value))),
          h('input', { style: { ...input, width: 260 }, placeholder: 'agent id / project id / session id', value: id, onChange: event => setId(event.target.value) }),
          h('button', { style: ghost, onClick: load }, 'Load'),
          h('button', { style: button, onClick: async () => { await api('memory', { action: 'write', scope, id: id || undefined, content }); await reload() } }, 'Save')),
        loaded ? h('textarea', { style: { ...input, minHeight: 220, fontFamily: 'ui-monospace, monospace' }, value: content, onChange: event => setContent(event.target.value) }) : h('div', { style: { fontSize: 12, color: C.muted } }, 'Load a scope to inspect or edit it. Company and CEO memory are shared; project memory is isolated per project; agent memory belongs to one specialist.'),
        h('div', { style: { fontSize: 12, color: C.muted, marginTop: 8 } },
          (state.memory ?? []).map(entry => `${entry.scope}${entry.id ? `:${entry.id}` : ''} (${entry.bytes}B)`).join(' · ')))
    }

    function Settings({ state, reload }) {
      const [dirty, setDirty] = useState(false)
      const [draft, setDraft] = useState({
        maxWorkers: state.config.maxWorkers,
        mergePolicy: state.config.mergePolicy,
        enforceGlobalSpawn: state.config.enforceGlobalSpawn,
        freeOnly: state.config.freeOnly,
        allowedProviders: (state.config.allowedProviders ?? []).join(', '),
        queuePolicy: state.config.queuePolicy,
        workerModelPolicy: state.config.workerModelPolicy ?? 'ask',
        workerProvider: state.config.workerModel?.provider ?? '',
        workerModelId: state.config.workerModel?.model ?? '',
      })
      const [saved, setSaved] = useState(false)
      const incoming = JSON.stringify([
        state.config.maxWorkers, state.config.mergePolicy, state.config.enforceGlobalSpawn,
        state.config.freeOnly, state.config.allowedProviders, state.config.queuePolicy,
        state.config.workerModelPolicy, state.config.workerModel?.provider, state.config.workerModel?.model,
      ])
      const edit = patch => {
        setDirty(true)
        setDraft(current => ({ ...current, ...patch }))
      }
      useEffect(() => {
        if (dirty) return
        setDraft(current => ({
          ...current,
          maxWorkers: state.config.maxWorkers,
          mergePolicy: state.config.mergePolicy,
          enforceGlobalSpawn: state.config.enforceGlobalSpawn,
          freeOnly: state.config.freeOnly,
          allowedProviders: (state.config.allowedProviders ?? []).join(', '),
          queuePolicy: state.config.queuePolicy,
          workerModelPolicy: state.config.workerModelPolicy ?? 'ask',
          workerProvider: state.config.workerModel?.provider ?? '',
          workerModelId: state.config.workerModel?.model ?? '',
        }))
      }, [incoming])
      const save = async () => {
        const patch = {
          ...draft,
          maxWorkers: Number(draft.maxWorkers),
          allowedProviders: String(draft.allowedProviders).split(',').map(item => item.trim()).filter(Boolean),
        }
        // The two pinned-route fields are UI state, not config keys. A pinned
        // route is only written when the policy pins one, so saving an unrelated
        // setting cannot clear a route configured elsewhere.
        const pinnedProvider = String(draft.workerProvider ?? '').trim()
        const pinnedModel = String(draft.workerModelId ?? '').trim()
        delete patch.workerProvider
        delete patch.workerModelId
        if (draft.workerModelPolicy === 'explicit' || pinnedProvider || pinnedModel) {
          patch.workerModel = { provider: pinnedProvider, model: pinnedModel }
        }
        await api('config', { patch })
        setSaved(true)
        setDirty(false)
        await reload()
        setTimeout(() => setSaved(false), 2000)
      }
      return h('div', null,
        h(Section, { title: 'Worker pool' },
          h('div', { style: { display: 'grid', gridTemplateColumns: '160px 1fr', gap: 8, alignItems: 'center' } },
            h('label', { style: label }, 'Maximum active workers'),
            h('input', { style: { ...input, width: 100 }, type: 'number', min: 1, max: 64, value: draft.maxWorkers, onChange: event => edit({ maxWorkers: event.target.value }) }),
            h('label', { style: label }, 'Control'),
            h('div', { style: { display: 'flex', gap: 6 } },
              [-1, 1, 5].map(delta => h('button', {
                key: delta, style: ghost,
                onClick: () => edit({ maxWorkers: Math.max(1, Math.min(64, Number(draft.maxWorkers) + delta)) }),
              }, delta > 0 ? `+${delta}` : String(delta))))),
          h('div', { style: { fontSize: 12, color: C.muted, marginTop: 8 } }, 'Lowering the limit does not kill running workers: they finish and no new worker starts until the active count is below the limit. Raising it takes effect immediately; use director_pump or the CEO turn to start queued work.')),
        h(Section, { title: 'Worker model' },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', null, h('label', { style: label }, 'Who decides'), h('select', { style: { ...input, width: 420 }, value: draft.workerModelPolicy, onChange: event => edit({ workerModelPolicy: event.target.value }) },
              h('option', { value: 'ask' }, 'Ask the owner once per session; inheritance until an answer names a model'),
              h('option', { value: 'inherit' }, 'Always inherit the session route (provider, model, effort)'),
              h('option', { value: 'explicit' }, 'Always use the pinned model below'))),
            h('div', null, h('label', { style: label }, 'Pinned provider'), h('input', { style: { ...input, width: 280 }, value: draft.workerProvider, placeholder: 'e.g. deepseek', onChange: event => edit({ workerProvider: event.target.value }) })),
            h('div', null, h('label', { style: label }, 'Pinned model'), h('input', { style: { ...input, width: 320 }, value: draft.workerModelId, placeholder: 'e.g. deepseek-v4.1-flash', onChange: event => edit({ workerModelId: event.target.value }) })),
            h('div', { style: { fontSize: 12, color: C.muted } }, 'With "ask" (the default) the CEO asks the owner once per session; until the answer names a model, workers inherit this session route, and "up to you" means inheritance. "inherit" never asks and always inherits; "explicit" always uses the pinned route above, and falls back to inheritance while both fields are empty. A model named per spawn overrides all three modes.'))),
        h(Section, { title: 'Policy' },
          h('div', { style: { display: 'grid', gap: 8 } },
            h('div', null, h('label', { style: label }, 'Merge policy'), h('select', { style: { ...input, width: 280 }, value: draft.mergePolicy, onChange: event => edit({ mergePolicy: event.target.value }) },
              h('option', { value: 'manual' }, 'Manual approval required'),
              h('option', { value: 'auto' }, 'Automatic after all gates pass'),
              h('option', { value: 'never' }, 'Never merge automatically'))),
            h('div', null, h('label', { style: label }, 'Queue policy'), h('input', { style: { ...input, width: 280 }, value: draft.queuePolicy, onChange: event => edit({ queuePolicy: event.target.value }) })),
            h('label', { style: { ...label, display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 } },
              h('input', { type: 'checkbox', checked: draft.enforceGlobalSpawn, onChange: event => edit({ enforceGlobalSpawn: event.target.checked }) }),
              'Deny subagent / workflow / AgentTeams spawning so only the Director pool can create workers'),
            h('label', { style: { ...label, display: 'flex', gap: 8, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked: draft.freeOnly, onChange: event => edit({ freeOnly: event.target.checked }) }),
              'Free-only mode: refuse explicit worker models from providers outside the allowed list'),
            h('div', null, h('label', { style: label }, 'Allowed providers (comma separated)'),
              h('input', { style: input, value: draft.allowedProviders, onChange: event => edit({ allowedProviders: event.target.value }) })))),
        h('div', { style: { display: 'flex', gap: 10, alignItems: 'center' } },
          h('button', { style: button, onClick: save }, 'Save company settings'),
          saved ? h('span', { style: { color: C.ok, fontSize: 12 } }, 'Saved.') : null,
          h('span', { style: { color: C.muted, fontSize: 12 } }, `State: ${state.home ?? ''}`)))
    }

    function Kanban({ state, reload }) {
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState(null)
      const sync = async () => {
        setBusy(true)
        try {
          const value = await api('kanban', { action: 'sync', limit: 20 })
          setMessage(`Synced ${value.synced ?? 0} task(s).`)
          await reload()
        } catch (problem) {
          setMessage(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }
      const board = state.kanban ?? {}
      return h('div', null,
        h(Section, {
          title: 'Kanban projection',
          right: h('button', { style: ghost, onClick: sync, disabled: busy }, busy ? 'Syncing…' : 'Sync open tasks'),
        },
        h('div', { style: { fontSize: 13, color: C.text } },
          `Board: ${board.boardTitle ?? 'Director'} · ${board.enabled ? 'mirroring on' : 'mirroring off'}`),
        h('div', { style: { fontSize: 12, color: C.muted, marginTop: 6 } },
          `${board.synced ?? 0} successful sync(s), ${board.failed ?? 0} failure(s) recorded in the event log.`),
        h('div', { style: { fontSize: 12, color: C.muted, marginTop: 10, lineHeight: 1.6 } },
          'Every task Director starts is mirrored as a kanban card: Todo for queued work, In Progress while a worker runs, Review when the report arrives, Done when the CEO accepts it. Moving a Director task never requires touching the board by hand; a board failure is logged as kanban/failed and never blocks the task.'),
        message ? h('div', { style: { fontSize: 12, color: C.ok, marginTop: 8 } }, message) : null),
        h(Section, { title: 'Task columns' },
          h('div', { style: { display: 'grid', gap: 4 } },
            ['Todo', 'In Progress', 'Review', 'Done', 'Cancelled'].map(title => h('div', {
              key: title,
              style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, color: C.muted },
            },
            h('span', null, title),
            h('span', null, String((state.tasks ?? []).filter(task => {
              const map = { Todo: ['PENDING', 'QUEUED', 'BLOCKED'], 'In Progress': ['ASSIGNED', 'RUNNING'], Review: ['REVIEW_REQUIRED'], Done: ['COMPLETED'], Cancelled: ['CANCELLED'] }
              return map[title].includes(task.status)
            }).length)))))))
    }

    function Improvements({ state, reload }) {
      const [message, setMessage] = useState(null)
      const act = async (action, id) => {
        try {
          await api('improve', { action, id })
          setMessage(`${action} ${id}`)
          await reload()
        } catch (problem) {
          setMessage(String(problem.message ?? problem))
        }
      }
      const improvements = state.improvements ?? []
      return h('div', null,
        h(Section, {
          title: 'Self-improvement',
          right: h('button', { style: ghost, onClick: async () => { await api('improve', { action: 'review' }); await reload() } }, 'Run review'),
        },
        h('div', { style: { fontSize: 12, color: C.muted, marginBottom: 8 } },
          'The company reviews its own evidence: failed tasks, a saturated queue and stalled reviews become proposals. Lessons apply automatically; changes to a specialist or to policy wait for you or the CEO.'),
        improvements.length === 0 ? h('div', { style: { fontSize: 12, color: C.muted } }, 'No improvements recorded yet.') : null,
        h('div', { style: { display: 'grid', gap: 8 } }, improvements.map(item => h('div', {
          key: item.id,
          style: { border: `1px solid ${C.border}`, borderRadius: 8, padding: 10, display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 },
        },
        h('div', null,
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, `${item.kind}: ${item.title}`),
          h('div', { style: { fontSize: 11, color: C.muted, marginTop: 2 } }, `${item.id} · ${item.status}${item.appliedAt ? ` · applied ${item.appliedAt}` : ''}`),
          item.rationale ? h('div', { style: { fontSize: 12, color: C.muted, marginTop: 6 } }, item.rationale) : null,
          item.patch?.text ? h('div', { style: { fontSize: 12, color: C.text, marginTop: 6, whiteSpace: 'pre-wrap' } }, item.patch.text) : null,
          item.patch?.patch ? h('div', { style: { fontSize: 11, color: C.muted, marginTop: 6, fontFamily: 'ui-monospace, monospace' } }, JSON.stringify(item.patch.patch)) : null,
          item.patch?.agentId ? h('div', { style: { fontSize: 11, color: C.muted, marginTop: 6 } }, `agent: ${item.patch.agentId}`) : null),
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'start' } },
          item.status === 'proposed' ? h('button', { style: button, onClick: () => act('apply', item.id) }, 'Apply') : null,
          item.status === 'proposed' ? h('button', { style: ghost, onClick: () => act('reject', item.id) }, 'Reject') : null,
          item.status === 'applied' ? h('button', { style: ghost, onClick: () => act('revert', item.id) }, 'Revert') : null))))),
        message ? h('div', { style: { fontSize: 12, color: C.ok, marginTop: 8 } }, message) : null)
    }

    function DirectorPage() {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [tab, setTab] = useState('overview')

      const reload = useCallback(async () => {
        try {
          const value = await api('state')
          setState(value.stats ? value : value)
          setError(null)
        } catch (problem) {
          setError(String(problem.message ?? problem))
        }
      }, [])

      useEffect(() => {
        void reload()
        const timer = setInterval(() => { void reload() }, 5000)
        return () => clearInterval(timer)
      }, [reload])

      if (error) return h('div', { style: { ...card, color: C.bad, fontSize: 13 } }, `Director host API unavailable: ${error}`)
      if (state === null) return h('div', { style: { ...card, color: C.muted, fontSize: 13 } }, 'Loading the company…')

      const tabs = [
        ['overview', 'Overview'], ['live', 'Live work'], ['workforce', 'Workforce'], ['tasks', 'Task board'], ['kanban', 'Kanban'], ['improve', 'Improve'], ['memory', 'Memory'], ['settings', 'Settings'],
      ]

      return h('div', { style: { color: C.text, fontSize: 13, maxWidth: 1080 } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 4 } },
          h('div', { style: { fontSize: 18, fontWeight: 700 } }, 'Director'),
          h('div', { style: { fontSize: 12, color: C.muted } }, 'CEO-led autonomous engineering company')),
        h('div', { style: { display: 'flex', gap: 6, margin: '10px 0 12px', borderBottom: `1px solid ${C.border}`, paddingBottom: 8 } },
          tabs.map(([key, title]) => h('button', {
            key, onClick: () => setTab(key),
            style: { ...ghost, border: tab === key ? `1px solid ${C.accent}` : '1px solid transparent', color: tab === key ? C.accent : C.muted },
          }, title))),
        tab === 'overview' ? h(Overview, { state, onRefresh: reload }) : null,
        tab === 'live' ? h(LiveWork, null) : null,
        tab === 'workforce' ? h(Workforce, { state, reload }) : null,
        tab === 'tasks' ? h(Tasks, { state }) : null,
        tab === 'kanban' ? h(Kanban, { state, reload }) : null,
        tab === 'improve' ? h(Improvements, { state, reload }) : null,
        tab === 'memory' ? h(Memory, { state, reload }) : null,
        tab === 'settings' ? h(Settings, { state, reload }) : null)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'director',
          order: 90,
          label: () => 'Director',
        }, DirectorPage))
      },
    }
  },
})
