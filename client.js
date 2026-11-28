/**
 * dsh-drag-settings — long-press the top edge of the settings panel, then drag it,
 * and keep the panel usable while the rest of the app stays interactive.
 *
 * Facts this build is based on (measured through the diagnostic channel):
 *  - the panel is   div.<hash>_panel  — position: relative, ~800x700, contains 设置;
 *  - its parent is  div.<hash>_mask   — position: absolute, full size, the backdrop;
 *  - the desktop app owns a single BrowserWindow, so the panel can never leave the
 *    window: it is moved with a CSS transform inside that window.
 *
 * Non-modal behaviour: the backdrop gets pointer-events: none and the panel keeps
 * pointer-events: auto, so clicks land on the app underneath instead of being eaten
 * by the mask (which is what used to dismiss the panel).
 */

window.__ModuleLoader__.load({
  id: 'dsh-drag-settings',
  factory(require) {
    const MARK = '__dshDragSettingsInstalled'
    const HOLD_MS = 100
    const MOVE_TOLERANCE = 8
    const EDGE_BAND = 56
    const PANEL_MIN_RATIO = 0.25
    const KEEP_VISIBLE = 140
    const ENDPOINT = 'http://127.0.0.1:8768/'

    const offsets = new WeakMap()
    const readOffsets = (panel) => offsets.get(panel) || { x: 0, y: 0 }

    // 默认不上报任何诊断；需要排查时在控制台执行
    //   localStorage.setItem('dshDragSettingsDebug', '1') 然后刷新页面。
    const DEBUG = (() => { try { return window.localStorage.getItem('dshDragSettingsDebug') === '1' } catch { return false } })()

    const report = (payload) => {
      if (!DEBUG) return
      try {
        const body = JSON.stringify({ ...payload, t: Date.now() })
        if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
          navigator.sendBeacon(ENDPOINT, body)
          return
        }
        fetch(ENDPOINT, { method: 'POST', body, keepalive: true }).catch(() => {})
      } catch {
        /* never break the page */
      }
    }

    const isSettingsLike = (el) => {
      const text = el.textContent || ''
      return text.includes('设置') || text.includes('Settings') || text.includes('設定')
    }

    const isInteractive = (node) => {
      for (let el = node; el && el !== document.body; el = el.parentElement) {
        const tag = el.tagName
        if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
        const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : ''
        if (role === 'button' || role === 'switch' || role === 'tab' || role === 'checkbox' || role === 'menuitem') return true
        if (el.isContentEditable) return true
      }
      return false
    }

    const findPanel = (node) => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      let depth = 0
      for (let el = node; el && el !== document.documentElement && depth < 18; el = el.parentElement, depth += 1) {
        let cs
        try { cs = window.getComputedStyle(el) } catch { continue }
        if (!cs || /^static$/.test(cs.position)) continue
        const rect = el.getBoundingClientRect()
        if (rect.width < vw * PANEL_MIN_RATIO || rect.height < vh * PANEL_MIN_RATIO) continue
        if (rect.width > vw - 2 && rect.height > vh - 2) continue
        if (!isSettingsLike(el)) continue
        return { panel: el, rect }
      }
      return null
    }

    const reportedMasks = new WeakSet()
    const STYLE_ID = '__dsh_drag_settings_style'

    // 记录被我们改过的元素及其原始行内样式，卸载插件时原样还回去。
    const touched = new Map()
    const keep = (el) => { if (el && !touched.has(el)) touched.set(el, el.getAttribute('style')); return el }
    const setImp = (el, prop, value) => { keep(el); el.style.setProperty(prop, value, 'important') }
    const setPlain = (el, prop, value) => { keep(el); el.style.setProperty(prop, value) }
    const restoreTouched = () => {
      for (const [el, original] of touched) {
        try {
          if (original === null) el.removeAttribute('style')
          else el.setAttribute('style', original)
        } catch { /* ignore */ }
      }
      touched.clear()
    }

    const ensureStyle = (css) => {
      try {
        let style = document.getElementById(STYLE_ID)
        if (!style) {
          style = document.createElement('style')
          style.id = STYLE_ID
          ;(document.head || document.documentElement).appendChild(style)
        }
        if (style.textContent !== css) style.textContent = css
      } catch {
        /* ignore */
      }
    }

    /**
     * 沿着"只包着这一条链"的祖先往上走（遮罩 → 覆盖层 → …），
     * 把这些纯装饰层全部中和：不吃事件、不压暗、不模糊。
     * 一旦遇到有别的兄弟子元素的容器（= 真正承载主界面的那一层）就停手，
     * 保证主界面本身永远不被关掉事件。
     */
    const overlayWrappers = (panel) => {
      const out = []
      const vw = window.innerWidth
      const vh = window.innerHeight
      let el = panel.parentElement
      let guard = 0
      while (el && el !== document.body && el !== document.documentElement && guard < 4) {
        guard += 1
        const cls = String(el.className || '')
        const namedOverlay = /(overlay|mask|scrim|portal|dialog|modal|layer)/i.test(cls)
        const rect = el.getBoundingClientRect()
        const singleChild = el.children.length === 1
        const big = rect.width >= vw * 0.85 && rect.height >= vh * 0.8
        // 只收"名字就是浮层"的容器，或"唯一子元素 + 铺满视口"的包装层；
        // 一旦到主界面壳（大、多子元素、没有浮层类名）立即停手。
        if (!namedOverlay && !(singleChild && big)) break
        out.push(el)
        el = el.parentElement
      }
      return out
    }

    const scannedPanels = new WeakSet()

    const cssInfo = (el) => {
      try {
        const cs = window.getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        const before = window.getComputedStyle(el, '::before')
        return {
          tag: el.tagName,
          cls: String(el.className || '').slice(0, 48),
          pe: cs.pointerEvents,
          bg: cs.backgroundColor,
          bgImg: cs.backgroundImage.slice(0, 40),
          filter: cs.filter,
          opacity: cs.opacity,
          z: cs.zIndex,
          overflow: cs.overflow,
          beforeBg: before.backgroundColor,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        }
      } catch {
        return null
      }
    }

    const reportOverlayScan = (panel, wrappers, scrims) => {
      const p = wrappers.length ? wrappers[wrappers.length - 1].parentElement : panel.parentElement
      report({
        event: 'overlay-scan',
        bodyOverflow: `${document.body.style.overflow}|${window.getComputedStyle(document.body).overflow}`,
        htmlOverflow: window.getComputedStyle(document.documentElement).overflow,
        panel: cssInfo(panel),
        wrappers: wrappers.map(cssInfo),
        scrims: scrims.map(cssInfo),
        outerChildren: p ? Array.from(p.children).slice(0, 6).map(cssInfo) : [],
      })
    }

    const makeNonModal = (panel) => {
      try {
        const wrappers = overlayWrappers(panel)
        const rules = []
        const chainChildOf = (wrapper) => {
          // 当前链里的那一层（先 panel，再逐级往上）
          let child = panel
          while (child && child.parentElement !== wrapper) child = child.parentElement
          return child
        }
        const scrims = []
        for (const el of wrappers) {
          const chainChild = chainChildOf(el)
          for (const child of el.children) {
            if (child === chainChild || child === panel) continue
            scrims.push(child)
          }
        }
        for (const el of wrappers.concat(scrims)) {
          setImp(el, 'pointer-events', 'none')
          setImp(el, 'background', 'transparent')
          setImp(el, 'background-image', 'none')
          setImp(el, 'backdrop-filter', 'none')
          setImp(el, '-webkit-backdrop-filter', 'none')
          setImp(el, 'box-shadow', 'none')
          setImp(el, 'border', 'none')
          setImp(el, 'filter', 'none')
          setImp(el, 'opacity', '1')
          const classes = String(el.className || '').split(/\s+/).filter(Boolean)
          if (!classes.length) continue
          const sel = classes.map((c) => '.' + (window.CSS && CSS.escape ? CSS.escape(c) : c)).join('')
          rules.push(`${sel}{pointer-events:none!important}`)
          rules.push(`${sel},${sel}::before,${sel}::after{background:transparent!important;background-image:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;box-shadow:none!important;border:none!important;filter:none!important}`)
        }
        if (!scannedPanels.has(panel)) {
          scannedPanels.add(panel)
          try { reportOverlayScan(panel, wrappers, scrims) } catch { /* ignore */ }
        }
        if (rules.length) ensureStyle(rules.join('\n'))
        for (const el of wrappers) {
          if (reportedMasks.has(el)) continue
          reportedMasks.add(el)
          const cs = window.getComputedStyle(el)
          report({
            event: 'mask-style',
            cls: String(el.className || '').slice(0, 40),
            bg: cs.backgroundColor,
            bgImage: cs.backgroundImage.slice(0, 60),
            backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '',
            opacity: cs.opacity,
            wrappers: wrappers.length,
          })
        }
        setImp(panel, 'pointer-events', 'auto')
        setPlain(panel, 'opacity', '1')
        const panelClasses = String(panel.className || '').split(/\s+/).filter(Boolean)
        if (panelClasses.length) {
          const psel = panelClasses.map((c) => '.' + (window.CSS && CSS.escape ? CSS.escape(c) : c)).join('')
          ensureStyle(rules.concat([`${psel}{pointer-events:auto!important}`]).join('\n'))
        }
        return wrappers[0] || null
      } catch {
        return null
      }
    }

    const clampOffset = (panel, x, y) => {
      const rect = panel.getBoundingClientRect()
      const stored = readOffsets(panel)
      const baseLeft = rect.left - stored.x
      const baseTop = rect.top - stored.y
      const vw = window.innerWidth
      const vh = window.innerHeight
      const minX = KEEP_VISIBLE - (baseLeft + rect.width)
      const maxX = vw - baseLeft - KEEP_VISIBLE
      const minY = KEEP_VISIBLE - (baseTop + rect.height)
      const maxY = vh - baseTop - 60
      return {
        x: Math.min(maxX, Math.max(minX, x)),
        y: Math.min(maxY, Math.max(minY, y)),
      }
    }

    const writeOffset = (panel, x, y) => {
      const clamped = clampOffset(panel, x, y)
      offsets.set(panel, clamped)
      try {
        panel.style.transform = `translate3d(${Math.round(clamped.x)}px, ${Math.round(clamped.y)}px, 0)`
        panel.style.willChange = 'transform'
      } catch { /* ignore */ }
    }

    return {
      inject: [],
      apply(ctx) {
        if (typeof window === 'undefined') return
        if (window[MARK]) return
        window[MARK] = true
        report({ event: 'client-loaded', href: String(location && location.href), vw: window.innerWidth, vh: window.innerHeight })

        let pending = null
        let drag = null
        let suppressClicksUntil = 0
        let knownPanel = null
        let wheelReports = 0
        let probed = false

        const chainAt = (x, y) => {
          const out = []
          let el = null
          try { el = document.elementFromPoint(x, y) } catch { return out }
          let depth = 0
          while (el && depth < 5) {
            const cs = window.getComputedStyle(el)
            const rect = el.getBoundingClientRect()
            out.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 36), pe: cs.pointerEvents, w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.left), y: Math.round(rect.top) })
            el = el.parentElement
            depth += 1
          }
          return out
        }

        const probe = (panel) => {
          if (probed) return
          probed = true
          try {
            const rect = panel.getBoundingClientRect()
            const points = [
              [Math.max(60, rect.left - 200), Math.round(rect.top + rect.height / 2)],
              [Math.round(window.innerWidth / 2), Math.round(window.innerHeight - 120)],
              [Math.round(window.innerWidth * 0.25), Math.round(window.innerHeight * 0.4)],
            ]
            const inputs = Array.from(document.querySelectorAll('textarea, input, [contenteditable="true"]')).slice(0, 6).map((el) => {
              const r = el.getBoundingClientRect()
              const cx = Math.round(r.left + r.width / 2)
              const cy = Math.round(r.top + r.height / 2)
              let hitCls = null
              try {
                const hit = document.elementFromPoint(cx, cy)
                hitCls = hit ? `${hit.tagName}.${String(hit.className || '').slice(0, 24)}` : null
              } catch { /* ignore */ }
              return { tag: el.tagName, cls: String(el.className || '').slice(0, 24), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), hitCls }
            })
            report({
              event: 'probe',
              vw: window.innerWidth,
              vh: window.innerHeight,
              panel: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
              points: points.map(([x, y]) => ({ x, y, chain: chainAt(x, y) })),
              inputs,
              hasInert: document.querySelectorAll('[inert]').length,
            })
          } catch { /* ignore */ }
        }

        const clearPending = () => {
          if (!pending) return
          clearTimeout(pending.timer)
          pending = null
        }

        let inertCleared = 0

        // keep the panel non-modal even after React re-renders its inline styles
        const enforce = () => {
          try {
            if (knownPanel && !document.contains(knownPanel)) knownPanel = null
            if (!knownPanel) {
              const panels = document.querySelectorAll('[class*="_panel"], [class*="panel"]')
              for (const el of panels) {
                if (!isSettingsLike(el)) continue
                const rect = el.getBoundingClientRect()
                if (rect.width < window.innerWidth * PANEL_MIN_RATIO) continue
                if (rect.height < window.innerHeight * PANEL_MIN_RATIO) continue
                knownPanel = el
                break
              }
            }
            if (!knownPanel) return
            makeNonModal(knownPanel)
            probe(knownPanel)
            // 模态打开时宿主会把手下的内容层设成 pointer-events: none，
            // 命中测试于是整片塌回 mP3x-q_mainPanel —— 点击不聚焦、滚轮无处可滚。
            // 沿输入框往上把被关掉的层重新打开。
            try {
              const candidates = Array.from(document.querySelectorAll('[contenteditable="true"], textarea, [class*="_input"]'))
              const composer = candidates.find((el) => !knownPanel.contains(el))
              if (composer) {
                const reopened = []
                for (let el = composer; el && el !== document.body; el = el.parentElement) {
                  const cs = window.getComputedStyle(el)
                  if (cs.pointerEvents !== 'none') continue
                  if (knownPanel.contains(el)) continue
                  setImp(el, 'pointer-events', 'auto')
                  reopened.push(String(el.className || '').slice(0, 32))
                }
                if (reopened.length) report({ event: 'reopened', layers: reopened })
              }
            } catch { /* ignore */ }
            // 关键：模态打开时宿主会给主界面挂 inert —— 它会让点击/滚轮/焦点全部失效，
            // 且不受 CSS 控制，只能摘掉属性。摘完主界面立刻恢复交互，面板本身不 inert。
            const inertNodes = document.querySelectorAll('[inert]')
            for (const el of inertNodes) {
              try {
                if (knownPanel && knownPanel.contains(el)) continue
                el.removeAttribute('inert')
                inertCleared += 1
              } catch { /* ignore */ }
            }
            if (inertCleared && inertCleared % 1 === 0 && inertNodes.length) {
              report({ event: 'inert-cleared', count: inertCleared, nodes: inertNodes.length, cls: String((inertNodes[0] && inertNodes[0].className) || '').slice(0, 40) })
            }
          } catch {
            /* ignore */
          }
        }
        const enforceTimer = window.setInterval(enforce, 250)
        window.setTimeout(enforce, 60)

        const beginDrag = (start) => {
          const stored = readOffsets(start.panel)
          drag = { panel: start.panel, startX: start.startX, startY: start.startY, baseX: stored.x, baseY: stored.y }
          try {
            start.panel.style.cursor = 'grabbing'
            start.panel.style.userSelect = 'none'
            document.body.style.cursor = 'grabbing'
          } catch { /* ignore */ }
          report({ event: 'drag-start', base: stored })
        }

        const endDrag = (moved) => {
          if (!drag) return
          const panel = drag.panel
          drag = null
          try {
            panel.style.cursor = ''
            panel.style.userSelect = ''
            document.body.style.cursor = ''
          } catch { /* ignore */ }
          if (moved) suppressClicksUntil = Date.now() + 450
          report({ event: 'drag-end', moved, offset: readOffsets(panel) })
        }

        const onPointerDown = (event) => {
          if (event.button !== 0) return
          clearPending()
          enforce()
          let found
          try { found = findPanel(event.target) } catch { return }
          if (!found) {
            // 面板开着却点到了"外面"：记下这一坐标上真正的顶层元素，
            // 用来确认还有没有别的层在截事件。
            if (knownPanel) {
              try {
                const top = document.elementFromPoint(event.clientX, event.clientY)
                report({
                  event: 'outside-click',
                  top: top ? { tag: top.tagName, cls: String(top.className || '').slice(0, 40), pe: getComputedStyle(top).pointerEvents } : null,
                  target: { tag: event.target && event.target.tagName, cls: String((event.target && event.target.className) || '').slice(0, 40) },
                })
              } catch { /* ignore */ }
            }
            return
          }
          knownPanel = found.panel
          makeNonModal(found.panel)
          const topDelta = Math.round(event.clientY - found.rect.top)
          if (isInteractive(event.target)) return
          if (topDelta > EDGE_BAND || topDelta < -10) return
          report({ event: 'down-hit', topDelta })
          const start = { panel: found.panel, startX: event.clientX, startY: event.clientY }
          pending = {
            ...start,
            timer: window.setTimeout(() => {
              pending = null
              beginDrag(start)
            }, HOLD_MS),
          }
        }

        const onPointerMove = (event) => {
          if (pending) {
            if (Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) > MOVE_TOLERANCE) clearPending()
            return
          }
          if (!drag) return
          writeOffset(drag.panel, drag.baseX + (event.clientX - drag.startX), drag.baseY + (event.clientY - drag.startY))
        }

        const onPointerUp = (event) => {
          if (pending) { clearPending(); return }
          if (!drag) return
          const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 2
          endDrag(moved)
        }

        const onClickCapture = (event) => {
          if (Date.now() > suppressClicksUntil) return
          suppressClicksUntil = 0
          event.preventDefault()
          event.stopPropagation()
        }

        const onWheel = (event) => {
          if (!knownPanel || wheelReports >= 6) return
          wheelReports += 1
          try {
            const top = document.elementFromPoint(event.clientX, event.clientY)
            let scroller = top
            let depth = 0
            while (scroller && depth < 14) {
              const cs = window.getComputedStyle(scroller)
              if (/(auto|scroll)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 4) break
              scroller = scroller.parentElement
              depth += 1
            }
            report({
              event: 'wheel',
              dy: event.deltaY,
              top: top ? { tag: top.tagName, cls: String(top.className || '').slice(0, 32) } : null,
              scroller: scroller ? { tag: scroller.tagName, cls: String(scroller.className || '').slice(0, 32), sh: scroller.scrollHeight, ch: scroller.clientHeight, overflow: window.getComputedStyle(scroller).overflowY } : null,
            })
          } catch { /* ignore */ }
        }

        const onBlur = () => { clearPending(); endDrag(false) }

        window.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('pointermove', onPointerMove, true)
        window.addEventListener('pointerup', onPointerUp, true)
        window.addEventListener('pointercancel', onBlur, true)
        window.addEventListener('click', onClickCapture, true)
        window.addEventListener('wheel', onWheel, { capture: true, passive: true })
        window.addEventListener('blur', onBlur)

        const dispose = () => {
          clearPending()
          endDrag(false)
          window.clearInterval(enforceTimer)
          window.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('pointermove', onPointerMove, true)
          window.removeEventListener('pointerup', onPointerUp, true)
          window.removeEventListener('pointercancel', onBlur, true)
          window.removeEventListener('click', onClickCapture, true)
          window.removeEventListener('wheel', onWheel, true)
          window.removeEventListener('blur', onBlur)
          // 关闭插件时把被我们动过的行内样式全部还原、去掉注入的样式表，
          // 让界面立刻回到 DSH 原生行为（更新后出问题时一键回退）。
          try { restoreTouched() } catch { /* ignore */ }
          try { document.getElementById(STYLE_ID)?.remove() } catch { /* ignore */ }
          window[MARK] = false
        }

        if (ctx && typeof ctx.effect === 'function') ctx.effect(() => dispose)
      },
    }
  },
})
