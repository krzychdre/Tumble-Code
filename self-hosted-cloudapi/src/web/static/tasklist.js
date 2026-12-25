/*
 * The task list: selection (checkboxes, shift-click ranges, the bulk action
 * bar), folding the run tree and the groups (and remembering what was left
 * open), the density preference, select mode, the filter form's live
 * results, and the live "Needs your attention" strip.
 *
 * Progressive enhancement. The form and every button work without this file:
 * the bar starts hidden and is only revealed here, so with scripting off the
 * per-row Delete still posts and nothing on the page is a dead control. The
 * tree toggles are hidden by a <noscript> style instead, which also unfolds
 * every subtree, so without scripting the whole tree is simply shown. The
 * filter form is a plain GET form; here it is submitted 300 ms after the last
 * change and the [data-swap] regions are replaced from the same HTML response,
 * so the field being typed in keeps its caret.
 *
 * Confirmations are attached here rather than as inline `onsubmit` handlers so
 * the page needs no inline script, and so the bulk confirmation can state the
 * real count instead of a fixed sentence. A row's delete opens the delete
 * dialog (static/app.js), which says what goes and posts to that row's endpoint.
 *
 * The strip is fetched again (/app/attention) whenever the bridge tells this
 * user's browsers that their running or waiting tasks changed, and the rows
 * follow it: their state, their pill and whether they may be deleted.
 */
