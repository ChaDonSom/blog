;(function (global) {
  "use strict"

  function bindTopographyToggle(root, options) {
    if (!root) return function () {}

    // Two controllers on one root would fight over the same scroll position and progress variable.
    if (root.__topographyToggleDispose) return root.__topographyToggleDispose

    var opts = options || {}
    var onProgress = typeof opts.onProgress === "function" ? opts.onProgress : function () {}

    // The element that physically moves. Defaults to the root; pass the "sheet of paper" around it to move that instead.
    var surface = opts.surface || root

    var CONFIG = {
      LOCK_DISTANCE_PX: 8,
      LOCK_RATIO: 1.2,
      DRAG_FULL_DISTANCE_PX: 220,
      COMMIT_DISTANCE_PX: 42,
      VELOCITY_COMMIT: 0.35,
      SETTLE_DURATION_MS: 210,
      CANCEL_DURATION_MS: 150,
      ESCAPE_DURATION_MS: 140,
      HANDOFF_DURATION_MS: 180,
      SCROLL_IDLE_MS: 140,
    }

    var state = {
      committed: 0,
      progress: 0,
      handles: [],
      segments: [],
      dragging: null,
      rafMeasureId: 0,
      rafSettleId: 0,
      resizeObserver: null,
      hold: null, // the live interaction, see beginHold()
      gapPx: 0, // blank space above the surface, see placeSurface()
      spacerBefore: null,
      spacerAfter: null,
      handoffs: [],
      pendingHandoff: null,
      rafHandoffId: 0,
      scrollIdleTimer: 0,
      touching: false,
      overflowAnchor: null,
    }

    init()

    root.__topographyToggleDispose = destroy
    return destroy

    function destroy() {
      unbindEvents()
      teardownObservers()
      stopSettleFrame()

      if (state.rafMeasureId) {
        window.cancelAnimationFrame(state.rafMeasureId)
        state.rafMeasureId = 0
      }

      window.clearTimeout(state.scrollIdleTimer)
      if (state.dragging) clearDragState(state.dragging.pointerId)
      if (state.hold) endHold()
      cancelHandoff()
      removeSpacers()
      restoreOverflowAnchor()
      delete root.__topographyToggleDispose
    }

    function init() {
      wrapBodySegments()
      buildHandles()
      syncHandleState()
      bindEvents()
      setupObservers()
      queueMeasure()
    }

    function bindEvents() {
      root.addEventListener("pointerdown", onPointerDown)
      root.addEventListener("pointermove", onPointerMove)
      root.addEventListener("pointerup", onPointerUp)
      root.addEventListener("pointercancel", onPointerCancel)
      document.addEventListener("keydown", onEscape)
      window.addEventListener("resize", queueMeasure)
      window.addEventListener("scroll", onScroll, { passive: true })
      window.addEventListener("scrollend", onScrollEnd)
      window.addEventListener("touchstart", onTouchChange, { passive: true })
      window.addEventListener("touchend", onTouchChange, { passive: true })
      window.addEventListener("touchcancel", onTouchChange, { passive: true })

      if (document.fonts && document.fonts.addEventListener) {
        document.fonts.addEventListener("loadingdone", queueMeasure)
      }
    }

    function unbindEvents() {
      root.removeEventListener("pointerdown", onPointerDown)
      root.removeEventListener("pointermove", onPointerMove)
      root.removeEventListener("pointerup", onPointerUp)
      root.removeEventListener("pointercancel", onPointerCancel)
      document.removeEventListener("keydown", onEscape)
      window.removeEventListener("resize", queueMeasure)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("scrollend", onScrollEnd)
      window.removeEventListener("touchstart", onTouchChange)
      window.removeEventListener("touchend", onTouchChange)
      window.removeEventListener("touchcancel", onTouchChange)

      if (document.fonts && document.fonts.removeEventListener) {
        document.fonts.removeEventListener("loadingdone", queueMeasure)
      }
    }

    function setupObservers() {
      if (typeof ResizeObserver !== "function") return

      state.resizeObserver = new ResizeObserver(function () {
        queueMeasure()
      })

      state.resizeObserver.observe(root)
    }

    function teardownObservers() {
      if (!state.resizeObserver) return
      state.resizeObserver.disconnect()
      state.resizeObserver = null
    }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    function isHeading(node) {
      return !!node && node.nodeType === 1 && /^H[1-6]$/.test(node.tagName)
    }

    function allHeadings() {
      return Array.prototype.slice.call(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))
    }

    // Heading padding collapses with progress, so pin the text rather than the box: the text is what the eye tracks.
    function textTop(heading) {
      return heading.getBoundingClientRect().top + (parseFloat(getComputedStyle(heading).paddingTop) || 0)
    }

    /*
     * HOLDING A HEADING STILL
     *
     * While a heading is held, the page never scrolls. The surface is moved with a transform instead, recomputed from
     * the real layout on every progress change. Layout and transform land in the same frame, there is no scroll range to
     * run out of, and there is no accumulated error, so the heading cannot drift.
     *
     * Only when the hold ends is that offset turned back into scroll position, in one invisible step (placeSurface).
     */
    function beginHold(headingNode) {
      if (!headingNode || !headingNode.isConnected) return

      if (state.hold) {
        // Grabbed again mid-animation: keep everything where it is on screen, just change which heading is held.
        var current = state.hold
        if (current.heading === headingNode) return
        current.stuck = current.stuck.filter(function (item) {
          return item.heading !== headingNode
        })
        current.heading = headingNode
        current.lockY = textTop(headingNode)
        current.lockScrollY = window.scrollY
        current.startProgress = state.progress
        current.startGap = readOffset(headingNode)
        return
      }

      finishPendingHandoff()
      suppressOverflowAnchor()

      var headings = allHeadings()
      var seen = headings.map(textTop)
      cancelHandoff()

      // Take headings out of sticky positioning, then see how far each one was being held from its place in the flow.
      root.classList.add("is-topography-holding")
      headings.forEach(function (heading) {
        heading.style.transform = ""
        heading.style.position = "relative"
        heading.style.top = "auto"
      })
      measureSegments()

      // Keep the document at least this tall so the browser has no reason to clamp the scroll position mid-hold.
      setSpacer("spacerAfter", surface.offsetHeight + window.innerHeight)

      var offsets = headings.map(function (heading, index) {
        return seen[index] - textTop(heading)
      })
      var heldIndex = headings.indexOf(headingNode)

      state.hold = {
        heading: headingNode,
        headings: headings,
        lockY: seen[heldIndex],
        lockScrollY: window.scrollY,
        startProgress: state.progress,
        startGap: offsets[heldIndex],
        shift: 0,
        stuck: headings
          .map(function (heading, index) {
            return { heading: heading, line: seen[index], gap: offsets[index] }
          })
          .filter(function (item) {
            return item.heading !== headingNode && Math.abs(item.gap) > 0.5
          }),
      }

      updateHold()
    }

    function readOffset(heading) {
      return parseFloat(String(heading.style.translate || "").split(" ")[1]) || 0
    }

    function setOffset(heading, px) {
      heading.style.translate = Math.abs(px) > 0.01 ? "0px " + px + "px" : ""
    }

    function updateHold() {
      var hold = state.hold
      if (!hold) return

      // If the page does get scrolled mid-hold (wheel, keyboard), go along with it instead of fighting it.
      var scrolled = window.scrollY - hold.lockScrollY

      // A heading that was stuck to the top sits below its place in the flow. Let that distance fold away along with the
      // section it belongs to, so the text beneath doesn't jump when the heading is picked up.
      var travel = state.progress - hold.startProgress
      var room = travel >= 0 ? 1 - hold.startProgress : hold.startProgress
      var gap = room > 0 ? hold.startGap * (1 - Math.abs(travel) / room) : hold.startGap

      setOffset(hold.heading, 0)
      hold.shift += hold.lockY - scrolled - gap - textTop(hold.heading)
      surface.style.transform = "translateY(" + hold.shift + "px)"
      setOffset(hold.heading, gap)

      // Other stuck headings keep their line until the content carries them past it, as sticky positioning would.
      hold.stuck.forEach(function (item) {
        setOffset(item.heading, 0)
        setOffset(item.heading, Math.max(0, item.line - scrolled - textTop(item.heading)))
      })
    }

    function endHold() {
      var hold = state.hold
      if (!hold) return
      state.hold = null

      surface.style.transform = ""
      placeSurface(window.scrollY - state.gapPx - hold.shift)
      root.classList.remove("is-topography-holding", "is-topography-settling")

      // Sticky headings may want to reappear now. Hand over to them next frame, sliding instead of popping.
      var seen = hold.headings.map(textTop)
      var scrollY = window.scrollY
      window.dispatchEvent(new Event("scroll"))
      state.pendingHandoff = function () {
        state.pendingHandoff = null
        releaseHeadings(hold.headings)
        var moved = window.scrollY - scrollY
        hold.headings.forEach(function (heading, index) {
          slideInto(heading, seen[index] - moved)
        })
      }
      state.rafHandoffId = window.requestAnimationFrame(function () {
        state.rafHandoffId = 0
        if (state.pendingHandoff) state.pendingHandoff()
      })
    }

    function releaseHeadings(headings) {
      headings.forEach(function (heading) {
        heading.style.position = ""
        heading.style.top = ""
        heading.style.translate = ""
      })
    }

    function slideInto(heading, fromY) {
      var rect = heading.getBoundingClientRect()
      var toY = textTop(heading)
      // Coming from far off screen: start just out of sight, so the slide is visible and short.
      var distance = Math.max(fromY, -rect.height) - toY
      if (Math.abs(distance) < 0.75 || toY > window.innerHeight || toY < -rect.height) return
      if (typeof heading.animate !== "function" || prefersReducedMotion()) return

      state.handoffs.push(
        heading.animate([{ translate: "0px " + distance + "px" }, { translate: "0px 0px" }], {
          duration: CONFIG.HANDOFF_DURATION_MS,
          easing: "cubic-bezier(0.2, 0.7, 0.3, 1)",
        }),
      )
    }

    function finishPendingHandoff() {
      if (!state.pendingHandoff) return
      window.cancelAnimationFrame(state.rafHandoffId)
      state.rafHandoffId = 0
      state.pendingHandoff = null
    }

    function cancelHandoff() {
      if (state.pendingHandoff) {
        finishPendingHandoff()
        releaseHeadings(allHeadings())
      }
      state.handoffs.forEach(function (animation) {
        animation.cancel()
      })
      state.handoffs = []
    }

    /*
     * LETTING GO
     *
     * position is where the surface should be, in ordinary scroll terms: 0 is the top of the page, 300 is scrolled down by
     * 300. Holding a heading still can call for a position the page can't normally reach: above the top (negative), or
     * past the end. Those are made reachable with blank space, so nothing moves when you let go.
     *
     * The blank space sits at the edge of the scroll range. You can only scroll out of it, never further in, and
     * whatever you scroll out of is removed as soon as the scroll comes to rest (see relax).
     */
    function placeSurface(position) {
      var page = document.documentElement
      suppressOverflowAnchor()
      removeSpacers()

      var naturalHeight = Math.max(page.scrollHeight, largestViewportHeight())
      var gap = Math.max(0, -position)
      var scrollY = Math.max(0, position)
      var neededHeight = gap > 0 ? gap + naturalHeight : Math.max(naturalHeight, scrollY + window.innerHeight)

      // Below half a pixel it's rounding, not space.
      if (gap > 0.5) setSpacer("spacerBefore", gap)
      else gap = 0

      if (gap > 0 || neededHeight > naturalHeight + 0.5) {
        // Overshoot, then take back the excess: the page may have slack (a min-height) that swallows part of it.
        var generous = neededHeight + window.innerHeight
        setSpacer("spacerAfter", generous)
        setSpacer("spacerAfter", Math.max(0, generous - (page.scrollHeight - Math.ceil(neededHeight))))
      }

      state.gapPx = gap
      window.scrollTo({ left: window.scrollX, top: scrollY, behavior: "instant" })

      if (!state.spacerBefore && !state.spacerAfter) restoreOverflowAnchor()
    }

    function relax() {
      if (!state.spacerBefore && !state.spacerAfter) return
      if (state.hold || state.dragging || state.touching || state.pendingHandoff) return
      placeSurface(window.scrollY - state.gapPx)
    }

    function onScroll(event) {
      if (!event.isTrusted) return
      window.clearTimeout(state.scrollIdleTimer)
      // Where scrollend exists it is exact; elsewhere, a pause in scroll events stands in for it.
      if ("onscrollend" in window) return
      state.scrollIdleTimer = window.setTimeout(relax, CONFIG.SCROLL_IDLE_MS)
    }

    function onScrollEnd() {
      relax()
    }

    function onTouchChange(event) {
      state.touching = event.touches.length > 0
      if (state.touching || "onscrollend" in window) return
      window.clearTimeout(state.scrollIdleTimer)
      state.scrollIdleTimer = window.setTimeout(relax, CONFIG.SCROLL_IDLE_MS)
    }

    function setSpacer(key, px) {
      var spacer = state[key]
      if (!spacer) {
        spacer = document.createElement("div")
        spacer.setAttribute("aria-hidden", "true")
        spacer.setAttribute("data-topography-spacer", key === "spacerBefore" ? "before" : "after")
        surface.parentNode.insertBefore(spacer, key === "spacerBefore" ? surface : surface.nextSibling)
        state[key] = spacer
      }
      spacer.style.height = px + "px"
    }

    function removeSpacers() {
      ;["spacerBefore", "spacerAfter"].forEach(function (key) {
        if (state[key]) state[key].remove()
        state[key] = null
      })
      state.gapPx = 0
    }

    // Mobile browsers grow the viewport as their toolbar hides. Size for the largest, so the range never comes up short.
    function largestViewportHeight() {
      var probe = document.createElement("div")
      probe.style.cssText = "position:absolute;visibility:hidden;width:0;height:100vh;height:100lvh"
      document.body.appendChild(probe)
      var height = probe.offsetHeight
      probe.remove()
      return Math.max(height, window.innerHeight)
    }

    // The browser's own scroll anchoring would try to "help" with every height change above the viewport.
    function suppressOverflowAnchor() {
      if (state.overflowAnchor !== null) return
      state.overflowAnchor = document.documentElement.style.getPropertyValue("overflow-anchor")
      document.documentElement.style.setProperty("overflow-anchor", "none")
    }

    function restoreOverflowAnchor() {
      if (state.overflowAnchor === null) return
      if (state.overflowAnchor) document.documentElement.style.setProperty("overflow-anchor", state.overflowAnchor)
      else document.documentElement.style.removeProperty("overflow-anchor")
      state.overflowAnchor = null
    }

    function prefersReducedMotion() {
      return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    }

    function setProgress(next) {
      state.progress = clamp(next, 0, 1)
      root.style.setProperty("--topography-progress", String(state.progress))
      root.setAttribute(
        "data-topography-mode",
        state.progress >= 1 ? "collapsed" : state.progress <= 0 ? "open" : "mixed",
      )
      updateHold()
      onProgress(state.progress)
    }

    function setCommitted(target) {
      state.committed = target >= 0.5 ? 1 : 0
    }

    function syncHandleState() {
      var collapsed = state.committed === 1
      state.handles.forEach(function (button) {
        button.setAttribute("aria-pressed", collapsed ? "true" : "false")
        button.setAttribute("aria-label", collapsed ? "Expand article body" : "Collapse article body")
        button.setAttribute("title", collapsed ? "Expand article body" : "Collapse article body")
      })
    }

    function vibrateIfPossible() {
      var canVibrate =
        typeof navigator !== "undefined" &&
        typeof navigator.vibrate === "function" &&
        typeof window.matchMedia === "function" &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches

      if (!canVibrate) return
      navigator.vibrate(8)
    }

    function stopSettleFrame() {
      if (!state.rafSettleId) return
      window.cancelAnimationFrame(state.rafSettleId)
      state.rafSettleId = 0
    }

    function animateTo(target, durationMs, options) {
      stopSettleFrame()

      var opts = options || {}
      var from = state.progress
      var delta = target - from
      var startedAt = 0

      if (opts.commit) setCommitted(target)
      root.classList.add("is-topography-settling")

      function easeOutCubic(t) {
        return 1 - Math.pow(1 - t, 3)
      }

      function finish() {
        state.rafSettleId = 0
        setProgress(target)
        syncHandleState()
        endHold()
        root.classList.remove("is-topography-settling")
        if (opts.vibrate) vibrateIfPossible()
      }

      function tick(ts) {
        if (!startedAt) startedAt = ts
        var t = clamp((ts - startedAt) / durationMs, 0, 1)
        if (t >= 1) {
          finish()
          return
        }
        setProgress(from + delta * easeOutCubic(t))
        state.rafSettleId = window.requestAnimationFrame(tick)
      }

      if (Math.abs(delta) < 0.001) {
        finish()
        return
      }
      state.rafSettleId = window.requestAnimationFrame(tick)
    }

    function toggleFromHandle(headingNode) {
      var target = state.committed === 1 ? 0 : 1

      beginHold(headingNode)
      animateTo(target, CONFIG.SETTLE_DURATION_MS, { commit: true, vibrate: true })
    }

    function queueMeasure() {
      if (state.rafMeasureId) return

      state.rafMeasureId = window.requestAnimationFrame(function () {
        state.rafMeasureId = 0
        // A hold measured at its start; remeasuring under it would only add work to every frame.
        if (!state.hold) measureSegments()
      })
    }

    function measureSegments() {
      state.segments.forEach(function (segment) {
        segment.style.removeProperty("--segment-height")
      })

      var heights = state.segments.map(function (segment) {
        return Math.ceil(segment.scrollHeight)
      })

      state.segments.forEach(function (segment, index) {
        segment.style.setProperty("--segment-height", heights[index] + "px")
      })
    }

    function wrapBodySegments() {
      var childNodes = Array.prototype.slice.call(root.childNodes)
      var pending = []
      var collected = []

      function flush(beforeNode) {
        if (!pending.length) return

        var segment = document.createElement("div")
        segment.className = "topography-segment"
        segment.setAttribute("data-topography-segment", "")

        var inner = document.createElement("div")
        inner.className = "topography-segment__inner"
        segment.appendChild(inner)

        pending.forEach(function (node) {
          inner.appendChild(node)
        })

        root.insertBefore(segment, beforeNode || null)
        collected.push(segment)
        pending = []
      }

      childNodes.forEach(function (node) {
        if (node.nodeType === 1 && node.hasAttribute("data-topography-segment")) {
          // Left over from an earlier bind: reuse it, never nest it.
          flush(node)
          collected.push(node)
          return
        }

        if (isHeading(node)) {
          flush(node)
          return
        }

        if (node.nodeType === 3 && !node.textContent.trim()) {
          pending.push(node)
          return
        }

        pending.push(node)
      })

      flush(null)
      state.segments = collected
    }

    function buildHandles() {
      var headings = root.querySelectorAll("h1, h2, h3, h4, h5, h6")
      state.handles = []

      headings.forEach(function (heading) {
        var existing = heading.querySelector(".topography-handle")
        if (existing) {
          state.handles.push(existing)
          return
        }

        var handle = document.createElement("button")
        handle.type = "button"
        handle.className = "topography-handle"
        handle.setAttribute("aria-pressed", "false")
        handle.setAttribute("aria-label", "Collapse article body")
        handle.setAttribute("title", "Collapse article body")

        handle.addEventListener("click", function (event) {
          event.preventDefault()
          toggleFromHandle(heading)
        })

        handle.addEventListener("keydown", function (event) {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          toggleFromHandle(heading)
        })

        heading.appendChild(handle)
        state.handles.push(handle)
      })
    }

    function shouldTrackGesture(pointerType, target) {
      if (pointerType === "mouse") return false
      if (!target) return false
      if (target.closest(".topography-handle")) return false
      return !!target.closest("h1, h2, h3, h4, h5, h6")
    }

    function releasePointerCaptureSafe(dragState, pointerId) {
      if (!dragState || !dragState.headingNode) return
      var headingNode = dragState.headingNode

      if (!headingNode.releasePointerCapture || !headingNode.hasPointerCapture) return
      if (!headingNode.hasPointerCapture(pointerId)) return

      headingNode.releasePointerCapture(pointerId)
    }

    function clearDragState(pointerId) {
      var dragState = state.dragging
      if (!dragState) return null

      releasePointerCaptureSafe(dragState, pointerId)
      state.dragging = null
      root.classList.remove("is-topography-dragging")
      return dragState
    }

    function onPointerDown(event) {
      if (!shouldTrackGesture(event.pointerType, event.target)) return
      if (state.dragging) return

      var headingNode = event.target.closest("h1, h2, h3, h4, h5, h6")

      state.dragging = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startProgress: state.progress,
        lastX: event.clientX,
        lastT: event.timeStamp,
        velocityX: 0,
        locked: false,
        headingNode: headingNode,
      }

      if (headingNode && headingNode.setPointerCapture) {
        headingNode.setPointerCapture(event.pointerId)
      }
    }

    function onPointerMove(event) {
      var dragState = state.dragging
      if (!dragState || event.pointerId !== dragState.pointerId) return

      var dx = event.clientX - dragState.startX
      var dy = event.clientY - dragState.startY

      var dt = event.timeStamp - dragState.lastT
      if (dt > 0) {
        dragState.velocityX = (event.clientX - dragState.lastX) / dt
      }
      dragState.lastX = event.clientX
      dragState.lastT = event.timeStamp

      if (!dragState.locked) {
        if (Math.abs(dx) < CONFIG.LOCK_DISTANCE_PX) return

        if (Math.abs(dx) <= Math.abs(dy) * CONFIG.LOCK_RATIO) {
          clearDragState(event.pointerId)
          return
        }

        dragState.locked = true

        // Catch a settle that is still running, and carry on from wherever it had got to.
        stopSettleFrame()
        root.classList.remove("is-topography-settling")
        dragState.startProgress = state.progress
        dragState.startX = event.clientX
        dx = 0

        beginHold(dragState.headingNode)
        root.classList.add("is-topography-dragging")
      }

      event.preventDefault()

      var next = dragState.startProgress + dx / CONFIG.DRAG_FULL_DISTANCE_PX
      setProgress(next)
    }

    function onPointerUp(event) {
      var dragState = state.dragging
      if (!dragState || event.pointerId !== dragState.pointerId) return

      clearDragState(event.pointerId)
      if (!dragState.locked) return

      var totalDx = event.clientX - dragState.startX
      var absDx = Math.abs(totalDx)
      var absVx = Math.abs(dragState.velocityX)
      var committed = absDx >= CONFIG.COMMIT_DISTANCE_PX || absVx >= CONFIG.VELOCITY_COMMIT

      if (committed) {
        var target = totalDx > 0 || dragState.velocityX > 0 ? 1 : 0
        animateTo(target, CONFIG.SETTLE_DURATION_MS, { commit: true, vibrate: true })
        return
      }

      animateTo(state.committed, CONFIG.CANCEL_DURATION_MS)
    }

    function onPointerCancel(event) {
      var dragState = state.dragging
      if (!dragState || event.pointerId !== dragState.pointerId) return

      clearDragState(event.pointerId)
      if (dragState.locked) animateTo(state.committed, CONFIG.CANCEL_DURATION_MS)
    }

    function onEscape(event) {
      if (event.key !== "Escape") return
      if (!state.hold) return

      if (state.dragging) clearDragState(state.dragging.pointerId)
      animateTo(state.committed, CONFIG.ESCAPE_DURATION_MS)
    }
  }

  global.TopographyToggle = {
    bindTopographyToggle: bindTopographyToggle,
  }
})(typeof globalThis !== "undefined" ? globalThis : window)
