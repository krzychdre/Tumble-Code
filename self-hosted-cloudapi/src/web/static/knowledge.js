/*
 * Owner-only session knowledge controls (pin toggle, tag editor, note editor)
 * on /app/tasks/{task_id}.
 *
 * Strict CSP: loaded from /static/knowledge.js?v={{ asset_v }}, reads initial
 * state from <script id="knowledge-config" type="application/json">, and renders
 * all user-supplied tags/notes/messages exclusively with textContent (never
 * innerHTML).
 */
;(function () {
	"use strict"

	var configEl = document.getElementById("knowledge-config")
	if (!configEl) return

	var state
	try {
		state = JSON.parse(configEl.textContent || "{}")
	} catch (err) {
		return
	}
	if (!state || !state.endpoint) return

	var pinForm = document.getElementById("knowledge-pin-form")
	var pinBtn = document.getElementById("knowledge-pin-btn")
	var tagList = document.getElementById("knowledge-tag-list")
	var tagForm = document.getElementById("knowledge-tag-form")
	var tagInput = document.getElementById("knowledge-tag-input")
	var noteForm = document.getElementById("knowledge-note-form")
	var noteInput = document.getElementById("knowledge-note-input")
	var statusEl = document.getElementById("knowledge-status")

	var currentTags = Array.isArray(state.tags) ? state.tags.slice() : []
	var currentPinned = Boolean(state.pinned)

	function setStatus(message, isError) {
		if (!statusEl) return
		statusEl.textContent = message || ""
		statusEl.className = "knowledge-status" + (isError ? " is-error" : "")
	}

	function renderPin() {
		if (!pinBtn) return
		pinBtn.textContent = currentPinned ? "Pinned · Unpin" : "Pin session"
		pinBtn.classList.toggle("is-on", currentPinned)
		pinBtn.setAttribute("aria-pressed", currentPinned ? "true" : "false")
	}

	function renderTags() {
		if (!tagList) return
		while (tagList.firstChild) {
			tagList.removeChild(tagList.firstChild)
		}
		currentTags.forEach(function (tag) {
			var chip = document.createElement("span")
			chip.className = "tag-chip"

			var label = document.createElement("span")
			label.textContent = tag
			chip.appendChild(label)

			var removeBtn = document.createElement("button")
			removeBtn.type = "button"
			removeBtn.className = "tag-chip-remove"
			removeBtn.setAttribute("aria-label", "Remove tag " + tag)
			removeBtn.textContent = "\u00d7"
			removeBtn.addEventListener("click", function () {
				var next = currentTags.filter(function (t) {
					return t !== tag
				})
				saveKnowledge({ tags: next }, "Tag removed.")
			})
			chip.appendChild(removeBtn)
			tagList.appendChild(chip)
		})
	}

	function saveKnowledge(payload, okMessage) {
		setStatus("Saving…", false)
		return fetch(state.endpoint, {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		})
			.then(function (resp) {
				return resp
					.json()
					.catch(function () {
						return {}
					})
					.then(function (data) {
						if (!resp.ok) {
							var errMsg =
								data && typeof data.detail === "string"
									? data.detail
									: "Could not save changes (" + resp.status + ")."
							throw new Error(errMsg)
						}
						return data
					})
			})
			.then(function (data) {
				currentPinned = Boolean(data.pinned)
				currentTags = Array.isArray(data.tags) ? data.tags.slice() : []
				renderPin()
				renderTags()
				if (noteInput && Object.prototype.hasOwnProperty.call(payload, "note")) {
					noteInput.value = typeof data.note === "string" ? data.note : ""
				}
				setStatus(okMessage, false)
			})
			.catch(function (err) {
				setStatus(err && err.message ? err.message : "Could not save changes.", true)
			})
	}

	if (pinForm) {
		pinForm.addEventListener("submit", function (e) {
			e.preventDefault()
			saveKnowledge({ pinned: !currentPinned }, currentPinned ? "Unpinned." : "Pinned.")
		})
	}

	if (tagForm && tagInput) {
		tagForm.addEventListener("submit", function (e) {
			e.preventDefault()
			var raw = tagInput.value || ""
			var parts = raw
				.split(/[,\n]+/)
				.map(function (p) {
					return p.trim().toLowerCase()
				})
				.filter(Boolean)
			if (!parts.length) return
			var next = currentTags.slice()
			parts.forEach(function (tag) {
				if (next.indexOf(tag) === -1) next.push(tag)
			})
			saveKnowledge({ tags: next }, "Tags saved.").then(function () {
				tagInput.value = ""
			})
		})
	}

	if (noteForm && noteInput) {
		noteForm.addEventListener("submit", function (e) {
			e.preventDefault()
			saveKnowledge({ note: noteInput.value }, "Note saved.")
		})
	}

	renderPin()
	renderTags()
})()
