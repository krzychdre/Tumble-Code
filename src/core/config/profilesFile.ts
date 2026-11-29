import os from "os"
import path from "path"

/** The settings file the extension and the CLI share; its `profiles` section is `@tumble-code/core`'s profiles. */
export const SETTINGS_PATH = path.join(os.homedir(), ".roo", "settings.json")
