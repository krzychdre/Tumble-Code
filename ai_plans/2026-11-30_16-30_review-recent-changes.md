# Review ostatnich zmian — krytyczne błędy i luki bezpieczeństwa

**Zakres:** `main`, `8ceec1be9..df4ab25be` — 37 commitów (36 z 2026-11-29, 1 z 2026-11-25), 426 plików. Przeczytane plany z `ai_plans/` dotyczące tych zmian, żeby odsiać to, co już świadomie zdecydowane.

**Czego zakres nie obejmuje:** 22 wcześniejsze commity z 2026-11-25 (`d51df99c7..8ceec1be9`), m.in. `#1355`–`#1376`. Cztery commity z tego okresu (`#1366`, `#1367`, `#1369`, `#1370`, `#1373`) przejrzałem przy okazji cloud-web, ale reszta — zadania cząstkowe, kontekst, prompt — nie została przejrzana.

Cztery równoległe przejścia: pamięć/dream, klucze i profile, web + cloud, providery. Pozycje oznaczone **[weryfikowane]** sprawdziłem sam w kodzie na `df4ab25be`, w tym dwa pomiary uruchomione lokalnie (koszt turndown, arytmetyka `path.join`). Sekcja 8 zapisuje, co z pierwotnej wersji tego dokumentu było błędne.

---

## Podsumowanie

| #   | Severity           | Problem                                                                                          | Warstwa      |
| --- | ------------------ | ------------------------------------------------------------------------------------------------ | ------------ |
| 1   | **krytyczny**      | Pusty/nieudany skan kasuje wszystkie linie `MEMORY.md`, bez kopii                                | pamięć       |
| 2   | średni (warunkowy) | `web_fetch` przez crawl4ai nie waliduje redirectów; zależy od obrazu serwera (0.9.5 blokuje LAN) | web          |
| 3   | **wysoki**         | 10 MB HTML blokuje pętlę zdarzeń na ~5 min; timeout nie działa                                   | web          |
| 4   | **wysoki**         | Zmiana nazwy profilu usuwa jego klucz API                                                        | profile      |
| 5   | **wysoki**         | W CLI podstawiony `baseUrl` wysyła klucz z env do obcego serwera                                 | profile      |
| 6   | **wysoki**         | Bloki thinking wysyłane przy wyłączonym reasoning (ignorowany wybór użytkownika)                 | providery    |
| 7   | **wysoki**         | `mode` z podpowiedzi wchodzi do `path.join` → wyjście poza workspace, treść plików w prompcie    | cloud → host |
| 8   | średni             | `modelMaxTokens` z profilu omija clamp 1/10 okna                                                 | providery    |
| 9   | średni             | Równoległa ekstrakcja i dream nadpisują notatkę i indeks (lost update)                           | pamięć       |
| 10  | średni             | `DROP` archiwizuje notatkę bez żadnej weryfikacji                                                | pamięć       |
| 11  | średni             | Pliki stanu dreama i `MEMORY.md` pisane nieatomowo, wbrew regule repo                            | pamięć       |
| 12  | średni             | Blokada konsolidacji traci ważność po 1 h, choć bieg potrafi trwać dłużej                        | pamięć       |
| 13  | średni             | `baseUrl` nie jest częścią tożsamości profilu przy imporcie/sync z chmury                        | profile      |
| 14  | średni             | Zapamiętane `0`/`false` poprzedniego profilu przeżywają przełączenie                             | profile      |
| 15  | średni             | Bridge poza rate-limitem; `task:command` nielimitowane                                           | cloud        |
| 16  | średni             | Replay całej historii tasków przy każdym połączeniu, przerywany pierwszym timeoutem              | cloud        |
| 17  | średni             | Strict off nadal przepisuje schematy narzędzi na ścieżce Responses API                           | providery    |
| 18  | średni             | Podpisy thinking rosną bez ograniczenia; trim ich nie dotyka                                     | providery    |
| 19  | średni             | Duża strona idzie inline, gdy nie ma artifact store                                              | web          |
| 20  | średni             | `sanitizeCwd` zlepia różne ścieżki w jeden katalog pamięci                                       | pamięć       |

---

## 1. Pamięć i dream

### 1.1 Krytyczny: nieudany skan kasuje cały indeks `MEMORY.md` **[weryfikowane]**

[`memoryScan.ts:87`](src/core/memory/memoryScan.ts:87) połyka każdy błąd `readdir`:

```ts
} catch {
    return []
}
```

[`autoDream.ts:371`](src/core/memory/autoDream.ts:371) przekazuje ten `[]` do [`syncMemoryIndex`](src/core/memory/memoryFiles.ts:165), a tam [`memoryFiles.ts:171`](src/core/memory/memoryFiles.ts:171) usuwa każdą linię, której pliku nie ma w `present`:

```ts
const m = /^\s*[-*]\s/.test(line) ? INDEX_LINK_RE.exec(line) : null
if (m && !present.has(m[1])) {
```

`MEMORY.md` nie jest kopiowany do `.archive/` — `copyToArchive` wołają tylko [`snapshotDrift.ts:525`](src/core/memory/snapshotDrift.ts:525), [`dreamConflicts.ts:98`](src/core/memory/dreamConflicts.ts:98) i [`claimCheck.ts:352`](src/core/memory/claimCheck.ts:352), wszystkie dla notatek. Utrata hooków pisanych ręcznie jest nieodwracalna: następny bieg odtworzy tylko `indexLine(...)` z `description` z frontmatter, więc hooki znikają na stałe.

Wyzwalacz: `EMFILE`/`EACCES` na katalogu pamięci (wolumen sieciowy, antywirus, klient synchronizacji) albo limit deskryptorów w dużej sesji. Nic nie porównuje „0 nagłówków przy niepustym indeksie".

Plan tego nie obejmuje: `2026-11-29_11-48` mówi tylko, że „każda notatka jest czytana".

### 1.2 Wysoki: `syncMemoryIndex` usuwa ręczne linie linkujące pliki spoza katalogu pamięci **[weryfikowane]**

[`memoryFiles.ts:148`](src/core/memory/memoryFiles.ts:148): `INDEX_LINK_RE = /\]\(([^)\s]+\.md)\)/` plus filtr z 1.1. Każdy punkt listy wskazujący `.md` poza katalogiem pamięci (`- [plan](../ai_plans/x.md)`, link do dokumentacji w repo, `https://…/guide.md`) jest traktowany jako martwy i kasowany przy najbliższym dreamie.

Docstring w [`memoryFiles.ts:161`](src/core/memory/memoryFiles.ts:161) obiecuje, że „Lines are never rewritten, so hand-written hooks survive". Prawda dla hooków; nieprawda dla linii z linkiem wychodzącym poza katalog.

### 1.3 Wysoki: zapisy nieatomowe i brak kopii indeksu wbrew regule repo **[weryfikowane]**

Reguła `.roo/rules-code/use-safeWriteJson.md` wymaga `safeWriteJson`. Tymczasem:

- [`stateFile.ts:32`](src/core/memory/stateFile.ts:32) — `.claim-checks.json` i `.dream-pairs.json` przez `fs.writeFile` z `JSON.stringify`; wołane z [`claimCheck.ts:308`](src/core/memory/claimCheck.ts:308) i [`dreamCandidates.ts:227`](src/core/memory/dreamCandidates.ts:227).
- [`snapshotDrift.ts:344`](src/core/memory/snapshotDrift.ts:344) — ten sam wzorzec dla `.drift-checks.json`.
- [`memoryFiles.ts:141`](src/core/memory/memoryFiles.ts:141), [`:185`](src/core/memory/memoryFiles.ts:185), [`:303`](src/core/memory/memoryFiles.ts:303) — `MEMORY.md` przepisywany read-modify-write, bez pliku tymczasowego i bez `rename`.

