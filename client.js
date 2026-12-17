// sidebar-activity: CLIENT half (browser module-loader package).
//
// Workspace rows carry the status of their Sessions in a decoration, so a
// folded folder still shows progress and unread completions. ONE deletion
// entry point, by design:
//   sidebar.workspaces.session.menu.item / ctx.contextMenus (target: 'session')
//     -> the session row's "..." menu row
//     -> a root-scoped shell.overlay confirmation dialog
//
// The upstream plugin this is derived from also put a danger button in the
// conversation header and registered a `session_delete` agent tool. Both are
// gone here: the sidebar row is the only way to delete a session, so the header
// stays free of a destructive control and the model gains no delete tool.
//
// Everything here is either a slot entry or a slot-owned component: no DOM
// injection outside a component, no `document.body` writes, no other plugin's
// DOM or styles read. Only platform-baseline modules are required (react and
// the host primitives), and every color comes from a `--dsw-alias-*` token.
//
// Locale, and why the `t` seat is never trusted blindly:
//
//   A component registered with `locale: NS` receives the locale service's
//   bound translator as the `t` seat. That translator answers the KEY ITSELF
//   when its namespace has no dictionary yet (`LocaleRuntime.translate` falls
//   back to the key), and the namespace can legitimately be empty for a while:
//   this plugin's own client half may materialize before its dictionaries are
//   registered, and a losing registration race can leave them missing.
//
//   So `t` here is always wrapped: the seat wins only when it actually resolves
//   a key, and the built-in zh/en dictionaries answer otherwise.
//
// Bundle format (client-modules protocol): classic script registering a lazy
// factory via `window.__ModuleLoader__.load({ id, factory })`; the factory
// receives `require` and returns the plugin exports.
window.__ModuleLoader__.load({
  id: '@caprimoon/dsh-plugin-sidebar-activity',
  factory(require) {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Button, IconTrashOutlineRegular, MenuItemButton, Modal } = primitives

    const MENU_SLOT = 'sidebar.workspaces.session.menu.item'
    const OVERLAY_SLOT = 'shell.overlay'
    const MENU_ID = 'sidebar-activity.menu'
    const DIALOG_ID = 'sidebar-activity.dialog'
    const CONTEXT_MENU_ID = 'sidebar-activity.delete'
    const CONTEXT_ICON_KEY = 'sidebar-activity.delete'
    const DELETE_MENU_ORDER = 100000
    const ENDPOINT = '/__dsh/sidebar-activity'
    const NS = 'sidebar-activity'

    // --- copy -------------------------------------------------------------------

    const zh = {
      'folder.running': '进行中',
      'folder.waiting': '等待你处理',
      'folder.done': '已完成，未读',
      'folder.failed': '运行失败，未读',
      'menu.delete': '删除会话',
      'dialog.title': '删除会话',
      'dialog.cancel': '取消',
      'dialog.close': '关闭',
      'dialog.confirm': '删除会话',
      'dialog.confirming': '删除中…',
      'dialog.untitled': '未命名会话',
      'dialog.session': '会话：',
      'dialog.sessionId': 'Session ID：',
      'dialog.runningWarn': '⚠ 会话正在运行：删除会先停止它的任务，正在进行的操作将中断。',
      'dialog.deleteDesc': '将永久删除该会话及其全部对话记录，其子代理会话也会一并删除，此操作不可恢复。',
      'dialog.failed': '删除失败：{reason}',
      'dialog.failedPartial': '删除失败：{reason}；但已有 {count} 个子代理会话被删除，无法恢复。',
      'dialog.partial': '会话已删除，但部分清理步骤没有完成：工作区记账或子代理会话里可能还留着它的痕迹。',
    }

    const en = {
      'folder.running': 'Running',
      'folder.waiting': 'Waiting for you',
      'folder.done': 'Completed, unread',
      'folder.failed': 'Failed, unread',
      'menu.delete': 'Delete session',
      'dialog.title': 'Delete session',
      'dialog.cancel': 'Cancel',
      'dialog.close': 'Close',
      'dialog.confirm': 'Delete session',
      'dialog.confirming': 'Deleting…',
      'dialog.untitled': 'Untitled session',
      'dialog.session': 'Session: ',
      'dialog.sessionId': 'Session ID: ',
      'dialog.runningWarn': '⚠ This session is running: deleting it stops its task first, and work in progress is interrupted.',
      'dialog.deleteDesc': 'This permanently deletes the session and all of its conversation records, together with the subagent sessions it owns. This action cannot be undone.',
      'dialog.failed': 'Delete failed: {reason}',
      'dialog.failedPartial': 'Delete failed: {reason}. {count} subagent session(s) were already deleted and cannot be recovered.',
      'dialog.partial': 'The session is deleted, but some cleanup steps did not finish: workspace accounting or subagent sessions may still mention it.',
    }

    // Client-scope service handles, refreshed by deferred injection when the
    // service was not ready at apply time.
    let localeService = null
    let uiWorkspaceService = null

    function builtinLang() {
      if (typeof navigator === 'undefined') return 'zh'
      const tags = [].concat(navigator.languages || [], [navigator.language])
      for (const tag of tags) {
        const primary = String(tag || '').toLowerCase().split('-')[0]
        if (primary === 'zh' || primary === 'en') return primary
      }
      return 'zh'
    }

    function builtinText(key, values) {
      const dict = builtinLang() === 'en' ? en : zh
      const template = dict[key]
      if (template === undefined) return key
      if (values === undefined) return template
      return template.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole))
    }

    /** The locale seat when the renderer supplied one, else null. */
    function seatOf(props) {
      return props !== null && props !== undefined && typeof props.t === 'function' ? props.t : null
    }

    /**
     * Resolve one visible string.
     *
     * The locale seat wins only when it actually translates: a seat bound to a
     * namespace without a dictionary yet answers with the key, and rendering
     * that is the bug this function exists to prevent.
     */
    function resolveText(seat, key, values) {
      if (seat !== null) {
        try {
          const text = seat(key, values)
          if (typeof text === 'string' && text !== '' && text !== key) return text
        } catch {
          /* a broken seat must not blank the copy */
        }
      }
      return builtinText(key, values)
    }

    // --- shared dialog request store ---------------------------------------------

    // One request at a time; every mounted component subscribes, so the dialog
    // occupant never depends on which entry dispatched.
    const listeners = new Set()
    let request = null
    let revision = 0

    function setRequest(next) {
      request = next
      revision += 1
      for (const listener of [...listeners]) {
        try {
          listener(revision)
        } catch {
          /* one broken subscriber must not break the others */
        }
      }
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }

    function useRequest() {
      const [value, setValue] = React.useState(request)
      React.useEffect(() => subscribe(() => setValue(request)), [])
      return value
    }

    // --- post-delete view repair -------------------------------------------------

    // The sidebar LIST needs no help: the Host announces `api-session/removed`
    // after a clean delete and the session controller applies it. The MAIN VIEW
    // is a different thing — list membership and view selection are separate,
    // and nothing in the shipped composition closes the view when its session
    // leaves the list, so a deleted open session would keep rendering with its
    // title fallen back to a bare id.
    //
    // `uiWorkspace` is reached through `ctx.inject`, never `ctx.get`: its fiber
    // builds that service asynchronously at activation and `ctx.get` is
    // strict-gated on the provider fiber already being active.
    //
    // The subject is read from `uiWorkspace.mainReference` — the field
    // `replaceMain()` assigns a retained reference to and `clearMain()` empties;
    // the reference carries `sessionId`. There is no public equivalent, so an
    // unexpected shape degrades to "nothing is open" and the view is untouched.
    // Deliberately NO `sessions.refresh()`: a second writer for the list races
    // the workspace-accounting removal into an "Ungrouped" row.

    function idCore(value) {
      const text = String(value ?? '')
      return text.startsWith('session-') ? text.slice('session-'.length) : text
    }

    function repairViewAfterDelete(deletedSessionId) {
      try {
        const workspace = uiWorkspaceService
        if (workspace === null || workspace === undefined) return
        const reference = workspace.mainReference
        const openId = reference === null || reference === undefined ? undefined : reference.sessionId
        if (typeof openId !== 'string' || openId.length === 0) return
        if (idCore(openId) !== idCore(deletedSessionId)) return
        // Clear, do not start: `startSession()` is the New Session flow and
        // creates a fresh Session, so calling it here left an extra (untitled)
        // Session behind on every delete. `clearMain()` is what the shipped code
        // does when the current Session leaves the list, and deletion is the
        // same situation: it empties the view without minting a Session.
        if (typeof workspace.clearMain !== 'function') return
        workspace.clearMain()
      } catch {
        /* cleanup must never surface as an unhandled error in a slot entry */
      }
    }

    // --- dialog ------------------------------------------------------------------

    function DeleteSessionDialog(props) {
      const seat = seatOf(props)
      const t = (key, values) => resolveText(seat, key, values)
      const current = useRequest()
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      // Cleanup steps the Host could not finish. They are NOT a failed delete —
      // the log is gone — but they leave a trace in workspace accounting or in
      // an orphaned subagent session, so the dialog reports them instead of
      // closing as if everything succeeded.
      const [partial, setPartial] = React.useState(null)

      // Every new request clears the last outcome.
      React.useEffect(() => {
        setBusy(false)
        setError(null)
        setPartial(null)
      }, [current === null ? null : current.requestId])

      const close = React.useCallback(() => {
        if (busy) return
        setRequest(null)
      }, [busy])

      const confirm = React.useCallback(() => {
        const target = current
        if (target === null || busy) return
        setBusy(true)
        setError(null)
        fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: target.sessionId }),
        })
          .then(async (response) => {
            let payload = {}
            try {
              payload = await response.json()
            } catch {
              /* an empty or non-JSON body keeps the HTTP status as the reason */
            }
            if (!response.ok || payload?.ok !== true) {
              const failure = new Error(payload?.error || `HTTP ${response.status}`)
              // Children are removed before their parent, so a failed parent purge
              // can leave real, unrecoverable damage behind. Carry it out of the
              // response so the copy can say so instead of a bare "delete failed".
              failure.deletedDescendants = Array.isArray(payload?.deletedDescendants) ? payload.deletedDescendants : []
              throw failure
            }
            const degraded = Array.isArray(payload?.degraded) ? payload.degraded : []
            setBusy(false)
            // The delete itself succeeded, so an open view of this session — or of
            // any subagent session that was cascaded with it — must be cleared
            // either way, before any report is shown.
            repairViewAfterDelete(target.sessionId)
            for (const id of Array.isArray(payload?.descendants) ? payload.descendants : []) repairViewAfterDelete(id)
            // Keep the dialog open when cleanup was incomplete: the row is gone
            // either way, but the operator has to learn what survived.
            if (degraded.length > 0) {
              setPartial(degraded)
              return
            }
            setRequest(null)
          })
          .catch((reason) => {
            setBusy(false)
            setError({
              reason: reason?.message ?? String(reason),
              deleted: Array.isArray(reason?.deletedDescendants) ? reason.deletedDescendants.length : 0,
            })
          })
      }, [current, busy])

      if (current === null) return null

      // Partial cleanup: the delete itself succeeded, so this is a report, not a
      // retry form — one Close button, and the step list names what survived.
      if (partial !== null) {
        return React.createElement(Modal, {
          open: true,
          onClose: close,
          title: t('dialog.title'),
          closeLabel: t('dialog.close'),
          description: t('dialog.partial'),
          footer: [React.createElement(Button, {
            key: 'close',
            variant: 'outline',
            onClick: close,
          }, t('dialog.close'))],
        }, React.createElement('div', { style: metaStyle },
          t('dialog.session'), current.displayTitle || t('dialog.untitled'),
          React.createElement('br'),
          t('dialog.sessionId'), current.sessionId,
          partial.map((entry, index) => React.createElement('div', {
            key: `${entry?.step ?? 'cleanup'}:${index}`,
            style: statusStyle,
          }, `${entry?.step ?? 'cleanup'}: ${entry?.detail ?? ''}`))))
      }

      const title = current.displayTitle || t('dialog.untitled')
      // ONE description for both cases. The running state is a warning ROW
      // instead of a replacement description, so the facts that always matter
      // (records and subagent sessions are removed, no undo) never disappear
      // just because the session happens to be running.
      const description = t('dialog.deleteDesc')

      // Follow the host's own confirm dialog instead of inventing chrome:
      // `Modal` with title + description, a plain `outline` Cancel, and a plain
      // confirm whose TEXT carries the error color. No acknowledgement
      // checkbox: opening the dialog and pressing Delete is already the
      // deliberate two-step gesture, and the data-level guards live in the Host.
      return React.createElement(Modal, {
        open: true,
        onClose: close,
        title: t('dialog.title'),
        closeLabel: t('dialog.close'),
        description,
        footer: [
          React.createElement(Button, {
            key: 'cancel',
            variant: 'outline',
            onClick: close,
            disabled: busy,
          }, t('dialog.cancel')),
          React.createElement(Button, {
            key: 'confirm',
            variant: 'outline',
            style: DANGER_TEXT,
            onClick: confirm,
            disabled: busy,
          }, busy ? t('dialog.confirming') : t('dialog.confirm')),
        ],
      }, React.createElement('div', { style: metaStyle },
        t('dialog.session'), title,
        React.createElement('br'),
        t('dialog.sessionId'), current.sessionId,
        current.running === true
          ? React.createElement('div', { style: runningRowStyle }, t('dialog.runningWarn'))
          : null,
        error !== null
          ? React.createElement('div', { style: errorStyle, role: 'alert' },
              error.deleted > 0
                ? t('dialog.failedPartial', { reason: error.reason, count: error.deleted })
                : t('dialog.failed', { reason: error.reason }))
          : null),
      )
    }

    // The destructive confirm is an OUTLINE button whose TEXT carries the error
    // color — exactly the host's own rule for a destructive confirm
    // (`ui-workspace`: `.deleteAction:not(:disabled) { color: var(--dsw-alias-state-error-primary) }`).
    // The primitives publish no danger variant, and a plugin cannot import the
    // host's CSS module, so the token is applied directly. This is the ONE
    // deliberate departure from "use the primitives as-is"; it degrades to a
    // plain outline button if the token ever disappears.
    const DANGER_TEXT = { color: 'var(--dsw-alias-state-error-primary)' }

    // The running hint. The copy already opens with a warning glyph, so this row
    // carries no icon of its own — the host's `.warning` body text is neutral,
    // and a second marker would just shout twice.
    const runningRowStyle = {
      marginTop: 10,
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 13,
      lineHeight: '20px',
    }

    const metaStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 13,
      lineHeight: '20px',
      overflowWrap: 'anywhere',
    }

    const statusStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
      lineHeight: '18px',
      marginTop: 6,
    }

    const errorStyle = {
      color: 'var(--dsw-alias-state-error-primary)',
      fontSize: 12,
      lineHeight: '18px',
      marginTop: 6,
    }

    /** The live client summary for one session, or undefined. */
    function useSummaryOf(useSessions, sessionId) {
      if (typeof useSessions !== 'function' || sessionId === undefined || sessionId === null) return undefined
      // The selector runs inside the store's own hook, so a missing row must
      // resolve to undefined rather than throw out of the slot entry.
      return useSessions((state) => (state && state.byId ? state.byId[sessionId] : undefined))
    }

    // --- sidebar session-row menu row --------------------------------------------

    function DeleteSessionMenuItem(props) {
      const sessionId = props.sessionId
      const seat = seatOf(props)
      const t = (key, values) => resolveText(seat, key, values)
      const summary = useSummaryOf(props.useSessions, sessionId)
      const running = summary?.running === true
      const displayTitle = props.displayTitle ?? summary?.displayTitle ?? null
      const openMenuState = props.useMenuOpenState
      const menu = typeof openMenuState === 'function' ? openMenuState() : undefined
      const closeMenu = menu && typeof menu[1] === 'function' ? menu[1] : null

      const select = React.useCallback(() => {
        if (closeMenu !== null) closeMenu(false)
        openDeleteRequest(sessionId, displayTitle, running)
      }, [closeMenu, sessionId, displayTitle, running])

      return React.createElement(MenuItemButton, {
        danger: true,
        separatorBefore: true,
        icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
        onSelect: select,
      }, t('menu.delete'))
    }

    // --- session-row menu installation -------------------------------------------

    /** Open the shared confirmation dialog from any entry point. */
    function openDeleteRequest(sessionId, displayTitle, running) {
      setRequest({
        requestId: `${Date.now()}:${sessionId}`,
        sessionId,
        displayTitle,
        running,
      })
    }

    /** The client's live running flag for a Session, read outside React. */
    function sessionRunning(ctx, sessionId) {
      try {
        const sessions = ctx.get('sessions')
        const snapshot = sessions?.list?.getSnapshot?.()
        return snapshot?.byId?.[sessionId]?.running === true
      } catch {
        return false
      }
    }

    /** The localized row label for the native context-menu provider. */
    function menuLabel() {
      let seat = null
      try {
        if (localeService !== null && typeof localeService.bind === 'function') seat = localeService.bind(NS)
      } catch {
        /* the built-in dictionary is the fallback */
      }
      return resolveText(seat, 'menu.delete')
    }

    function DeleteContextMenuIcon() {
      return React.createElement(IconTrashOutlineRegular, { size: 14 })
    }

    /**
     * Register the row twice by design: the legacy slot first (the only path on
     * DSH < 0.2.2), then swap it for the native context-menu provider once that
     * service appears. `ctx.inject` is the optional-service form; on older DSH
     * the callback never runs, so the legacy row remains. On 0.2.2+ exactly one
     * row survives, placed after the built-in Archive footer.
     */
    function installSessionMenu(ctx) {
      let disposeLegacy = ctx.slots.inject(MENU_SLOT, () => ctx.slots.register({
        name: MENU_SLOT,
        id: MENU_ID,
        order: 500,
        locale: NS,
        inject: (standard, hookContext) => ({
          hooks: {
            menuOpenState: () => (typeof hookContext === 'function' ? hookContext : () => [false, () => {}]),
          },
        }),
      }, DeleteSessionMenuItem))

      let disposeIcon
      ctx.inject(['contextMenus'], (sub) => {
        if (disposeLegacy !== undefined) {
          disposeLegacy()
          disposeLegacy = undefined
        }
        if (disposeIcon === undefined) {
          disposeIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
            name: 'contextMenu.icon',
            key: CONTEXT_ICON_KEY,
          }, DeleteContextMenuIcon))
        }
        sub.effect(() => sub.contextMenus.register({
          id: CONTEXT_MENU_ID,
          target: 'session',
          order: DELETE_MENU_ORDER,
          resolve: ({ sessionId, displayTitle }) => [{
            id: 'delete',
            label: menuLabel(),
            icon: { key: CONTEXT_ICON_KEY },
            danger: true,
            separatorBefore: true,
            afterContent: true,
            run: () => openDeleteRequest(sessionId, displayTitle, sessionRunning(ctx, sessionId)),
          }],
        }), 'sidebar-activity: context menu row')
      })
    }

    // --- workspace status -------------------------------------------------------

    // Fold the same snapshots the native tree reads, including rows outside its
    // visible page. The session status service owns read acknowledgement, so
    // this only mirrors what the folder's Sessions already report.
    function deriveFolders(list, workspaces, statuses) {
      const archived = new Set(workspaces.archivedSessionIds)
      const owners = new Map()
      for (const workspace of workspaces.items) {
        for (const id of workspace.sessionIds) owners.set(id, workspace)
      }
      const folders = new Map()
      for (const id of list.ids) {
        const session = list.byId[id]
        if (!session || session.blank || archived.has(id) ||
            session.origin === 'subagent' || session.origin === 'side') continue
        const status = statuses.get(id)
        const waiting = ['question', 'approval', 'plan-review'].includes(status?.pendingInteraction?.kind)
        const children = list.projectionsBySession[id]?.values.subagentCatalog
        const running = (!waiting && (status?.running ?? session.running)) ||
          children?.some(child => statuses.get(child.id)?.running ?? list.byId[child.id]?.running)
        const kinds = []
        if (waiting) kinds.push('waiting')
        if (running) kinds.push('running')
        if (status?.completionUnread) kinds.push(status.completionFailed ? 'failed' : 'done')
        if (kinds.length === 0) continue
        const key = owners.get(id)?.workspaceId ?? ''
        if (!folders.has(key)) folders.set(key, new Set())
        for (const kind of kinds) folders.get(key).add(kind)
      }
      return folders
    }

    // Pause, cross and dot remain distinguishable without color.
    const warning = 'var(--dsw-alias-state-warn-primary)'
    const error = 'var(--dsw-alias-state-error-primary)'
    const symbols = {
      waiting: [`linear-gradient(to right, ${warning} 3px, transparent 3px 5px, ${warning} 5px)`],
      failed: [45, -45].map(angle => `linear-gradient(${angle}deg, transparent 40%, ${error} 40% 60%, transparent 60%)`),
      done: ['radial-gradient(circle, var(--dsw-alias-state-success-primary) 3px, transparent 4px)'],
    }
    const symbolFill = kinds => kinds.flatMap((kind, i) =>
      symbols[kind].map(layer => `${layer} ${i * 11}px center / 8px 8px no-repeat`)).join(',')
    // The host's running-session loader, rebuilt from the same parts: a 14px
    // track ring with a 1.7px stroke and one arc of the same stroke on top of it,
    // turned once per 1.5s. Both are border rings, which stay crisp at this size,
    // and `corner-shape: round` is required because the theme sets
    // superellipse(1.5) on every element and pseudo-element, squaring off a 50%
    // radius. The track pulls the arc back over itself by the row gap, so the
    // pair occupies one slot after the row's own buttons instead of covering
    // them.
    const ringSlot = `width:14px; height:14px; box-sizing:border-box; border-radius:50%;
      corner-shape:round; pointer-events:none;`
    const trackRing = `${ringSlot}
      margin-right:calc(-14px - var(--dsh-sidebar-label-gap, 6px));
      border:1.7px solid color-mix(in srgb, var(--dsw-alias-label-tertiary) 25%, transparent);`
    const arcRing = `${ringSlot}
      border:1.7px solid transparent;
      border-top-color:var(--dsw-alias-label-tertiary);
      border-right-color:var(--dsw-alias-label-tertiary);
      animation:caprimoon-activity-spin 1.5s linear infinite;`

    // Workspace rows have no leading/trailing slot. Scope decorations to the
    // native tree's exact row key, expanded or not, so the folder carries the
    // same activity as its sessions. No titles enter CSS.
    function folderStyles(folders, labels) {
      const rules = []
      for (const [id, kinds] of folders) {
        const row = `[data-sidebar-scrollport] [role="treeitem"][data-row-key="workspace:${CSS.escape(id)}"]`
        // Give the generated marks accessible text without altering the host row.
        const badge = (states, order = 1) =>
          `content:"" / "${CSS.escape(labels(states))}"; flex:none; order:${order}; pointer-events:none;`
        const dots = Object.keys(symbols).filter(kind => kinds.has(kind))
        // A running folder shows the loader instead of the dots; the dot returns
        // once the run finishes and its completion is unread.
        if (kinds.has('running')) {
          rules.push(`${row}::before{content:""; flex:none; order:1; ${trackRing}}`)
          rules.push(`${row}::after{content:"" / "${CSS.escape(labels(['running']))}"; flex:none; order:2; ${arcRing}}`)
        } else if (dots.length) {
          rules.push(`${row}::before{${badge(dots)}height:8px;width:${11 * dots.length - 3}px;background:${symbolFill(dots)};}`)
        }
      }
      return rules.join('\n')
    }

    const loaderStyles = `
      @keyframes caprimoon-activity-spin { to { transform:rotate(360deg) } }
      @media (prefers-reduced-motion:reduce) {
        [data-sidebar-scrollport] [role=treeitem]::after { animation:none; }
      }
    `

    // Mounted on the New-session row only to keep a component-owned <style> in
    // the tree; it renders the shell's own content unchanged.
    function WorkspaceStatus(props) {
      const h = React.createElement
      const t = key => resolveText(seatOf(props), key)
      const list = props.useSessions(state => state)
      const workspaces = props.useWorkspaces(state => state)
      const statuses = props.useSessionStatus(state => state)
      const folders = React.useMemo(() => deriveFolders(list, workspaces, statuses),
        [list, workspaces, statuses])
      if (!props.wide) return props.children
      const labels = kinds => [...kinds].map(kind => t(`folder.${kind}`)).join(' · ')
      return h(React.Fragment, null,
        props.children,
        h('style', null, loaderStyles + folderStyles(folders, labels)))
    }

    // --- apply ------------------------------------------------------------------

    function apply(ctx) {
      // Locale: dictionaries are registered whenever the service is available,
      // and a registration that loses a race is retried on subscription. The
      // components never depend on the timing because `resolveText` falls back
      // to the built-in dictionaries.
      const adoptLocale = (locale) => {
        if (locale === null || locale === undefined) return
        localeService = locale
        if (typeof locale.register !== 'function') return
        ctx.effect(() => {
          const disposer = locale.register(NS, { zh, en })
          // A dictionary that landed after the first render leaves components
          // showing their built-in copy; nudge every subscriber to re-render so
          // the seat starts answering.
          setRequest(request)
          return disposer
        }, 'sidebar-activity: dictionaries')
      }
      adoptLocale(ctx.get('locale'))
      if (localeService === null) ctx.inject(['locale'], (sub) => adoptLocale(sub.locale))

      // The workspace service owns the main view: `mainReference` names the
      // session it holds and `clearMain()` empties it. Neither is in the
      // published service type — both are reached as class members, the same
      // risk this file already took to repair the view after a delete. An
      // unexpected shape means the view is left alone rather than a phantom
      // Session created.
      uiWorkspaceService = ctx.get('uiWorkspace') ?? null
      if (uiWorkspaceService === null) {
        ctx.inject(['uiWorkspace'], (sub) => {
          uiWorkspaceService = sub.uiWorkspace ?? null
        })
      }

      installSessionMenu(ctx)

      ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
        name: 'sidebar.session.action',
        id: 'sidebar-activity.workspace-status',
        order: 100,
        locale: NS,
      }, WorkspaceStatus))

      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: DIALOG_ID,
        order: 100,
        locale: NS,
      }, DeleteSessionDialog))
    }

    // `slots` is the hard dependency; `locale` is optional by design, because
    // the built-in dictionaries already cover a composition without it.
    return { apply, inject: ['slots'] }
  },
})
