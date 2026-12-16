export interface ImageHeader {
	mime: string
	width: number
	height: number
}

/**
 * The format and pixel size an image file's header states, whatever the file
 * is called, or undefined for any other format. Only the header is read, so a
 * size can be checked before the image is decoded.
 */
export function imageFileSize(bytes: Uint8Array): ImageHeader | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length))

	// PNG: signature, then the IHDR chunk with width and height.
	if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) {
		return { mime: "image/png", width: view.getUint32(16), height: view.getUint32(20) }
	}

	// GIF: "GIF87a"/"GIF89a", then little-endian width and height.
	if (bytes.length >= 10 && ascii(0, 4) === "GIF8") {
		return { mime: "image/gif", width: view.getUint16(6, true), height: view.getUint16(8, true) }
	}

	// BMP: "BM", then a BITMAPINFOHEADER with signed width and height (negative height: rows top-down).
	if (bytes.length >= 26 && ascii(0, 2) === "BM") {
		return {
			mime: "image/bmp",
			width: Math.abs(view.getInt32(18, true)),
			height: Math.abs(view.getInt32(22, true)),
		}
	}

	// WebP: a RIFF container whose first chunk says how the size is stored.
	if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
		const chunk = ascii(12, 4)
		if (chunk === "VP8 ") {
			return {
				mime: "image/webp",
				width: view.getUint16(26, true) & 0x3fff,
				height: view.getUint16(28, true) & 0x3fff,
			}
		}
		if (chunk === "VP8L") {
			const bits = view.getUint32(21, true)
			return { mime: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
		}
		if (chunk === "VP8X") {
			const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
			const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
			return { mime: "image/webp", width, height }
		}
		return undefined
	}

	// JPEG: walk the segments up to a start-of-frame marker, which holds the size.
	if (bytes.length >= 4 && view.getUint16(0) === 0xffd8) {
		let offset = 2
		while (offset + 9 < bytes.length) {
			if (bytes[offset] !== 0xff) {
				return undefined
			}
			const marker = bytes[offset + 1]!
			const length = view.getUint16(offset + 2)
			// SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC).
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return { mime: "image/jpeg", height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) }
			}
			offset += 2 + length
		}
	}

	return undefined
}