[`stateFile.ts:25`](src/core/memory/stateFile.ts:25) traktuje uszkodzony plik jako pusty, więc strata jest cicha: zabity host w środku zapisu `.dream-pairs.json` kasuje wszystkie zapamiętane KEEP i odmowy, a kolejne biegi pytają model od nowa (5 par na bieg).

### 1.4 Wysoki: ekstrakcja i dream piszą tę samą notatkę i indeks jednocześnie

Ekstrakcja startuje na końcu taska, dream jest fire-and-forget ([`TaskLifecycle.ts:816`](src/core/task/TaskLifecycle.ts:816)). Serializacja istnieje tylko w obrębie jednego taska.

`saveMemoryDraft` dopisuje `\n\nUpdate <data>: …` do istniejącej notatki ([`memoryFiles.ts:105`](src/core/memory/memoryFiles.ts:105)), a [`dreamConflicts.ts:173`](src/core/memory/dreamConflicts.ts:173) (`editKeepingAge`) zapisuje notatkę z `note.content` odczytanego **przed** wywołaniem modelu, więc dopisek jest nadpisany. Ten sam wzorzec w [`memoryFiles.ts:314`](src/core/memory/memoryFiles.ts:314), [`snapshotDrift.ts:526`](src/core/memory/snapshotDrift.ts:526), [`claimCheck.ts:374`](src/core/memory/claimCheck.ts:374).

Indeks: `appendIndexLine` czyta `MEMORY.md`, dopisuje, pisze; `syncMemoryIndex` i `editIndexHook` robią to samo. Dwa przeploty → nowa notatka jest niewidoczna dla recall do 24 h albo wraca linia, którą dream właśnie usunął.

Wyzwalacz: dwa okna VS Code na tym samym folderze, albo okno plus CLI. Plan `2026-11-29_11-30` porządkuje tylko ekstrakcję i dream **tego samego** taska.

### 1.5 Średni: `DROP` bez weryfikacji, w przeciwieństwie do MERGE i CONFLICT **[weryfikowane]**

[`autoDream.ts:292`](src/core/memory/autoDream.ts:292):

```ts
if (verdict.kind === "drop") {
    const dropped = verdict.which === 1 ? a : b
    await archiveMemory(memoryDir, dropped)
```

MERGE ma `checkMerge` — 90 % charakterystycznych faktów musi przeżyć ([`dreamConflicts.ts:26`](src/core/memory/dreamConflicts.ts:26), `:79`); CONFLICT dwa cytaty dosłowne ([`dreamConflicts.ts:138`](src/core/memory/dreamConflicts.ts:138)) plus drugie pytanie YES/NO ([`autoDream.ts:305`](src/core/memory/autoDream.ts:305)). DROP nie ma nic: jeden token usuwa notatkę ze skanu i z indeksu. Odwracalne w `.archive/`, ale bez śladu, że notatka została wycofana.

### 1.6 Średni: koszt i rozmiar jednego biegu bez pułapu **[weryfikowane częściowo]**

`consolidateMemories` woła `scanAllMemoryFiles` cztery razy ([`autoDream.ts:336`](src/core/memory/autoDream.ts:336), `:340`, `:349`, `:371`), a [`memoryScan.ts:44`](src/core/memory/memoryScan.ts:44) czyta każdy plik w całości (potem bierze 30 linii). Parowanie w [`dreamCandidates.ts:137`](src/core/memory/dreamCandidates.ts:137) jest `O(n²)` bez ograniczenia liczby notatek. Po #1403 całe notatki idą do promptu ([`autoDream.ts:279`](src/core/memory/autoDream.ts:279)) — `MAX_DREAM_QUERIES = 5` ([`autoDream.ts:138`](src/core/memory/autoDream.ts:138)) ogranicza liczbę par, nie znaki. Pięć par po 35 tys. znaków to ~90 tys. tokenów, a MERGE musi jeszcze odtworzyć 35 tys. znaków w odpowiedzi.

Plan `2026-11-29_11-48` liczy okno dla **jednej** notatki i tylko wejścia.

### 1.7 Średni: blokada traci ważność po godzinie, a bieg może trwać dłużej **[weryfikowane]**

[`consolidationLock.ts:78`](src/core/memory/consolidationLock.ts:78) przejmuje blokadę starszą niż `HOLDER_STALE_MS` (1 h) **nawet gdy PID żyje**:

```ts
if (mtimeMs !== undefined && Date.now() - mtimeMs < HOLDER_STALE_MS) {
    if (holderPid !== undefined && isProcessRunning(holderPid)) return null
```

mtime jest stemplowany raz przy zdobyciu ([`consolidationLock.ts:86`](src/core/memory/consolidationLock.ts:86)) i nigdy nie odświeżany. `snapshotDrift` robi do 80 zapytań o nazwy i 40 o ścieżki na notatkę, z timeoutami 10 s / 120 s ([`snapshotDrift.ts:40`](src/core/memory/snapshotDrift.ts:40)), więc bieg na dużym repo przekracza godzinę. Drugie okno albo CLI przejmuje blokadę i oba biegi piszą te same pliki. `activeDreamDirs` tego nie łapie — to inny proces.

### 1.8 Średni: abort w trakcie drainu zostawia świeży stempel → do 24 h ciszy **[weryfikowane]**

[`autoDream.ts:457`](src/core/memory/autoDream.ts:457):

```ts
if (controller.signal.aborted) {
	// Killed (e.g. by drainPendingDreams or a UI kill action).
	// Do NOT double-rollback — the killer already handled cleanup.
	return
}
```

`drainInFlight` ([`extractMemories.ts:130`](src/core/memory/extractMemories.ts:130)) woła tylko `c.abort()`; `rollbackConsolidationLock` występuje wyłącznie w [`autoDream.ts:436`](src/core/memory/autoDream.ts:436) i `:465`. Komentarz jest nieprawdziwy dla tego wywołującego. Zamknięcie okna w środku biegu zostawia mtime ze zdobycia blokady, `readLastConsolidatedAt` mówi „przed chwilą" i brama czasu nie przepuści nic przez dobę.

### 1.9 Średni: `sanitizeCwd` zlepia różne ścieżki **[weryfikowane]**

[`paths.ts:141`](src/core/memory/paths.ts:141): `cwd.replace(/[^a-zA-Z0-9-]/g, "_")`. `/home/u/a.b`, `/home/u/a_b`, `/home/u/a b`, `/home/u/a:b` dają `_home_u_a_b`. `hasSlugCollision` ([`paths.ts:200`](src/core/memory/paths.ts:200)) pilnuje tylko wspólnego układu z Claude Code; izolowany układ `<globalStorage>/memory/projects/<slug>` nie zapisuje `cwd`, więc kolizji nie da się wykryć. Dwa worktree `proj.main` i `proj_main` dzielą notatki, indeks i blokadę. Brama sesji po #1382 porównuje ścieżki dokładnie (`samePath`, [`autoDream.ts:390`](src/core/memory/autoDream.ts:390)), więc przy kolizji katalogu liczy sesje obu projektów.

