import { PlanReviewPanel } from "../PlanReviewPanel"

describe("PlanReviewPanel lastReviewedContent LRU cap", () => {
	beforeEach(() => {
		;(PlanReviewPanel as any).lastReviewedContent.clear()
	})

	it("evicts the least recently used entry beyond 20 entries", () => {
		for (let i = 0; i < 20; i++) {
			PlanReviewPanel.seedBaseline(`/plan/${i}.md`, `content-${i}`)
		}
		const map: Map<string, string> = (PlanReviewPanel as any).lastReviewedContent
		expect(map.size).toBe(20)

		// Touch entry 0 so entry 1 becomes the oldest.
		expect((PlanReviewPanel as any).getLastReviewedContent("/plan/0.md")).toBe("content-0")

		// Adding entry 20 should evict entry 1, not entry 0.
		PlanReviewPanel.seedBaseline("/plan/20.md", "content-20")
		expect(map.size).toBe(20)
		expect(map.has("/plan/1.md")).toBe(false)
		expect(map.has("/plan/0.md")).toBe(true)
		expect(map.has("/plan/20.md")).toBe(true)
	})
})
