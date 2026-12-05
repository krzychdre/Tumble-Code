# Gemini Embedding 2, document prefixes, EmbeddingGemma

**Status:** done, branch `feat/gemini-embedding-2` (worktree `/tmp/roo-wt-embed-1205`), stacked on
`feat/code-index-embedding-models`.
**Related plans:** `ai_plans/2026-12-05_16-25_code-index-embedding-models.md` (catalog, Ollama names, Bedrock input
type), `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (audit, owner decision to do this now).
**Touched:** `packages/types/src/embedding.ts`, `src/shared/embeddingModels.ts`,
`src/services/code-index/embedders/{base-http-embedder,gemini,openai,openai-compatible,openrouter,ollama,bedrock}.ts`,
`src/services/code-index/{service-factory,config-manager}.ts`, `src/services/code-index/vector-store/qdrant-client.ts`,
specs `embedders/__tests__/{gemini (new),embedder-contract,openai-sdk-embedders,query-prefix}.spec.ts`,
`vector-store/__tests__/qdrant-client{,.delete-by-paths}.spec.ts`, `__tests__/{service-factory,config-manager}.spec.ts`,
`src/shared/__tests__/embeddingModels.spec.ts`.

## Problem

Sources fetched on 2026-12-05.

1. **`gemini-embedding-2` is generally available.** ai.google.dev/gemini-api/docs/deprecations, embedding models:
   "`gemini-embedding-2` April 22, 2026, No shutdown date announced"; `gemini-embedding-001` shuts down on May 14, 2028
   with `gemini-embedding-2` as replacement. ai.google.dev/gemini-api/docs/embeddings: "Input token limit 8,192",
   "Output dimension size Flexible, supports: 128 - 3072", default 3072 ("the default 3072-dimension embeddings").
2. **It takes no task type; the task goes into the text.** Same page: "With `gemini-embedding-2`, the `task_type`
   parameter is not supported. Instead, you should include task instructions directly in the prompt"; the asymmetric
   "Code retrieval" row: query `task: code retrieval | query: {content}`, document `title: {title} | text: {content}`,
   "If there is no title, use `title: none`". Our profile had a query prefix only, so a document prefix was missing.
3. **Several inputs of one request become one vector.** Same page: "While `gemini-embedding-001` lets you generate
   individual embeddings for a list of strings, Gemini Embedding 2 produces a single aggregated embedding for multiple
   inputs"; migration section: "To generate separate embeddings for individual inputs, wrap each input in a `Content`
   object, or use the Batch API".
    - (a) OpenAI-compatible endpoint (ai.google.dev/gemini-api/docs/openai, "Embeddings"): the only example sends one
      string (`input="Your text string goes here"`, `model="gemini-embedding-2"`). Nothing says a list returns one
      vector per string for this model, so the endpoint our Gemini embedder used cannot be relied on for a batch.
    - (b) Native `batchEmbedContents` (ai.google.dev/api/embeddings/batch-embed-contents): `requests` is an
      `EmbedContentRequest array`, each with its own `content`; response `embeddings`: "The embeddings for each request,
      in the same order as provided in the batch request". The embeddings guide uses exactly this call for
      `gemini-embedding-2` with two requests to get two embeddings.
    - OpenRouter (openrouter.ai/docs/api/reference/embeddings): "You can generate embeddings for multiple texts in a
      single request by passing an array of strings", one `data` item per string; a joint embedding needs text and image
      "in a single input". So OpenRouter's `google/gemini-embedding-2` (listed in `/api/v1/embeddings/models`,
      `context_length` 8192) keeps the array request. `BaseHttpEmbedder` fails a batch whose vector count differs from
      its input count, so an aggregated answer could never be stored silently.
    - `batchEmbedContents` rejects large batches: "BatchEmbedContentsRequest.requests: at most 100 requests can be in
      one batch" (the API's 400 message, quoted in github.com/run-llama/llama_index/issues/7879 and
      github.com/langchain-ai/langchainjs/issues/4491; the API reference states no limit). Our batches reach 200 inputs
      (`codeIndex.embeddingBatchSize` maximum) and the file watcher sends every block of one file.
4. **The embedding spaces are incompatible.** Embeddings guide: "The embedding spaces between `gemini-embedding-001`
   and `gemini-embedding-2` are **incompatible** ... you must re-embed all of your existing data." Both have 3072
   dimensions, and a model change of the same dimension neither restarted indexing (`config-manager.ts`) nor rebuilt the
   collection, so switching would have mixed the two spaces.
5. **EmbeddingGemma** (moved here from the first branch) needs the same document prefix: its card
   (ai.google.dev/gemma/docs/embeddinggemma/model_card) gives "Code Retrieval ... `task: code retrieval | query:`" and
   "Embeddings of the code blocks are computed using retrieval_document", whose prompt is
   `title: {title | "none"} | text: {content}`; "Output embedding dimension size of 768", "Maximum input context length
   of 2K". Ollama tags (ollama.com/library/embeddinggemma/tags): `latest` and `300m` share digest 85462619ee72, plus
   `300m-qat-q4_0`, `300m-qat-q8_0`, `300m-bf16`.

## Fix

- `EmbeddingModelProfile.documentPrefix` next to `queryPrefix`; `getModelDocumentPrefix()`. `BaseHttpEmbedder` puts
  the query prefix on queries and the document prefix on indexed code (`profileProvider`, formerly
  `queryPrefixProvider`, names the table holding both).
- Profiles: `gemini-embedding-2` (Gemini) and `google/gemini-embedding-2` (OpenRouter), 3072 dimensions; Ollama
  `embeddinggemma` and `embeddinggemma:300m`, 768. All share one constant with the two prefixes.
- `GeminiEmbedder` is its own `BaseHttpEmbedder` on `POST /v1beta/models/{model}:batchEmbedContents` (key in
  `x-goog-api-key`), one request per text, at most 100 per call (`maxBatchInputs`, a new `BaseHttpEmbedder` option
  that `splitIntoBatches` honours next to `MAX_BATCH_TOKENS`). It reads `embeddings[i].values` and
  `usageMetadata.promptTokenCount`. This covers every Gemini model, so `gemini-embedding-001` moves off the
  OpenAI-compatible endpoint too (one transport, no per-model branch). The Gemini embedder now finds its prefixes in the
  `gemini` table (before it looked in `openai-compatible`).
- `QdrantVectorStore` takes the model's document prefix (`documentPrefix` option, from `service-factory.ts`) instead of
  the constant `CURRENT_DOCUMENT_PREFIX = ""`: it records that prefix on the metadata point and rebuilds a collection
  whose recorded prefix differs.
- `config-manager.ts`: a model change restarts indexing when the dimension or the document prefix differs
  (`_haveStoredVectorsChanged`, formerly `_hasVectorDimensionChanged`), so switching from `gemini-embedding-001` to
  `gemini-embedding-2` takes effect at once and the rebuild follows.
- Default stays `gemini-embedding-001` (owner decision). Changing it would move every Gemini user without a saved model
  id to another vector space; their index would rebuild (the prefix marker differs), so stored configs are affected.

## Re-index implications

- Choosing `gemini-embedding-2`, `google/gemini-embedding-2` or `embeddinggemma` rebuilds the index once: the recorded
  document prefix ("" before) differs. Switching back rebuilds again.
- `gemini-embedding-001` users: no rebuild. Same model, same input, no task type on either endpoint.
- Models without a document prefix keep recording "" as before.

## Tests

- `gemini.spec.ts` (new): default model, retired `text-embedding-004` and `gemini-embedding-2`: URL, method, headers,
  body (one request per text, `models/<id>`, document prefix for `gemini-embedding-2`), vectors in order, usage; 150
  texts go out as 100 + 50.
- `embedder-contract.spec.ts`: the shared contract (order, batching, item limit, retry on 429, one telemetry event,
  missing vector, validation) now runs Gemini over `batchEmbedContents`.
- `query-prefix.spec.ts`: Gemini, OpenRouter and Ollama (`embeddinggemma:300m-qat-q4_0`) send code with
  `title: none | text: ` and the search query with `task: code retrieval | query: `.
- `qdrant-client.spec.ts`: with a document-prefix model an unprefixed index is rebuilt and a matching one kept; the
  marker records the configured prefix. `service-factory.spec.ts`: the store gets the model's document prefix.
  `config-manager.spec.ts`: `nomic-embed-text` to `embeddinggemma` (both 768) restarts indexing.
  `embeddingModels.spec.ts`: `embeddinggemma:300m-qat-q4_0` resolves.
- Gemini cases left `openai-sdk-embedders.spec.ts` (no longer on the OpenAI SDK).
- Mutations, each red then restored: documents without their prefix; Gemini sending all texts as parts of one content;
  `maxBatchInputs` ignored; marker written as ""; marker compared with ""; factory passing ""; restart check without the
  prefix comparison; Gemini looking up prefixes in the `openai-compatible` table.

## Open items

- `scoreThreshold` 0.4 for `gemini-embedding-2` and EmbeddingGemma follows the table's convention for hosted models;
  no source gives a value (the global default is 0.85). Owner may tune after real searches.
- The document title is `none`. Google: "providing a title, if available, will improve model performance". The file
  path could serve as title, but that changes the prefix per chunk and needs a design of its own.
- `gemini-embedding-001` now goes through `batchEmbedContents` instead of the OpenAI-compatible endpoint. Both run the
  same model without a task type, so the vectors should match; not checked against the live API (no key used).
- `GEMINI_MAX_ITEM_TOKENS` stays 2048 (the 001 limit) for both Gemini models; chunks are about 300 tokens, so the
  8192 limit of `gemini-embedding-2` would change nothing in practice.
- Pre-existing, unchanged: a model change of the same dimension and the same document prefix still neither restarts nor
  rebuilds (see the first branch's plan).