;(function () {
	"use strict"

	// --- density: a preference, applied before the list is bound ----------------

	var DENSITY_KEY = "tumble.listDensity"

	function readDensity() {
		try {
			return window.localStorage.getItem(DENSITY_KEY) === "compact"
		} catch (e) {
			return false
		}
	}

	function applyDensity(compact) {
		if (compact) document.documentElement.setAttribute("data-density", "compact")
		else document.documentElement.removeAttribute("data-density")
	}

	applyDensity(readDensity())

	function bindDensity() {
		var toggle = document.getElementById("density-toggle")
		if (!toggle) return
		toggle.hidden = false
		toggle.setAttribute("aria-pressed", readDensity() ? "true" : "false")
		toggle.addEventListener("click", function () {
			var compact = toggle.getAttribute("aria-pressed") !== "true"
			try {
				if (compact) window.localStorage.setItem(DENSITY_KEY, "compact")
				else window.localStorage.removeItem(DENSITY_KEY)
			} catch (e) {
				// Private mode: the choice lasts for this page only.
			}
			applyDensity(compact)
			toggle.setAttribute("aria-pressed", compact ? "true" : "false")
		})
	}

	// --- what is unfolded: groups and run trees start closed, these reopen ----

	// What the reader left open, on any page and under any grouping: groups by
	// their data-group ("project:<project id>"), run trees by the id of their
	// subtree ("subtree-<task id>").
	var OPEN_KEY = "tumble.openFolds"

	function readOpen() {
		try {
			return JSON.parse(window.localStorage.getItem(OPEN_KEY)) || []
		} catch (e) {
			return []
		}
	}

	function remember(key, open) {
		var keys = readOpen().filter(function (k) {
			return k !== key
		})
		if (open) keys.push(key)
		try {
			window.localStorage.setItem(OPEN_KEY, JSON.stringify(keys))
		} catch (e) {
			// Private mode: everything folds shut again on the next page.
		}
	}

	// Folds or unfolds the run tree under a toggle.
	function setOpen(toggle, open) {
		var subtree = document.getElementById(toggle.getAttribute("aria-controls"))
		if (!subtree) return
		subtree.hidden = !open
		toggle.setAttribute("aria-expanded", open ? "true" : "false")
		remember(subtree.id, open)
	}

	function reopenFolds() {
		var keys = readOpen()
		Array.prototype.slice.call(document.querySelectorAll(".task-group")).forEach(function (group) {
			if (keys.indexOf(group.getAttribute("data-group")) !== -1) group.open = true
		})
		Array.prototype.slice.call(document.querySelectorAll(".tree-toggle")).forEach(function (toggle) {
			if (keys.indexOf(toggle.getAttribute("aria-controls")) !== -1) setOpen(toggle, true)
		})
	}

	// --- the list: bound on load and again after every swap --------------------

	function bindList() {
		bindDensity()
		reopenFolds()
		bindSelection()
	}

	function bindSelection() {
		var form = document.getElementById("bulk-form")
		if (!form) return

		var bar = document.getElementById("bulk-bar")
		var countEl = document.getElementById("bulk-n")
		var childrenEl = document.getElementById("bulk-children")
		var subtasksWrap = document.getElementById("bulk-subtasks-wrap")
		var includeSubtasks = document.getElementById("include-subtasks")
		var selectAll = document.getElementById("select-all")
		var clearBtn = document.getElementById("bulk-clear")
		var deleteBtn = document.getElementById("bulk-delete")

		function toArray(list) {
			return Array.prototype.slice.call(list)
		}

		function boxes() {
			return toArray(form.querySelectorAll('input[name="task_ids"]'))
		}

		// The rows a reader can see: not inside a folded subtree or a closed group.
		// "Select page" and shift-click ranges act on these only: a range dragged
		// across a folded run must not quietly pick up subtasks nobody looked at.
		function visibleBoxes() {
			return boxes().filter(function (b) {
				return !b.closest(".task-children[hidden]") && !b.closest(".task-group:not([open])")
			})
		}

		function selected() {
			return boxes().filter(function (b) {
				return b.checked
			})
		}

		// How many subtasks the current selection would drag along, so the offer is
		// only made when it would actually do something. In the run tree the
		// subtasks are on the page, nested under their run, so they are counted
		// there: once each, and not at all when they are already selected
		// themselves. A row with nothing nested under it (the flat view) carries the
		// size of its subtree instead.
		function childCount(list) {
			var nested = {}
			var elsewhere = 0
			list.forEach(function (b) {
				var node = b.closest(".task-node")
				var below = node ? toArray(node.querySelectorAll('.task-children input[name="task_ids"]')) : []
				if (!below.length) {
					elsewhere += Number(b.getAttribute("data-child-count")) || 0
					return
				}
				below.forEach(function (sub) {
					if (!sub.checked) nested[sub.value] = true
				})
			})
			return Object.keys(nested).length + elsewhere
		}

		function refresh() {
			var chosen = selected()
			var n = chosen.length
			if (countEl) countEl.textContent = String(n)
			if (bar) bar.hidden = n === 0

			var children = childCount(chosen)
			if (subtasksWrap) subtasksWrap.hidden = children === 0
			if (childrenEl) childrenEl.textContent = String(children)
			// A hidden checkbox must not keep a stale tick that would silently widen
			// the delete on the next submission.
			if (children === 0 && includeSubtasks) includeSubtasks.checked = false

			if (selectAll) {
				var visible = visibleBoxes()
				var ticked = visible.filter(function (b) {
					return b.checked
				}).length
				selectAll.checked = ticked > 0 && ticked === visible.length
				selectAll.indeterminate = ticked > 0 && ticked < visible.length
			}

			boxes().forEach(function (b) {
				var row = b.closest(".task-item")
				if (row) row.classList.toggle("selected", b.checked)
			})
		}

		// Shift-click selects the range from the last box clicked, the way a file
		// manager does; the alternative for "delete these forty" is forty clicks.
		// The anchor is the box itself rather than its position: folding or
		// unfolding a run between the two clicks moves every position after it.
		var lastBox = null
		form.addEventListener("click", function (e) {
			var box = e.target
			if (!box || box.name !== "task_ids") return
			var visible = visibleBoxes()
			var index = visible.indexOf(box)
			var anchor = lastBox ? visible.indexOf(lastBox) : -1
			if (e.shiftKey && anchor !== -1 && index !== -1) {
				var from = Math.min(anchor, index)
				var to = Math.max(anchor, index)
				for (var i = from; i <= to; i++) visible[i].checked = box.checked
			}
			lastBox = box
			refresh()
		})

		if (selectAll) {
			selectAll.addEventListener("change", function () {
				visibleBoxes().forEach(function (b) {
					b.checked = selectAll.checked
				})
				lastBox = null
				refresh()
			})
		}

		// Clearing also leaves select mode, which drops the ticks the same way.
		var selectMode = document.getElementById("select-mode")
		if (clearBtn) {
			clearBtn.addEventListener("click", function () {
				boxes().forEach(function (b) {
					b.checked = false
				})
				if (selectMode) selectMode.checked = false
				lastBox = null
				refresh()
			})
		}

		if (includeSubtasks) includeSubtasks.addEventListener("change", refresh)

		// --- the run tree ---------------------------------------------------------

		var expandAll = document.getElementById("tree-expand-all")

		function toggles() {
			return toArray(form.querySelectorAll(".tree-toggle"))
		}

		function isOpen(toggle) {
			return toggle.getAttribute("aria-expanded") === "true"
		}

		function groups() {
			return toArray(form.querySelectorAll(".task-group"))
		}

		function allOpen() {
			var all = toggles()
			var folds = groups()
			return (
				all.length + folds.length > 0 &&
				all.every(isOpen) &&
				folds.every(function (g) {
					return g.open
				})
			)
		}

		function refreshExpandAll() {
			if (!expandAll) return
			expandAll.hidden = toggles().length === 0 && groups().length === 0
			expandAll.textContent = allOpen() ? "Collapse all" : "Expand all"
		}

		form.addEventListener("click", function (e) {
			var toggle = e.target.closest(".tree-toggle")
			if (!toggle) return
			setOpen(toggle, !isOpen(toggle))
			refreshExpandAll()
			// What "Select page" reflects is what is visible, and that just changed.
			refresh()
		})

		if (expandAll) {
			expandAll.addEventListener("click", function () {
				var open = !allOpen()
				toggles().forEach(function (t) {
					setOpen(t, open)
				})
				groups().forEach(function (g) {
					g.open = open
				})
				refreshExpandAll()
				refresh()
			})
		}

		// "toggle" does not bubble, so it is caught on the way down.
		form.addEventListener(
			"toggle",
			function (e) {
				if (e.target.classList.contains("task-group"))
					remember(e.target.getAttribute("data-group"), e.target.open)
				refreshExpandAll()
				refresh()
			},
			true,
		)

		refreshExpandAll()

		// --- confirmation -------------------------------------------------------

		// A row's own delete never submits this form with scripting on (it opens
		// the delete dialog instead, static/app.js), so a submission is the bulk one.
		var bulkConfirmed = false
		form.addEventListener("submit", function (e) {
			if (bulkConfirmed) {
				bulkConfirmed = false
				if (deleteBtn) deleteBtn.disabled = true
				return
			}
			var n = selected().length
			if (n === 0) {
				e.preventDefault()
				return
			}
			var extra = includeSubtasks && includeSubtasks.checked ? childCount(selected()) : 0
			var what = n + " task" + (n === 1 ? "" : "s")
			if (extra) what += " and " + extra + " subtask" + (extra === 1 ? "" : "s")
			var question = "Delete " + what + " permanently, with every conversation? This cannot be undone."
			if (typeof window.TumbleConfirm === "function") {
				var answer = window.TumbleConfirm(question, function () {
					bulkConfirmed = true
					if (typeof form.requestSubmit === "function") form.requestSubmit(deleteBtn || undefined)
					else form.submit()
				})
				if (answer === true) {
					if (deleteBtn) deleteBtn.disabled = true
					return
				}
				e.preventDefault()
				return
			}
			if (!window.confirm(question)) {
				e.preventDefault()
				return
			}
			if (deleteBtn) deleteBtn.disabled = true
		})

		// --- select mode ---------------------------------------------------------
		// On a phone the checkboxes only show in select mode (CSS). Leaving it must
		// not leave ticks behind that the reader can no longer see.
		if (selectMode) {
			selectMode.addEventListener("change", function () {
				if (selectMode.checked) return
				boxes().forEach(function (b) {
					b.checked = false
				})
				lastBox = null
				refresh()
			})
		}

		refresh()
	}

	// --- live filtering ----------------------------------------------------------

	var filterForm = document.getElementById("filter-form")
	var DEBOUNCE_MS = 300
	var timer = null
	var inflight = null
	var generation = 0

	function filterUrl() {
		var params = new URLSearchParams()
		new FormData(filterForm).forEach(function (value, name) {
			// Empty fields stay out of the URL, as the server's own links do.
			if (typeof value === "string" && value.trim() !== "") params.append(name, value)
		})
		var query = params.toString()
		return (filterForm.getAttribute("action") || "/app") + (query ? "?" + query : "")
	}

	function swapFrom(doc) {
		Array.prototype.slice.call(document.querySelectorAll("[data-swap][id]")).forEach(function (el) {
			var next = doc.getElementById(el.id)
			if (next) el.replaceWith(document.importNode(next, true))
		})
	}

	// The swapped list is a new node, so it cannot announce itself; the status
	// line outside it (role="status") says what the filter left.
	function announceCount() {
		var status = document.getElementById("list-status")
		if (!status) return
		// The pill already says the number and what it counts ("3 runs").
		var pill = document.querySelector("#list-count .count-pill")
		status.textContent = pill ? pill.textContent : "No tasks match"
	}

	function reload() {
		clearTimeout(timer)
		timer = null
		var url = filterUrl()
		var mine = ++generation
		if (inflight && inflight.abort) inflight.abort()
		inflight = typeof AbortController === "function" ? new AbortController() : null
		var results = document.getElementById("task-results")
		if (results) results.setAttribute("aria-busy", "true")
		window
			.fetch(url, {
				credentials: "same-origin",
				headers: { Accept: "text/html" },
				signal: inflight ? inflight.signal : undefined,
			})
			.then(function (response) {
				if (!response.ok) throw new Error("HTTP " + response.status)
				return response.text()
			})
			.then(function (html) {
				// A slower answer to an older query must not overwrite a newer one.
				if (mine !== generation) return
				swapFrom(new DOMParser().parseFromString(html, "text/html"))
				announceCount()
				try {
					window.history.replaceState(null, "", url)
				} catch (e) {
					// A file:// page (the test harness) cannot rewrite its URL.
				}
				bindList()
			})
			.catch(function (err) {
				if (mine !== generation || (err && err.name === "AbortError")) return
				// Whatever went wrong, the plain form submission still works.
				window.location.assign(url)
			})
	}

	if (filterForm) {
		var schedule = function () {
			clearTimeout(timer)
			timer = setTimeout(reload, DEBOUNCE_MS)
		}
		filterForm.addEventListener("input", schedule)
		filterForm.addEventListener("change", schedule)
		filterForm.addEventListener("submit", function (e) {
			e.preventDefault()
			reload()
		})
	}

	// --- the live strip -----------------------------------------------------------

	var STOP_FIRST = "Stop the task before deleting it"

	// Rows follow the strip: a task on it is live, any other falls back to the
	// state it was rendered with (data-rest). Mirrors templates/tasks_list.html
	// and tasks_list_phone.html: the strip's pill goes first into the row's
	// .live-slot (the title there, the second line on a phone).
	function syncRows() {
		var live = {}
		Array.prototype.slice.call(document.querySelectorAll("#attention .attention-card")).forEach(function (card) {
			live[card.getAttribute("data-task-id")] = card
		})
		Array.prototype.slice.call(document.querySelectorAll(".task-node[data-task-id]")).forEach(function (node) {
			var card = live[node.getAttribute("data-task-id")]
			node.setAttribute("data-state", card ? card.getAttribute("data-state") : node.getAttribute("data-rest"))
			var slot = node.querySelector(":scope > .task-item .live-slot")
			var pill = slot.querySelector(":scope > .state-pill")
			if (pill) pill.remove()
			if (card) slot.insertBefore(card.querySelector(".state-pill").cloneNode(true), slot.firstChild)
			// A phone's row has no delete of its own: it deletes in select mode.
			var holder = node.querySelector(":scope > .task-item .task-delete")
			if (!holder) return
			var btn = holder.querySelector(".btn-delete")
			btn.disabled = !!card
			if (card) {
				holder.title = STOP_FIRST
				btn.removeAttribute("title")
			} else {
				holder.removeAttribute("title")
				btn.title = "Delete task"
			}
		})
	}

	var stripGeneration = 0

	function refreshStrip() {
		var mine = ++stripGeneration
		window
			.fetch("/app/attention", { credentials: "same-origin", headers: { Accept: "text/html" } })
			.then(function (response) {
				if (!response.ok) throw new Error("HTTP " + response.status)
				return response.text()
			})
			.then(function (html) {
				if (mine !== stripGeneration) return
				var next = new DOMParser().parseFromString(html, "text/html").getElementById("attention")
				var current = document.getElementById("attention")
				// The sign-in page once the session ended: keep what is shown.
				if (!next || !current) return
				current.replaceWith(document.importNode(next, true))
				syncRows()
			})
			.catch(function () {
				// Kept as it is; the next change tries again.
			})
	}

	function bindLive() {
		var cfgEl = document.getElementById("list-live-config")
		if (!cfgEl || typeof io === "undefined") return
		var cfg = JSON.parse(cfgEl.textContent)
		var socket = io(window.location.origin, {
			path: cfg.bridgePath,
			withCredentials: true,
			transports: ["websocket", "polling"],
		})
		var connected = false
		socket.on("connect", function () {
			// A reconnect may have missed changes; the first connect has the page.
			if (connected) refreshStrip()
			connected = true
		})
		socket.on("user:tasks_changed", refreshStrip)
	}

	bindList()
	bindLive()
})()
