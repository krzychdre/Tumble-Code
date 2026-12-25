/*
 * Behaviour every page of the panel shares. Loaded with `defer` from
 * base.html, so it runs once the document is parsed.
 *
 * - A form with data-confirm asks that question before it submits. These were
 *   inline onsubmit handlers; as attributes they let the pages run under a
 *   Content Security Policy whose script-src is only 'self'.
 * - A button with data-delete-dialog (a task's Delete, on the list and on the
 *   task page) opens #delete-dialog (templates/_delete_dialog.html) instead of
 *   posting: it names the task, counts its messages, offers its subtasks, and
 *   posts to the button's own endpoint.
 * - A button with data-copy="<selector>" copies that element's text. It
 *   starts hidden (it does nothing without scripting) and is revealed here.
 * - A button with data-copy-url="<url>" fetches that URL (same origin, with
 *   the session cookie) and copies the response text: the problem report's
 *   "Copy for agent". Hidden until revealed here, like data-copy.
 * - A form with data-autosubmit submits itself when one of its lists
 *   changes, so a filter applies on its own; its Apply button still works
 *   without scripting.
 * - The browser's time zone goes to the server in the tumble_tz cookie
 *   (utils/clientzone.py): "today", the daily buckets and every printed time
 *   are the reader's. A page computed in another zone (body data-tz, e.g. UTC
 *   on the first visit) reloads once, only if the cookie stuck, and never
 *   twice for the same zone, so blocked cookies cannot loop.
 * - An element with data-refresh="<seconds>" and an id is fetched again from
 *   the page's own address that often while the tab is shown, and replaced
 *   in place. An opened <details> or a cleared checkbox in it (matched by id)
 *   stays as the reader left it. A failed fetch, or an answer without the
 *   region (the sign-in page once the session ended), keeps what is shown.
 */
