/*
 * The phone's session view of a task (templates/task_session.html).
 *
 * The conversation reads as a chat: your messages, the assistant's answers,
 * subtasks and the result. Everything the agent did between two of them (the
 * model's thinking, commands, file reads and edits, errors) is one ribbon on
 * one line: what the stretch was made of, one segment per kind of step as long
 * as that kind's time, and the whole ribbon as long as the time spent, on a
 * log scale. A tap on a ribbon lists its steps with what each was about.
 *
 * Built from the rows render.js draws (mountConversation's onRow), so live
 * rows arrive here as they reach the full page. live.js drives the task and
 * writes the state word into #task-state; a one-second tick reads it to grow
 * the running step, the capsule's "now" line and the time since your last
 * message.
 */
;(function () {
	"use strict"

	var feed = document.getElementById("m-feed")
	if (!feed) return

	function $(id) {
		return document.getElementById(id)
	}

	// A user message longer than this folds behind "Show all".
	var LONG_LINES = 6
	var LONG_CHARS = 500
	// A ribbon this long (seconds) fills the line.
	var FULL_RIBBON_S = 900

	var KIND_CLASS = { think: "k-think", cmd: "k-cmd", read: "k-read", edit: "k-edit", err: "k-err" }
	// The kinds in a ribbon, always in this order so ribbons compare at a glance.
	var KIND_ORDER = ["k-think", "k-read", "k-edit", "k-cmd", "k-err"]
	// A command's output folded to its end: that is where it says how it went.
	var TAIL_LINES = 3
	var DIFF_CLASS = { "+": "add", "-": "del", "@": "hunk" }

	// tool name -> [kind, verb when done, verb while running]
	var TOOLS = {
		readFile: ["read", "Read", "Reading"],
		readArtifact: ["read", "Read", "Reading"],
		readCommandOutput: ["read", "Read", "Reading"],
		readPastSession: ["read", "Read", "Reading"],
		listFilesTopLevel: ["read", "Listed", "Listing"],
		listFilesRecursive: ["read", "Listed", "Listing"],
		searchFiles: ["read", "Searched", "Searching"],
		codebaseSearch: ["read", "Searched", "Searching"],
		searchTaskHistory: ["read", "Searched", "Searching"],
		searchPastSessions: ["read", "Searched", "Searching"],
		webSearch: ["read", "Searched the web", "Searching the web"],
		webFetch: ["read", "Fetched", "Fetching"],
		editedExistingFile: ["edit", "Edited", "Editing"],
		appliedDiff: ["edit", "Edited", "Editing"],
		newFileCreated: ["edit", "Created", "Creating"],
	}

	var CHAT_ROLES = { user: true, assistant: true, completion: true }

	// Feed items in order: { type: "msg", ts, el, body, active } or
	// { type: "ribbon", steps, end, el, strip, time, errs }.
	var items = []
	// Row key -> the item or step it went into, so a redrawn row updates it.
	var byKey = {}
	// newTask tool call id -> its card: the streaming placeholder and the final
	// card are two messages of one call.
	var cardByCall = {}
	var lastUserTs = null
	var sheetRibbon = null // the ribbon the steps sheet shows
	var dirty = [] // ribbons to redraw once the current burst of rows is in

	function el(tag, cls, html) {
		var e = document.createElement(tag)
		if (cls) e.className = cls
		if (html != null) e.innerHTML = html
		return e
	}

	function parse(text) {
		try {
			var obj = JSON.parse(text || "")
			return obj && typeof obj === "object" ? obj : {}
		} catch (e) {
			return {}
		}
	}

	function firstLine(text) {
		return String(text || "")
			.trim()
			.split("\n")[0]
	}

	function seconds(s) {
		if (s < 10) return s.toFixed(1) + "s"
		if (s < 60) return Math.round(s) + "s"
		var m = Math.floor(s / 60)
		if (m < 60) return m + "m " + Math.round(s % 60) + "s"
		return Math.floor(m / 60) + "h " + (m % 60) + "m"
	}

	function clock(ms) {
		var s = Math.max(0, Math.floor(ms / 1000))
		var mm = String(Math.floor(s / 60) % 60)
		var ss = String(s % 60).padStart(2, "0")
		return s >= 3600 ? Math.floor(s / 3600) + ":" + mm.padStart(2, "0") + ":" + ss : mm + ":" + ss
	}

	function state() {
		var s = $("task-state")
		return s ? s.getAttribute("data-state") : "connecting"
	}

	// The task still spends time: a step without an end lasts until now.
	function open() {
		var s = state()
		return s === "running" || s === "waiting"
	}

	function lastItem() {
		return items[items.length - 1] || null
	}

	// --- steps ------------------------------------------------------------------

	function stepOf(r) {
		var m = r.message || {}
		switch (r.role) {
			case "api":
				return { kind: "think", done: "Thought", doing: "Thinking", target: "", meta: requestFigures(m) }
			case "reasoning":
				return { kind: "think", done: "Thought", doing: "Thinking", target: "", body: r.body }
			case "command":
				return { kind: "cmd", done: "Ran", doing: "Running", target: r.detail, code: m.text || "" }
			case "mcp": {
				var call = parse(m.text)
				var what = [call.serverName, call.toolName || call.uri].filter(Boolean).join(" · ")
				return { kind: "cmd", done: "Used MCP", doing: "Using MCP", target: what }
			}
			case "error":
				return { kind: "err", done: "Error", doing: "Error", target: "", body: r.body }
			default: {
				var obj = parse(m.text)
				var spec = TOOLS[r.label] || ["read", r.label, r.label]
				var target = obj.regex
					? obj.regex + (obj.path ? " in " + obj.path : "")
					: obj.path || obj.query || obj.url || r.detail
				// What a search found; a read's content is only its path again.
				var found = obj.content && obj.content !== obj.path ? obj.content : ""
				return {
					kind: spec[0],
					done: spec[1],
					doing: spec[2],
					target: target || "",
					diff: obj.diff || "",
					text: found,
				}
			}
		}
	}

	// "18.2k in · 412 out · $0.0310": what a request read, wrote and cost.
	function requestFigures(m) {
		var o = parse(m.text)
		if (o.tokensIn == null) return ""
		var f = window.TumbleFormat
		var bits = [f.tokens(o.tokensIn) + " in", f.tokens(o.tokensOut || 0) + " out"]
		if (o.cost != null) bits.push(f.cost(o.cost))
		return bits.join(" · ")
	}

	function isFailed(step) {
		return step.kind === "err" || !!step.failed
	}

	// Seconds per step: each lasts until the next one starts, the last until the
	// message that closed the ribbon, or until now while the task runs.
	function durations(ribbon) {
		var live = ribbon === lastItem() && open()
		return ribbon.steps.map(function (s, i) {
			var next = ribbon.steps[i + 1]
			var end = next ? next.start : ribbon.end != null ? ribbon.end : live ? Date.now() : s.start
			return Math.max(0, (end - s.start) / 1000)
		})
	}

	function sum(list) {
		return list.reduce(function (a, b) {
			return a + b
		}, 0)
	}

	function failures(ribbon) {
		return ribbon.steps.filter(isFailed).length
	}

	// How much of the line the ribbon takes: log scale, never too short to tap.
	function reach(total) {
		return Math.max(0.12, Math.min(1, Math.log(1 + total) / Math.log(1 + FULL_RIBBON_S)))
	}

	function kindClass(step) {
		return isFailed(step) ? KIND_CLASS.err : KIND_CLASS[step.kind]
	}

	function newRibbon(start) {
		var r = { type: "ribbon", steps: [], end: null, start: start }
		r.el = el("button", "m-item m-ribbon")
		r.el.type = "button"
		r.strip = el("span", "m-strip")
		r.time = el("span", "m-rib-time")
		r.errs = el("span", "m-rib-err")
		r.el.appendChild(r.strip)
		r.el.appendChild(r.time)
		r.el.appendChild(r.errs)
		r.el.appendChild(el("span", "m-chev", "›"))
		r.el.setAttribute("aria-haspopup", "dialog")
		r.el.addEventListener("click", function () {
			openSteps(r)
		})
		return r
	}

	// Ribbons are drawn once the current burst of rows is in, however many
	// rows it held: the stored history arrives as one burst.
	function drawRibbon(r) {
		if (dirty.indexOf(r) === -1) dirty.push(r)
		if (dirty.length === 1) setTimeout(drawDirty)
	}

	function drawDirty() {
		dirty.splice(0).forEach(paint)
	}

	// Redraws in place: the running kind's segment keeps its element, so its
	// breathing does not restart every second.
	function paint(r) {
		var secs = durations(r)
		var total = sum(secs)
		var live = r === lastItem() && state() === "running"
		var byKind = {}
		r.steps.forEach(function (s, i) {
			var k = kindClass(s)
			byKind[k] = (byKind[k] || 0) + secs[i]
		})
		var kinds = KIND_ORDER.filter(function (k) {
			return k in byKind
		})
		var now = live ? kindClass(r.steps[r.steps.length - 1]) : null
		while (r.strip.children.length < kinds.length) r.strip.appendChild(el("i"))
		while (r.strip.children.length > kinds.length) r.strip.lastChild.remove()
		kinds.forEach(function (k, i) {
			var seg = r.strip.children[i]
			seg.className = k + (k === now ? " is-now" : "")
			seg.style.flexGrow = String(byKind[k])
		})
		r.strip.style.width = (reach(total) * 100).toFixed(1) + "%"
		r.el.classList.toggle("is-live", live)
		r.time.textContent = stepCount(r) + " · " + seconds(total)
		var n = failures(r)
		r.errs.textContent = n ? "✕ " + n : ""
		r.errs.hidden = !n
		r.el.setAttribute(
			"aria-label",
			stepCount(r) +
				", " +
				seconds(total) +
				(n ? ", " + n + " failed" : "") +
				(live ? ", working" : "") +
				". Show steps",
		)
	}

	function stepCount(r) {
		return r.steps.length + (r.steps.length === 1 ? " step" : " steps")
	}

	// --- chat items -----------------------------------------------------------------

	function hhmm(ts) {
		var d = new Date(Number(ts))
		return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
	}

	function you(r) {
		var text = (r.message && r.message.text) || ""
		var lines = text.split("\n").length
		var long = lines > LONG_LINES || text.length > LONG_CHARS
		var item = { type: "msg", ts: r.ts, el: el("div", "m-item m-you" + (long ? " is-long" : "")) }
		item.body = el("div", "m-you-body", r.body)
		item.el.appendChild(item.body)
		if (long) {
			var more = el("button", "m-you-more")
			var label = lines > LONG_LINES ? "Show all " + lines + " lines" : "Show all"
			more.type = "button"
			more.textContent = label
			more.addEventListener("click", function () {
				var opened = item.el.classList.toggle("is-open")
				more.textContent = opened ? "Show less" : label
			})
			item.el.appendChild(more)
		}
		item.el.appendChild(el("span", "m-meta")).textContent = "You · " + hhmm(r.ts)
		lastUserTs = r.ts
		return item
	}

	// A question's suggestions are buttons in the dock while it waits, and your
	// answer follows it in the chat, so the chat keeps the question alone.
	function bodyOf(r) {
		if (r.label !== "Question") return r.body
		var question = parse(r.message && r.message.text).question
		return question ? window.TumbleConversation.markdown(question) : r.body
	}

	function say(r) {
		var item = {
			type: "msg",
			ts: r.ts,
			el: el("div", "m-item m-say" + (r.label === "Question" ? " m-question" : "")),
		}
		item.body = item.el
		item.body.innerHTML = bodyOf(r)
		return item
	}

	function result(r) {
		var item = { type: "msg", ts: r.ts, el: el("div", "m-item m-result") }
		item.el.appendChild(el("span", "m-result-label")).textContent = "✓ " + r.label
		item.body = el("div", "m-say", r.body)
		item.el.appendChild(item.body)
		return item
	}

	// A delegation: its subtask's own page has the details.
	function subtaskCard(r, obj) {
		var item = { type: "msg", ts: r.ts, el: el("a", "m-item m-subtask") }
		item.el.href = "?view=full#subtasks"
		item.el.appendChild(el("span", "m-subtask-mark", "↳")).setAttribute("aria-hidden", "true")
		item.body = el("span", "m-subtask-what")
		item.el.appendChild(item.body)
		fillSubtask(item, obj)
		return item
	}

	function fillSubtask(item, obj) {
		item.body.textContent = firstLine(obj.content) || "Subtask"
		item.body.appendChild(el("small")).textContent = "Subtask" + (obj.mode ? " · " + obj.mode : "")
	}

	function chatItem(r) {
		if (r.role === "user") return you(r)
		if (r.role === "completion") return result(r)
		return say(r)
	}

	function append(item) {
		var last = lastItem()
		if (last && last.type === "ribbon" && last.end == null) {
			last.end = item.ts
			drawRibbon(last)
		}
		items.push(item)
		feed.appendChild(item.el)
	}

	// --- render.js rows ------------------------------------------------------------

	function onRow(r) {
		var known = byKey[r.key]
		if (known) {
			update(known, r)
			return
		}
		var obj = r.role === "tool" ? parse(r.message && r.message.text) : null
		if (obj && obj.tool === "newTask") {
			var card = obj.toolCallId && cardByCall[obj.toolCallId]
			if (card) {
				fillSubtask(card, obj)
			} else {
				card = subtaskCard(r, obj)
				if (obj.toolCallId) cardByCall[obj.toolCallId] = card
				append(card)
			}
			byKey[r.key] = card
			return
		}
		if (CHAT_ROLES[r.role]) {
			var item = chatItem(r)
			item.active = r.active
			byKey[r.key] = item
			append(item)
			return
		}
		var ribbon = lastItem()
		var hasRibbon = ribbon && ribbon.type === "ribbon"
		// Command output and system rows (checkpoints) are part of the step
		// before them.
		if (r.role === "output" || r.role === "system") {
			if (hasRibbon) {
				var owner = ribbon.steps[ribbon.steps.length - 1]
				byKey[r.key] = owner
				if (r.role === "output") owner.output = (r.message && r.message.text) || ""
			}
			return
		}
		if (!hasRibbon) {
			ribbon = newRibbon(r.ts)
			items.push(ribbon)
			feed.appendChild(ribbon.el)
		}
		var step = stepOf(r)
		var prev = ribbon.steps[ribbon.steps.length - 1]
		// A request and its reasoning are one stretch of the model's time.
		if (prev && prev.kind === "think" && step.kind === "think") {
			if (step.body) prev.body = step.body
			if (step.meta) prev.meta = step.meta
			prev.failed = prev.failed || r.failed
			byKey[r.key] = prev
		} else {
			step.start = r.ts
			step.failed = r.failed
			step.ribbon = ribbon
			ribbon.steps.push(step)
			byKey[r.key] = step
		}
		drawRibbon(ribbon)
	}

	function update(known, r) {
		if (known.type === "msg") {
			if (known.el.classList.contains("m-subtask")) {
				fillSubtask(known, parse(r.message && r.message.text))
			} else {
				known.body.innerHTML = bodyOf(r)
			}
			known.active = r.active
			return
		}
		// A step: a tool's path arrives as it streams, output and reasoning
		// grow, a request may fail.
		if (r.role === "output") known.output = (r.message && r.message.text) || ""
		else if (r.role === "reasoning") known.body = r.body
		else if (r.role === "api") known.meta = requestFigures(r.message || {})
		else if (r.role !== "system" && known.kind !== "think") {
			var fresh = stepOf(r)
			known.kind = fresh.kind
			known.done = fresh.done
			known.doing = fresh.doing
			known.target = fresh.target
			known.text = fresh.text
			known.body = fresh.body
			known.code = fresh.code
			known.diff = fresh.diff
		}
		known.failed = known.failed || r.failed
		drawRibbon(known.ribbon)
	}

	window.TumbleSession = { onRow: onRow }

	// --- the steps sheet and the menu ----------------------------------------------

	var scrim = $("m-scrim")
	var opener = null
	var activeSheet = null
	var FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

	function focusablesIn(sheet) {
		return Array.prototype.slice.call(sheet.querySelectorAll(FOCUSABLE)).filter(function (el) {
			return !el.hidden && el.offsetParent !== null
		})
	}

	function showSheet(sheet) {
		opener = document.activeElement
		activeSheet = sheet
		scrim.hidden = false
		sheet.hidden = false
		sheet.setAttribute("tabindex", "-1")
		var first = focusablesIn(sheet)[0]
		;(first || sheet).focus()
	}

	function closeSheets() {
		scrim.hidden = true
		$("m-steps").hidden = true
		$("m-menu").hidden = true
		activeSheet = null
		sheetRibbon = null
		if (opener && opener.focus) opener.focus()
		opener = null
	}

	function pre(text, cls) {
		var node = el("pre", cls)
		node.textContent = text
		return node
	}

	// What a step was about: the model's reasoning, the command and how it
	// ended, the change, what a search found, the error. Null when there is
	// nothing beyond its heading (a file read).
	function contentOf(s) {
		var box = el("div", "m-step-body")
		if (s.kind === "cmd" && s.code) {
			box.appendChild(pre("$ " + s.code, "m-cmdline"))
			var lines = (s.output || "").replace(/\n+$/, "").split("\n")
			if (lines.length > TAIL_LINES) {
				box.appendChild(pre("… " + lines.slice(-TAIL_LINES).join("\n"), "m-out-tail"))
				box.appendChild(pre(s.output, "m-out-full"))
			} else if (s.output) {
				box.appendChild(pre(s.output))
			}
		} else if (s.diff) {
			var diff = box.appendChild(el("pre", "m-diff"))
			s.diff.split("\n").forEach(function (line, i) {
				if (i) diff.appendChild(document.createTextNode("\n"))
				diff.appendChild(el("span", DIFF_CLASS[line[0]] || "")).textContent = line
			})
		} else if (s.text) {
			box.appendChild(pre(s.text))
		} else if (s.body) {
			box.innerHTML = s.body
		} else {
			return null
		}
		return box
	}

	function drawSteps(r) {
		var secs = durations(r)
		var live = r === lastItem() && state() === "running"
		var n = failures(r)
		$("m-steps-title").textContent = stepCount(r) + " · " + seconds(sum(secs)) + (live ? " so far" : "")
		$("m-steps-sub").textContent = n ? n + " failed" : ""
		$("m-steps-sub").hidden = !n
		var list = $("m-steps-list")
		list.innerHTML = ""
		r.steps.forEach(function (s, i) {
			var running = live && i === r.steps.length - 1
			var li = el("li", "m-step" + (isFailed(s) ? " is-err" : "") + (running ? " is-live" : ""))
			li.setAttribute("data-kind", s.kind)
			li.appendChild(el("span", "m-step-icon")).setAttribute("aria-hidden", "true")
			var head = li.appendChild(el("div", "m-step-head"))
			var what = head.appendChild(el("div", "m-step-what"))
			what.appendChild(el("b")).textContent = running ? s.doing : s.done
			// A command's line is in its content, above its output.
			if (s.target && !s.code) what.appendChild(el("code")).textContent = s.target
			head.appendChild(el("span", "m-step-time")).textContent = seconds(secs[i])
			if (s.meta) li.appendChild(el("div", "m-step-meta")).textContent = s.meta
			var box = contentOf(s)
			if (box) {
				// Opened stays open while a live ribbon redraws every second.
				box.classList.toggle("is-open", !!s.open)
				box.addEventListener("click", function () {
					s.open = !s.open
					box.classList.toggle("is-open", s.open)
				})
				li.appendChild(box)
			}
			list.appendChild(li)
		})
		if (!$("m-steps").hidden) markShort()
	}

	// Content that fits needs no "Show all".
	function markShort() {
		$("m-steps-list")
			.querySelectorAll(".m-step-body:not(.is-open)")
			.forEach(function (b) {
				if (!b.querySelector(".m-out-full") && b.scrollHeight <= b.clientHeight + 1) b.classList.add("is-short")
			})
	}

	function openSteps(r) {
		sheetRibbon = r
		drawSteps(r)
		showSheet($("m-steps"))
		markShort()
	}

	scrim.addEventListener("click", closeSheets)
	document.addEventListener("keydown", function (e) {
		if (scrim.hidden || !activeSheet) return
		if (e.key === "Escape") {
			closeSheets()
			return
		}
		if (e.key !== "Tab") return
		var items = focusablesIn(activeSheet)
		if (!items.length) {
			e.preventDefault()
			activeSheet.focus()
			return
		}
		var first = items[0]
		var last = items[items.length - 1]
		if (e.shiftKey && (document.activeElement === first || document.activeElement === activeSheet)) {
			e.preventDefault()
			last.focus()
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault()
			first.focus()
		}
	})
	$("m-open-menu").addEventListener("click", function () {
		showSheet($("m-menu"))
	})
	// The "now" line opens the newest ribbon's steps; before the first step, the menu.
	$("m-now").addEventListener("click", function () {
		var ribbons = items.filter(function (it) {
			return it.type === "ribbon"
		})
		if (ribbons.length) openSteps(ribbons[ribbons.length - 1])
		else showSheet($("m-menu"))
	})
	$("m-download").addEventListener("click", function () {
		var convo = window.__tumbleConversation
		var title = $("m-title").textContent.trim()
		var exp = window.TumbleExport
		if (convo && exp) exp.download(exp.fileName(title, "md"), convo.toMarkdown(title), "text/markdown")
	})

	// --- the composer: ✎ turns the capsule into it, grows with what you type ----------

	var input = $("chat-input")
	var dock = $("live-controls")
	var write = $("m-write")
	function fit() {
		input.style.height = "auto"
		input.style.height = input.scrollHeight + 2 + "px"
	}
	function setFolded(folded) {
		dock.classList.toggle("is-folded", folded)
		write.setAttribute("aria-expanded", String(!folded))
	}
	// A started message keeps the box open.
	function foldIfEmpty() {
		if (!input.value.trim()) setFolded(true)
	}
	input.addEventListener("input", fit)
	input.addEventListener("blur", foldIfEmpty)
	write.addEventListener("click", function () {
		setFolded(false)
		input.focus()
	})
	// Back to the capsule; a started message waits in the box.
	$("m-fold").addEventListener("click", function () {
		setFolded(true)
	})
	// live.js empties the box when it sends.
	$("btn-send").addEventListener("click", function () {
		setTimeout(function () {
			fit()
			foldIfEmpty()
		})
	})

	// --- every second: the running step, the "now" line, the time since you wrote ---

	function drawNow() {
		var last = lastItem()
		var doing = $("m-doing")
		doing.hidden = state() !== "running" || !last
		if (doing.hidden) return
		var verb = "Working"
		var what = ""
		var since = last.ts
		if (last.type === "ribbon") {
			var step = last.steps[last.steps.length - 1]
			verb = step.doing
			what = step.target
			since = step.start
		} else if (last.active) {
			verb = "Writing"
		}
		$("m-now-verb").textContent = verb
		$("m-now-what").textContent = what
		$("m-now-what").hidden = !what
		$("m-now-time").textContent = seconds(Math.max(0, (Date.now() - since) / 1000))
	}

	function tick() {
		var last = lastItem()
		if (last && last.type === "ribbon") drawRibbon(last)
		if (sheetRibbon && sheetRibbon === last) drawSteps(sheetRibbon)
		drawNow()
		var elapsed = $("m-elapsed")
		elapsed.hidden = !open() || lastUserTs == null
		if (!elapsed.hidden) elapsed.textContent = clock(Date.now() - lastUserTs)
	}

	setInterval(tick, 1000)

	// A chat opens at its newest message (static/follow.js keeps it there).
	window.addEventListener("load", function () {
		tick()
		if (window.TumbleFollow) window.TumbleFollow.toTail()
	})
})()
