---
"tumble-code": patch
---

Fixed: **Mislabelled images and animated GIFs no longer break a task.** An image file is now sent as the format its content says, so a `.png` that is really a JPEG works, and a file with an image name that holds no image is refused with a clear message instead of failing every request; an animated GIF goes to the model as its first and last frames, since providers reject animated images.
