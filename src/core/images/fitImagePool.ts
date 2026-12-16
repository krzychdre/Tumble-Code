import workerpool from "workerpool"

import type { FitImageRequest, FitImageResponse } from "./imageFitRules"

let pool: workerpool.Pool | undefined

/** Runs scaleImage in the fitImage worker; decoding on the extension host's thread would freeze it. */
export async function runFitImageWorker(request: FitImageRequest): Promise<FitImageResponse> {
	pool ??= workerpool.pool(__dirname + "/workers/fitImage.js", { maxWorkers: 2 })
	return pool.exec("fitImage", [request])
}
