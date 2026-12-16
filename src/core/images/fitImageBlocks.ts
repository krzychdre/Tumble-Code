import type { Anthropic } from "@anthropic-ai/sdk"

import { fitImageForModel } from "./fitImageForModel"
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
 */
export async function fitImageBlocks<T extends Block>(content: T[], limits: ImageLimits): Promise<T[]> {
	const fitted: Block[] = []
	for (const block of content) {
		const image = block as unknown as Anthropic.ImageBlockParam
		if (image.type !== "image" || image.source.type !== "base64") {
			fitted.push(block)
			continue
		}
		const outcome = await fitImageForModel(image.source.data, limits)
		if ("refused" in outcome) {
			fitted.push({ type: "text", text: `[An image was not sent to the model: ${outcome.refused}.]` } as Block)
			continue
		}
		if (outcome.animatedFrames) {
			fitted.push({
				type: "text",
				text:
					outcome.images.length === 2
						? `[An animated GIF with ${outcome.animatedFrames} frames. The two images that follow are its first and last frames.]`
						: `[An animated GIF with ${outcome.animatedFrames} frames. The image that follows is its first frame.]`,
			} as Block)
		}
		for (const { mime, data } of outcome.images) {
			const unchanged = data === image.source.data && mime === image.source.media_type
			fitted.push(
				unchanged
					? block
					: ({
							...image,
							source: {
								type: "base64",
								media_type: mime as Anthropic.Base64ImageSource["media_type"],
								data,
							},
						} as Block),
			)
		}
	}
	return fitted as T[]
}