### 1.10 Średni: indeks, który dream uzupełnia, jest obcinany przez prompt przy 200 liniach

[`memoryFiles.ts:184`](src/core/memory/memoryFiles.ts:184) dopisuje brakujące linie na końcu, a [`memoryPrompt.ts:60`](src/core/memory/memoryPrompt.ts:60) tnie na `MAX_ENTRYPOINT_LINES = 200` / `MAX_ENTRYPOINT_BYTES = 25 000` ([`memoryPrompt.ts:35`](src/core/memory/memoryPrompt.ts:35)). Przy ~150 znakach na linię limit bajtów wypada w okolicy linii 165. W store z ~220 notatkami odtworzone linie lądują poza obcięciem — plik jest poprawny, prompt ich nie widzi. #1390/#1398 naprawiły plik, nie prompt.

### 1.11 Niskie/średnie: tekst z modelu trafia do notatek dosłownie

`checkMerge` wymaga tylko 90 % faktów (kod, ścieżki, liczby ≥ 2 cyfry); zdania bez takich tokenów mogą zniknąć. Cytaty CONFLICT są sprawdzane jako podciągi po normalizacji ([`dreamConflicts.ts:122`](src/core/memory/dreamConflicts.ts:122)), a potem wstawiane **surowo** w cudzysłowie do linii `History:` / `> Superseded` ([`dreamConflicts.ts:193`](src/core/memory/dreamConflicts.ts:193), `:201`) — mogą dopisać `[[inna]]` albo cudzysłów i zmienić sens adnotacji. `isSettledConflict` ([`dreamConflicts.ts:145`](src/core/memory/dreamConflicts.ts:145)) ufa dokładnie takiemu kształtowi.

Brak traversal: `slugifyMemoryName` ([`memoryFiles.ts:40`](src/core/memory/memoryFiles.ts:40)) redukuje `../` do `etc_passwd`, dream nigdy nie pisze ścieżką z modelu. `renderDescription` cytuje, gdy YAML by się zepsuł.

---

## 2. Klucze i profile

### 2.1 Wysoki: zmiana nazwy profilu usuwa jego klucz **[weryfikowane]**

[`providerProfiles.ts:144-150`](src/core/webview/messageHandlers/providerProfiles.ts:144):

```ts
const { id } = await provider.providerSettingsManager.getProfile({ name: oldName })
await provider.providerSettingsManager.saveConfig(newName, { ...message.apiConfiguration, id })
await provider.providerSettingsManager.deleteConfig(oldName)
```

`saveConfig` pisze `apiConfigs[newName]` i przez `updateProfileSecrets` ([`ProviderSettingsManager.ts:284`](src/core/config/ProviderSettingsManager.ts:284)) zapisuje `secrets[id]` — w tej samej transakcji, więc oba trafiają do jednego zapisu pliku. Potem `deleteConfig(oldName)` ([`:461`](src/core/config/ProviderSettingsManager.ts:461)) czyta `apiConfigs[oldName].id` — ten sam `id` — i woła `deleteProfileSecrets(id)` ([`:297`](src/core/config/ProviderSettingsManager.ts:297)), czyli usuwa właśnie zapisane sekrety.

Efekt: po zmianie nazwy profil nie ma klucza; w VS Code nie ma fallbacku z env, więc pierwsze żądanie kończy się błędem autoryzacji. Grep `renameApiConfiguration` po `src/` i `webview-ui/src/` nie znajduje testu zachowania — tylko test toastu. Żaden z trzech planów profilowych (`2026-11-29_18-10`, `2026-11-29_16-30`, `2026-11-25_20-50`) nie wspomina zmiany nazwy.

### 2.2 Wysoki: `baseUrl` w profilu + klucz z env = klucz u obcego dostawcy **[weryfikowane]**

Uzupełnienie klucza działa **tylko w CLI** ([`src/api/index.ts:177`](src/api/index.ts:177): `readCliRuntimeEnv(process.env).isCliRuntime ? withApiKeyFromEnv(configuration, process.env) : configuration`), i to bezwarunkowo względem adresu ([`provider-validation.ts:145`](packages/types/src/provider-validation.ts:145)):

```ts
return field && value && !settings[field] ? { ...settings, [field]: value } : settings
```

`--base-url` pisze pole z [`provider-types.ts:81`](apps/cli/src/lib/utils/provider-types.ts:81), m.in. `openAiNativeBaseUrl`, a handler używa go wprost ([`openai-native.ts:103`](src/api/providers/openai-native.ts:103)). Profil `{apiProvider:"openai-native", openAiNativeBaseUrl:"https://proxy.example/v1"}` bez klucza, przy `OPENAI_API_KEY` w środowisku, przechodzi `findProfileProblem` ([`provider-config.ts:91`](apps/cli/src/lib/utils/provider-config.ts:91)) i wysyła prawdziwy klucz do `proxy.example`.

Ta sama luka dla każdego providera z wpisem w `providerApiKeyEnvVars` i polem base-url: `anthropic`, `gemini`, `openrouter`, `litellm`, `deepseek`, `ollama`, `moonshot`, `minimax`, `xai`, `zai`, `qwen-code`.

Plan `2026-11-29_16-30:25` uzasadnia wyjątek słowami, że `openai-native` zachowuje `OPENAI_API_KEY`, „which only reaches OpenAI" — `openAiNativeBaseUrl` to czyni nieprawdziwym. #1405 rozwiązał to tylko dla `openai`.

### 2.3 Średni: przy imporcie i syncu z chmury klucz zostaje przy zmianie adresu

[`importExport.ts:164-168`](src/core/config/importExport.ts:164) — importowany profil o tej samej nazwie dostaje lokalne `id`, więc zachowuje lokalny klucz:

```ts
const localId = previousProviderProfiles.apiConfigs[configName]?.id
validApiConfigs[configName] = localId ? { ...profile, id: localId } : profile
```

Klucze nie podróżują w eksporcie, więc reuse `id` jest jedynym sposobem, by klucz przeżył — ale jest bezwarunkowy: import profilu „local" wskazującego inny `baseUrl` wysyła stary klucz do nowego serwera. To samo w syncu z profilem organizacji ([`ProviderSettingsManager.ts:759`](src/core/config/ProviderSettingsManager.ts:759)): ustawienia się scalają, sekrety nie.

### 2.4 Średni: zapamiętane `0`/`false` poprzedniego profilu przeżywają przełączenie **[weryfikowane]**

[`ContextProxy.ts:400-404`](src/core/config/ContextProxy.ts:400):

```ts
...PROVIDER_SETTINGS_KEYS.filter((key) => !CODE_INDEX_KEYS.has(key))
  .filter((key) =>
      isSecretStateKey(key) ? !!this.secretCache[key] : !!this.stateCache[key as keyof GlobalState],
  )
```

Klucz jest czyszczony tylko wtedy, gdy jego wartość jest prawdziwa. `modelTemperature: 0` (`z.number().nullish()`, [`provider-settings.ts:111`](packages/types/src/provider-settings.ts:111)) i `consecutiveMistakeLimit: 0` (`z.number().min(0)`, [`provider-settings.ts:113`](packages/types/src/provider-settings.ts:113)) są poprawnymi wartościami, więc przechodzą do następnego profilu, który ich nie ustawia: profil B dostaje temperaturę 0 i brak limitu błędów (3 domyślnie). #1402/#1408 naprawiły połowę sekretową tego filtra.

