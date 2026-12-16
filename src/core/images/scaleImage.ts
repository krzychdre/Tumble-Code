import { Jimp } from "jimp"

import {
	type FitImageRequest,
	type FitImageResponse,
	JPEG_QUALITY,
	base64Length,
	fitSize,
	fitsByteLimit,
} from "./imageFitRules"

type Encoded = "image/png" | "image/jpeg"

/**
 * Decodes an image, crops it to the region, scales it to the largest size
 * within the limits and encodes it: a JPEG stays JPEG, anything else becomes
 * PNG. An image over the byte limit is encoded as JPEG (transparent parts on
 * white), then made smaller until it fits. Runs in the fitImage worker only:
 * decoding takes seconds.
 */
export async function scaleImage({ data, sourceMime, limits, region }: FitImageRequest): Promise<FitImageResponse> {
	const image = await Jimp.read(Buffer.from(data, "base64"))
	if (region) {
		image.crop({ x: region.x, y: region.y, w: region.width, h: region.height })
	}
	let { width, height } = fitSize(image.bitmap.width, image.bitmap.height, limits)
	let mime: Encoded = sourceMime === "image/jpeg" ? "image/jpeg" : "image/png"
	for (;;) {
		const sized = image.clone()
		if (width !== image.bitmap.width || height !== image.bitmap.height) {
			sized.resize({ w: width, h: height })
		}
		// JPEG has no alpha: its encoder would keep the colour under transparent pixels, mostly black.
		const bytes =
			mime === "image/png"
				? await sized.getBuffer("image/png")
				: sourceMime === "image/jpeg"
					? await sized.getBuffer("image/jpeg", { quality: JPEG_QUALITY })
					: await new Jimp({ width, height, color: 0xffffffff })
							.composite(sized)
							.getBuffer("image/jpeg", { quality: JPEG_QUALITY })
		if (fitsByteLimit(bytes.length, limits)) {
			return { mime, data: bytes.toString("base64"), width, height }
		}
		if (mime === "image/png") {
			mime = "image/jpeg"
			continue
		}
		if (width === 1 && height === 1) {
			throw new Error(`not even a 1x1 image fits in ${limits.maxImageBytes} bytes`)
		}
		// JPEG size grows about with the area; 0.9 leaves room for that estimate's error.
		const shrink = Math.sqrt(limits.maxImageBytes! / base64Length(bytes.length)) * 0.9
		width = Math.max(1, Math.floor(width * shrink))
		height = Math.max(1, Math.floor(height * shrink))
	}
}
