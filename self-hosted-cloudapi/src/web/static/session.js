/*
 * The phone's session view of a task (templates/task_session.html).
 *
 * The conversation reads as a chat: your messages, the assistant's answers,
 * subtasks and the result. Everything the agent did between two of them (the
 * model's thinking, commands, file reads and edits, errors) is one ribbon on
 * one line, each step as wide as it took and the whole ribbon as long as the
 * time spent, on a log scale. A tap on a ribbon lists its steps.
 *
 * Built from the rows render.js draws (mountConversation's onRow), so live
 * rows arrive here as they reach the full page. live.js drives the task and
 * writes the state word into #task-state; a one-second tick reads it to grow
 * the running step, the "now" line and the time since your last message.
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
	// Room a ribbon's time, failures and chevron take beside the strip (px).
	var LABELS_PX = 90
	// Steps narrower than this (px) lose their gaps, then their minimum width.
	var DENSE_PX = 5
	var PACKED_PX = 2

	var KIND_CLASS = { think: "k-think", cmd: "k-cmd", read: "k-read", edit: "k-edit", err: "k-err" }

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
			case "reasoning":
				return { kind: "think", done: "Thinking", doing: "Thinking", target: "" }
			case "command":
				return { kind: "cmd", done: "Ran", doing: "Running", target: r.detail }
			case "mcp": {
				var call = parse(m.text)
				var what = [call.serverName, call.toolName || call.uri].filter(Boolean).join(" · ")
				return { kind: "cmd", done: "Used MCP", doing: "Using MCP", target: what }
			}
			case "error":
				return { kind: "err", done: "Error", doing: "Error", target: firstLine(m.text), text: m.text || "" }
			default: {
				var obj = parse(m.text)
				var spec = TOOLS[r.label] || ["read", r.label, r.label]
				var target = obj.path || obj.regex || obj.query || obj.url || r.detail
				return { kind: spec[0], done: spec[1], doing: spec[2], target: target || "" }
			}
		}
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
		var room = feed.clientWidth - LABELS_PX
		dirty.splice(0).forEach(function (r) {
			paint(r, room)
		})
	}

	// Redraws in place: the running step's segment keeps its element, so its
	// breathing does not restart every second. However many steps, they fit
	// the strip: first their gaps go, then their minimum width.
	function paint(r, room) {
		var secs = durations(r)
		var total = sum(secs)
		var live = r === lastItem() && state() === "running"
		while (r.strip.children.length < r.steps.length) r.strip.appendChild(el("i"))
		r.steps.forEach(function (s, i) {
			var seg = r.strip.children[i]
			seg.className = kindClass(s)
			seg.style.flexGrow = String(secs[i])
		})
		var perStep = (reach(total) * room) / r.steps.length
		r.strip.classList.toggle("is-dense", perStep < DENSE_PX)
		r.strip.classList.toggle("is-packed", perStep < PACKED_PX)
		r.strip.style.width = (reach(total) * 100).toFixed(1) + "%"
		r.el.classList.toggle("is-live", live)
		r.time.textContent = seconds(total)
		var n = failures(r)
		r.errs.textContent = n ? "✕ " + n : ""
		r.errs.hidden = !n
		r.el.setAttribute(
			"aria-label",
			r.steps.length +
				(r.steps.length === 1 ? " step, " : " steps, ") +
				seconds(total) +
				(n ? ", " + n + " failed" : "") +
				(live ? ", working" : "") +
				". Show steps",
		)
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
		var item = { type: "msg", ts: r.ts, el: el("div", "m-item m-say") }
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
			if (hasRibbon) byKey[r.key] = ribbon.steps[ribbon.steps.length - 1]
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
		// A step: a tool's path arrives as it streams, a request may fail.
		if (r.role !== "output" && r.role !== "system" && known.kind !== "think") {
			var fresh = stepOf(r)
			known.kind = fresh.kind
			known.done = fresh.done
			known.doing = fresh.doing
			known.target = fresh.target
			known.text = fresh.text
		}
		known.failed = known.failed || r.failed
		drawRibbon(known.ribbon)
	}

	window.TumbleSession = { onRow: onRow }

	// --- the steps sheet and the menu ----------------------------------------------

	var scrim = $("m-scrim")
	var opener = null

	function showSheet(sheet) {
		opener = document.activeElement
		scrim.hidden = false
		sheet.hidden = false
		sheet.setAttribute("tabindex", "-1")
		sheet.focus()
	}

	function closeSheets() {
		scrim.hidden = true
		$("m-steps").hidden = true
		$("m-menu").hidden = true
		sheetRibbon = null
		if (opener && opener.focus) opener.focus()
		opener = null
	}

	function drawSteps(r) {
		var secs = durations(r)
		var longest = Math.max.apply(null, secs.concat([0.001]))
		var live = r === lastItem() && state() === "running"
		var n = failures(r)
		$("m-steps-title").textContent = seconds(sum(secs)) + (live ? " so far" : "")
		$("m-steps-sub").textContent =
			r.steps.length + (r.steps.length === 1 ? " step" : " steps") + (n ? " · " + n + " failed" : "")
		var list = $("m-steps-list")
		list.innerHTML = ""
		r.steps.forEach(function (s, i) {
			var li = el("li", "m-step" + (isFailed(s) ? " is-err" : "") + (secs[i] === longest ? " is-longest" : ""))
			var what = el("span", "m-step-what")
			what.textContent = live && i === r.steps.length - 1 ? s.doing : s.done
			if (s.target) what.appendChild(el("span")).textContent = s.target
			li.appendChild(what)
			li.appendChild(el("span", "m-step-time")).textContent = seconds(secs[i])
			var bar = li.appendChild(el("span", "m-step-bar"))
			var fill = bar.appendChild(el("i", kindClass(s)))
			fill.style.width = Math.max(1.5, (secs[i] / longest) * 100).toFixed(1) + "%"
			if (s.text) li.appendChild(el("pre")).textContent = s.text
			list.appendChild(li)
		})
	}

	function openSteps(r) {
		sheetRibbon = r
		drawSteps(r)
		showSheet($("m-steps"))
	}

	scrim.addEventListener("click", closeSheets)
	document.addEventListener("keydown", function (e) {
		if (e.key === "Escape" && !scrim.hidden) closeSheets()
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

	// --- the composer: folded behind ✎, grows with what you type ----------------------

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