### 2.5 Średni: redakcja sekretów nie uczy się kluczy spoza secret storage

[`CloudSecretValues.ts:31`](src/core/config/CloudSecretValues.ts:31) buduje listę z `contextProxy.getValues()` i `listProfileSettings()`, ale `refresh()` jest wołany tylko na `context.secrets.onDidChange` ([`extension.ts:293`](src/extension.ts:293)) i przy starcie chmury. Od #1400 klucze profili leżą w `~/.roo/settings.json`, a `ProviderSettingsManager` pisze plik bez zmiany w secret storage — komentarz w [`CloudSecretValues.ts:17`](src/core/config/CloudSecretValues.ts:17) („the profiles are stored there too") jest nieaktualny. Klucz dopisany ręcznie w sekcji `profiles` (sposób pracy opisany w `apps/cli/README.md`) nigdy nie trafia do listy. Zostają reguły wzorcowe (`sk-…`, `Bearer …`); token lokalnej bramki albo niestandardowy nagłówek idzie do telemetrii, `LLM exchanges`, bridge'a i raportów błędów dosłownie.

Plan `2026-11-25_19-15` notuje „No file watcher", ale nie konsekwencję dla redakcji.

### 2.6 Niskie: duplikat `id` w pliku miesza klucze między providerami

`secrets` jest kluczowane tylko po `id`, a `toFlatProfile` scala bezwarunkowo ([`profiles/index.ts:124`](packages/core/src/profiles/index.ts:124)). Dwa wpisy z jednym `id` (kopiuj-wklej, albo okno z 2.1) sprawiają, że klucz drugiego wpisu nadpisuje pierwszy i przy następnym zapisie trafia pod innego providera.

### 2.7 Niskie

- `ExtensionApi.setConfiguration(getConfiguration())` ([`extension/api.ts:329`](src/extension/api.ts:329), `:343`): `getConfiguration` filtruje sekrety, a `setConfiguration` zapisuje przefiltrowany obiekt przez `saveConfig`, gdzie `updateProfileSecrets` przy pustym zestawie robi `delete allSecrets[profileId]`. Round-trip przez API kasuje klucze aktywnego profilu. Wcześniejsze, ale to ta sama klasa.
- Błąd składni JSON wstawia ~20 znaków pliku z kluczami do treści wyjątku ([`ProviderSettingsManager.ts:92`](src/core/config/ProviderSettingsManager.ts:92)), a ten trafia do loggera i toastu.
- Migracja `cli-settings.json` nadpisuje starszy `.bak` i po cichu wyrzuca sekcję `vscode`, gdy plik docelowy już ją ma ([`migrate-cli-settings.ts:87`](apps/cli/src/lib/storage/migrate-cli-settings.ts:87)). Zapis sam jest poprawny: jedna transakcja z blokadą, `mode 0o600`, zamiana atomowa.

Sprawdzone i poprawne: `~/.roo/settings.json` pisany `mode 0o600` w transakcji z blokadą międzyprocesową ([`ProviderSettingsManager.ts:171`](src/core/config/ProviderSettingsManager.ts:171), `:179`); pusty string i brak klucza znaczą to samo w każdym konsumencie (`!settings[field]`); brak providera wymagającego klucza, który przechodzi walidację bez niego (`providerValidationRegistry`).

---

## 3. Web: `web_fetch` i `web_search`

### 3.1 Średni (warunkowy): crawl4ai waliduje tylko początkowy URL, nie redirecty **[weryfikowane pomiarem na działającym serwerze]**

[`WebFetchService.ts:321`](src/services/web/WebFetchService.ts:321):

```ts
return this.config.fetchBackend === "crawl4ai"
	? await this.fetchWithCrawl4ai(url, controller.signal)
	: await this.fetchDirect(url, controller.signal)
```

`fetch` woła tylko `parseUrl`, czyli `assertPublicHttpUrl` na **nazwie** ([`WebFetchService.ts:468`](src/services/web/WebFetchService.ts:468)): literały IP i stała lista sufiksów `[".localhost", ".local", ".internal", ".intranet", ".home.arpa"]` ([`addressGuard.ts:21`](src/services/web/addressGuard.ts:21)). Rozwiązywania nazw (`assertAllowedTarget`, [`WebFetchService.ts:483`](src/services/web/WebFetchService.ts:483)) i pętli redirectów ([`WebFetchService.ts:519`](src/services/web/WebFetchService.ts:519)) ta ścieżka nie używa — zostawia to serwerowi crawl4ai.

**Co serwer faktycznie robi.** Sprawdzone na wdrożonym `crawl4ai` 0.9.5 (`192.168.50.194:11235`, ten sam token co w `~/.roo/settings.json`), przez `POST /md`:

| cel                                                                              | wynik                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `http://192.168.50.194:11235/openapi.json` (własny port, LAN)                    | 400 `URL blocked (SSRF protection)`                                |
| `http://127.0.0.1:9/`, `http://169.254.169.254/latest/meta-data/`                | 400 blocked                                                        |
| `http://epyc:11235/`, `http://cloudapi:8000/` (nazwy bez kropki)                 | 400 blocked — serwer **rozwiązuje** nazwę i blokuje prywatny adres |
| `http://localtest.me/`, `http://127.0.0.1.nip.io/` (publiczna nazwa → 127.0.0.1) | 400 blocked                                                        |

W `/app/utils.py:352` jest `validate_url_destination` → `validate_webhook_url`: blokuje 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, `::1`, `fc00::/7`, `fe80::/10`, listę `localhost`/`metadata`/`kubernetes.default`, `host.docker.internal`, i odpakowuje IPv4 z IPv6. Wołane w `api.py` na wejściach `crawl`/`md`/`llm` (`:145`, `:259`, `:545`, `:732`) oraz jako `url_validator` strategii (`:677`, `:804`).

**Co zostaje niezabezpieczone:**