;(function () {
	"use strict"
	;(function syncTimeZone() {
		var zone
		try {
			zone = Intl.DateTimeFormat().resolvedOptions().timeZone
		} catch (err) {
			return
		}
		if (!zone || !/^[A-Za-z0-9_+\-\/]{1,64}$/.test(zone)) return
		var current = (document.cookie.match(/(?:^|;\s*)tumble_tz=([^;]*)/) || [])[1]
		if (current !== zone) {
			document.cookie =
				"tumble_tz=" +
				zone +
				"; path=/; max-age=31536000; samesite=lax" +
				(location.protocol === "https:" ? "; secure" : "")
		}
		var rendered = document.body && document.body.getAttribute("data-tz")
		if (!rendered || rendered === zone) return
		var stuck = (document.cookie.match(/(?:^|;\s*)tumble_tz=([^;]*)/) || [])[1] === zone
		var key = "tumble_tz_reloaded"
		var done
		try {
			done = sessionStorage.getItem(key)
		} catch (err) {
			done = zone
		}
		if (!stuck || done === zone) return
		try {
			sessionStorage.setItem(key, zone)
		} catch (err) {
			return
		}
		location.reload()
	})()

	// Returns the answer at once when window.confirm answered, or null when the
	// modal will call onConfirm later, once the reader closes it.
	function confirmDialog(question, onConfirm) {
		var dialog = document.getElementById("confirm-dialog")
		var msg = document.getElementById("confirm-dialog-message")
		var ok = document.getElementById("confirm-dialog-ok")
		var cancel = document.getElementById("confirm-dialog-cancel")
		if (!dialog || !msg || !ok || !cancel || typeof dialog.showModal !== "function") {
			return window.confirm(question)
		}
		msg.textContent = question
		function cleanup() {
			dialog.removeEventListener("close", onClose)
			cancel.removeEventListener("click", onCancel)
		}
		function onCancel() {
			dialog.close("cancel")
		}
		function onClose() {
			var accepted = dialog.returnValue === "confirm"
			cleanup()
			if (accepted) onConfirm()
		}
		dialog.returnValue = ""
		dialog.addEventListener("close", onClose)
		cancel.addEventListener("click", onCancel)
		dialog.showModal()
		ok.focus()
		return null
	}
	window.TumbleConfirm = confirmDialog

	var confirmedForms = typeof WeakSet === "function" ? new WeakSet() : null
	document.addEventListener("submit", function (e) {
		var form = e.target
		if (!form || typeof form.getAttribute !== "function") return
		if (confirmedForms && confirmedForms.has(form)) {
			confirmedForms.delete(form)
			return
		}
		var question = form.getAttribute("data-confirm")
		if (!question) return
		var submitter = e.submitter || null
		// A synchronous yes lets the event through: Chrome drops a re-submission
		// requested from inside the form's own submit dispatch.
		var answer = confirmDialog(question, function () {
			if (confirmedForms) confirmedForms.add(form)
			if (typeof form.requestSubmit === "function") form.requestSubmit(submitter)
			else form.submit()
		})
		if (answer !== true) e.preventDefault()
	})

	// Generic modal dialog openers/closers ([data-open-dialog="<id>"]).
	Array.prototype.slice.call(document.querySelectorAll("[data-open-dialog]")).forEach(function (btn) {
		var target = document.getElementById(btn.getAttribute("data-open-dialog"))
		if (!target || typeof target.showModal !== "function") return
		btn.hidden = false
		btn.addEventListener("click", function () {
			target.showModal()
		})
	})
	document.addEventListener("click", function (e) {
		var closeBtn = e.target.closest("[data-close-dialog]")
		if (!closeBtn) return
		var dlg = closeBtn.closest("dialog")
		if (dlg && dlg.open) dlg.close()
	})

	function plural(n, word) {
		return n + " " + word + (n === 1 ? "" : "s")
	}

	// Bound on the document, so the list's rows swapped in later need nothing.
	;(function bindDeleteDialog() {
		var dialog = document.getElementById("delete-dialog")
		if (!dialog) return
		var dialogForm = document.getElementById("delete-dialog-form")
		var wrap = document.getElementById("delete-dialog-subtasks-wrap")
		var include = wrap.querySelector("input")

		document.addEventListener("click", function (e) {
			var btn = e.target.closest("button[data-delete-dialog]")
			if (!btn) return
			e.preventDefault()
			var subtasks = Number(btn.getAttribute("data-subtasks"))
			dialogForm.setAttribute("action", btn.getAttribute("formaction") || btn.form.getAttribute("action"))
			document.getElementById("delete-dialog-what").textContent = btn.getAttribute("data-title")
			document.getElementById("delete-dialog-messages").textContent = plural(
				Number(btn.getAttribute("data-messages")),
				"message",
			)
			document.getElementById("delete-dialog-subtasks").textContent = plural(subtasks, "subtask")
			// Unticked as well as hidden when there is nothing under it, so it never posts.
			wrap.hidden = subtasks === 0
			include.checked = subtasks > 0
			dialog.showModal()
		})
		document.getElementById("delete-dialog-cancel").addEventListener("click", function () {
			dialog.close()
		})
	})()

	function copyText(text) {
		if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text)
		// Older browsers and plain-http pages without the async clipboard.
		return new Promise(function (resolve, reject) {
			var area = document.createElement("textarea")
			area.value = text
			area.setAttribute("readonly", "")
			area.className = "sr-only"
			document.body.appendChild(area)
			area.select()
			var ok = false
			try {
				ok = document.execCommand("copy")
			} catch (err) {
				ok = false
			}
			document.body.removeChild(area)
			if (ok) resolve()
			else reject(new Error("copy failed"))
		})
	}
	// For render.js, whose per-row "Copy Markdown" buttons need the same fallback.
	window.TumbleClipboard = { copyText: copyText }

	document.addEventListener("change", function (e) {
		var field = e.target
		if (!field || field.tagName !== "SELECT" || !field.form) return
		if (!field.form.hasAttribute("data-autosubmit")) return
		if (typeof field.form.requestSubmit === "function") field.form.requestSubmit()
		else field.form.submit()
	})

	// Said once to a screen reader, when the page has a live region for it.
	function announce(text) {
		var status = document.getElementById("copy-status")
		if (status) status.textContent = text
	}

	function fetchText(url) {
		return fetch(url, { credentials: "same-origin" }).then(function (resp) {
			if (!resp.ok) throw new Error("HTTP " + resp.status)
			return resp.text()
		})
	}

	// Copies what ``url`` answers. Where ClipboardItem takes a promise, the
	// clipboard write starts inside the click (Safari refuses a write that
	// starts after an await); elsewhere the text is fetched first.
	function copyFromUrl(url) {
		if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
			try {
				var blob = fetchText(url).then(function (text) {
					return new Blob([text], { type: "text/plain" })
				})
				return navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).catch(function () {
					return fetchText(url).then(copyText)
				})
			} catch (err) {
				// A ClipboardItem that does not take a promise: the plain way.
			}
		}
		return fetchText(url).then(copyText)
	}

	Array.prototype.slice.call(document.querySelectorAll("[data-copy-url]")).forEach(function (btn) {
		var label = btn.textContent
		btn.hidden = false
		btn.addEventListener("click", function () {
			btn.disabled = true
			copyFromUrl(btn.getAttribute("data-copy-url"))
				.then(
					function () {
						btn.textContent = "Copied"
						announce("Brief copied to the clipboard")
					},
					function () {
						// No clipboard here (plain http, a denied permission): the
						// download link beside the button still works.
						btn.textContent = "Copy failed, use Download"
						announce("Copying failed; use Download brief instead")
					},
				)
				.then(function () {
					setTimeout(function () {
						btn.textContent = label
						btn.disabled = false
					}, 2500)
				})
		})
	})

	Array.prototype.slice.call(document.querySelectorAll("[data-copy]")).forEach(function (btn) {
		var source = document.querySelector(btn.getAttribute("data-copy"))
		if (!source) return
		var label = btn.textContent
		btn.hidden = false
		btn.addEventListener("click", function () {
			copyText(source.textContent.trim()).then(
				function () {
					btn.textContent = "Copied"
					setTimeout(function () {
						btn.textContent = label
					}, 1500)
				},
				function () {
					// Leave the text selectable instead.
					var range = document.createRange()
					range.selectNodeContents(source)
					var sel = window.getSelection()
					sel.removeAllRanges()
					sel.addRange(range)
				},
			)
		})
	})

	;(function bindChartCrosshair() {
		function show(mark, lock) {
			var svg = mark.closest(".chart-daily")
			var plot = svg && svg.closest(".chart-plot")
			if (!svg || !plot) return
			var info = mark.getAttribute("data-chart-info")
			var sx = parseFloat(mark.getAttribute("data-slot-x"))
			var sw = parseFloat(mark.getAttribute("data-slot-w"))
			var line = svg.querySelector(".chart-crosshair")
			var readout = plot.querySelector(".chart-readout")
			if (line && !isNaN(sx) && !isNaN(sw)) {
				var cx = String(sx + sw / 2)
				line.setAttribute("x1", cx)
				line.setAttribute("x2", cx)
				line.removeAttribute("hidden")
			}
			if (readout && info) {
				readout.textContent = info
				readout.hidden = false
				if (lock) readout.setAttribute("data-locked", "1")
			}
		}

		function hide(plot, force) {
			if (!plot) return
			var readout = plot.querySelector(".chart-readout")
			if (readout && !force && readout.hasAttribute("data-locked")) return
			var line = plot.querySelector(".chart-crosshair")
			if (line) line.setAttribute("hidden", "")
			if (readout) {
				readout.removeAttribute("data-locked")
				readout.hidden = true
			}
		}

		document.addEventListener("pointerover", function (e) {
			var mark = e.target.closest && e.target.closest(".chart-daily .chart-mark[data-chart-info]")
			if (mark) show(mark, false)
		})
		document.addEventListener("click", function (e) {
			var mark = e.target.closest && e.target.closest(".chart-daily .chart-mark[data-chart-info]")
			if (mark) {
				show(mark, true)
				return
			}
			var locked = document.querySelectorAll('.chart-readout[data-locked="1"]')
			Array.prototype.slice.call(locked).forEach(function (el) {
				hide(el.closest(".chart-plot"), true)
			})
		})
		document.addEventListener("pointerout", function (e) {
			var svg = e.target.closest && e.target.closest(".chart-daily")
			if (!svg) return
			if (e.relatedTarget && svg.contains(e.relatedTarget)) return
			hide(svg.closest(".chart-plot"), false)
		})
	})()

	;(function autoRefresh() {
		var region = document.querySelector("[data-refresh][id]")
		if (!region) return
		var everyMs = Number(region.getAttribute("data-refresh")) * 1000
		var last = Date.now()
		var timer = null
		var busy = false

		function readerState() {
			return Array.prototype.slice
				.call(region.querySelectorAll("details[id], input[type=checkbox][id]"))
				.map(function (el) {
					return { id: el.id, on: el.tagName === "DETAILS" ? el.open : el.checked }
				})
		}

		function restore(state) {
			state.forEach(function (s) {
				var el = document.getElementById(s.id)
				if (!el) return
				if (el.tagName === "DETAILS") el.open = s.on
				else el.checked = s.on
			})
		}

		function refresh() {
			busy = true
			fetch(window.location.href, { credentials: "same-origin", headers: { Accept: "text/html" } })
				.then(function (resp) {
					if (!resp.ok) throw new Error("HTTP " + resp.status)
					return resp.text()
				})
				.then(function (html) {
					var next = new DOMParser().parseFromString(html, "text/html").getElementById(region.id)
					if (!next) return
					var state = readerState()
					next = document.importNode(next, true)
					region.replaceWith(next)
					region = next
					restore(state)
				})
				.catch(function () {})
				.then(function () {
					busy = false
					last = Date.now()
					schedule()
				})
		}

		// A hidden tab asks for nothing; shown again, it refreshes as soon as
		// the last answer is older than the interval.
		function schedule() {
			clearTimeout(timer)
			if (document.hidden || busy) return
			timer = setTimeout(refresh, Math.max(0, last + everyMs - Date.now()))
		}

		document.addEventListener("visibilitychange", schedule)
		schedule()
	})()
})()
