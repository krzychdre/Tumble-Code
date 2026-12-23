/**
 * Advisories accepted on purpose by the dependency-audit gate
 * (`scripts/audit-gate.mjs`). Every entry says why the advisory does not reach
 * shipped code, which refactor item removes it, and when it must be looked at
 * again: after `expires` the gate fails until the entry is renewed or the
 * dependency is gone. `via` is the dependency chain the reason covers (a
 * "parent>child" segment of the audit path); the advisory reaching the tree
 * any other way fails the gate.
 *
 * Only high and critical advisories fail the gate, so only they need an entry.
 */
export const allowlist = [
	{
		id: "GHSA-mrhx-c7xc-m3w5",
		module: "zod",
		via: "@lmstudio/sdk",
		reason: "Only the zod 3 copy of @lmstudio/sdk is affected; it validates the replies of the user's own LM Studio server when listing and loading models (src/api/providers/fetchers/lmstudio.ts). No zod 3 release is patched and @lmstudio/sdk 2.1.0 (latest on 2026-12-21) still requires zod 3.",
		removedBy: "an @lmstudio/sdk release that accepts zod 4 (then drop the @lmstudio/sdk>zod override too)",
		expires: "2027-03-31",
	},
	{
		id: "GHSA-2756-j7rr-9464",
		module: "unzipper",
		via: "exceljs",
		reason: "The Zip Slip is in unzipper's Extract, which writes archive entries to disk. exceljs requires unzipper only for Parse in its streaming WorkbookReader; our xlsx text extraction (src/integrations/misc/extract-text-from-xlsx.ts) uses workbook.xlsx.readFile and workbook.xlsx.load, and nothing calls Extract. exceljs 4.4.0 pins unzipper ^0.10.11, and the patched 0.12.5 does not bundle (it requires @aws-sdk/client-s3).",
		removedBy: "an exceljs release that accepts unzipper 0.12.5+, or replacing exceljs",
		expires: "2027-03-31",
	},
]
