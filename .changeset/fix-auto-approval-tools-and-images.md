---
"tumble-code": patch
---

Fixed: **Hardened auto-approval, tool safety, file listing, image decoding, code indexing, and OAuth handling.** Tightened command-wrapper deny-list checks, prevented self-move deletion and premature reads/directory creation in edit and search tools, fixed `.gitignore` handling for workspaces inside hidden parent directories, bounded GIF `disposal=3` memory usage, fixed multi-batch reindexing and error handling in code indexing, and hardened OAuth callback, skills frontmatter, and terminal output handling.
