import fs from "fs/promises"
import os from "os"
import path from "path"

import { logger } from "../../../utils/logging"
import { CONFLICT_CONFIRM_PROMPT, consolidateMemories, parseDreamVerdict } from "../autoDream"
import { PAIR_STATE_FILE } from "../dreamCandidates"
import { ARCHIVE_DIR_NAME } from "../memoryFiles"
import {
	ASR_SERVER,
	ASR_TRIALS,
	CHANGESETS_NEW,
	CHANGESETS_OLD,
	CLI_MIRROR_NEW,
	CLI_MIRROR_OLD,
	FILLERS,
	ONE_PAIR_STORE,
	type FixtureNote,
	writeNotes,
} from "./dreamFixtures"

const OLD_RELEASE =
	"The npm script `changeset:version` copies root `CHANGELOG.md` into `src/CHANGELOG.md`, runs `changeset version`, then copies back."
const NEW_RELEASE =
	"Since 2026-10-25 `pnpm changeset:version` runs `changeset version`, then `scripts/format-changelog.mjs` and `scripts/sync-cli-version.mjs`."

const conflict = (scope: string, old: string, newer: string, since: string) =>
	`CONFLICT\nSCOPE: ${scope}\nOLD: ${old}\nNEW: ${newer}\nSINCE: ${since}`

describe("parseDreamVerdict", () => {
	it.each([
		["<think>same topic</think>\n```\nDROP 1\n```", { kind: "drop", which: 1 }],
		["MERGE\n\nsummary: s\nbody", { kind: "merge", description: "s", body: "body" }],
		["KEEP", { kind: "keep" }],
		["MERGE\nonly a summary", { kind: "unanswered" }],
		["I think these are similar.", { kind: "unanswered" }],
		["", { kind: "unanswered" }],
		[
			conflict("PART", "a b c", "d e f", "2026-10-25"),
			{ kind: "conflict", scope: "part", old: "a b c", new: "d e f", since: "2026-10-25" },
		],
		[
			"**CONFLICT**\n- **SCOPE:** whole\n- **OLD:** a b c\n- **NEW:** d e f\n- **SINCE:** UNKNOWN",
			{ kind: "conflict", scope: "whole", old: "a b c", new: "d e f", since: undefined },
		],
		["CONFLICT\nSCOPE: PART\nOLD: a b c\nNEW: d e f", { kind: "refused", reason: expect.any(String) }],
		[conflict("MAYBE", "a b c", "d e f", "UNKNOWN"), { kind: "refused", reason: expect.any(String) }],
	])("%j", (answer, verdict) => {
		expect(parseDreamVerdict(answer)).toEqual(verdict)
	})
})

