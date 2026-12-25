/*
 * The task list on a phone (templates/tasks_list_phone.html): the sheets
 * (View, New session, Account), select mode from the View sheet, and the
 * "+ New session" button folding to its "+" once the list scrolls, so it keeps
 * clear of the costs. tasklist.js does everything the list shares with the
 * full page; a sheet's opener is any element with data-sheet="<sheet id>",
 * matched on the document because tasklist.js swaps the View button.
 */
;(function () {
	"use strict"

	var scrim = document.getElementById("l-scrim")
	if (!scrim) return

	// Scrolled this far (px), the button shows only its "+".
	var FOLD_AT = 40

	var opener = null
	var activeSheet = null

	var FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'

	function sheets() {
		return Array.prototype.slice.call(document.querySelectorAll(".l-sheet"))
	}

	function focusablesIn(sheet) {
		return Array.prototype.slice.call(sheet.querySelectorAll(FOCUSABLE)).filter(function (el) {
			return !el.hidden && el.offsetParent !== null
		})
	}

	function open(id) {
		var sheet = document.getElementById(id)
		if (!sheet) return
		opener = document.activeElement
		activeSheet = sheet
		scrim.hidden = false
		sheet.hidden = false
		sheet.setAttribute("tabindex", "-1")
		var first = focusablesIn(sheet)[0]
		;(first || sheet).focus()
	}

	function close() {
		scrim.hidden = true
		sheets().forEach(function (s) {
			s.hidden = true
		})
		activeSheet = null
		if (opener && opener.focus) opener.focus()
		opener = null
	}

	document.addEventListener("click", function (e) {
		var trigger = e.target.closest("[data-sheet]")
		if (trigger) open(trigger.getAttribute("data-sheet"))
	})
	scrim.addEventListener("click", close)
	document.addEventListener("keydown", function (e) {
		if (scrim.hidden || !activeSheet) return
		if (e.key === "Escape") {
			close()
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

	// Applying the View sheet's filters reloads the list under it.
	var filterForm = document.getElementById("filter-form")
	if (filterForm) filterForm.addEventListener("submit", close)

	var select = document.getElementById("l-select")
	if (select) {
		select.addEventListener("click", function () {
			document.getElementById("select-mode").checked = true
			close()
		})
	}

	var fab = document.querySelector(".l-fab")
	if (fab) {
		function fold() {
			fab.classList.toggle("is-mini", window.scrollY > FOLD_AT)
		}
		window.addEventListener("scroll", fold, { passive: true })
		fold()
	}
})()
