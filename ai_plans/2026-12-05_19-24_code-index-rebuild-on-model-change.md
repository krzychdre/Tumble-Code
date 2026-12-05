# Code index: rebuild after an embedding model change

**Status:** done, branch `fix/code-index-rebuild-on-model-change` (worktree `/tmp/roo-wt-embed-1205`), stacked on
`feat/gemini-embedding-2`.
**Owner decision (2026-12-05):** the index records which model wrote its vectors; when another model becomes the
embedder, the vectors of the old model are deleted and the workspace is indexed again.

## Problem

Switching to another embedding model of the same dimension (for example OpenRouter `openai/text-embedding-3-large` to
`google/gemini-embedding-001`, both 3072) kept the Qdrant collection and the file hash cache:

- `config-manager.ts` restarted indexing on a model change only when the dimension or the document prefix differed
  (`_haveStoredVectorsChanged`), so the running service kept the old embedder.
- `QdrantVectorStore.initialize` rebuilt a same-size collection only when its `document_prefix` marker differed.

After a restart the new model embedded only changed files and search compared query vectors of one model with code
vectors of another. Two models place the same text in unrelated coordinates, so the scores of such a mixed index
mean nothing.

## Fix

- `QdrantVectorStoreOptions.embeddingModel` (`<provider>:<model id>`, built in `service-factory.ts` from the resolved
  model id, the default model included). `writeIndexingMarker` stores it on the metadata point as `embedding_model`
  next to `document_prefix`.
- `_recreateCollectionIfEmbeddingChanged` (was `_recreateCollectionIfDocumentPrefixChanged`) reads both markers and
  rebuilds a non-empty same-size collection when the model or the prefix differs. A rebuilt collection is reported as
  created, so the orchestrator clears the hash cache and runs a full scan.
- A marker without `embedding_model` (indexes written before this change) counts as the current model's, so upgrading
  does not force a reindex everywhere; the next marker write records the model. An unreadable marker keeps the
  collection, as before.
- `doesConfigChangeRequireRestart` restarts on any change of the resolved model id. Provider changes already
  restarted, and a collection of another dimension was already rebuilt. `_haveStoredVectorsChanged` is gone.

## Behaviour notes

- Any model change now costs a full reindex, also between models that would give the same vectors (an Ollama tag
  spelled differently, the same OpenAI model through `openai` and `openai-compatible`). Mixing is worse than paying
  for one reindex.
- An index that was already mixed before this change, or a model switch made while upgrading, carries no marker of
  the old model and is not detected. Clearing the index in the settings rebuilds it.

## Tests

- `qdrant-client.spec.ts`: a marker of another model with the same prefix is rebuilt, one of the current model is
  kept, the legacy cases (no `embedding_model`) keep their outcomes; the marker write carries `embedding_model`.
- `config-manager.spec.ts`: a change to a model of the same dimension restarts. The cases for a prefix model, another
  dimension and an unknown dimension ran through the same comparison and were dropped.
- `service-factory.spec.ts`: each store row names its embedder, the default model of a profile without a model id
  included.

Mutations (each red, then restored): model marker ignored in the comparison (1), marker written without
`embedding_model` (1), a legacy marker read as another model (4), no restart on a model change (1), the factory using
the raw model id instead of the resolved one (1).