describe("dream MERGE and CONFLICT writes", () => {
	const signal = new AbortController().signal
	let memDir: string

	beforeEach(async () => {
		memDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-conflicts-"))
	})

	afterEach(async () => {
		await fs.rm(memDir, { recursive: true, force: true })
	})

	const read = (note: FixtureNote) => fs.readFile(path.join(memDir, note.file), "utf-8")
	const index = () => fs.readFile(path.join(memDir, "MEMORY.md"), "utf-8")
	const archived = async () => {
		const dir = path.join(memDir, ARCHIVE_DIR_NAME)
		const files = await fs.readdir(dir).catch(() => [])
		return Promise.all(files.map((f) => fs.readFile(path.join(dir, f), "utf-8")))
	}

	/** The model answers `answer`, and `confirm` when a CONFLICT is checked. */
	const answering = (answer: string, confirm = "YES") =>
		vi.fn(async (system: string, _user: string) => (system === CONFLICT_CONFIRM_PROMPT ? confirm : answer))
	const pairQuestions = (query: ReturnType<typeof answering>) =>
		query.mock.calls.filter(([system]) => system !== CONFLICT_CONFIRM_PROMPT)

	/** One pair among fillers, indexed; the model answers `answer`. Returns the originals of the pair. */
	async function dream(pair: [FixtureNote, FixtureNote], answer: string, confirm = "YES"): Promise<string[]> {
		await writeNotes(memDir, [...pair, ...FILLERS])
		await fs.writeFile(
			path.join(memDir, "MEMORY.md"),
			pair.map((n) => `- [${n.file}](${n.file}) - ${n.description}`).join("\n") + "\n",
		)
		const originals = await Promise.all(pair.map(read))
		const query = answering(answer, confirm)
		await consolidateMemories(memDir, query, signal)
		expect(pairQuestions(query)).toHaveLength(1)
		return originals
	}

	it("a MERGE that keeps every fact rewrites the older note and archives both originals", async () => {
		const merged = `${ASR_SERVER.body}\n${ASR_TRIALS.body}`
		const originals = await dream([ASR_SERVER, ASR_TRIALS], `MERGE\nasr-server design and load tests\n${merged}`)
		const kept = await read(ASR_SERVER)
		expect(kept).toContain("description: asr-server design and load tests\n")
		expect(kept).toContain(`${merged}\n\nMerged from ${ASR_TRIALS.file.replace(/\.md$/, "")} on `)
		expect(await index()).toContain(
			`- [${ASR_SERVER.file}](${ASR_SERVER.file}) - asr-server design and load tests\n`,
		)
		expect(await index()).not.toContain(ASR_TRIALS.file)
		expect((await archived()).sort()).toEqual(originals.sort())
	})

	it.each([
		{
			name: "one line of the shorter note",
			body: `${ASR_SERVER.body}\n${ASR_TRIALS.body.split("\n").slice(1).join("\n")}`,
		},
		{ name: "most of both notes", body: "One ASR server with load tests." },
	])("a MERGE that loses $name is refused", async ({ body }) => {
		const originals = await dream([ASR_SERVER, ASR_TRIALS], `MERGE\nasr-server\n${body}`)
		expect([await read(ASR_SERVER), await read(ASR_TRIALS)]).toEqual(originals)
		expect(await archived()).toEqual([])
	})

	it("a long note reaches the model whole and can be merged", async () => {
		// As long as the longest real note (about 35,000 characters).
		const trials = {
			...ASR_TRIALS,
			body: `${ASR_TRIALS.body}\n`.repeat(Math.ceil(35_000 / ASR_TRIALS.body.length)),
		}
		const merged = `${ASR_SERVER.body}\n${trials.body}`
		await writeNotes(memDir, [ASR_SERVER, trials, ...FILLERS])
		const query = answering(`MERGE\nasr-server\n${merged}`)
		await consolidateMemories(memDir, query, signal)

		const [[, user]] = pairQuestions(query)
		expect(user).toContain(trials.body.trimEnd())
		expect(await read(ASR_SERVER)).toContain(merged)
	})

	it("a CONFLICT of SCOPE PART dates the old statement in both notes and keeps the older one", async () => {
		// OLD copied without its markdown marks still counts as copied.
		const plainOld = OLD_RELEASE.replace(/`/g, "")
		const originals = await dream(
			[CHANGESETS_OLD, CHANGESETS_NEW],
			conflict("PART", plainOld, NEW_RELEASE, "2026-10-25"),
		)

		const older = await read(CHANGESETS_OLD)
		expect(older).toContain(
			`---\n\n> Superseded on 2026-10-25: "${plainOld}" held until then. Since then: "${NEW_RELEASE}" (see [[project-unified-release-system]]).\n\nThe repo uses`,
		)
		const suffix = " (partly superseded 2026-10-25, see project-unified-release-system)"
		expect(older).toContain(`description: ${CHANGESETS_OLD.description}${suffix}\n`)
		expect(await index()).toContain(`(${CHANGESETS_OLD.file}) - ${CHANGESETS_OLD.description}${suffix}\n`)
		expect(await read(CHANGESETS_NEW)).toContain(
			`\nHistory: until 2026-10-25 "${plainOld}" ([[project_changesets_reset]]).\n`,
		)
		expect((await archived()).sort()).toEqual(originals.sort())
		// The notes keep their age: the drift check reads the note's day from the mtime.
		expect((await fs.stat(path.join(memDir, CHANGESETS_OLD.file))).mtime.toISOString().slice(0, 10)).toBe(
			CHANGESETS_OLD.mtime,
		)
	})

	it("a CONFLICT of SCOPE WHOLE archives the older note with the reason on its first line", async () => {
		const old = "VS Code writes ONE section, `vscode`, and the user's own keys win."
		const newer = "The CLI `models` and `modes` keys are removed entirely; the `vscode` section is gone."
		await dream([CLI_MIRROR_OLD, CLI_MIRROR_NEW], conflict("WHOLE", old, newer, "2026-11-25"))

		await expect(read(CLI_MIRROR_OLD)).rejects.toThrow()
		expect(await index()).not.toContain(CLI_MIRROR_OLD.file)
		const archivedOld = (await archived()).find((t) => t.includes("> Outdated"))
		expect(archivedOld).toContain(
			`---\n\n> Outdated since 2026-11-25: replaced by [[project_cli_settings_one_file]]. "${old}" held until then; since then: "${newer}".\n\nOn 2026-11-25`,
		)
		expect(await read(CLI_MIRROR_NEW)).toContain(
			`History: until 2026-11-25 "${old}" ([[project_cli_vscode_section_mirror]] (archived)).\n`,
		)
	})

	it("a SINCE the newer note does not state becomes an upper bound, written after the drift line", async () => {
		const drift = "> Checked against main on 2026-10-25 (note from 2026-08-26): `src/CHANGELOG.md` is gone."
		const older = { ...CHANGESETS_OLD, body: `${drift}\n\n${CHANGESETS_OLD.body}` }
		await dream([older, CHANGESETS_NEW], conflict("PART", OLD_RELEASE, NEW_RELEASE, "2026-10-01"))
		expect(await read(CHANGESETS_OLD)).toContain(`---\n\n${drift}\n> Superseded no later than 2026-10-25: `)
		expect(await read(CHANGESETS_NEW)).toContain('History: until no later than 2026-10-25 "')
	})

	it.each([
		{
			name: "a rephrased OLD",
			old: "The changeset:version script copied the changelog back and forth.",
			newer: NEW_RELEASE,
		},
		{
			name: "a NEW from the older note",
			old: OLD_RELEASE,
			newer: "On 2026-08-26 versioning was reset to `1.0.0` as a new tool.",
		},
	])("a CONFLICT with $name writes nothing", async ({ old, newer }) => {
		const originals = await dream([CHANGESETS_OLD, CHANGESETS_NEW], conflict("PART", old, newer, "2026-10-25"))
		expect([await read(CHANGESETS_OLD), await read(CHANGESETS_NEW)]).toEqual(originals)
		expect(await archived()).toEqual([])
	})

	it("a CONFLICT the narrow question does not confirm writes nothing and is not asked again", async () => {
		const originals = await dream(
			[CHANGESETS_OLD, CHANGESETS_NEW],
			conflict("PART", OLD_RELEASE, NEW_RELEASE, "2026-10-25"),
			"<think>B adds detail</think>\nNO",
		)
		expect([await read(CHANGESETS_OLD), await read(CHANGESETS_NEW)]).toEqual(originals)
		const again = answering("KEEP")
		await consolidateMemories(memDir, again, signal)
		expect(pairQuestions(again)).toEqual([])
	})

	it("asks the narrow question with both sentences and what their notes are about", async () => {
		const query = answering(conflict("PART", OLD_RELEASE, NEW_RELEASE, "2026-10-25"))
		await writeNotes(memDir, [CHANGESETS_OLD, CHANGESETS_NEW, ...FILLERS])
		await consolidateMemories(memDir, query, signal)
		const [, user] = query.mock.calls.find(([system]) => system === CONFLICT_CONFIRM_PROMPT)!
		expect(user).toBe(
			`A (from a note about: ${CHANGESETS_OLD.description}):\n${OLD_RELEASE}\n\n` +
				`B (from a later note about: ${CHANGESETS_NEW.description}):\n${NEW_RELEASE}`,
		)
	})

	it("an answer it cannot read writes nothing and the pair is asked again next run", async () => {
		const originals = await dream([CHANGESETS_OLD, CHANGESETS_NEW], "")
		expect([await read(CHANGESETS_OLD), await read(CHANGESETS_NEW)]).toEqual(originals)
		const again = answering("KEEP")
		await consolidateMemories(memDir, again, signal)
		expect(pairQuestions(again)).toHaveLength(1)
	})

	it("links a note whose name is a title by its file name", async () => {
		const titled = { ...CHANGESETS_NEW, name: "Unified release system (one version)" }
		await dream([CHANGESETS_OLD, titled], conflict("PART", OLD_RELEASE, NEW_RELEASE, "2026-10-25"))
		expect(await read(CHANGESETS_OLD)).toContain(`(see [[${CHANGESETS_NEW.file.replace(/\.md$/, "")}]])`)
	})

	it("a DROP of a note with facts the other lacks is refused", async () => {
		const originals = await dream([CHANGESETS_OLD, CHANGESETS_NEW], "DROP 2")
		expect([await read(CHANGESETS_OLD), await read(CHANGESETS_NEW)]).toEqual(originals)
		expect(await archived()).toEqual([])
	})

	it.each([
		{ kind: "MERGE", pair: [ASR_SERVER, ASR_TRIALS], answer: `MERGE\nasr\n${ASR_SERVER.body}\n${ASR_TRIALS.body}` },
		{
			kind: "DROP",
			pair: [FILLERS[0], { ...FILLERS[0], file: "project_copy.md", mtime: "2026-11-01" }],
			answer: "DROP 2",
		},
		{
			kind: "CONFLICT",
			pair: [CHANGESETS_OLD, CHANGESETS_NEW],
			answer: conflict("PART", OLD_RELEASE, NEW_RELEASE, "2026-10-25"),
		},
	] as Array<{ kind: string; pair: [FixtureNote, FixtureNote]; answer: string }>)(
		"a $kind is not written over text an extraction added while the model read the notes",
		async ({ pair, answer }) => {
			await writeNotes(memDir, [...pair, ...FILLERS.filter((f) => f.file !== pair[0].file)])
			const update = "\n\nUpdate 2026-12-01: added meanwhile.\n"
			const query = vi.fn(async (system: string) => {
				if (system === CONFLICT_CONFIRM_PROMPT) return "YES"
				await fs.appendFile(path.join(memDir, pair[1].file), update)
				return answer
			})
			await consolidateMemories(memDir, query, signal)
			expect(await read(pair[1])).toContain(update)
			expect(await archived()).toEqual([])
			// Asked again next run, with the new text.
			const again = answering("KEEP")
			await consolidateMemories(memDir, again, signal)
			expect(pairQuestions(again)).toHaveLength(1)
		},
	)

	it("a settled conflict is not asked again, even without the remembered answers", async () => {
		await dream([CHANGESETS_OLD, CHANGESETS_NEW], conflict("PART", OLD_RELEASE, NEW_RELEASE, "2026-10-25"))
		await fs.rm(path.join(memDir, PAIR_STATE_FILE), { force: true })
		const again = answering("KEEP")
		await consolidateMemories(memDir, again, signal)
		expect(again).not.toHaveBeenCalled()
	})
})

describe("dream run summary", () => {
	it("logs one line with the count of every kind of answer", async () => {
		const memDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-summary-"))
		try {
			const tableauCopy = { ...FILLERS[0], file: "project_tableau_reporting_copy.md", mtime: "2026-09-08" }
			await writeNotes(memDir, [
				CHANGESETS_OLD,
				CHANGESETS_NEW,
				CLI_MIRROR_OLD,
				CLI_MIRROR_NEW,
				ASR_SERVER,
				ASR_TRIALS,
			])
			await writeNotes(memDir, [tableauCopy])
			await writeNotes(memDir, ONE_PAIR_STORE)
			const answers: Record<string, string> = {
				[ASR_SERVER.file]: `MERGE\nasr\n${ASR_SERVER.body}\n${ASR_TRIALS.body}`,
				[CLI_MIRROR_OLD.file]: conflict(
					"WHOLE",
					"VS Code writes ONE section, `vscode`, and the user's own keys win.",
					"The CLI `models` and `modes` keys are removed entirely; the `vscode` section is gone.",
					"2026-11-25",
				),
				[FILLERS[0].file]: "DROP 2",
				"feedback_pnpm_only.md": "MERGE\npnpm\nUse pnpm.",
				[CHANGESETS_OLD.file]: "",
			}
			const query = vi.fn(async (system: string, user: string) =>
				system === CONFLICT_CONFIRM_PROMPT ? "YES" : (answers[/File 1: (\S+)/.exec(user)?.[1] ?? ""] ?? "KEEP"),
			)
			const info = vi.spyOn(logger, "info")
			await consolidateMemories(memDir, query, new AbortController().signal)
			expect(info).toHaveBeenCalledWith(
				`[memory] autoDream ${memDir}: drift 0, claims 0, pairs found 5, asked 5, keep 0, drop 1, merge 1, conflict 1 (whole 1), refused 1, unanswered 1`,
			)
			info.mockRestore()
		} finally {
			await fs.rm(memDir, { recursive: true, force: true })
		}
	})
})
