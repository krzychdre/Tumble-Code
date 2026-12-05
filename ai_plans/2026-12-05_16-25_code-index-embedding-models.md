# Code-index embedding models: catalog, Ollama names, Bedrock query input type

**Status:** done, branch `feat/code-index-embedding-models` (worktree `/tmp/roo-wt-embed-1205`), stacked on
`chore/provider-model-refresh-2026-12-05` (c50d89a8d).
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (audit of 2026-12-05, owner decisions),
`ai_plans/2026-12-05_<HH-MM>_gemini-embedding-2.md` (stacked follow-up: document prefixes, `gemini-embedding-2`,
EmbeddingGemma).
**Touched:** `src/shared/embeddingModels.ts`, `src/services/code-index/embedders/{base-http-embedder,bedrock,gemini,ollama}.ts`,
`src/services/code-index/interfaces/embedder.ts`, specs `src/shared/__tests__/embeddingModels.spec.ts`,
`src/services/code-index/embedders/__tests__/{bedrock,ollama}.spec.ts`.

## Problem

All sources fetched on 2026-12-05.

1. **OpenRouter `qwen/qwen3-embedding-0.6b` is not served.** It is missing from
   `https://openrouter.ai/api/v1/embeddings/models` (43 ids), and `/api/v1/models/qwen/qwen3-embedding-0.6b/endpoints`
   answers `"endpoints":[]`.
2. **Bedrock `amazon.titan-embed-image-v1`** reads few text tokens (docs.aws.amazon.com/bedrock/latest/userguide/
   titan-multiemb-models.html: "Max input text tokens - 256"); our code chunks are about 300 tokens. Owner decision:
   delete it.
3. **Gemini `text-embedding-004` was shut down.** ai.google.dev/gemini-api/docs/deprecations: "`text-embedding-004`
   April 9, 2024, January 14, 2026, `gemini-embedding-2`". It was still a key of the Gemini profile table, so the model
   picker (which lists the table keys) offered it. `GeminiEmbedder` already sends `gemini-embedding-001` in its place,
   so stored settings keep working; only the picker and the comments were wrong.
4. **Bedrock embedded search queries as documents.** `bedrock.ts` sent `embeddingPurpose: "GENERIC_INDEX"` (Nova) and
   `input_type: "search_document"` (Cohere) for every text, including the search query.
    - Nova (docs.aws.amazon.com/nova/latest/userguide/embeddings-schema.html): `"GENERIC_INDEX"` "Creates embeddings
      optimized for use as indexes in a vector data store"; `"TEXT_RETRIEVAL"` "Creates embeddings optimized for searching
      a repository containing only text embeddings". The field is `singleEmbeddingParams.embeddingPurpose`; `taskType`
      stays `"SINGLE_EMBEDDING"` ("Must be \"SINGLE_EMBEDDING\" for synchronous calls").
    - Cohere v4 (docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-embed-v4.html): "For search/RAG, embed
      your corpus with search_document and queries with search_query." Cohere v3 (model-parameters-embed-v3.html): "embed
      your corpus with the search_document type and embedded queries with type search_query type."
    - The Cohere v4 response comment claimed `{ embeddings: { float: [[...]] } }`. The v4 page: "If you requested a single
      embedding type (e.g., only float): `"embeddings": [[ ... ]]`"; the by-type object comes only for several types.
5. **Ollama model ids matched the table only exactly.** `nomic-embed-code` is not in the Ollama library
   (ollama.com/library/nomic-embed-code answers 404); people pull community copies such as `manutic/nomic-embed-code`,
   which then got no dimension and no query prefix. Ollama also names one model with `:latest` or a quantization tag
   (ollama.com/library/qwen3-embedding/tags: `qwen3-embedding:latest` and `:8b` share digest 64b933495768, as do `:4b`
   and `:4b-q4_K_M`; there are `:0.6b-fp16`, `:8b-q8_0` and so on). The sizes differ in dimension, so a size tag must
   keep its own entry.
6. **Two Ollama defaults.** `ollama.ts` defaulted to `nomic-embed-text:latest`, `getDefaultModelId("ollama")` to the
   first table key `nomic-embed-text` (through a fallback chain ending in `"unknown-default"`).
7. **New models (owner decision)**, each checked against its primary source:
    - Ollama `qwen3-embedding` (ollama.com/library/qwen3-embedding/tags: `:0.6b` 32K context, `:4b` and `:8b` 40K,
      `:latest` = `:8b`). Dimensions from huggingface.co/Qwen/Qwen3-Embedding-8B, "Qwen3 Embedding Series Model list":
      0.6B 1024, 4B 2560, 8B 4096. Query format from the same card: `f'Instruct: {task_description}\nQuery:{query}'`,
      "No need to add instruction for retrieval documents"; `config_sentence_transformers.json` of all three sizes:
      `"query": "Instruct: ...\nQuery:"`, `"document": ""`. The task text is Qwen's own instruction for coding
      questions (github.com/QwenLM/Qwen3-Embedding `evaluation/task_prompts.json`, CosQA, StackOverflowQA,
      CodeFeedbackST): "Given a question about coding, retrieval code or passage that can solve user's question". Works
      without a document prefix, so it belongs to this branch.
    - OpenRouter `mongodb/voyage-code-4` (the id in `/api/v1/embeddings/models`; `context_length` 32000).
      docs.voyageai.com/docs/embeddings: "`voyage-code-4` | 32,000 | 1024 (default), 256, 512, 2048". Voyage's
      `input_type` is optional ("When `input_type` is `None`, the embedding model directly converts the inputs"), so the
      model works without prefixes.
    - EmbeddingGemma moves to the stacked branch: its card (ai.google.dev/gemma/docs/embeddinggemma/model_card) embeds
      code blocks "using retrieval_document", i.e. with `title: none | text: `, which needs document-prefix support.

