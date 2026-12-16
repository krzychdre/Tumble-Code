import type OpenAI from "openai"
import { createReadFileTool } from "../read_file"

// Helper type to access function tools
type FunctionTool = OpenAI.Chat.ChatCompletionTool & { type: "function" }

// Helper to get function definition from tool
const getFunctionDef = (tool: OpenAI.Chat.ChatCompletionTool) => (tool as FunctionTool).function

describe("createReadFileTool", () => {
	describe("single-file-per-call documentation", () => {
		it("should indicate single-file-per-call and suggest parallel tool calls", () => {
			const tool = createReadFileTool()
			const description = getFunctionDef(tool).description

			expect(description).toContain("exactly one file per call")
			expect(description).toContain("multiple parallel read_file calls")
		})
	})

	describe("whole-file reads as the default", () => {
		it("should tell the model to omit offset and limit", () => {
			const tool = createReadFileTool()
			const description = getFunctionDef(tool).description

			expect(description).toContain("Omit offset and limit to read the whole file")
			expect(description).toContain("this is the default and what you should normally do")
		})

		it("should state the round-trip economics on the limit parameter itself", () => {
			const tool = createReadFileTool()
			const schema = getFunctionDef(tool).parameters as any

			// The schema description is what a weak model actually reads when filling in
			// arguments, so the economics have to live there, not only in the preamble.
			expect(schema.properties.limit.description).toContain("Omit it to read the whole file")
			expect(schema.properties.limit.description).toContain("another round trip")
			expect(schema.properties.offset.description).toContain("Omit it")
		})

		it("should forbid re-reading a file already in context", () => {
			const tool = createReadFileTool()
			const description = getFunctionDef(tool).description

			expect(description).toContain("Never re-read a file")
		})

		it("should show a batched multi-file example", () => {
			const tool = createReadFileTool()
			const description = getFunctionDef(tool).description

			expect(description).toContain("three files, all in ONE message")
		})

		it("should demote indentation mode to large files only", () => {
			const tool = createReadFileTool()
			const description = getFunctionDef(tool).description
			const schema = getFunctionDef(tool).parameters as any

			expect(description).not.toContain("PREFER indentation mode")
			expect(description).toContain("Use indentation mode only for files larger than 2000 lines")
			expect(schema.properties.mode.description).toContain("only for files larger than 2000 lines")
		})
	})

	describe("indentation mode", () => {
		it("should always include indentation mode in description", () => {
			const tool = createReadFileTool()
			const description = getFunctionDef(tool).description

			expect(description).toContain("indentation")
		})

		it("should always include indentation parameter in schema", () => {
			const tool = createReadFileTool()
			const schema = getFunctionDef(tool).parameters as any

			expect(schema.properties).toHaveProperty("indentation")
		})

		it("should include mode parameter in schema", () => {
			const tool = createReadFileTool()
			const schema = getFunctionDef(tool).parameters as any

			expect(schema.properties).toHaveProperty("mode")
			expect(schema.properties.mode.enum).toContain("slice")
			expect(schema.properties.mode.enum).toContain("indentation")
		})

		it("should include offset and limit parameters in schema", () => {
			const tool = createReadFileTool()
			const schema = getFunctionDef(tool).parameters as any

			expect(schema.properties).toHaveProperty("offset")
			expect(schema.properties).toHaveProperty("limit")
		})
	})

	describe("supportsImages option", () => {
		it("names only the image formats it can send, and offers image_region, for a model that takes images", () => {
			const tool = createReadFileTool({ supportsImages: true })
			const description = getFunctionDef(tool).description
			const schema = getFunctionDef(tool).parameters as any

			expect(description).toContain(
				"Returns image files (PNG, JPG, JPEG, GIF, BMP) as images for visual analysis",
			)
			expect(description).not.toMatch(/SVG|WEBP|ICO|AVIF/)
			expect(description).toContain("image_region: { x: 1200, y: 800, width: 640, height: 480 }")
			expect(schema.properties.image_region).toMatchObject({
				type: "object",
				required: ["x", "y", "width", "height"],
				additionalProperties: false,
			})
		})

		it.each([{ supportsImages: false }, {}])("says nothing of images for %j", (options) => {
			const tool = createReadFileTool(options)
			const description = getFunctionDef(tool).description

			expect(description).not.toContain("Returns image files")
			expect(description).not.toContain("image_region")
			expect((getFunctionDef(tool).parameters as any).properties).not.toHaveProperty("image_region")
			expect(description).toContain("may not handle other binary files properly")
		})

		it("should always include PDF and DOCX support in description", () => {
			const toolWithImages = createReadFileTool({ supportsImages: true })
			const toolWithoutImages = createReadFileTool({ supportsImages: false })

			expect(getFunctionDef(toolWithImages).description).toContain(
				"Supports text extraction from PDF and DOCX files",
			)
			expect(getFunctionDef(toolWithoutImages).description).toContain(
				"Supports text extraction from PDF and DOCX files",
			)
		})
	})

	describe("tool structure", () => {
		it("should have correct tool name", () => {
			const tool = createReadFileTool()

			expect(getFunctionDef(tool).name).toBe("read_file")
		})

		it("should be a function type tool", () => {
			const tool = createReadFileTool()

			expect(tool.type).toBe("function")
		})

		it("should have strict mode enabled", () => {
			const tool = createReadFileTool()

			expect(getFunctionDef(tool).strict).toBe(true)
		})

		it("should require path parameter", () => {
			const tool = createReadFileTool()
			const schema = getFunctionDef(tool).parameters as any

			expect(schema.required).toContain("path")
		})
	})
})
