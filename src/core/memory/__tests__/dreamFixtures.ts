import fs from "fs/promises"
import path from "path"

/** One memory file of a test store; `mtime` is a `YYYY-MM-DD` day. */
export interface FixtureNote {
	file: string
	type: string
	description: string
	body: string
	mtime: string
	name?: string
}

const day = (d: string) => Date.parse(`${d}T12:00:00Z`) / 1000

export async function writeNotes(memDir: string, notes: ReadonlyArray<FixtureNote>) {
	for (const n of notes) {
		const file = path.join(memDir, n.file)
		const name = n.name ?? n.file.replace(/\.md$/, "")
		await fs.writeFile(
			file,
			`---\nname: ${name}\ndescription: ${n.description}\ntype: ${n.type}\n---\n\n${n.body}\n`,
		)
		await fs.utimes(file, day(n.mtime), day(n.mtime))
	}
}

// Shortened from a real store: the release procedure changed on 2026-10-25.
export const CHANGESETS_OLD: FixtureNote = {
	file: "project_changesets_reset.md",
	type: "project",
	description: "How the Changesets release flow works in this repo and the 1.0.0 version reset",
	mtime: "2026-10-25",
	body: [
		"The repo uses `@changesets/cli` with a custom `changelog-config.js`.",
		"The npm script `changeset:version` copies root `CHANGELOG.md` into `src/CHANGELOG.md`, runs `changeset version`, then copies back.",
		"On 2026-08-26 versioning was reset to `1.0.0` as a new tool.",
	].join("\n"),
}

export const CHANGESETS_NEW: FixtureNote = {
	file: "project_unified_release_system.md",
	type: "project",
	name: "project-unified-release-system",
	description: "Since 2026-10-25 the extension and the CLI ship in one release with one CHANGELOG.md",
	mtime: "2026-10-29",
	body: [
		"Owner decision 2026-10-24: one release system for the extension and the CLI.",
		"Since 2026-10-25 `pnpm changeset:version` runs `changeset version`, then `scripts/format-changelog.mjs` and `scripts/sync-cli-version.mjs`.",
		"Every changeset summary in `CHANGELOG.md` starts with New, Improved or Fixed.",
	].join("\n"),
}

// Shortened from a real store: two notes of 2026-11-25, the later one replaced the first completely.
export const CLI_MIRROR_OLD: FixtureNote = {
	file: "project_cli_vscode_section_mirror.md",
	type: "project",
	description: "VS Code writes the vscode section of cli-settings.json (settings and provider profiles)",
	mtime: "2026-11-25",
	body: [
		"On 2026-11-25 the owner asked that the VS Code configuration be reflected in `cli-settings.json`.",
		"VS Code writes ONE section, `vscode`, and the user's own keys win.",
		"The CLI keeps its `models` entries for per-model settings.",
	].join("\n"),
}

export const CLI_MIRROR_NEW: FixtureNote = {
	file: "project_cli_settings_one_file.md",
	type: "project",
	description: "One config for the extension and the CLI: provider profiles in settings.json, no CLI models",
	mtime: "2026-11-26",
	body: [
		"On 2026-11-25 the owner found `cli-settings.json` messy and decided on one config for both apps.",
		"Provider profiles live in the `profiles` section of `settings.json`; the file is the only store (no copy, no sync).",
		"The CLI `models` and `modes` keys are removed entirely; the `vscode` section is gone.",
	].join("\n"),
}

// Two notes that complete each other: the server and the log of its trials.
export const ASR_SERVER: FixtureNote = {
	file: "project_asr_server.md",
	type: "project",
	description: "asr-server for parakeet: supervisor, gateways with SO_REUSEPORT, shared decode workers",
	mtime: "2026-11-11",
	body: [
		"The streaming ASR server lives in `asr-server/` around the fine-tuned parakeet model `w2-full`.",
		"`supervisor.py` starts the gateway processes and the decode workers; gateways share one port through `SO_REUSEPORT`.",
		"Decode workers pick work from `board.py`, a shared-memory table.",
	].join("\n"),
}

export const ASR_TRIALS: FixtureNote = {
	file: "project_asr_server_trial_log.md",
	type: "project",
	description: "Trial log of the asr-server load tests on epyc",
	mtime: "2026-11-13",
	body: [
		"Load tests of `asr-server/` with the parakeet model `w2-full` ran on epyc from `~/asr-bench`.",
		"With four decode workers on one RTX 5090 the supervisor kept 120 streams under 300 ms latency.",
		"`board.py` showed no starved gateway during the trials.",
	].join("\n"),
}

// Unrelated topics, so the word weights behave as in a real store.
export const FILLERS: FixtureNote[] = [
	{
		file: "project_tableau_reporting.md",
		type: "project",
		description: "Tableau reporting workbook for the lab dashboards",
		mtime: "2026-09-01",
		body: "The Tableau workbook pulls lab dashboards from Snowflake every night.",
	},
	{
		file: "project_nixie_clock.md",
		type: "project",
		description: "ESP32 nixie clock firmware",
		mtime: "2026-09-02",
		body: "The nixie clock firmware drives six tubes through a shift register on the ESP32.",
	},
	{
		file: "project_redmine_timesheet.md",
		type: "project",
		description: "Redmine timesheet export",
		mtime: "2026-09-03",
		body: "Timesheets are exported from Redmine as CSV and summed per customer.",
	},
	{
		file: "project_wine_windows_ci.md",
		type: "project",
		description: "Wine recipe for Windows CI failures",
		mtime: "2026-09-04",
		body: "Windows-only spec failures are reproduced under Wine with a portable Node binary.",
	},
	{
		file: "project_embedding_server.md",
		type: "project",
		description: "Local embedding server topology",
		mtime: "2026-09-05",
		body: "The embedding endpoint is llama.cpp behind llama-swap; bge-m3 returns 1024 dimensions.",
	},
	{
		file: "project_discord_archive.md",
		type: "project",
		description: "Discord channel archive workflow",
		mtime: "2026-09-06",
		body: "Discord channels are dumped to JSON and mirrored nightly.",
	},
	// A real store holds 40 to 225 notes; a handful would flatten the word weights.
	...Array.from({ length: 30 }, (_, i) => ({
		file: `project_unrelated_${i}.md`,
		type: "project",
		description: `Subject${i}a`,
		mtime: "2026-09-07",
		body: `Detail${i}b.`,
	})),
]

/** The three real pairs plus fillers. */
export const REAL_PAIRS_STORE: FixtureNote[] = [
	CHANGESETS_OLD,
	CHANGESETS_NEW,
	CLI_MIRROR_OLD,
	CLI_MIRROR_NEW,
	ASR_SERVER,
	ASR_TRIALS,
	...FILLERS,
]

/** Exactly one pair the finder asks about (two pnpm rules) among unrelated notes. */
export const ONE_PAIR_STORE: FixtureNote[] = [
	{
		file: "feedback_pnpm_only.md",
		type: "feedback",
		description: "Use pnpm, never npm, in this repo",
		mtime: "2026-09-10",
		body: "Use pnpm for every install in this repo; npm rewrites the lockfile.",
	},
	{
		file: "feedback_pnpm_not_npm.md",
		type: "feedback",
		description: "Use pnpm not npm in this repo",
		mtime: "2026-09-11",
		body: "npm breaks the pnpm lockfile; run pnpm install instead.",
	},
	...FILLERS.slice(0, 3),
]
