---
"tumble-code": patch
---

Fixed: **Large images reach the model.** An image larger than the model takes, pasted or read from a file, is now scaled down to fit instead of failing every later request of the task (the "Max image file size" setting is now the largest image sent), and read_file can read part of a scaled image at full resolution. When a local server refuses an image, Tumble learns its limit and sends the request again at once.