## Fix

- `embeddingModels.ts`: one lookup, `findModelProfile(provider, modelId)`, used by `getModelDimension`,
  `getModelScoreThreshold` and `getModelQueryPrefix`: the exact key, else a retired id's replacement
  (`RETIRED_EMBEDDING_MODELS`, data: `gemini: { "text-embedding-004": "gemini-embedding-001" }`), else for Ollama the
  key from `ollamaProfileKey()`: drop a `namespace/`, drop `:latest`, keep only the size part of a tag
  (`4b-q8_0` -> `4b`). An unknown size (`qwen3-embedding:2b`) or tag (`nomic-embed-text:v1.5`) gets no profile rather
  than the `:latest` one, so a user enters the dimension as before.
- `text-embedding-004` leaves the Gemini table (so the picker no longer lists it); `GeminiEmbedder` reads its
  replacement from the same `RETIRED_EMBEDDING_MODELS` instead of its own copy.
- Deleted `qwen/qwen3-embedding-0.6b` (OpenRouter) and `amazon.titan-embed-image-v1` (Bedrock). Added Ollama
  `qwen3-embedding` (`:latest`), `:0.6b`, `:4b`, `:8b` and OpenRouter `mongodb/voyage-code-4`. The Qwen query prefix
  also goes to the existing OpenRouter `qwen/qwen3-embedding-4b` and `-8b` (same model).
- `getDefaultModelId("ollama")` returns `"nomic-embed-text"`; `ollama.ts` uses it.
- `BaseHttpEmbedder.embedBatch(texts, model, inputType)`: the input type `createEmbeddings` already had (it chose the
  query prefix) now reaches the backend call. Bedrock maps it through two tables: Nova `GENERIC_INDEX` /
  `TEXT_RETRIEVAL`, Cohere `search_document` / `search_query`. Validation probes as a document. The Cohere v3 and v4
  responses are read the same way (`embeddings[0]`), as documented for one embedding type.

## Re-index implications

- None for the Bedrock change: stored vectors are documents and are embedded exactly as before; only queries change.
- None for the new query prefixes: only queries change. One edge: an index older than 2026-09-25 that never got the
  `document_prefix` marker since is assumed (`QdrantVectorStore` `legacyDocumentPrefix`) to hold vectors embedded with
  the model's query prefix; for OpenRouter Qwen and namespaced `nomic-embed-code` such an index is rebuilt once. Every
  indexing run since 2026-09-25 writes the marker, so this needs an index untouched for over two months.
- Users of `amazon.titan-embed-image-v1` or `qwen/qwen3-embedding-0.6b` must pick another model, which re-indexes
  (different vector space).
- Ollama users whose id now resolves (namespaced or tagged) get the table dimension instead of their manual one. A
  manual value that differed from the model's real output never worked (the dimension check rejects it), so a working
  setup keeps its dimension.

## Tests

- `embeddingModels.spec.ts`: Ollama ids (`:latest`, namespace, quantization tag, unknown size and tag) resolve to the
  expected dimension and query prefix; tagged-id matching is Ollama only; the Ollama default has a profile; the retired
  `text-embedding-004` resolves to 3072.
- `bedrock.spec.ts`: each model family as document and as query: the request body sent to `InvokeModel`.
- `ollama.spec.ts`: an embedder without a model id sends `nomic-embed-text`.
- Mutations, each turned a test red and was restored: Ollama default back to `nomic-embed-text:latest`; tag kept whole
  (no quantization split); namespace kept; unknown size falling back to the base name; retired lookup removed; Ollama
  matching applied to every provider; Cohere query `search_document`; Nova query `GENERIC_INDEX`;
  `embedBatchWithRetries` always passing `"document"`.

## Open items

- Voyage documents its `input_type` prompts ("Represent the query for retrieving supporting documents: " /
  "Represent the document for retrieval: "). `voyage-code-4` runs without them here; adding both (after the
  document-prefix support of the stacked branch) is an owner decision, it re-indexes existing voyage indexes.
- Pre-existing, not changed: switching between two models of the same dimension (for example OpenRouter
  `openai/text-embedding-3-large` to `google/gemini-embedding-001`, both 3072) neither restarts indexing
  (`config-manager.ts` `_hasVectorDimensionChanged`) nor rebuilds the collection, so old and new vectors mix. A model id
  marker on the Qdrant metadata point, like `document_prefix`, would catch it; owner decision.
