// vitest's __dirname is the source folder, where no built worker exists: the worker's functions run inline.
import { fitGif } from "../gifStills"
import { scaleImage } from "../scaleImage"

export const runFitImageWorker = vi.fn(scaleImage)
export const runFitGifWorker = vi.fn(fitGif)
