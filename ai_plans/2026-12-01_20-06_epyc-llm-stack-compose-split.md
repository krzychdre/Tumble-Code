# epyc / llm_stack — rozdzielenie docker-compose na kilka plików

**Status:** done (na epyc, 2026-12-01 ~20:03)
**Zakres:** `/opt/docker/llm_stack` na hoście `epyc` (192.168.50.194) — poza repo Roo-Code.
**Backup:** `/opt/docker/llm_stack/docker-compose.yml.bak.20261201-split` (oryginalne 829 linii).

## Problem

Jeden `docker-compose.yml` (829 linii, 31 usług) mieszał niezależne stacki: infrastrukturę
(surrealdb, searxng, redis, qdrant, n8n+sandbox, crawl4ai, coder, jupyter, dcgm) oraz aplikacje
(rakazo, media/generatywne). Każda zmiana w rakazo wymagała czytania całego pliku.

## Rozwiązanie

Compose `include:` — pliki rozdzielone fizycznie, ale **jeden projekt `llm_stack`**, więc
`docker compose up -d` w katalogu podnosi całość jak dotąd, a sieć (`llm_stack_llm_network`)
i `.env` zostają wspólne. Usługi zakomentowane trafiły do osobnego pliku, którego `include:`
nie obejmuje.

| Plik                          | Linie | Zawartość                                                                                                                                                                                  |
| ----------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docker-compose.yml`          | 307   | `name: llm_stack`, `include:`, infrastruktura (surrealdb, open_notebook, neo4j, openterminal, openwebui, caddy, redis, searxng, coder, postgres, crawl4ai, qdrant, dcgm-exporter, jupyter) |
| `docker-compose.rakazo.yml`   | 203   | `x-rakazo-app-env` (anchor `&rakazo-app-env`) + 8 usług rakazo                                                                                                                             |
| `docker-compose.n8n.yml`      | 132   | n8n + sandbox-certs/sandbox-api/sandbox-runner-1                                                                                                                                           |
| `docker-compose.media.yml`    | 136   | ace-step, chatterbox, unsloth, comfyui, docling                                                                                                                                            |
| `docker-compose.disabled.yml` | 80    | anythingllm, tabby, weaviate, easy-dataset — odkomentowane, ale **nie** w `include:`                                                                                                       |

`x-rakazo-app-env` przeniesiony do pliku rakazo — top-level anchory Compose nie są dziedziczone
między plikami, a `<<: *rakazo-app-env` występuje tylko w rakazo-api i rakazo-worker.

`docker-compose.disabled.yml` nie jest includowany. Zmiany względem zakomentowanego oryginału:
`depends_on: ollama` w tabby usunięte (ollama nie istnieje w llm_stack), `$PATH` i
`$LD_LIBRARY_PATH` zapisane jako `$$PATH` / `$$LD_LIBRARY_PATH`, żeby Compose nie rozwijał ich
na hoście, sieć `llm_network` jako `external: true` → `llm_stack_llm_network`.

Względne bind-mounty (`./vol/...`) działają bez zmian: pliki leżą w tym samym katalogu co główny
compose, więc Compose liczy je od katalogu pliku.

## Weryfikacja

1. Baseline: oryginał `docker-compose.yml.bak.20261201-split` w osobnym katalogu z tym samym
   `.env`, `docker compose config --format json` → porównanie po znormalizowaniu ścieżek.
2. Po obu krokach: 31 → 31 usług, **puste `service diffs`** (jedyna różnica w JSON to klucz
   top-level `x-rakazo-app-env`, przeniesiony do pliku rakazo).
3. `docker compose config --hash <svc>` porównany z `com.docker.compose.config-hash` etykietą
   każdego z 15 uruchomionych kontenerów projektu `llm_stack`: **wszystkie MATCH** — żaden
   kontener nie zostanie odtworzony przy kolejnym `up -d`.
4. `docker compose up -d --no-recreate --no-deps n8n sandbox-api qdrant` → `Running`, rc=0.
5. `docker compose -f docker-compose.yml -f docker-compose.disabled.yml config --services` →
   35 usług (31 + 4 wyłączone), więc wyłączone usługi są nadal używalne na żądanie.

Nie testowano na żywo startu rakazo ani usług z `disabled` (nie działały przed zmianą).

## Użycie

```bash
cd /opt/docker/llm_stack
docker compose up -d                 # całość, jak dotąd
docker compose up -d rakazo-web      # pojedyncza usługa
docker compose config --services     # lista usług ze wszystkich includowanych plików

# usługa z disabled, np. anythingllm:
docker compose -f docker-compose.yml -f docker-compose.disabled.yml up -d anythingllm
```

## Rollback

```bash
cd /opt/docker/llm_stack
mv docker-compose.yml.bak.20261201-split docker-compose.yml
rm docker-compose.rakazo.yml docker-compose.n8n.yml docker-compose.media.yml docker-compose.disabled.yml
```

## Uwagi

- `include:` wymaga Compose >= 2.20; na epyc jest v5.5.0.
- Pliki nie są w repo — to stan hosta, wersjonowany tylko przez backupy `docker-compose.yml.bak.*`.
- `disabled` nie może używać anchorów ani usług z plików includowanych; dlatego tabby'emu
  usunięto `depends_on: ollama`, a sieć wskazano jako external.
