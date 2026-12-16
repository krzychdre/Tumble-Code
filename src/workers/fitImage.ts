import workerpool from "workerpool"

import { scaleImage } from "../core/images/scaleImage"

workerpool.worker({ fitImage: scaleImage })