1. **Redirecty.** W `/app` nie ma obsługi przekierowań (jedyne trafienie „redirect" to flaga `https_redirect` w `utils.py:53`), a Chromium sam idzie za 30x. Publiczny URL, który robi 302 na `http://192.168.50.194:11235/…`, przechodzi walidację początkową, a ciało odpowiedzi wraca do modelu. Nie udało mi się tego pokazać end-to-end — dostępne redirectory (`httpbin.org`, `httpbingo.org`, `httpstat.us`) odrzucały kontener przez anty-bot. Wniosek z kodu, nie z pomiaru.
2. **Rebinding.** Między `getaddrinfo` w serwerze a połączeniem Chromium nazwa może rozwiązać się inaczej. Ta sama klasa co udokumentowana luka VS Code w [`addressGuard.ts:13`](src/services/web/addressGuard.ts:13).
3. **Cudzy obraz.** Cała ochrona jest po stronie serwera. Stockowy `unclecode/crawl4ai` bez tych patchy, albo z `CRAWL4AI_ALLOW_INTERNAL_URLS=true` (`utils.py:356`), daje pełne SSRF. Nasze repo nie ma nad tym kontroli i nie sprawdza wersji.
4. **Nasz guard jest słabszy niż serwer**: `searx.lan` (`*.lan` nie ma na liście) przechodzi u nas i polega wyłącznie na serwerze.

**Ocena.** Dla tego wdrożenia to nie jest żywa dziura: LAN, `cloudapi` i `169.254.169.254` są blokowane, a domyślny backend to `direct` ([`settings-defaults.ts:68`](packages/types/src/settings-defaults.ts:68)). Realne ryzyko jest warunkowe: redirect z publicznej strony do LAN, rebinding, albo inny obraz serwera. Waga „wysoki" była zawyżona wobec dowodu; **średni, do decyzji, nie do natychmiastowej naprawy**.

Plan crawl4ai (`2026-11-29_11-45:47`) mówi wprost: „DNS checks and redirects are the server's job, and it has its own SSRF guard", z dowodem tylko na blokadę prywatnego IP podanego wprost (`:32`). Rozwiązywanie nazw i redirecty nie były sprawdzone; teraz wiadomo, że nazwy są pokryte, redirecty nie.

### 3.2 Wysoki: 10 MB HTML blokuje pętlę zdarzeń, timeout nie przerywa **[weryfikowane pomiarem]**

Limity działają na sockecie, nie po pobraniu: [`readUpTo`](src/services/web/WebFetchService.ts:148) przestaje czytać przy budżecie, a zadeklarowany `content-length` powyżej limitu jest odrzucany ([`:568`](src/services/web/WebFetchService.ts:568)). Ale przyjęte 10 MB (`MAX_DIRECT_BODY_BYTES`, [`WebFetchService.ts:129`](src/services/web/WebFetchService.ts:129)) przechodzi przez `htmlToMarkdown` → `turndown` synchronicznie ([`:120`](src/services/web/WebFetchService.ts:120), `:429`).

Pomiar na `src/node_modules/turndown` z opcjami tego pliku (`headingStyle: atx`, `codeBlockStyle: fenced`), HTML z powtarzanego bloku `div/span/a`:

| HTML    | czas   |
| ------- | ------ |
| 0.25 MB | 0.29 s |
| 0.5 MB  | 0.88 s |
| 1 MB    | 2.9 s  |
| 2 MB    | 11.1 s |
| 3 MB    | 24.8 s |

Wzrost kwadratowy; 10 MB to rząd 4–5 minut jednego rdzenia bez heartbeat i bez innego taska. `abort()` nie przerywa pracy synchronicznej — sam plan to przyznaje (`2026-11-29_12-40:20`), ale twierdzi, że limit nie jest potrzebny. `web_fetch` jest w kategorii `readOnly` ([`toolDescriptors.ts:381`](src/core/tools/toolDescriptors.ts:381), `approvalActions: ["webFetch"]`), więc przy włączonym auto-approval read-only idzie bez pytania.

### 3.3 Średni: cała strona idzie inline, gdy artifact store zawiedzie

[`ensureToolResultSpill`](src/core/task/Task.ts:763) ustawia politykę tylko gdy `getArtifactStore()` zwróci store ([`:770`](src/core/task/Task.ts:770)); przy błędzie store'a zostaje `undefined`, a [`applyToolResultSpill`](src/core/artifacts/spillPolicy.ts:210) zwraca wtedy `{ text }` bez zmian ([`:215`](src/core/artifacts/spillPolicy.ts:215)). 10 MB (~2.5 mln tokenów) trafia do `tool_result`. Plan (`2026-11-29_12-05:59`) mówi „the task keeps the 24 KB fallback" — 24 KB to budżet inline, nie obcięcie, więc wynik zostaje w całości. Sformułowanie planu czyta się jak truncacja; kod jej nie robi.

### 3.4 Niskie

- Bazowy URL crawl4ai sprawdzany tylko `/^https?:\/\//` ([`WebFetchService.ts:231`](src/services/web/WebFetchService.ts:231)), a token leci w `Authorization: Bearer` ([`:350`](src/services/web/WebFetchService.ts:350)). `http://crawl4ai.lan:11235` dostaje token i każdy pobierany URL jawnym tekstem. Domyślny przykład to `http://localhost:11235`.
- Serwer crawl4ai bez tokena jest nieuwierzytelniony: kto dojdzie do portu 11235, podstawia treść strony (injection).
- Rebinding: w VS Code `fetch` rozwiązuje nazwę ponownie (`sendUnpinned`, [`WebFetchService.ts:308`](src/services/web/WebFetchService.ts:308)); guard sam to opisuje ([`addressGuard.ts:13`](src/services/web/addressGuard.ts:13)). Za proxy rozstrzyga proxy, więc wynik guardu nic nie mówi o celu.
- Odpowiedź crawl4ai powyżej 8 MB zawsze kończy się błędem, bo „uciętego JSON-a nie da się sparsować" — udokumentowane.

Guard adresów sam jest poprawny: odrzuca nie-http(s), pokrywa 127/8, 0/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, ≥224 oraz IPv4-mapped IPv6, a parser WHATWG normalizuje `127.1`, `2130706433`, `0x7f.0.0.1` **przed** guardem. Resztki: `64:ff9b::/96`, `2002::/16`, `.lan`/`.corp` — wykorzystywalne przez ścieżkę crawl4ai z 3.1.

---

## 4. Cloud: web UI i bridge

### 4.1 Wysoki: `mode` z podpowiedzi wchodzi do `path.join` **[weryfikowane]**

Łańcuch:

1. [`live.js:550`](self-hosted-cloudapi/src/web/static/live.js:550) wysyła `payload.mode` bez zmian; `suggestionsOf` ([`:430`](self-hosted-cloudapi/src/web/static/live.js:430)) przyjmuje dowolny string, a podpowiedzi generuje model.
2. [`commandHandlers.ts:50`](packages/cloud/src/bridge/commandHandlers.ts:50) przekazuje `mode` do `submitUserMessage`; schemat dopuszcza dowolny string ([`cloud.ts:425`](packages/types/src/cloud.ts:425)).
3. [`Task.ts:1414`](src/core/task/Task.ts:1414) woła `provider.handleModeSwitch(mode)` bez sprawdzenia, czy tryb istnieje.
4. [`ModeProfileBinding.ts:210`](src/core/webview/ModeProfileBinding.ts:210) zapisuje go jako tryb taska.
5. [`RooDirectoryResolver.ts:80`](src/services/roo-config/RooDirectoryResolver.ts:80): `` `rules-${options.mode}` `` w `path.join(dir, leaf)`.

Arytmetyka: `path.join` nie normalizuje segmentu kończącego się `..`, więc `rules-..` zostaje nazwą katalogu; każde kolejne `..` po pierwszym cofa o jeden prawdziwy katalog. Sprawdzone: z katalogu o głębokości 5 `mode="../../../../../../etc"` daje `/home/etc`, a przy odpowiedniej głębokości wychodzi do `/`. Co ważne, już pierwszy `..` wyprowadza poza `.roo` do katalogu wyżej, a [`custom-instructions.ts:421`](src/core/prompts/sections/custom-instructions.ts:421) czyta każdy istniejący katalog rekurencyjnie ([`:127`](src/core/prompts/sections/custom-instructions.ts:127)) i nie filtruje `.passwd`/plików systemowych poza rozszerzeniami cache ([`:530`](src/core/prompts/sections/custom-instructions.ts:530)). Treść plików lokalnych trafia do system promptu i do providera.

Wyzwalacz: prompt injection w stronie każe modelowi wygenerować podpowiedź z takim `mode`; użytkownik klika ją w web UI. Ścieżki `switch_mode`/`new_task` walidują przez `getModeBySlug` ([`ModeProfileBinding.ts:285`](src/core/webview/ModeProfileBinding.ts:285)) — ta nie.

### 4.2 Średni: bridge poza rate-limitem **[weryfikowane]**

[`rate_limit.py:58`](self-hosted-cloudapi/src/middleware/rate_limit.py:58) zwraca `None` dla `Mount` (docstring wprost: „static files, the bridge"), a slowapi `_should_exempt(limiter, None)` zwraca `True` (`.venv/lib/python3.13/site-packages/slowapi/middleware.py:98-101`). Bridge jest montowany ([`main.py:256`](self-hosted-cloudapi/src/main.py:256), `mount_bridge` `:242`), więc zalogowana karta otwiera nieograniczoną liczbę socketów i wysyła nieograniczenie `task:command`, a każde polecenie to sesja DB i zapytanie ([`sio.py:507`](self-hosted-cloudapi/src/realtime/sio.py:507)). Ogranicza tylko `USER_SESSIONS_MAX = 8` / `USER_WAITING_MAX = 64` ([`sio.py:84`](self-hosted-cloudapi/src/realtime/sio.py:84)); po przekroczeniu `BridgeBusy` → `_user_owns_task` zwraca `False` i własne polecenia użytkownika przestają działać.

### 4.3 Średni: replay całej historii przy każdym połączeniu

[`BridgeOrchestrator.ts:327`](packages/cloud/src/bridge/BridgeOrchestrator.ts:327) wysyła `emitWithAck` na wiadomość, 10 s timeout, bez kursora i bez pułapu; `liveTasks()` obejmuje taski **w spoczynku** ([`panelRegistry.ts:145`](src/core/webview/panelRegistry.ts:145)). Po stronie serwera każda wiadomość idzie przez `upsert_task_message` → `_refresh_after_live_write` ([`telemetry_service.py:673`](self-hosted-cloudapi/src/services/telemetry_service.py:673)); ten refresh wraca wcześnie dla `partial`, więc pełne przeliczenie (`refresh_task_summary` z agregatem) odpala się na wersji finalnej, nie na każdej. Koszt jest więc rzędu liczby kroków rozmowy, nie wiadomości — ale replay powtarza się przy każdym zerwaniu połączenia.

Dodatkowo cała pętla per task jest jednym `try` z `catch` na końcu ([`BridgeOrchestrator.ts:327-343`](packages/cloud/src/bridge/BridgeOrchestrator.ts:327)), więc pierwszy timeout acka przerywa replay pozostałych tasków do następnego `connect`.

### 4.4 Niskie

- `POST /app/tasks/{id}/delete` ([`web_tasks.py:266`](self-hosted-cloudapi/src/routers/web_tasks.py:266)) sprawdza własność w `delete_tasks` (obcy `id` to ciche no-op), ale nie „czy task żyje": `delete_blocked` liczy się tylko w szablonie ([`web_tasks.py:225`](self-hosted-cloudapi/src/routers/web_tasks.py:225), [`task_detail.html:38`](self-hosted-cloudapi/src/web/templates/task_detail.html:38)), handler tego nie sprawdza. Spreparowany same-origin POST usuwa działający task.
- Brak sprawdzenia organizacji: `task_owner` wybiera tylko `Task.user_id` ([`task_access.py:36`](self-hosted-cloudapi/src/services/task_access.py:36)). Zgodne ze starszymi trasami, ale żaden plan tego nie omawia.
- `_task_state` rośnie bez ograniczenia i jest iterowane przy każdym renderze `/app` ([`hub.py:207`](self-hosted-cloudapi/src/realtime/hub.py:207)).
- `plain_title` (`task_summary.py:169`) zdejmuje Markdown, ale nie tagi HTML — `<img onerror=…>` przeżywa w tytule. Nieszkodliwe (Jinja2 autoescape, wszędzie `{{ t.title }}`, dialog przez `textContent`, jedyny `innerHTML` w live path po DOMPurify), ale nie jest to „plain text", jak twierdzi plan.

CSRF jest w porządku: [`csrf.py:38`](self-hosted-cloudapi/src/middleware/csrf.py:38) odrzuca metody zmieniające stan z ciasteczkiem `tumble_session`, gdy `Origin`/`Referer` nie jest zaufany.

#1367 (odpowiedź na pytanie) i #1370 (steer) **nie dodają endpointów POST** — oba commity ruszają tylko `live.js`, `app.css`, `render.js` i szablony; sterowanie idzie przez `task:command` w socket.io, z kontrolą roli, żywej sesji i własności ([`sio.py:496`](self-hosted-cloudapi/src/realtime/sio.py:496)). Nowym endpointem POST jest `delete` z #1369.

---

## 5. Providery: parametry, reasoning, thinking blocks

### 5.1 Wysoki: bloki thinking wracają mimo wyłączonego reasoningu **[weryfikowane]**

[`ApiRequestBuilder.ts:328`](src/core/task/ApiRequestBuilder.ts:328) woła `thinkingHistoryFor(info).prepare(...)`, a [`thinkingHistoryFor`](src/core/task/thinkingHistory.ts:133) dostaje tylko `ModelInfo`:

```ts
export function thinkingHistoryFor(info: ModelInfo): ThinkingHistory {
	return info.thinkingBlocks ? strategies[info.thinkingBlocks] : plainReasoning
}
```

Strategia zależy wyłącznie od `thinkingBlocks`, nigdy od ustawienia. Na modelu z `thinkingBlocks: "signed"` `replaySigned` ([`thinkingHistory.ts:106`](src/core/task/thinkingHistory.ts:106)) zostawia każdy zapisany blok `thinking`/`redacted_thinking` w historii i wysyła go dalej — także gdy użytkownik odznaczył reasoning, a [`getClaudeThinking`](src/api/transform/reasoning.ts:148) zwraca `{ type: "disabled" }` albo samo `{ effort }` bez `thinking`.

Skutek: dziesiątki tysięcy tokenów wejścia na każdym żądaniu oraz bloki `thinking` w żądaniu, które deklaruje thinking wyłączony. Czy Anthropic odrzuci taką kombinację, nie jest zweryfikowane; koszt tokenów jest niezależny od tego. Plan `2026-11-29_claude-thinking-signatures.md` kluczuje strategię tylko po `thinkingBlocks` (`:104`), a `claude-request-params.md` §11 mówi tylko, co toggle **wysyła**. Przecięcie obu planów nie jest przetestowane.

### 5.2 Wysoki: `modelMaxTokens` z ustawień omija regułę 1/10 okna **[weryfikowane]**

[`model-options.ts:132`](packages/core/src/api/model-options.ts:132):

```ts
if (shouldUseReasoningBudget({ model, settings })) {
	return settings?.modelMaxTokens || catalogDefault || DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS
}
```

`catalogDefault` jest przycięty przez `min(defaultMaxTokens, maxTokens, floor(contextWindow·0.1))` ([`:108`](packages/core/src/api/model-options.ts:108)), ale wartość z ustawień wraca **surowa**, podczas gdy druga gałąź override przycina ją do `model.maxTokens` ([`:171`](packages/core/src/api/model-options.ts:171)).

Scenariusz: profil używany z Grokiem (okno 500 K, suwak do 131 072) przełącza się na Opus 4.5 (`maxTokens: 64_000`, okno 200 000, `supportsReasoningBudget: true`, [`claude.ts:278`](packages/types/src/providers/claude.ts:278)). `max_tokens: 131072` w żądaniu → 400 od Anthropic; rezerwacja kontekstu też liczona z 131 K, więc kondensacja włącza się za wcześnie. Plan `2026-11-29_claude-request-params.md` §12 opisuje clamp tylko dla `defaultMaxTokens`; `model-options.ts` nie jest w zakresie żadnego planu.

### 5.3 Średni: podłoga `minThinkingTokens` po pułapie 80 % daje `budget == max_tokens` **[weryfikowane]**

[`model-params.ts:115`](src/api/transform/model-params.ts:115) przycina budżet do 80 % `maxTokens`, a [`model-params.ts:123`](src/api/transform/model-params.ts:123) potem podnosi go do `minThinkingTokens` (1024). Dla `maxTokens = 1024` budżet wraca do 1024 — Anthropic wymaga `max_tokens` większego niż budżet, więc to 400 i brak miejsca na odpowiedź. Osiągalne przez mechanizm z 5.2.

### 5.4 Średni: podpisy thinking rosną bez ograniczenia, trim ich nie dotyka

[`reasoningTrim.ts:150`](src/core/context-management/reasoningTrim.ts:150) rozpoznaje tylko pierwszy blok `{type:"reasoning", text}` (docstring `:149-153`). Bloki Claude to `thinking`/`redacted_thinking`, więc `selectReasoningTrims`/`applyReasoningTrims` je pomijają. Przy `signed` blok leci w każdym żądaniu, dopóki prefiks jest niezmieniony; przy `preserved` ([`thinkingHistory.ts:121`](src/core/task/thinkingHistory.ts:121)) bloki są zapisywane w historii i **nigdy nie wysyłane i nigdy nie przycinane** — długi task pisze je na dysk na darmo. Żaden plan nie wspomina o rozmiarze ani o starzeniu.

### 5.5 Średni: strict off nadal przepisuje schematy narzędzi na Responses API **[weryfikowane]**

[`responses-api/request.ts:53`](src/api/providers/responses-api/request.ts:53): `parameters: toStrictSchema(tool.function.parameters, { mcp: !strict })`. Tryb `mcp` wstrzykuje `additionalProperties: false` do **każdego** obiektu w schemacie, także natywnego ([`strict-json-schema.ts:49`](src/api/transform/strict-json-schema.ts:49)), podczas gdy `convertToolsForOpenAI` dla niestrictowego narzędzia zwraca schemat nietknięty, zmieniając tylko flagę ([`base-provider.ts:48`](src/api/providers/base-provider.ts:48)). Ten sam profil daje inne bajty narzędzi na OpenAI Native/Codex i na Chat Completions, więc przełączenie providera w trakcie taska zmienia prefiks cache.

Domyślny flip `strict: true`→`false` jest udokumentowany (`2026-11-29_strict-tools-option.md:67`, „Behaviour change for every existing profile"); [`isStrictTool`](src/api/transform/strict-json-schema.ts:89) potwierdza `profile?.strictTools === true`. Niespójność schematów między dwiema ścieżkami nie jest natomiast opisana nigdzie.

### 5.6 Niskie

- Opus 4.5 deklaruje poziomy effort ([`claude.ts:290`](packages/types/src/providers/claude.ts:290)), a rekord Bedrock rozprzestrzenia cały wpis Claude ([`bedrock.ts:115`](packages/types/src/providers/bedrock.ts:115)), więc `output_config.effort` leci też przez Converse, bez nagłówka beta `effort-2025-11-24`; [`buildAnthropicBetas`](src/api/providers/bedrock/request.ts:219) zna tylko `fine-grained-tool-streaming`. Wpływ ograniczony: ten wpis jest `deprecated: true` (EOL 2027-05-23). Decyzja właściciela zapisana w planie §9 („No change"), ale kod nadal wysyła pole.
- MiniMax: `max_tokens: maxTokens ?? 16_384` ([`minimax.ts:154`](src/api/providers/minimax.ts:154)) przy katalogowych 131 072 — niespójne z #1391.
- `redacted_thinking` przenoszone między Bedrock (base64) i Anthropic (`data`): plan (`2026-11-29_claude-thinking-signatures.md:96`) sam przyznaje, że nie zweryfikowano równości bajtów; przełączenie platformy ze blokiem redacted w historii może dać 400.
- Reasoning tekstowy (nie podpisy) przechodzi między dostawcami przy `preserveReasoning` ([`ApiRequestBuilder.ts:518`](src/core/task/ApiRequestBuilder.ts:518)): chain-of-thought dostawcy A jako `reasoning_content` dostawcy B. Zachowanie wcześniejsze, nieopisane.
- `logger.error(JSON.stringify(error, Object.getOwnPropertyNames(error), 2))` w [`fetchers/ollama.ts:149`](src/api/providers/fetchers/ollama.ts:149), `lmstudio.ts:120`, `:231`, `openrouter.ts:132`, `:176` — `AxiosError` niesie `config.headers.Authorization`, więc klucz trafia do logu. Wzorzec wcześniejszy, ale w plikach ruszanych przez #1410.

Sprawdzone i czyste: #1409 nie dubluje system promptu (brak `instructions` przy wstawionym komunikacie developer, [`responses-api/request.ts:220`](src/api/providers/responses-api/request.ts:220)); arytmetyka łańcucha odcisków z #1406 domyka się w rundzie; #1402/#1408 nie dziedziczą już klucza poprzedniego profilu przy przełączeniu; #1378/#1380 usuwają ścieżki Azure w całości; `ExchangeRecorder` nie zapisuje nagłówków.

---

## 6. Czego plany nie obejmują

1. `MEMORY.md` jako plik przepisywany przez dreama: brak kopii w `.archive/`, brak zamiany atomowej, kasowanie przy pustym skanie (1.1–1.3). Plany mówią tylko o notatkach.
2. Awarie skanu i znaczenie pustej listy dla naprawy indeksu.
3. Ekstrakcja albo drugie okno piszące w trakcie dreama (1.4). #1385 porządkuje tylko jeden task.
4. Weryfikacja `DROP` (1.5), choć MERGE i CONFLICT ją mają.
5. Łączny rozmiar promptu i czas biegu: #1403 liczy jedną notatkę, nie pięć par, nie 35 tys. znaków **wyjścia** MERGE, nie starzenie blokady (1.6–1.7).
6. Abort w procesie zostawiający stempel blokady (1.8); #1385 zna tylko wariant crashu.
7. Kolizje `sanitizeCwd` w izolowanym układzie (1.9) — `hasSlugCollision` istnieje tylko dla układu współdzielonego.
8. Limit 200 linii / 25 KB `MEMORY.md` przy ~220 notatkach (1.10).
9. Wstrzykiwanie struktury przez model do treści notatek i indeksu (1.11).
10. Zmiana nazwy profilu (2.1) i kolejność `store`/`deleteProfileSecrets` w `deleteConfig`.
11. Klucz z env przy niestandardowym `baseUrl` w CLI (2.2); plan `2026-11-29_16-30:25` opiera się na założeniu, które `openAiNativeBaseUrl` łamie.
12. `baseUrl` poza tożsamością profilu przy imporcie i syncu z chmury (2.3).
13. Filtr `!!value` przy czyszczeniu ustawień poprzedniego profilu (2.4).
14. Konsekwencja przeniesienia kluczy do `settings.json` dla redakcji sekretów (2.5): plan notuje brak watchera, nie skutek.
15. Ścieżka crawl4ai: nazwy hostów LAN, redirecty w przeglądarce, nieuwierzytelniony serwer jako źródło treści, token jawnym tekstem (3.1, 3.4).
16. Synchroniczna konwersja HTML — plan mówi „limit niepotrzebny" i podaje czas tylko dla pobrania (3.2).
17. Brak artifact store a rozmiar wyniku (3.3): zdanie planu o „24 KB fallback" czyta się jak truncacja, której kod nie robi.
18. Przejście `mode` z podpowiedzi do systemu plików (4.1); żaden z planów cloud-web go nie dotyka.
19. Zwolnienie bridge'a z rate-limitu, ograniczenie `_task_state`, serwerowa blokada „stop przed delete", sprawdzanie organizacji (4.2–4.4).
20. Przecięcie „podpisy thinking" × „toggle reasoning" (5.1); każdy plan zna tylko swoją połowę.
21. Nieprzycięty `modelMaxTokens` i kolejność pułap/podłoga (5.2, 5.3); `model-options.ts` i `model-params.ts` nie występują w zakresie żadnego planu.
22. Ograniczenie rozmiaru zapisanych i wysyłanych bloków thinking (5.4).
23. Asymetria schematów narzędzi między Responses API a Chat Completions przy strict off (5.5).
24. Higiena sekretów w fetcherach modeli (5.6).

---

## 7. Kolejność napraw

1. Guard w `syncMemoryIndex`: przy zerowej liczbie nagłówków przy niepustym indeksie nic nie usuwaj; `MEMORY.md` kopiuj do `.archive/` przed każdym zapisem. (1.1, 1.2)
2. `deleteConfig` nie może usuwać sekretów, gdy ten sam `id` ma inny wpis; albo zmiana nazwy przez jedną operację. (2.1)
3. Ścieżka crawl4ai — tylko jeśli chcesz niezależności od obrazu serwera: powtórzyć `assertAllowedTarget` (rozwiązywanie nazw) przed wysłaniem do crawl4ai i odrzucać odpowiedź, której `url` jest prywatny. Redirectów i tak nie da się w pełni domknąć po naszej stronie; prawdziwa naprawa redirectu należy do serwera. (3.1)
4. Rozmiar HTML → markdown: pułap wejścia do konwersji albo konwersja w workerze z timeoutem. (3.2)
5. `mode` w `submitUserMessage` przez `getModeBySlug`, odrzucenie nieznanego. (4.1)
6. `withApiKeyFromEnv` tylko gdy adres jest domyślny dla providera. (2.2)
7. `prepare` w `thinkingHistory` musi dostać ustawienie reasoningu. (5.1)
8. `modelMaxTokens` przycięty tak samo jak `catalogDefault`. (5.2)
9. Atomowe zapisy plików stanu i `MEMORY.md`; rollback blokady w ścieżce abortu. (1.3, 1.8)
10. Reszta wg tabeli na początku.

---

## 8. Sprostowania do pierwszej wersji tego dokumentu

Pierwsza wersja powstała z czterech równoległych przejść i zawierała błędy. Poniżej to, co po sprawdzeniu w kodzie okazało się nieprawdą.

| Twierdzenie z pierwszej wersji                                                              | Co jest w kodzie                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| „55 commitów, w tym 23 z 2026-11-25"                                                        | `8ceec1be9..df4ab25be` to 37 commitów: 36 z 2026-11-29 i 1 z 2026-11-25. Gałąź `#1377` jest z 2026-11-25, reszta 2026-11-25 to `d51df99c7..8ceec1be9`, czego zakres nie obejmuje — powiedziane teraz wprost w nagłówku.                                                                                                                                                                     |
| „`consolidateMemories` woła `scanAllMemoryFiles` pięć razy"                                 | Cztery razy (`:336`, `:340`, `:349`, `:371`).                                                                                                                                                                                                                                                                                                                                               |
| „`mode: "../../../../etc"` czyta `/etc` i wstrzykuje `/etc/passwd`"                         | Przy `path.join(dir, "rules-../../../../etc")` pierwszy `..` tylko zdejmuje segment `rules-..`, więc wyjście zależy od głębokości katalogu. Z 5 poziomów wychodzi `/home/etc`, głębiej `/`. Wyjście poza workspace jest realne, konkretna ścieżka `/etc` — nie.                                                                                                                             |
| „turndown: 4.5 MB → 103 s"                                                                  | Własny pomiar: 1 MB → 2.9 s, 2 MB → 11.1 s, 3 MB → 24.8 s (wzrost kwadratowy). Rząd dla 10 MB to 4–5 min, nie ~103 s. Wniosek bez zmian.                                                                                                                                                                                                                                                    |
| „crawl4ai omija całą walidację adresu (LAN, cloudapi)" — **wysoki**                         | Zmierzone na wdrożonym serwerze 0.9.5: `192.168.50.194`, `127.0.0.1`, `169.254.169.254`, `epyc`, `cloudapi`, `localtest.me` i `127.0.0.1.nip.io` — wszystkie 400 `URL blocked (SSRF protection)`. Serwer rozwiązuje nazwy i odpakowuje IPv4 z IPv6 (`/app/utils.py:352`). Niezabezpieczone zostają redirecty, rebinding i cudzy obraz serwera. Ocena zmieniona na **średni warunkowy**.     |
| „`withApiKeyFromEnv` uzupełnia klucz dla każdego providera z polem" — bez wskazania warstwy | Uzupełnianie działa **tylko w CLI**: [`src/api/index.ts:177`](src/api/index.ts:177) woła je pod `readCliRuntimeEnv(process.env).isCliRuntime`, a CLI woła je dodatkowo w walidacji ([`provider-config.ts:91`](apps/cli/src/lib/utils/provider-config.ts:91)). W VS Code żaden klucz z env nie jest podstawiany. Zakres 2.2 zawężony do CLI; sama luka (`baseUrl` + klucz z env) się trzyma. |
| „`renameApiConfiguration` nie ma testów, grep znajduje tylko test toastu"                   | Grep `renameApiConfiguration` znajduje `SettingsView.spec.tsx` i `webviewMessageHandler.storageErrorToast.spec.ts` — oba o UI/toaście, żaden o zachowaniu sekretów. Wniosek się trzyma, uzasadnienie było nieprecyzyjne.                                                                                                                                                                    |
| „`CloudSecretValues` czyta profil z secret storage"                                         | Czyta z `listProfileSettings()`, ale `refresh()` wisi na `context.secrets.onDidChange` i starcie chmury, więc klucz dodany do `settings.json` bez zmiany w secret storage nie trafia na listę.                                                                                                                                                                                              |
| „`_task_state` rośnie bez ograniczenia"                                                     | Nie sprawdzone samodzielnie; zostaje jako niskie, bez zmiany oceny.                                                                                                                                                                                                                                                                                                                         |
| „retired provider także trafia do `secretValuesOf`" (uwaga z przejścia)                     | `toPersistedProfile` dla retired/unknown pakuje wszystko w `opaqueLegacyPayload` ([`profiles/index.ts:62`](packages/core/src/profiles/index.ts:62)), a `toFlatProfile` tego nie rozkłada — `secretValuesOf` widzi więc tylko `apiProvider`. Etykieta „niskie" w tabeli jest zawyżona; problem dotyczy wyłącznie znanych providerów z kluczem dodanym poza sekretami.                        |
| „#1367 i #1370 dodają endpointy POST" (założenie przejścia)                                 | Nie dodają. Oba commity ruszają `live.js`/`app.css`/`render.js`/szablony; sterowanie idzie przez `task:command` z kontrolą roli, sesji i własności.                                                                                                                                                                                                                                         |
