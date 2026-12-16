import workerpool from "workerpool"

import { fitGif } from "../core/images/gifStills"
import { scaleImage } from "../core/images/scaleImage"

workerpool.worker({ fitImage: scaleImage, fitGif })
