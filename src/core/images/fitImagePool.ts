import workerpool from "workerpool"

import type { FitGifRequest, FitGifResponse, FitImageRequest, FittedImage } from "./imageFitRules"

let pool: workerpool.Pool | undefined

// Decoding on the extension host's thread would freeze it.
function fitImagePool(): workerpool.Pool {
	pool ??= workerpool.pool(__dirname + "/workers/fitImage.js", { maxWorkers: 2, maxQueueSize: 16 })
	return pool
}

/** Runs scaleImage in the fitImage worker. */
export async function runFitImageWorker(request: FitImageRequest): Promise<FittedImage> {
	return fitImagePool().exec("fitImage", [request])
}

/** Runs fitGif in the fitImage worker. */
export async function runFitGifWorker(request: FitGifRequest): Promise<FitGifResponse> {
	return fitImagePool().exec("fitGif", [request])
}

/** Terminates the fitImage worker pool if one has been created. */
export async function terminateFitImagePool(): Promise<void> {
	const current = pool
	pool = undefined
	if (current) {
		await current.terminate(true)
	}
}
