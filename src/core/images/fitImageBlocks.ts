import type { Anthropic } from "@anthropic-ai/sdk"

import { logger } from "../../utils/logging"
import { type FitOutcome, fitImageForModel } from "./fitImageForModel"
import type { ImageLimits } from "./imageFitRules"

type Block = { type: string }

/** Whether `content` holds a top-level image block (images never sit inside a tool_result). */
export function hasImageBlock(content: string | readonly Block[]): boolean {
	return Array.isArray(content) && content.some((block) => block.type === "image")
}

/**
 * `content` with each top-level image block fitted to `limits`
 * (fitImageForModel): its MIME type from its bytes, an animated GIF as still
 * frames, scaled into the limits. An image that cannot be sent becomes a text
 * block saying why, so the request is not refused for it on every later turn.
 * The blocks are fitted in parallel; the worker pool queues them.
 */
export async function fitImageBlocks<T extends Block>(content: T[], limits: ImageLimits): Promise<T[]> {
	const fitted = await Promise.all(content.map((block) => fitImageBlock(block, limits)))
	return fitted.flat() as T[]
}

async function fitImageBlock(block: Block, limits: ImageLimits): Promise<Block[]> {
	const image = block as unknown as Anthropic.ImageBlockParam
	if (image.type !== "image" || image.source.type !== "base64") {
		return [block]
	}
	let outcome: FitOutcome
	try {
		outcome = await fitImageForModel(image.source.data, limits)
	} catch (error) {
		// The worker failed (crashed, ran out of memory): the image stays as it is for a later fit.
		logger.warn("[fitImageBlocks] An image in the task history was not fitted to the model:", error)
		return [block]
	}
	if ("refused" in outcome) {
		return [{ type: "text", text: `[An image was not sent to the model: ${outcome.refused}.]` } as Block]
	}
	const blocks: Block[] = []
	if (outcome.animatedFrames) {
		blocks.push({
			type: "text",
			text:
				outcome.images.length === 2
					? `[An animated GIF with ${outcome.animatedFrames} frames. The two images that follow are its first and last frames.]`
					: `[An animated GIF with ${outcome.animatedFrames} frames. The image that follows is its first frame.]`,
		} as Block)
	}
	for (const { mime, data } of outcome.images) {
		const unchanged = data === image.source.data && mime === image.source.media_type
		blocks.push(
			unchanged
				? block
				: ({
						...image,
						source: { type: "base64", media_type: mime as Anthropic.Base64ImageSource["media_type"], data },
					} as Block),
		)
	}
	return blocks
}
