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

	function sheets() {
		return Array.prototype.slice.call(document.querySelectorAll(".l-sheet"))
	}

	function open(id) {
		var sheet = document.getElementById(id)
		opener = document.activeElement
		scrim.hidden = false
		sheet.hidden = false
		sheet.setAttribute("tabindex", "-1")
		sheet.focus()
	}

	function close() {
		scrim.hidden = true
		sheets().forEach(function (s) {
			s.hidden = true
		})
		if (opener && opener.focus) opener.focus()
		opener = null
	}

	document.addEventListener("click", function (e) {
		var trigger = e.target.closest("[data-sheet]")
		if (trigger) open(trigger.getAttribute("data-sheet"))
	})
	scrim.addEventListener("click", close)
	document.addEventListener("keydown", function (e) {
		if (e.key === "Escape" && !scrim.hidden) close()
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
	function fold() {
		fab.classList.toggle("is-mini", window.scrollY > FOLD_AT)
	}
	window.addEventListener("scroll", fold, { passive: true })
	fold()
})()
