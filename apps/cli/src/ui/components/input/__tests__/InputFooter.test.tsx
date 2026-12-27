import { render } from "ink-testing-library"

import InputFooter from "../InputFooter.js"
import type { Toast } from "../../../hooks/useToast.js"

describe("InputFooter", () => {
	describe("left hint priority", () => {
		it("renders the toast (colored) when present, overriding exitHint and default", () => {
			const toast: Toast = {
				id: "t1",
				message: "Saved successfully",
				type: "success",
				duration: 3000,
				createdAt: Date.now(),
			}
			const { lastFrame } = render(
				<InputFooter toast={toast} exitHint="Press ctrl+c again to exit" mode="code" model="gpt-5" />,
			)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("✓ Saved successfully")
			// exitHint and default hint are not shown when toast is present
			expect(frame).not.toContain("Press ctrl+c again to exit")
			expect(frame).not.toContain("? for shortcuts")
		})

		it("renders the exitHint when no toast is present, overriding default", () => {
			const { lastFrame } = render(<InputFooter exitHint="Press ctrl+c again to exit" />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("Press ctrl+c again to exit")
			expect(frame).not.toContain("? for shortcuts")
		})

		it("renders '? for shortcuts' when neither toast nor exitHint is present", () => {
			const { lastFrame } = render(<InputFooter />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("? for shortcuts")
		})

		it("renders warning toast with warning icon", () => {
			const toast: Toast = {
				id: "t2",
				message: "Context almost full",
				type: "warning",
				duration: 3000,
				createdAt: Date.now(),
			}
			const { lastFrame } = render(<InputFooter toast={toast} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("⚠ Context almost full")
		})

		it("renders error toast with error icon", () => {
			const toast: Toast = {
				id: "t3",
				message: "Something broke",
				type: "error",
				duration: 3000,
				createdAt: Date.now(),
			}
			const { lastFrame } = render(<InputFooter toast={toast} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("✗ Something broke")
		})

		it("renders info toast with info icon", () => {
			const toast: Toast = {
				id: "t4",
				message: "Switched mode",
				type: "info",
				duration: 3000,
				createdAt: Date.now(),
			}
			const { lastFrame } = render(<InputFooter toast={toast} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("ℹ Switched mode")
		})
	})

	describe("right side status", () => {
		it("renders mode · model · ctx% when all provided", () => {
			const { lastFrame } = render(<InputFooter mode="code" model="gpt-5" contextPercent={38} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("code")
			expect(frame).toContain("gpt-5")
			expect(frame).toContain("38%")
		})

		it.each(["allow", "ask"] as const)(
			"renders the permissions mode %s between mode and model",
			(permissionMode) => {
				const { lastFrame } = render(<InputFooter mode="code" permissionMode={permissionMode} model="gpt-5" />)
				expect(lastFrame()).toContain(`code · permissions: ${permissionMode} · gpt-5`)
			},
		)

		it("renders cost when > 0", () => {
			const { lastFrame } = render(<InputFooter cost={0.12} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("$0.12")
		})

		it("does not render cost when 0", () => {
			const { lastFrame } = render(<InputFooter cost={0} mode="code" model="gpt-5" />)
			const frame = lastFrame() ?? ""
			expect(frame).not.toContain("$0.00")
		})

		it("renders the context gauge next to the percentage", () => {
			const { lastFrame } = render(<InputFooter mode="code" model="gpt-5" contextPercent={38} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("████░░░░░░ 38%")
		})

		it("renders the tokens in the context out of the window next to the percentage", () => {
			const { lastFrame } = render(
				<InputFooter
					mode="code"
					model="GLM-5.3-NVFP4"
					contextPercent={38}
					contextTokens={99_600}
					contextWindow={262_144}
				/>,
			)
			expect(lastFrame()).toContain("████░░░░░░ 38% 99.6K/262K")
		})

		it("does not render ctx% when null", () => {
			const { lastFrame } = render(<InputFooter mode="code" model="gpt-5" contextPercent={null} />)
			const frame = lastFrame() ?? ""
			expect(frame).not.toContain("%")
			expect(frame).not.toContain("░")
		})

		it("renders ctx% text when >= 80 (warning color — text still present)", () => {
			const { lastFrame } = render(<InputFooter mode="code" model="gpt-5" contextPercent={85} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("85%")
		})

		it("renders full status line: mode · model · ctx% · cost", () => {
			const { lastFrame } = render(<InputFooter mode="ask" model="claude-4" contextPercent={50} cost={1.5} />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("ask")
			expect(frame).toContain("claude-4")
			expect(frame).toContain("50%")
			expect(frame).toContain("$1.50")
		})

		it("renders local inference metrics in place of cost when cost is absent or 0", () => {
			const info = { tokensIn: 1000, tokensOut: 126, cacheReads: 940, durationMs: 3600, ttftMs: 600 }
			const noCost = render(<InputFooter mode="code" model="local-llm" lastApiReqInfo={info} />).lastFrame() ?? ""
			expect(noCost).toContain("local-llm · 42 tok/s · 600ms · 94% cache")

			const zeroCost =
				render(<InputFooter mode="code" model="local-llm" cost={0} lastApiReqInfo={info} />).lastFrame() ?? ""
			expect(zeroCost).toContain("42 tok/s · 600ms · 94% cache")
			expect(zeroCost).not.toContain("$0.00")
		})

		it("prefers cost over local inference metrics when cost > 0", () => {
			const info = { tokensIn: 1000, tokensOut: 126, cacheReads: 940, durationMs: 3600, ttftMs: 600 }
			const frame =
				render(<InputFooter mode="code" model="gpt-5" cost={0.42} lastApiReqInfo={info} />).lastFrame() ?? ""
			expect(frame).toContain("$0.42")
			expect(frame).not.toContain("tok/s")
		})
	})

	describe("empty state", () => {
		it("renders only the default hint and no right status when no props given", () => {
			const { lastFrame } = render(<InputFooter />)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("? for shortcuts")
			expect(frame).not.toContain("%")
			expect(frame).not.toContain("$")
		})
	})

	// UI plan §4: the cloud session and remote-control bridge, with an offline marker.
	describe("cloud status", () => {
		it("shows nothing for a run that is not signed in to the cloud", () => {
			const { lastFrame } = render(
				<InputFooter mode="code" model="gpt-5" cloud={{ signedIn: false, remoteControl: "off" }} />,
			)
			expect(lastFrame() ?? "").not.toContain("cloud")
			expect(lastFrame() ?? "").not.toContain("offline")
		})

		it("shows a connected bridge", () => {
			const { lastFrame } = render(
				<InputFooter mode="code" cloud={{ signedIn: true, remoteControl: "connected" }} />,
			)
			expect(lastFrame()).toContain("● cloud")
		})

		it("shows a bridge that is still connecting", () => {
			const { lastFrame } = render(<InputFooter cloud={{ signedIn: true, remoteControl: "connecting" }} />)
			expect(lastFrame()).toContain("○ cloud connecting")
		})

		it("marks a signed-in run whose bridge is down as offline", () => {
			const { lastFrame } = render(
				<InputFooter mode="code" cloud={{ signedIn: true, remoteControl: "offline" }} />,
			)
			const frame = lastFrame() ?? ""
			expect(frame).toContain("○ cloud offline")
			// Before the mode, so it survives a narrow terminal cutting the model id.
			expect(frame.indexOf("offline")).toBeLessThan(frame.indexOf("code"))
		})

		it("shows the cloud session while the bridge has not started yet", () => {
			const { lastFrame } = render(<InputFooter cloud={{ signedIn: true, remoteControl: "off" }} />)
			expect(lastFrame()).toContain("○ cloud")
			expect(lastFrame()).not.toContain("offline")
		})
	})

	describe("code index status", () => {
		const status = (systemStatus: string, processedItems = 0, totalItems = 0) => ({
			systemStatus,
			processedItems,
			totalItems,
		})

		it.each([
			["Indexing", 3, 4, "◐ index 75%"],
			["Indexing", 0, 0, "◐ index"],
			["Indexed", 0, 0, "● index"],
			["Error", 0, 0, "✗ index"],
			["Stopping", 0, 0, "○ index stopping"],
		])("shows %s (%i of %i) as %s, first on the right", (systemStatus, processed, total, segment) => {
			const { lastFrame } = render(
				<InputFooter
					mode="code"
					cloud={{ signedIn: true, remoteControl: "connected" }}
					codeIndex={status(systemStatus, processed, total)}
				/>,
			)
			const frame = lastFrame() ?? ""
			expect(frame).toContain(segment)
			expect(frame.indexOf("index")).toBeLessThan(frame.indexOf("cloud"))
		})

		it("shows nothing while the index is off, not even a separator", () => {
			const off = render(<InputFooter mode="code" codeIndex={status("Standby")} />).lastFrame()
			expect(off).toBe(render(<InputFooter mode="code" />).lastFrame())
		})
	})
})
