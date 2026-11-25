// The example settings file (apps/cli/examples) must keep up with the settings the CLI reads.

import fs from "fs"
import path from "path"

import type { CliSettings } from "@/types/types.js"
import { readProfiles } from "@/lib/utils/provider-config.js"

const cliRoot = path.resolve(__dirname, "../../../..")
const example = JSON.parse(
	fs.readFileSync(path.join(cliRoot, "examples/settings.example.json"), "utf-8"),
) as CliSettings

/** The keys of the first column of every table in a markdown file, or of one section of it. */
function tableKeys(markdown: string): Set<string> {
	return new Set([...markdown.matchAll(/^\| `([A-Za-z]+)`/gm)].map((match) => match[1]!))
}

describe("settings.example.json", () => {
	it("has provider profiles the extension reads without skipping one", () => {
		const profiles = readProfiles(example.profiles)

		expect(profiles.problems).toEqual([])
		expect(profiles.list.map((profile) => profile.name)).toEqual(Object.keys(example.profiles!.list))
	})

	it("sets every key of the README's settings table", () => {
		const readme = fs.readFileSync(path.join(cliRoot, "README.md"), "utf-8")
		const section = readme.slice(readme.indexOf("## Settings File"), readme.indexOf("### Provider profiles"))

		expect([...tableKeys(section)].filter((key) => !(key in example))).toEqual([])
	})

	it("is explained key by key in examples/README.md", () => {
		const explained = tableKeys(fs.readFileSync(path.join(cliRoot, "examples/README.md"), "utf-8"))
		const profileKeys = Object.values(example.profiles!.list).flatMap((profile) => Object.keys(profile))

		expect([...explained].sort()).toEqual([...new Set([...Object.keys(example), ...profileKeys])].sort())
	})
})
