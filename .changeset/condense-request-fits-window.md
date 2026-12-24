---
"tumble-code": patch
---

Fixed: **Condensing a very long conversation no longer fails because the summary request is too large.** The request now leaves out the old tool output that normal requests already leave out, and shortens the oldest remaining tool output when it still does not fit. The conversation gets its summary instead of being cut without one.
