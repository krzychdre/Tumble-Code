import fs from "fs/promises"
import os from "os"
import path from "path"

import { consolidateMemories } from "../autoDream"
import { PAIR_STATE_FILE, findDreamCandidates, loadDreamNotes } from "../dreamCandidates"
import { scanMemoryFiles } from "../memoryScan"
import {
	ASR_SERVER,
	ASR_TRIALS,
	CHANGESETS_NEW,
	CHANGESETS_OLD,
	CLI_MIRROR_NEW,
	CLI_MIRROR_OLD,
	FILLERS,
	REAL_PAIRS_STORE,
	type FixtureNote,
	writeNotes,
} from "./dreamFixtures"

describe("dream candidates", () => {
	const signal = new AbortController().signal
	let memDir: string

	beforeEach(async () => {
		memDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-candidates-"))
	})

	afterEach(async () => {
		await fs.rm(memDir, { recursive: true, force: true })
	})

	async function candidates() {
		const notes = await loadDreamNotes(await scanMemoryFiles(memDir))
		return findDreamCandidates(notes, () => false).map(([a, b]) => [a.header.filename, b.header.filename])
	}

	it("pairs the notes of one topic by their whole text, older note first", async () => {
		await writeNotes(memDir, REAL_PAIRS_STORE)
		expect((await candidates()).sort()).toEqual(
			[
				[ASR_SERVER.file, ASR_TRIALS.file],
				[CHANGESETS_OLD.file, CHANGESETS_NEW.file],
				[CLI_MIRROR_OLD.file, CLI_MIRROR_NEW.file],
			].sort(),
		)
	})

	it.each([
		{ name: "a later mtime", extra: "" },
		{
			name: "the drift check's date",
			extra: "\n> Checked against main on 2026-11-20 (note from 2026-08-26): gone.",
		},
		{ name: "a date after its mtime", extra: "\nThe next reset is planned for 2026-12-01." },
	])("orders by the date a note states, not by $name", async ({ extra }) => {
		// The older note was touched last (an Update line, the drift check).
		const older = { ...CHANGESETS_OLD, mtime: "2026-11-20", body: CHANGESETS_OLD.body + extra }
		await writeNotes(memDir, [older, CHANGESETS_NEW, ...FILLERS])
		expect(await candidates()).toEqual([[CHANGESETS_OLD.file, CHANGESETS_NEW.file]])
	})

	const STATUS_ONLY = "MERGED to main via squash #1055, branch pushed, live and deployed on 2026-10-24."

	it.each<{ name: string; a: Partial<FixtureNote>; b: Partial<FixtureNote> }>([
		{ name: "notes of different types", a: {}, b: { type: "feedback", file: "feedback_release.md" } },
		{
			name: "notes sharing only status words and numbers",
			a: { file: "project_alpha.md", description: "Alpha", body: STATUS_ONLY },
			b: { file: "project_beta.md", description: "Beta", body: STATUS_ONLY },
		},
		{
			name: "short notes sharing one common word",
			a: { file: "project_alpha.md", description: "Alpha", body: "Release of zebra quasar firmware." },
			b: { file: "project_beta.md", description: "Beta", body: "Release of walrus pulsar plugin." },
		},
	])("does not pair $name", async ({ a, b }) => {
		await writeNotes(memDir, [{ ...CHANGESETS_OLD, ...a }, { ...CHANGESETS_NEW, ...b }, ...FILLERS])
		expect(await candidates()).toEqual([])
		// Nothing asked, nothing to remember: no state file appears.
		await consolidateMemories(memDir, vi.fn(), signal)
		await expect(fs.access(path.join(memDir, PAIR_STATE_FILE))).rejects.toThrow()
	})

	it("puts each note in one pair only", async () => {
		const copy = { ...CHANGESETS_NEW, file: "project_release_copy.md", mtime: "2026-10-30" }
		await writeNotes(memDir, [CHANGESETS_OLD, CHANGESETS_NEW, copy, ...FILLERS])
		const pairs = await candidates()
		expect(pairs).toHaveLength(1)
	})

	describe("remembered answers", () => {
		const keep = () => vi.fn(async () => "KEEP")

		async function run(query: ReturnType<typeof keep>) {
			await consolidateMemories(memDir, query, signal)
			return query.mock.calls.length
		}

		async function rememberedFiles(): Promise<string[]> {
			const { checks } = JSON.parse(await fs.readFile(path.join(memDir, PAIR_STATE_FILE), "utf-8"))
			return Object.values(checks as Record<string, { files: string[] }>).flatMap((e) => e.files)
		}

		it("does not ask a KEEP again until a note of the pair changes, and forgets deleted notes", async () => {
			await writeNotes(memDir, REAL_PAIRS_STORE)
			expect(await run(keep())).toBe(3)
			expect(await run(keep())).toBe(0)

			await fs.appendFile(path.join(memDir, ASR_TRIALS.file), "\nUpdate 2026-11-14: a second card.\n")
			expect(await run(keep())).toBe(1)
			expect((await rememberedFiles()).filter((f) => f === ASR_TRIALS.file)).toHaveLength(1)

			expect(await rememberedFiles()).toContain(CLI_MIRROR_NEW.file)
			await fs.rm(path.join(memDir, CLI_MIRROR_NEW.file))
			await run(keep())
			expect(await rememberedFiles()).not.toContain(CLI_MIRROR_NEW.file)
		})

		it("asks a KEEP again after 60 days but never a refusal of unchanged notes", async () => {
			await writeNotes(memDir, REAL_PAIRS_STORE)
			// A merge that loses most of both notes is refused.
			const answer = vi.fn(async (_s: string, user: string) =>
				user.includes(CHANGESETS_OLD.file) ? "MERGE\nRelease flow\nOne release." : "KEEP",
			)
			await consolidateMemories(memDir, answer, signal)
			expect(answer).toHaveBeenCalledTimes(3)

			vi.useFakeTimers({ toFake: ["Date"] })
			vi.setSystemTime(Date.now() + 61 * 86_400_000)
			try {
				expect(await run(keep())).toBe(2)
			} finally {
				vi.useRealTimers()
			}
		})

		it("reads every note of a store larger than the prompt manifest and keeps their index lines", async () => {
			// 200 newer notes push the changesets pair past the 200-note manifest cap.
			const newer: FixtureNote[] = Array.from({ length: 200 }, (_, i) => ({
				file: `project_filler_${i}.md`,
				type: "project",
				description: `Item${i}q`,
				body: `Term${i}z.`,
				mtime: "2026-11-28",
			}))
			const store = [CHANGESETS_OLD, CHANGESETS_NEW, ...newer]
			await writeNotes(memDir, store)
			await fs.writeFile(
				path.join(memDir, "MEMORY.md"),
				store.map((n) => `- [${n.file}](${n.file}) - ${n.description}`).join("\n") + "\n",
			)
			const answer = vi.fn(async (_system: string, _user: string) => "KEEP")

			await consolidateMemories(memDir, answer, signal)

			expect(answer.mock.calls.some(([, user]) => user.includes(CHANGESETS_OLD.file))).toBe(true)
			expect(await fs.readFile(path.join(memDir, "MEMORY.md"), "utf-8")).toContain(`](${CHANGESETS_OLD.file})`)
		})
	})
})
