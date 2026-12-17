# Models, Providers and Accounts

How Iris lists models, lets the user choose one, names and draws them, keeps a session on the model it was given, picks the model a new session starts on, stores fallback chains on the gateway, tells the user when a fallback answered, and shows provider sign-ins and pooled accounts. Hermes owns every provider, credential, model catalog and fallback walk. Iris reads what a gateway reports, sends the user's choices back, and keeps a few choices of its own on this computer.

Related guides: [transport and the bridge plugin core](transport.md), [technical guide](../TECHNICAL-GUIDE.md), [bridge plugin README](../plugins/iris-gateway-bridge/README.md).

## Overview

| Concern | Decides | Code |
|---|---|---|
| Model list of an agent | the gateway (`GET /api/model/options`) | [`gateway.rs`](../src-tauri/src/gateway.rs) `get_model_options_with` |
| Choosing a model | the shared picker | [`ModelPicker.svelte`](../src/lib/components/ModelPicker.svelte), [`ModelPickerPopover.svelte`](../src/lib/components/ModelPickerPopover.svelte), [`modelPicker.ts`](../src/lib/modelPicker.ts) |
| Reasoning effort levels of a model | the gateway where it says; else Iris, by model family | [`reasoningEffort.ts`](../src/lib/reasoningEffort.ts) |
| Reasoning effort of a session | Iris, sent with every run beside the model | [`session_models.rs`](../src-tauri/src/session_models.rs), [`modelPicker.ts`](../src/lib/modelPicker.ts) |
| How a model reads and which logo it gets | Iris | [`modelDisplay.ts`](../src/lib/modelDisplay.ts), [`labIcons.ts`](../src/lib/labIcons.ts), [`ModelLabel.svelte`](../src/lib/components/ModelLabel.svelte), [`LabIcon.svelte`](../src/lib/components/LabIcon.svelte) |
| The model of an existing session | Iris, sent with every run | [`session_models.rs`](../src-tauri/src/session_models.rs) |
| The model a new session starts on | Iris settings, checked against the gateway's list | [`agentModels.ts`](../src/lib/agentModels.ts), [`sessionSetup.ts`](../src/lib/sessionSetup.ts) |
| Fallback chain and the walk along it | Hermes, per profile; Iris reads and writes it through the bridge | [`model_chain.py`](../plugins/iris-gateway-bridge/model_chain.py), [`agent_models.rs`](../src-tauri/src/agent_models.rs) |
| Sub-agent default model & effort | Hermes `delegation` config, per profile; Iris reads and writes it through the bridge | [`delegation_defaults.py`](../plugins/iris-gateway-bridge/delegation_defaults.py), [`agent_models.rs`](../src-tauri/src/agent_models.rs), [`hostDelegation.ts`](../src/lib/settings/agents/hostDelegation.ts) |
| Computer use model routing | Hermes `tool_routes` (`name: computer_use`), per profile; Iris reads/writes it and discovers scopes through the bridge | [`tool_routes.py`](../plugins/iris-gateway-bridge/tool_routes.py), [`agent_models.rs`](../src-tauri/src/agent_models.rs), [`hostToolRoutes.ts`](../src/lib/settings/agents/hostToolRoutes.ts), [`ComputerUseModelRow.svelte`](../src/lib/settings/agents/ComputerUseModelRow.svelte) |
| Notice that a turn moved to another model | Iris, from bridge events, live `model.route` stream frames, or the run's own report | [`modelNotices.ts`](../src/lib/modelNotices.ts), [`ModelNoticeLine.svelte`](../src/lib/components/ModelNoticeLine.svelte) |
| Provider sign-in status and sign-in | Hermes; Iris shows it and starts what the gateway allows | [`provider_auth.py`](../plugins/iris-gateway-bridge/provider_auth.py), [`provider_auth.rs`](../src-tauri/src/provider_auth.rs), [`providerAuth.ts`](../src/lib/settings/providerAuth.ts) |
| Pooled provider accounts | Hermes credential pool; Iris reorders it through the bridge | [`account_pool.py`](../plugins/iris-gateway-bridge/account_pool.py), [`account_pool.rs`](../src-tauri/src/account_pool.rs) |

Rules that hold everywhere:

- **Credentials never reach the webview.** Bearer tokens are added in Rust; provider keys, OAuth tokens and pooled credentials stay on the gateway host. Every bridge answer is rebuilt from an allow-list twice: once in the plugin, once in Rust.
- **The raw model id is the value.** Requests, config entries, favorites and comparisons use the gateway's provider slug and model id. Only what is displayed is derived.
- **A missing bridge plugin is not an error.** A route that answers 404 or 405 (and, for provider sign-in and fallback chains, 501) is reported as `bridgeAvailable: false`, and the surface says what it cannot do.
- **Nothing here polls while it is not on screen**, apart from the two timers named in [Known limitations](#known-limitations).

## Model list

`GET /api/model/options` is the only source of providers and models. The answer is normalized in Rust into `ModelOptionsResponse { model, provider, providers[] }`; each provider carries `slug`, `name`, `isCurrent` (the gateway's default provider), `isUserDefined` (a custom endpoint), `authenticated` (`true`, `false` or unknown), `models`, `featuredModels`, `totalModels`, and for providers that are not connected `authType`, `keyEnv` (a variable name, never a value) and a one-line `warning`.

- **Full list per provider:** `providerModels` uses `models`, falling back to `featuredModels` when `models` is empty, without repeats.
- **Connected:** `authenticated === true` or `isUserDefined`. Providers that are not connected are listed last and badged, never hidden. Nothing from the answer is filtered out.
- **Cached form vs. re-probe:** every picker reads the cached form. `refresh_model_options` asks for `?refresh=true`, which re-probes every provider catalog, with a 90 second timeout; only **Settings → Models & providers → Refresh** uses it.
- **Composer cache (`App.svelte`, `ensureAgentMetadata`):** one answer per agent in `modelOptionsByAgent`, loaded when a session of that agent is shown; the picker's **↻** reloads it (cached form). After each load the connected providers of every agent on the same host are merged into each other (`mergeSameHostModelOptions`), so a profile that answered from a cold static catalog does not hide models another profile on the same gateway already listed. When a saved favorite on a connected provider is still missing after a load, one quiet reload follows 2.5 seconds later.
- **Settings pickers** load their own answers (`getModelOptions` per agent) and do not use the composer cache or the same-host merge. The pickers that apply to all agents use `mergeModelOptions`, the union of every reachable host: providers merged by slug, connected if connected anywhere, no default model.

## Local and custom endpoints

Settings → Models & providers → Local & custom endpoints operates on the selected agent's Hermes profile. [CustomEndpoints.svelte](../src/lib/settings/providers/CustomEndpoints.svelte) calls the `custom_endpoints` IPC command for list, save, delete, discover and status. [custom_endpoints.rs](../src-tauri/src/custom_endpoints.rs) validates and projects the request and response, and routes native hosts using the profile's authenticated `plugin.iris-gateway-bridge.custom_endpoints` RPC. Legacy hosts receive `POST /api/iris/model/custom-endpoints` through a no-redirect authenticated client at that profile's URL. The web dispatcher exposes the same command within the Iris server's existing authority. An absent method or route returns `bridgeAvailable: false`.

[The bridge](../plugins/iris-gateway-bridge/custom_endpoints.py) uses Hermes's profile-scoped config path and save helper to read and change the raw `custom_providers` list. Reading raw YAML preserves environment-variable references and avoids writing expanded secrets or default settings. It preserves other entries and existing fields of an edited entry, rejects malformed documents, ambiguous identities and read-only configuration, and returns only the endpoint identity, name, safe base URL and model ID. The `providers:` mapping and other provider configuration mechanisms remain managed on the gateway. A URL change on an entry with stored credentials or headers is refused. Saving an offline model ID does not require a successful discovery. No lifecycle command is issued.

Discovery makes a bounded, unauthenticated HTTP(S) GET to the base's `/models` resource (or `/v1/models` for a bare host). It resolves and checks the destination address, pins that address for the request, rejects link-local and other unsupported address types, and uses normal TLS verification. Redirects are refused. Only model IDs survive parsing; neither body contents nor secrets are returned. Status reads the saved endpoints of the requested profile and compares returned IDs to the exact model rows. The shared picker requests these checks when open, discards late results after close or profile change, and starts no timer. Missing bridge data is shown as unavailable. A failed or mismatched probe is stopped, and models remain selectable.

Both native and legacy catalog responses use the same Rust parser for safe `api_url` and `aliases` metadata. The IPC client attaches the originating profile to custom provider rows. The composer does not merge custom model lists between profiles on the same host. After a successful edit, Settings refreshes the profile's catalog and updates the composer's cached answer. Preview has two independently editable sample endpoints per profile, one responding with a model and one offline.

### Desktop local model lifecycle

[local_models.rs](../src-tauri/src/local_models.rs) owns the desktop-only `local_model_runtime` IPC command. `list` and `save` manage a separate, atomically replaced `local-models.json` beside Iris's configuration. Each entry binds trusted start/stop executable paths and argv, a GPU group and optional conflict port to the exact agent, host address, profile, saved endpoint identity, URL and model ID. The saved endpoint must still match the authenticated bridge list before any command can run. Native and explicitly selected legacy HTTP gateway connections use their existing endpoint and running-session contracts. The HTTP web dispatcher returns unavailable for lifecycle listing and forbids all other lifecycle requests.

The chat picker supplies its agent and session identity via [localModels.ts](../src/lib/localModels.ts). The optional managed rows use direct, bounded, proxy-free loopback model-list probes, with redirects disabled. A refused TCP connection establishes stopped state. An exact singleton model list establishes ready state. A live listener with a failed, malformed, or ambiguous model response is unverified. The GPU group spans the desktop's stored entries, and a swap is possible only when exactly one known running member can be stopped. The target and all other group members are freshly verified before starting.

The read-only `plan` returns the current and requested model, warning port, and a token covering the configuration and observed conflict state. The confirm button sends `apply` with that token and explicit conflict acceptance if required. Apply takes the exclusive lifecycle lock, recomputes the plan, rejects changed state, and fails closed on active or unverifiable local sessions. Local turn admissions hold a shared lock, including restart continuations. The gate covers Iris admissions, while independent clients of Hermes or the model server can initiate work outside Iris's process. Native session entry checks and HTTP bridge running-session checks cover the configured local profiles.

The process runner passes argv directly to the executable, uses null standard streams, and hides the console on Windows. Stop must exit successfully and close its endpoint's port before start is admitted. Each command and verification phase has a 90-second wait budget with three-second network checks. The progress event `iris://local-model-progress` reports Unloading and Starting inline. A successful start requires the exact singleton served model ID. Errors refresh the status and leave the chat selection as it was. The picker discards late selections if the session or picker generation changes. Unload requires a verified running model and a stop command.

In standalone Preview, the first agent has two managed sample models in one GPU group. The offline model uses a simulated conflict on port 9000. Try cancellation, swapping, unloading, loading again, and a scripted active turn in another local session. Enter `["fail"]` in the start or stop arguments to simulate an error. Preview changes affect only the in-memory sample fixtures.

## Model picker

**Rule: every place where the user chooses a model renders [`ModelPicker.svelte`](../src/lib/components/ModelPicker.svelte).** No surface adds its own `<select>` of models or copies the picker's markup.

- **One component:** a trigger button showing the current choice, plus the popover it opens ([`ModelPickerPopover.svelte`](../src/lib/components/ModelPickerPopover.svelte), a non-modal `role="dialog"` used only through `ModelPicker`). Search, favorites, provider groups, the fold of providers that are not connected, the reasoning effort control and keyboard handling live there once.
- Ordinary model and effort choices apply immediately and close the popover. A managed local model that requires a lifecycle action opens an inline confirmation and applies the normal selection only after successful readiness verification.
- **The surface owns the catalog data.** A surface passes `options`, `loading`, `loadError`, `onRefresh`, the shared `favorites` with `onToggleFavorite`, the current choice and `onSelect`. The shared popover checks custom model availability on open using the originating profile. `onSelect` may reject: the popover then stays open and shows the surface's `error`.

### Picker surfaces

| Surface | File | Model list | No-selection row |
|---|---|---|---|
| Composer bar and `/model` | [`ChatWorkspace.svelte`](../src/lib/components/ChatWorkspace.svelte) | the session's agent (composer cache) | **Agent default**, only in a new session before its first message; the trigger then shows only the model it resolves to (`triggerOrder: 'model-only'`) |
| Settings → Agents, **All agents**: default model | [`AgentsSection.svelte`](../src/lib/settings/sections/AgentsSection.svelte) | union of every reachable host | **Each agent's own default** |
| Settings → Agents, **All agents**: sub-agent model | `AgentsSection.svelte` | union of every reachable host | **Same as agent** (`showReasoning`, `allowInheritEffort`) |
| Settings → Agents, **All agents**: computer use model | [`ComputerUseModelRow.svelte`](../src/lib/settings/agents/ComputerUseModelRow.svelte) | union of every reachable host | **Off — use default model** (`showReasoning`, `allowInheritEffort`) |
| Settings → Agents, **All agents**: each fallback | [`FallbackModelsList.svelte`](../src/lib/settings/agents/FallbackModelsList.svelte) | union of every reachable host | none |
| Settings → Agents, one agent: default model | [`AgentModelCard.svelte`](../src/lib/settings/agents/AgentModelCard.svelte) | that agent | the inherited value, model first, muted, then **inherited** or **host default** (`triggerOrder: 'model-first'`) |
| Settings → Agents, one agent: sub-agent model | `AgentModelCard.svelte` | that agent | **Same as agent** (`showReasoning`, `allowInheritEffort`) |
| Settings → Agents, one agent: computer use model | `ComputerUseModelRow.svelte` | that agent | **Off — use default model** (`showReasoning`, `allowInheritEffort`) |
| Settings → Agents, one agent: each fallback | `FallbackModelsList.svelte` | that agent | none |
| Settings → New session defaults: naming model | [`NewSessionDefaultsSection.svelte`](../src/lib/settings/sections/NewSessionDefaultsSection.svelte) (behaviour owned by session naming) | the agent new sessions would start on | **Automatic (a small, fast model)** |

To add a surface: load the agent's `getModelOptions` answer in the surface (reload when the host or agent changes), render `ModelPicker`, pass the favorites list and toggle `App.svelte` owns, add a row to this table and a block to one of the component tests named in [Tests and checks](#tests-and-checks).

### Props that differ per surface

- `defaultOption` `{ label, hint?, model?, provider?, triggerOrder? }` adds the no-selection row; `onSelect(null)` reports it. `model` is what that choice currently resolves to. `triggerOrder` is `label-first` (default), `model-first` (an inherited value) or `model-only` (just the resolved model, or the placeholder until known).
- `disabledModels` `{ provider, model, reason }[]`: listed but not selectable, reason shown on the row. A fallback row passes the default model (`already the default`) and the chain's other entries (`already Fallback N`).
- `unset`: nothing chosen and nothing stands in for it (a new fallback row). No row is marked and the header reads "None selected".
- `showReasoning`, `allowInheritEffort` and `reasoningEffort`: the level sent for the current choice, or `null` when none was sent. With `showReasoning` the trigger also shows that level after the model. `allowInheritEffort` (used by Settings → Agents sub-agent pickers) adds an explicit **Inherit** button to the Effort row, preserves unset effort when clicking a model row, and displays `· Inherit` on the trigger for a pinned model with inherited effort. `usualEffort` is the level the user last chose anywhere; a model picked while no level was sent gets it (when `allowInheritEffort` is false).
- `title` and `activeLabel` ("active" in the composer, "selected" elsewhere) are read out, not shown: the popover's heading and the word behind the check mark of the chosen row. `sourceNote` (whose models are listed) is the line under the search box.
- `prefer` (`above` or `below`), `placeholder`, `triggerSize`, `showProvider` (left out when the provider name only repeats the lab), trigger classes and labels, and `focusOnClose` (the composer returns focus to its text box).
- **Which row is marked (`resolvePickerSelection`):** with a no-selection row, only an explicit choice is marked; without one, a session with no model marks the gateway default, which is what it actually uses. The composer marks the model serving a running turn (`activeRun.servedModel`) ahead of the session's model.

### Popover behaviour

- **Layout, top to bottom:** the search box (with **↻** when the surface can reload the list, and the `sourceNote` under it), the no-selection row, **Favorites**, **All models** (provider groups), and with `showReasoning` the effort control. Only the list in the middle scrolls.
- **Every open:** the search is empty and focused. The provider holding the chosen model is open and that row is scrolled into view, unless the model is already listed under Favorites (`initiallyExpanded`); every other provider is collapsed. The same happens when the model list arrives while the popover is open.
- **Providers:** connected ones first, the gateway's default provider first among them, then by name; a row shows a chevron, the logo, the name, **default** for the gateway's default provider, **custom** for a custom endpoint, a dot while it is collapsed and holds the chosen model, and the model count. Providers that are not connected sit under one collapsed row, **Not connected**, with their count; it opens by itself when the chosen model is in one of them. Nothing from the answer is left out.
- **Model rows:** the label, a check mark on the chosen row, and a star. The star shows while the pointer or the focus is on the row, stays visible on a starred model in a provider group, and is always visible where the pointer cannot hover. With `showReasoning` a row also shows the levels of its own model while the pointer or the focus is on it; the level a click on the row would send is outlined.
- **Search:** every word of the query must occur in a model's raw id, readable name or lab name (`modelMatchesSearch`); a match on a provider's name or slug lists all its models. Matches are one flat list (`searchRows`): favorites first, then the providers in their order, each row tagged with the provider that offers it (and **not connected** where that applies). A favorite is listed once. `Enter` in the search box picks the first match.
- **States:** "Loading available providers…", the gateway's reason with **Try again** (only when a reason and a refresh handler exist), "No matching models found.", "The gateway returned no providers.", "This provider lists no models." Favorites, the no-selection row and the effort control stay usable while the list is unavailable.
- **Placement:** rendered under `<body>` (`portal`), `position: fixed`, `z-index` above dialogs, so neither an ancestor's `overflow` nor its `backdrop-filter` can clip or re-base it. `computePopoverPlacement` uses the trigger's rectangle on open, on resize and when a pane behind it scrolls: the preferred side, flipped when that side has less than 320 px and the other has more; width at most 448 px and height at most 560 px, clamped to the window. It fades in from the side of its trigger, not at all under reduced motion.
- **Dismissal:** `Esc` is caught on the window in the capture phase and stopped, so a dialog or the Settings view underneath stays open; a pointer press outside closes; a pick closes. After `Esc` or a pick focus returns to the trigger (or `focusOnClose`).
- **Keyboard:** `↑`/`↓` (`modelPicker.previous` / `modelPicker.next`) move through the elements marked `data-nav`: the search box, the no-selection row, model rows, provider rows and the effort control. `→`/`←` (`modelPicker.levelNext` / `modelPicker.levelPrevious`) move from a model row to its levels and along them, and along the levels of the effort control. `Enter` in the search box (`modelPicker.pickFirst`) picks the first match. Star buttons are reached with `Tab`.

## Reasoning effort

**Rule: a level always belongs to a model, and what Iris shows is what it sends.** [`reasoningEffort.ts`](../src/lib/reasoningEffort.ts) is the only place that knows which levels exist and which of them a model offers.

- **Levels:** `none` (Off), `minimal` (Min), `low`, `medium` (Med), `high`, `xhigh` (XHigh) and `max`, weakest first (`EFFORT_LADDER`). The value is what the gateway receives. A model that only switches reasoning on or off has one level besides Off, which reads **On** (`effortText`).
- **Levels of a model (`effortLevelsFor(model, capabilities)`), first answer wins:**
  1. **The gateway.** `capabilities[model]` of `GET /api/model/options`: `reasoning: false` means the model has no control; a `reasoning_efforts` list is used as given, in ladder order.
  2. **The model family.** `FAMILY_LEVELS` is tested against the bare id (lower case, no vendor path, region prefix, bracket suffix or `:tag`, version dots as hyphens). It follows what Hermes sends on the wire for Claude, GPT, Gemini, Grok, DeepSeek, GLM, Kimi and Muse models, so a level Hermes would only map to another one is not offered. A rule that takes levels away names the generations it was checked against; a newer member of the family falls through to the family's widest set or to the full range.
  3. **The full range** Off, Low, Med, High, XHigh, Max. The gateway runs a level a model lacks at the nearest lower one, so a model Iris knows nothing about is never capped.
  `can_disable_reasoning` from the gateway adds or removes Off for a family or full-range answer. `providerModelEfforts` reads the entry of a provider's model; `source` says which of the three answered.
- **Fitting (`effortInEffect`):** a level kept from one model is fitted to the next: the same level when the model offers it, else the nearest weaker one, else the weakest it has. Off is only ever chosen when Off was asked for and exists. A missing level reads as `medium` (`DEFAULT_REASONING_EFFORT`).
- **Control (`resolvePickerEffort`):** only the composer picker shows it (`showReasoning`), because only a session request can carry a level. It lists the levels of the model in use and marks the level in effect; none is marked for a session Iris sent no level for. A click sends that model again with the level, which changes only the level. On **Agent default** it lists the levels of the model the default stands for, and a click chooses that model with the level. It says so when the model has no control or when there is no model to set a level for.
- **Picking a model:** a click on a model row sends the level in use, fitted to that model; while none was sent, the usual level, else Medium. A click on one of the row's levels sends that level. A model without a control is sent no `model_options`.
- **The usual level:** a selection whose level was clicked itself (the effort control or a level on a row) carries `effortChosen`. `App.svelte` keeps the last such level as `usualEffort` and stores it as `usualReasoningEffort` in `session-state.json`. A level that only came along with a click on a model, fitted to it, is not kept: it says nothing about what the user wants elsewhere.
- **Sending:** the level travels as `model_options.reasoning_effort` of `POST /api/sessions/{id}/model`, together with the model.
- **Remembering:** Rust stores `model_options` with the session's model choice, re-sends it with every run and reports the level on the session (`reasoningEffort` of a session summary, set in `finish_session`; see [Session model choice](#session-model-choice)). Nothing else keeps it, so a fork, a session continued under a new id, a refresh and a restart all show the level their runs are sent with. Earlier versions kept a second copy in `session-state.json`; it is ignored and dropped at the next save.
- **New sessions:** the level picked is kept on the pending session. The first message applies a level only when a model is set for the session (picked, or the default model from Settings → Agents): sending a model pins the session to it, so a session left on the agent's own default gets no request and shows no level. The level is the one picked for the session, else the usual level, else Medium (`startingEffort` in `sessionSetup.ts`), fitted to the model; the composer shows it before the first message. A level the user picked for the session must be accepted before the run starts; one nobody picked for it is sent best-effort, never fails a first message, and is shown afterwards only when the gateway accepted it.
- **Extending:** a gateway that declares `reasoning_efforts` for a model needs nothing. Otherwise add a row to `FAMILY_LEVELS` only to take levels away from the full range or to add Minimal, and a row to the table in `reasoningEffort.test.ts`.

## Model names and logos

**Rule: a model is only shown through [`ModelLabel.svelte`](../src/lib/components/ModelLabel.svelte), and only [`modelDisplay.ts`](../src/lib/modelDisplay.ts) turns a model id into words.** The raw id is the `title` tooltip and `data-model-id`; it is never visible text.

- **Display module:** `describeModel(id, { provider?, displayName? })` returns `{ id, lab, labName, icon, name, stamp, via }`, cached per id, provider and supplied name. `labelModels` / `labelModelIds` label one list and add a `tag` where two entries would read the same. `modelDisplayName`, `modelAccessibleName` (lab plus name) and `modelTooltip` (raw id plus provider) are for text that cannot hold an icon. `describeProvider(slug, models)` picks a provider row's logo.
- **Lab, in order:** the vendor segment of the id when it names a lab (`vendor/model`, `vendor:model`, a cloud `region.vendor.model` id; the last recognised vendor wins); then the family, by the leading word (`FAMILY_LAB`); then the provider, only when its rule is marked `firstParty`. Otherwise the lab is `null` and the neutral icon is drawn. A reseller or router never decides the lab.
- **Logo (`MODEL_ICONS`, the one table to change):** `MODEL_ICONS.family` first, by the leading word (Claude, Gemini, Grok, Gemma, Kimi, Nova, Hunyuan), then `MODEL_ICONS.lab`. Anthropic models use the Claude mark and xAI models the Grok mark; the Anthropic and xAI marks are not bundled. The provider is never consulted, so a model reached through a router or a cloud keeps its own logo. A family logo applies only to the lab that publishes the family: `nvidia/llama-…` takes NVIDIA's logo. The accessible name stays the lab's name whichever logo is drawn.
- **Provider logos (`PROVIDERS`, `SERVICE_NAMES`):** a rule names the lab behind a slug, a service logo, or both; a rule with only a lab uses that lab's model logo, so a group header matches its rows (the Gemini and Google providers show the Gemini mark; the Antigravity provider keeps its own). A provider without a rule takes its models' shared logo, the lab's logo when one lab has several, and the neutral icon otherwise.
- **Name, in order:** brackets (`[1m]`), an `@suffix`, a cloud revision suffix (`-v1:0`), `provider:model` prefixes, a trailing `:tag`, path segments and a region/vendor dot prefix are split off (context and tag suffixes become trailing words, prefixes become `via`). Date stamps (`YYYYMMDD`, `YYYY-MM-DD`, `YYMMDD`, `MMDD`, `YYMM`, `latest`) become `stamp`; the first token is never a date. A leading company word and the word `claude` are dropped; family names that are the lab's name (Gemini, GPT, DeepSeek, Grok, Kimi, GLM, Qwen, MiniMax) stay. Two short digit groups become one version (`5-2` → `5.2`); an older id with the version first (`claude-3-5-haiku`) is reordered so the tier leads. Tokens are cased through `WORDS`, sizes and single-letter versions are upper-cased, everything else capitalised. Hyphenated official names keep the hyphen (`GPT-…`, `GLM-…`, `DeepSeek-V…`, `Phi-…`); the o-series stays lower case; `NAME_OVERRIDES` holds the few names the rules cannot produce.
- **Supplied names:** a `displayName` wins when usable (not the id again, no path characters, not overly long). `GET /api/model/options` lists ids only today, so every name is derived.
- **Collisions:** entries of one list with the same name get the first detail that tells all of them apart: date stamp, provider (name, else slug), routing prefix, raw id. An entry without that detail stays plain. List owners compute tags: the picker per provider group (over the provider's whole list, so a search never changes a name), Favorites, the settings favorites list, and the sidebar over the distinct models of its sessions.
- **`LabIcon.svelte`:** an inline `<svg>` sized `max(1.15em, 12px)` (dense labels `max(1.05em, 12px)`), same square box for every logo, no backing shape. With a `label` it is `role="img"`; without one, decorative. `muted` draws it grey and faint. A drawing that defines gradients, masks or filters gets ids unique to each copy (`scopeSvgIds` with `$props.id()`).
- **Colour:** logos are drawn in their official colours, with no chip behind them. Marks that are officially black with a white variant are bundled as files that draw with `currentColor`, so they are black on a light theme and white on a dark one. Colours too dark for a dark surface are listed per logo in `DARK_FILLS` and drawn through `var(--logo-dark-fill, <official colour>)`; a dark theme sets `--logo-dark-fill: currentColor` (`dusk.css` does). No logo paints a fixed black or white.
- **Files:** unmodified SVGs from Lobe Icons (MIT) in [`src/assets/lab-icons/`](../src/assets/lab-icons/README.md), with the licence, the source and a table of every file. Each is imported by name with `?raw`, so only listed files are bundled and nothing is fetched at run time. The neutral three-layer icon is Iris's own drawing.
- **Unknown ids:** a development build logs each id without a lab once (`console.debug`, prefix `[modelDisplay]`); test runs stay quiet.
- **Extending:** a new family of a known lab → `FAMILY_LAB`; a new lab → `LabId`, `LABS`, `VENDOR_LAB`, `FAMILY_LAB`, `MODEL_ICONS.lab` and the file per the assets README; a product logo for a family → the file plus `MODEL_ICONS.family`; a provider logo → `PROVIDERS` (and `SERVICE_NAMES` for a service's own mark); a wrong name → fix the rule, else `NAME_OVERRIDES`. Every case adds a row to the tables in `modelDisplay.test.ts`.

## Model tints and the borderless logo

A surface that stands for one model, such as a pill, a row or a pane, can carry that model's colour and its logo with a working halo. Both follow the model's lab, exactly like its logo, so a router or a cloud never changes them.

- **Tint ([`modelTint.ts`](../src/lib/modelTint.ts)):** `modelTint(model, { provider? })` returns `{ id, background, edge, ink, halo, glow, mark }`: a translucent wash, its hairline edge, the text ink on it, the ring and glow of the working halo, and the colour of a logo that has none of its own. `labTint(lab)` does the same from a lab. `LAB_TINT` is the one table to change: Google models are `gemini` (blue-violet), Anthropic `claude` (terracotta), OpenAI `openai` (emerald), xAI `grok` (silver-slate). Every other lab, an unknown maker and an empty id take `accent`, the Iris violet.
- **Colours live in the theme:** the module holds no colour. Each part is a reference to a token `--model-tint-<id>-<bg|edge|ink|halo|glow|mark>` in [`dusk.css`](../src/theme/dusk.css), so a theme sets the colours and must define all six for every id in `MODEL_TINT_IDS` (`modelTint.test.ts` checks this). To add a tint, add the id, its lab in `LAB_TINT` and the six tokens.
- **Using a tint:** put `modelTintStyle(tint)` in the `style` of the surface. It sets `--model-tint-bg`, `-edge`, `-ink`, `-halo`, `-glow` and `-mark`; the surface's CSS and everything inside it read those.
- **Borderless logo ([`ModelLogo.svelte`](../src/lib/components/ModelLogo.svelte)):** props `model`, `provider?`, `size` (logo edge in pixels; the default is 19, and every sub-agent surface passes its own: 14 for a pill and the agent pane's header, 15 for a row, 16 for a compare column's heading, 13 in the compare picker and 26 for the stream pane's header), `working`, `ring`, `label?`, `decorative?`. It wraps `LabIcon` with a transparent background and no disc, border or plate, and sets the model's tint on itself, so it also works outside a tinted surface. With `ring` (default) the box is 1.58 times the logo, which keeps room for the halo so nothing shifts when work starts or stops; `ring={false}` is the bare logo for a line of text: the wrapper becomes a plain inline box (`iris-model-logo-inline`) and the drawing an inline image in it, so nothing in the line is a flex or block box that a webview would put line breaks around when the line is copied. A logo with no colour of its own (OpenAI, Grok) is drawn in the tint's `mark`.
- **Working halo:** `working` adds `iris-model-logo-working` and `data-working="true"`: a conic-gradient ring orbits the logo once every 1.4 seconds and a radial glow breathes behind it, in the tint's `halo` and `glow`. Only `transform` and `opacity` are animated, in CSS, with no timers. When `working` is false the ring and glow are not drawn at all. Under `prefers-reduced-motion` both hold still and the still ring marks the state.
- **Accessible name:** the lab's name, as for `LabIcon`; pass `decorative` when the model's name is written next to the logo, or `label` to read something else.

## Favorites

One list for every picker and every agent: `{ provider, model }` pairs in `ui.favoriteModels` of the config file, saved through `save_ui_preferences`. `App.svelte` owns the list and always sends the complete `ui` object, so saving another preference never drops favorites. Nothing is kept in browser storage.

- **Starring:** the star beside any model row toggles it (`toggleFavorite`); a failed save rolls back and the composer shows "Could not save favorites: …".
- **Unavailable favorites:** resolved against the current answer (`resolveFavorites`). A favorite whose provider or model the gateway no longer offers stays listed, struck through with **unavailable**, not selectable, still removable, because another agent's gateway may offer it. While the list is unknown nothing is flagged.
- **Ordering:** **Settings → New session defaults → Favorite models** lists them with **↑**, **↓** and **Remove** (`moveFavorite`, `removeFavoriteAt` in [`sessionDefaults.ts`](../src/lib/sessionDefaults.ts)), marking entries the default agent no longer offers. Pickers show favorites in this order.
- **Loading:** `parseFavorites` drops malformed entries and repeats and keeps the saved order.

## Session model choice

**Rule: the model the user picks for a session is kept by Iris, sent with every run of that session, and is the model the session shows.** No run is started through any path other than `GatewayClient::start_run`.

- **Why:** `POST /api/sessions/{id}/model` stores a model lock on the gateway, but `POST /v1/runs`, the path every turn uses, does not read it. A run is served by the `provider` and `model` its own request names, else the agent's default; the session's `model` in `GET /api/sessions` is the model of the last turn, so it follows the run back to the default. Only the fallback stream route honours the lock, and the gateway's fork copies the transcript but not the lock.
- **Store ([`session_models.rs`](../src-tauri/src/session_models.rs)):** `session-models.json` beside the config file (so it follows `IRIS_CONFIG_PATH`), `{ version: 1, sessions: { <agentId>: { <sessionId>: { model, provider?, modelOptions?, updatedAt } } } }`, written as temp file plus rename on every change. Model and provider ids only; a missing or damaged file is an empty store. At most `SESSION_MODEL_LIMIT` (2000) choices per agent, least recently chosen dropped first; deleting a session through Iris forgets its choice. Choices are not pruned against the session list, because a session missing from one list answer still exists.
- **Recorded:** by `set_session_model` after the gateway accepted the request (a refused choice is not recorded and the error reaches the picker), by `create_session` when the request carries a model, by `fork_session` (also the automatic fork when a message is sent to a read-only session), and once by `SessionModelStore::inherit` for a session whose `parent_session_id` has a choice and that has none of its own (a fork made elsewhere, or a session the gateway continued under a new id).
- **Applied:** `start_run` passes the body through `apply_to_run_body`, which adds `model`, `provider` and the stored `model_options` for the body's `session_id`; a body that already names a model or provider is sent unchanged. Because the model travels with every run, nothing is re-applied after a gateway restart, a reconnect or an account switch. `finish_session` replaces `model` and `provider` on every session Rust returns and adds the `reasoning_effort` of the stored `model_options`, so the sidebar, the composer and the status bar show the model, and the composer the level, the next turn will ask for.
- **Served model:** `run.completed` reports the model that answered (`ActiveRunState.servedModel`), shown on the live turn and the composer until the turn is reloaded from history. A choice whose provider is no longer signed in fails the run with the gateway's error instead of being served by the default.
- **A session without a choice** sends no model, runs on the agent's default and shows what the gateway reports.

## Default model for new sessions

**Rule: [`agentModels.ts`](../src/lib/agentModels.ts) is the one place that decides which model a new session starts on.** No other code reads `agentSettings` to choose a model.

- **`resolveDefaultModel(settings, agent, options)`:** the agent's own default, then the global default, then none (the host decides). A saved model the agent's host does not offer (`modelAvailability` against that agent's list) is skipped and reported in `skipped`; the saved value is never changed. With an unknown list nothing is called missing and no model is chosen (`verified: false`). `resolveSessionStartModel` returns just the model.
- **Pending session (`sessionSetup.ts`):** `withDefaultModel(pending, wanted)` applies the resolved model while `modelChosen` is false and withdraws it when the list no longer offers it; it returns the same object when nothing changes, so the effect in `App.svelte` does not loop. `withChosenModel` (a picked model, or **Agent default**) sets `modelChosen`, and the default is never applied over it. Changing the agent beside the composer withdraws an automatically applied model and re-evaluates it for the new agent.
- **When:** an effect in `App.svelte` re-runs for the new session in view whenever its agent, that agent's model list or the settings change. `sendFirstTurn` checks once more: if no model was decided and a default model is saved that could apply, it loads the agent's list first so the first message does not go out on another model; a model picked during that wait is kept, and when the list cannot be loaded the session starts on the agent's own default.
- **Applies at once:** `handleAgentSettingsChange` replaces `agentSettings` before the save returns and rolls back if the save fails. Existing sessions keep their model. Crons pick no model in Iris; an unpinned job runs on its profile's model and chain.

## Agent model settings

**Settings → Agents** ([`AgentsSection.svelte`](../src/lib/settings/sections/AgentsSection.svelte), registry id `agent-settings`; `agents` is the roster page **Agents & projects**) holds the default model and the ordered fallback models, once for all agents and once per agent.

- **Storage:** the top-level `agentSettings` object of the config file, written only by `save_agent_settings` through `save_config` (temp file plus rename).

  ```json
  "agentSettings": {
    "global": {
      "defaultModel": { "provider": "provider-alpha", "model": "alpha-large" },
      "fallbackModels": [{ "provider": "provider-beta", "model": "beta-one" }],
      "subagentModel": { "model": { "provider": "provider-alpha", "model": "alpha-small" }, "reasoningEffort": "low" },
      "computerUse": {
        "enabled": true,
        "model": { "provider": "provider-beta", "model": "beta-one" },
        "reasoningEffort": "medium",
        "includeBuiltinTools": true,
        "mcpServers": [],
        "extraTools": [],
        "exitTools": [],
        "activation": "second_call"
      }
    },
    "agents": [
      { "hostId": "local", "agentId": "local-root",
        "defaultModel": { "provider": "provider-beta", "model": "beta-two" },
        "fallbackModels": null,
        "subagentModel": null,
        "computerUse": null }
    ]
  }
  ```

  In an agent entry `null` means inherit; `fallbackModels: []` means "no fallback for this agent", `subagentModel: { model: null, reasoningEffort: null }` explicitly inherits the parent agent despite a global sub-agent model, and `computerUse: { enabled: false, ... }` explicitly turns off computer-use routing despite a global route. `AgentSettings::normalized` (Rust) and `parseAgentSettings` (TypeScript) trim ids, drop half-filled models, remove repeats ignoring case, cap fallback chains at `MAX_FALLBACK_MODELS` (10) and scope lists at `MAX_TOOL_ROUTE_SCOPES` (64), keep one entry per agent and drop an entry that overrides nothing. Entries of agents no longer configured are kept until removed. Nothing in it is a secret.
- **Migration:** older files kept one default model in `ui.newSessionDefaults.model`. `IrisConfig::migrate` moves it to `agentSettings.global.defaultModel` unless one is set, drops the old key and writes the file back once, best effort.
- **Page layout:** an intro, then **All agents** (default model and fallback models over the union of hosts), then one card per agent ([`AgentModelCard.svelte`](../src/lib/settings/agents/AgentModelCard.svelte)) grouped under host headings when there is more than one host, then **No longer available (N)** for orphaned entries with **Remove**.
- **Agent card, default model:** the picker shows the agent's own model, or the inherited one muted with **inherited**, **host default** or **Host default**; **Use global** removes the override. A saved default the host does not offer shows **Not offered** and what new sessions start on instead. Default-model changes never write a fallback chain.
- **Fallback list editor ([`FallbackModelsList.svelte`](../src/lib/settings/agents/FallbackModelsList.svelte)):** one picker per entry, labelled **Fallback** while there is one row and **Fallback N** otherwise; an empty list shows one empty row with the placeholder **No fallback**. **+ Add fallback** adds an empty row (nothing is saved until it is filled), up to 10. Each row has a reorder handle (drag with pointer events, because the webview's own drag and drop is taken by folder drops; `↑`/`↓` while the handle is focused), **↑**, **↓** and **Remove**. Rows show **Not offered** or **Skipped** (same model as the default).
- **Focus during saves ([`fallbackFocus.ts`](../src/lib/settings/agents/fallbackFocus.ts)):** saving makes the cards `inert`, and WebView2 blurs controls then. The opener is captured before the lock, carried through the confirmation, and restored after the next render; when a write remounts the editor, the provider, model and action identify the same control; a disabled move button yields to its handle and a removed row to a nearby picker.
- **Offline:** model lists and profile chains are loaded independently per agent, with sequence numbers to drop superseded answers. While the page is visible, every 10 seconds it checks host health for agents whose reads failed and reloads those that answer. A card whose list failed says **Model list unavailable** with **Try again**; nothing is marked missing then. Nothing polls while Settings is closed.

## Fallback chains

Hermes keeps an ordered, unbounded fallback chain per profile (`fallback_providers` in the profile's `config.yaml`) and walks it itself while a turn is answered: when the model in use is rate limited, out of quota, overloaded, unauthorized or not found, it moves to the next usable entry and sends the same conversation again, so no tool runs twice. It skips entries it cannot use, never returns to one it tried, and restores the primary model at the next turn. **Iris therefore stores the chain on the gateway and never retries a turn on another model itself**: a client retry would start a new run, and a turn that had already called tools would call them again.

### Bridge routes ([`model_chain.py`](../plugins/iris-gateway-bridge/model_chain.py))

Registered through `_http_route_table`, so they also exist under `/p/<profile>` and act on that profile; each runs the gateway's bearer check first and refuses with 503 when it is missing.

- `GET /api/iris/model/fallback` → `{ bridge: { version, write }, chain: [{ provider, model }] }`. Only provider and model leave the gateway; endpoint URLs and key-variable names stay in the file. A read failure answers 500 without the exception text.
- `PUT /api/iris/model/fallback` `{ "chain": [...] }` replaces the chain (at most 32 entries, repeats dropped ignoring case, an empty list turns fallback off). An entry already in the chain keeps its other keys. The chain is written with Hermes's own `load_config`/`save_config`, as `hermes fallback` does (the older single `fallback_model` key is removed). The gateway reads the chain for each run, so the change applies to the next turn without a restart. `501` when this Hermes version cannot store it; `409` when the save fails (for example a managed or read-only configuration).
- `GET /api/iris/sessions/{id}/model-events` → `{ bridge, now, events: [{ seq, at, kind: "fallback", from, to, reason }] }`. The plugin wraps the API server's agent factory (`_create_agent`) and listens to the agent's status callback for the `fallback` kind; the listener already there still runs. The reason is the bracketed part of Hermes's notice. Kept in memory: 20 events per session, 256 sessions, gone after a gateway restart. `now` is the gateway's clock, the one `at` is on.

### Rust ([`agent_models.rs`](../src-tauri/src/agent_models.rs))

`get_agent_fallback_chain`, `set_agent_fallback_chain` and `get_session_model_events`. 404, 405 and 501 come back as `bridgeAvailable: false`, never an error. Answers are rebuilt from an allow-list of short labels (at most 32 chain entries read, 64 events kept, control characters and over-long labels dropped). A chain to write is trimmed, de-duplicated ignoring case and refused past 10 entries. The session id is restricted to `[A-Za-z0-9._-]`.

### What the card shows ([`hostChain.ts`](../src/lib/settings/agents/hostChain.ts))

Only a successful bridge read, including a read-only one, supplies rows; a missing or failed read never establishes an empty chain. `chainSource` compares the host's list, in order and ignoring case, with the saved list that applies to the agent and with its host-filtered form: a match is `agent` or `global`, anything else `host`. A matching prefix of a longer host list is not a match. The bridge has no ownership flag.

| State | Card text |
|---|---|
| reading | "Checking fallbacks on {host}…" |
| no bridge | "{host} keeps its own fallback configuration. Install the Iris gateway bridge to see it here." |
| read failed | "Could not verify fallbacks on {host}." with **Try again** |
| `global` | "Inherited from All agents." Numbered rows marked **· inherited**; **Set for this agent**, and **Clear fallbacks** when the list is not empty |
| `agent` | "Set for this agent. It replaces the global list." The editor, and **Use global (N models)** / **Use global and clear fallbacks** / **Use global (empty)** |
| `host` | "Configured directly on {host}. This list differs from Iris settings." **Edit this list** / **Cancel edit**, **Keep host list**, and the **Use global** button |
| footer | "In use on {host}." plus "Read-only. This host cannot save changes from Iris.", "Edit this list on the host. Iris can save up to 10 models." (a longer host list is shown in full and not editable), or "Only models offered here are included." |

### Editing and writing

- **Targets (`gatewayChainFor`):** the applicable chain without entries the host does not offer, except entries already on the host (custom routes absent from the picker are preserved). `null` while the model list is unknown, so a partial list is never written.
- **Actions:** **Set for this agent** and **Keep host list** save the current host list as the agent's override without any write to the host. **Use global** removes the override. Edits in the editor save the override and write the filtered target.
- **Global edits** consider only agents whose applicable chain changed (`agentsWithChangedChain`), that currently match the previous global list, whose profile is writable and whose model list is known; a profile with a host-specific list is left alone.
- **Sequence (`changeFallbacks`, serialized):** re-read each candidate's chain and models; build the writes; collect removals (the global list becoming empty, any profile that would receive an empty list, the last saved list of an agent); show one confirmation dialog ("Clear fallback models?", **Clear fallbacks**) naming every affected agent and the models it loses; on **Cancel** nothing is saved or written. Then save the settings locally, and for each write re-read the chain, refuse if it changed since review ("The host list changed or could not be verified. Review it before retrying."), `PUT`, and check the answer equals the target.
- **Recovery:** while a write is pending the card keeps the last confirmed rows ("Updating {host}… Last confirmed list below."). After a failed or unconfirmed `PUT` the chain is read again; if it does not match, the card says "Saved in Iris. Could not update {host}." with **Retry with …** or **Retry clearing fallbacks**, which repeats the checks and the confirmation. Nothing queues a write on load, health recovery or reconnect. The bridge has no compare-and-set, so the host can still change between the final read and the write.
- **Reference walk:** `nextFallbackModel` / `walkFallbackChain` define the order a walk follows (forward only, skipping missing and already-tried entries, ending when the chain is used up). Iris uses them in tests; it does not walk a chain itself.
- **Scope:** the chain belongs to the Hermes profile, so it also applies to turns started from other clients and to the profile's unpinned cron jobs. Without the plugin, default models, overrides and the per-run model still work, because they need only stock routes.

## Sub-agent default model & reasoning effort

Hermes executes `delegation.provider`, `delegation.model`, and `delegation.reasoning_effort` per profile whenever a delegated sub-agent does not pin its own `@model` / `target_model`. Iris manages those keys in **Settings → Agents** (both globally in **All agents** and per agent in [`AgentModelCard.svelte`](../src/lib/settings/agents/AgentModelCard.svelte), grouped with **Sub-agent model routing**) through [`delegation_defaults.py`](../plugins/iris-gateway-bridge/delegation_defaults.py) (`GET`/`PUT /api/iris/delegation/defaults` and `plugin.iris-gateway-bridge.delegation_defaults_get`/`_set`), [`agent_models.rs`](../src-tauri/src/agent_models.rs) (`get_agent_delegation_defaults`, `set_agent_delegation_defaults`), and [`hostDelegation.ts`](../src/lib/settings/agents/hostDelegation.ts).

- **Four combinations:** inherit model + inherit effort, inherit model + pinned effort (via the compact **Effort** selector shown whenever the model is **Same as agent**), pinned model + inherit effort (`allowInheritEffort` in `ModelPicker`), and pinned model + pinned effort.
- **Stale-endpoint safety:** changing or clearing `delegation.provider` drops stale `base_url`, `api_mode`, and `api_key` keys on the host while preserving untouched keys (`backend`, `backends`, `fallback_providers`, `max_concurrent_children`). Secrets never leave the gateway.
- **Drift and custom endpoints:** `delegationSource` detects host-edited defaults (**Keep host setting** / **Use global**). Hosts with a custom endpoint (model or `base_url` without a provider slug) report `customEndpoint: true` and are never overwritten by global edits. When `delegation.backend` is `model_map` or `profile_routes`, the card shows a quiet hint that named routes override the default sub-agent model.

## Computer use model routing

Hermes supports temporary per-turn model switching during matching tool loops through `tool_routes` in each profile's `config.yaml` (`agent/tool_turn_route.py`). Iris exposes the `name: computer_use` entry in **Settings → Agents** through [`tool_routes.py`](../plugins/iris-gateway-bridge/tool_routes.py), [`agent_models.rs`](../src-tauri/src/agent_models.rs), [`hostToolRoutes.ts`](../src/lib/settings/agents/hostToolRoutes.ts), and [`ComputerUseModelRow.svelte`](../src/lib/settings/agents/ComputerUseModelRow.svelte).

- **Bridge & Rust IPC:** `GET`/`PUT /api/iris/model/tool-routes` (Legacy HTTP) and `plugin.iris-gateway-bridge.tool_routes_get` / `tool_routes_set` (Native WS `plugin-rpc-v1`), surfaced as `get_agent_tool_routes` and `set_agent_tool_routes`. Writes touch only the `name: computer_use` entry (preserving other user-defined `tool_routes` entries, custom toolsets, and `exit_after_non_matching_rounds`), clear stale provider endpoint keys when the provider changes, and never return secrets, MCP URLs, or headers.
- **Activation hysteresis:** defaults to `second_call` (**After 2nd computer-use step (Recommended)**, `min_calls: 2`) so one-step lookups stay on the warm primary model, with an option for `immediate` (**Immediately on 1st step**, `min_calls: 1`).
- **Generic scope discovery:** `availableScopes` returns read-only `{ toolsets, mcpServers }` (names and enabled flags only) discovered on each profile. Each per-agent card renders a collapsible **Tools & MCP scope** disclosure with a built-in `browser`/`computer_use` toolsets toggle, multi-select chips for discovered MCP servers, and optional comma-separated **Additional tool names** (`extraTools`) and **Exit / release tool names** (`exitTools`).
- **Global sync, drift & graceful degradation:** `computerUseSource` detects `global`, `agent`, and `host` states (**Keep host setting** / **Use global**). Global edits push only to connected, writable agents that already inherit the global setting and offer the model. When `bridgeAvailable === false` (older or missing bridge) or `supported === false` (older Hermes build without `agent.tool_turn_route`), controls remain editable so preferences save cleanly in Iris, with an inline notice explaining what the host needs to activate routing.

## Model notices in the chat

A run that moved to another model gets one line under its turn ([`ModelNoticeLine.svelte`](../src/lib/components/ModelNoticeLine.svelte), `role="note"`), outside the activity list so folding cannot hide it:

- **Fallback (`kind: 'switched'` / `'exhausted'`):** a warning pill (`--warn-soft` background, `--warn-edge` left accent, `--warn-ink` text, a warning icon, 12 px text): "⚠ **Fell back to** {model} — {models} couldn't respond ({short reason})" or, when the turn failed, "⚠ **No model could answer this turn.** Tried, in order: … ({short reason})". The short reason is `shortFallbackReason`: the bracketed part of Hermes's notice when the whole sentence was recorded, without its full stop, cut near 80 characters. The tooltip holds the sentence and the whole reason (`fullFallbackReason`).
- **Temporary tool route (`kind: 'routed'`):** the quiet muted 11 px line `↪ Used <Model> (<Effort>) for computer use` (with `data-model-notice="routed"` and matching screen-reader `aria-label`). A turn that activated a temporary tool route **never** gets fallback copy or the warning pill, even when it finishes while still on the routed model (`servedModel !== requestedModel`) or fails open back to the primary model.

Models are drawn with `ModelLabel`; the whole sentence is the accessible name ("Fell back to {model}. {models} couldn't respond ({short reason}).").

- **Reading Hermes's notice text (`parseFallbackText`, `normalizeFallbackSwitch`):** Hermes announces a switch as `⚠️ Model fallback: <model> via <provider> could not respond (<reason>); using <model> via <provider>.`, optionally followed by a retry note; providers can be missing. Model ids may contain dots, so a model ends at ` via ` or at a full stop followed by a space or the end, and the reason runs to the last `); using`, so a provider error with brackets survives. A recorded fallback switch whose target is missing or equals its source takes both models from that text, and its reason becomes the bracketed part. The native session connection parses the same text when it records a switch ([`session_link.rs`](../src-tauri/src/session_link.rs), `parse_fallback_notice`): the status event carries no model fields, and the session's own model is the one that failed, never the target. The bridge plugin reads the target from the live agent and the reason with the same "last `); using`" rule.

- **When asked (`refreshModelNotice` in `App.svelte`):** when a run's first output arrives, when a live `model.route` stream event records a temporary route (`runs.ts` → `usedRoutes`), and again when the run ends. Only the newest question of a run may answer, so a slow mid-run answer cannot replace the final notice.
- **Which switches belong to a run (`switchesOfRun`):** both fallback and routed events recorded since the run started, comparing the gateway's own clock with the run's age, with 3 seconds of slack. Because the window is loose, `claimSwitches` counts each event for the first run that sees it, so a turn sent right after one that switched does not repeat its notice.
- **Without the plugin (`deriveModelNotice`):** if no fallback or tool-route events (or live `usedRoutes`) were recorded, a completed run whose `runtime.requested.model` differs from `runtime.model` (ignoring case) gets a two-model fallback notice without a reason. A run for which Iris named no model is not guessed at; a failed run gets no notice.
- **Anchoring:** notices live in memory per session (the newest 50). They move from the live turn to the stored turn like fold choices; when history loads before the notice, the stored turn id is remembered (`rememberNoticeAnchor`, newest 200) and applied when the notice arrives (`upsertModelNotice`).

### Fallback marker on the composer's model button

While a session's latest turn is answered by a fallback, the composer's model button shows the model actually answering, with `⚠` and `· fallback` in the warning tint (`ModelPicker`'s `serving` prop, `data-model-picker-fallback`). Its tooltip and accessible name say "{chosen} couldn't respond; this turn is using {fallback}". The session's chosen model is not changed: the popover still marks it as active, and the accessible name still starts "Session model: {chosen}".

- **Source (`fallbackMarkerFor` in [`modelNotices.ts`](../src/lib/modelNotices.ts)):** the `switched` notice of the session's latest run (`latestRunIdBySession` in `App.svelte`, set where a run is created). An `exhausted` or `routed` notice gives no marker. Because it reads the same notice, it appears as soon as the switch is known (first output, or the end of the run without the bridge plugin) and needs no request or timer of its own.
- **Hermes behaviour it follows:** a fallback is turn-scoped. At the start of the next turn Hermes restores the session's primary runtime (`restore_primary_runtime` in the agent's turn setup) and announces "Primary model restored". It stays on the fallback only while the primary is in a rate-limit cooldown, its entitlement was rejected, or it is a known non-chat model; Hermes posts no new switch notice for such a turn.
- **Cleared:** when a new run of the session starts (Hermes retries the chosen model then); it comes back if that run falls back too, or, for a turn held on the fallback, when the run's own report names a served model other than the requested one (only gateways that report the requested model; the native session connection does not, so a held turn there shows no marker). Picking a model in the picker also clears it for the latest run (`fallbackDismissedBySession`). Nothing is stored; the marker is gone after Iris restarts.

## Provider sign-in

**Settings → Models & providers** ([`ModelsProvidersSection.svelte`](../src/lib/settings/sections/ModelsProvidersSection.svelte)) shows one card per host ([`ProviderHostCard.svelte`](../src/lib/settings/providers/ProviderHostCard.svelte)). It loads its own data when shown; nothing runs while Settings is closed.

### What Hermes offers

| Question | Finding | Consequence in Iris |
|---|---|---|
| What does stock `:8642` say? | `GET /api/model/options` lists providers with `authenticated`, models, and for unconnected ones `auth_type`, `key_env` and a `warning`. No account label, expiry or error reason, and no route that starts a sign-in or stores a key. | Without the plugin: signed in / not signed in / unknown, and a command to run on the host. |
| How do providers authenticate? | API key in the Hermes `.env`; OAuth device code; OAuth with a pasted callback code; an external CLI; cloud credential chains. | The method comes from the gateway per provider, never from a list in Iris. |
| What runs over HTTP? | Hermes implements device-code start/poll/cancel for its own dashboard and one helper that saves an API key and updates the live process. Some logins are deliberately terminal-only (`external`), including subscription logins whose provider does not permit a scriptable sign-in. | The plugin serves the device-code helpers and the key save on `:8642`, and never turns an `external` login into an HTTP one. |
| What is impossible remotely? | Running interactive `hermes auth add …` there, or reading its credential files. | Iris shows the exact command and **Re-check**. |

### Bridge routes ([`provider_auth.py`](../plugins/iris-gateway-bridge/provider_auth.py))

Same registration and bearer check as the other bridge routes.

- `GET /api/iris/providers/auth` → `{ bridge: { version, device_login, api_key_write }, providers: [{ id, name, auth_type, flow, account_card, key_env, cli_command, docs_url, can_device_login, can_set_api_key, status: { logged_in, source_label, expires_at, has_refresh_token, error, inherited } }] }`. `flow` is `device_code`, `pkce`, `api_key` or `external`. Status is rebuilt from that allow-list (keys, access tokens and previews dropped) and free text goes through Hermes's redactor. Reading never refreshes a token.
- `POST /api/iris/providers/{id}/login` starts a device-code flow (`session_id`, `user_code`, `verification_url`, `expires_in`, `poll_interval`); 400 for a provider whose flow is not `device_code`.
- `GET` / `DELETE /api/iris/providers/{id}/login/{session}` poll or cancel. Sessions live in gateway memory and are lost on restart; a missing session reads as expired.
- `PUT /api/iris/providers/{id}/api-key` `{ "api_key": "…" }` stores the key in the variable the Hermes provider registry names for that provider; the client cannot choose it. Errors never contain the key or the exception text.
- Each Hermes helper is imported lazily; a missing one turns its `bridge` capability `false` and the rest keeps working.

### Rust and logic

- [`provider_auth.rs`](../src-tauri/src/provider_auth.rs): `get_provider_auth` (404/405/501 → `bridgeAvailable: false`; offline, missing gateway key or 401 → error; rows rebuilt from an allow-list again, non-`https` docs links dropped), `refresh_model_options` (`?refresh=true`, 90 s), `start_provider_login` / `poll_provider_login` / `cancel_provider_login` (provider and session ids restricted to `[A-Za-z0-9._-]`; a non-`https` verification link is rejected), `set_provider_api_key` (validated, sent once in the body, never logged, stored or echoed; returns the variable name), and `open_external_url` (an `https` link passed as one argument to the OS handler, no shell; in the browser build it opens a new tab instead).
- [`providerAuth.ts`](../src/lib/settings/providerAuth.ts): `buildProviderViews` merges the catalog with the plugin rows into one row per provider (plus account cards the catalog does not list), sorted error, expired, signed in, unknown, signed out, the gateway default first within a state. States: **Signed in**, **Not signed in**, **Expired** (a login past its expiry without a refresh token), **Error**, **Unknown**. When the catalog serves a provider its account card calls signed out, the provider counts as signed in, because another credential serves it. A sign-in action is offered only when the row sets `can_device_login` or `can_set_api_key`; otherwise the row carries the command (the gateway's, else `hermes [-p <profile>] auth add <slug> --type api-key|oauth`, or `hermes model` for custom endpoints) and a sentence saying Iris can only show status. `defaultAgentForHost` picks the host's root profile, else its first agent.

### Card and row

- **Card:** host name, "{n} of {total} providers signed in · {k} need attention", a profile selector when more than one agent uses the host (each profile has its own sign-ins), **Refresh**. Notes for a gateway without the plugin, for unreadable sign-in details, and for a Hermes version without device login or key storage. Providers that are not signed in (except the default provider) are folded under **Show N providers that are not signed in**. An unreachable host shows its error and **Try again**; a failed **Refresh** keeps the last list and says so.
- **Row** ([`ProviderRow.svelte`](../src/lib/settings/providers/ProviderRow.svelte)): logo, name, state, **default**, **custom endpoint**, model count, where the sign-in comes from, expiry, and the gateway's warning or error. The action button reads **Sign in**, **Re-authenticate**, **Fix sign-in** or **Details** (custom endpoint) and expands the row:
  - **Sign in with a one-time code:** **Get a sign-in code** → the code with **Copy code**, **Open sign-in page** and **Cancel**, and how long it is valid. The row polls at the gateway's interval only while its own sign-in is pending, re-reads the card when approved, and stops when the row is destroyed (the sign-in continues on the gateway).
  - **API key:** a password field (**Paste the key**) and **Send to gateway**. For a provider that is already signed in, the first press turns the button into **Replace stored key** with **Keep current key** and a warning. The field is cleared before sending; the result names the variable the key was stored as.
  - **Run this in a terminal on {host}** (or **Or run** when an in-app method exists): the command with **Copy** and **Re-check**.
  - **Provider documentation** when the gateway supplies an `https` link.

## Provider accounts

Hermes keeps several credentials per provider in its credential pool (`hermes auth`) and rotates to the next one when an account hits a rate limit. Iris shows the pool and changes which account is tried first; it never sees a credential.

### Bridge routes ([`account_pool.py`](../plugins/iris-gateway-bridge/account_pool.py))

Registered like the other bridge routes, each behind the gateway's bearer check.

- `GET /api/iris/auth/pool` → `{ providers: [{ provider, name, accounts: [{ id, label, auth_type, priority, active, status, status_detail, request_count }] }] }`. Providers with several accounts come first, then by name. Accounts are sorted by priority, and the first is `active`. `status` is `ready`, `cooldown`, `exhausted` or `error`, derived from the pool entry's last status. A generic label (`device_code`, `oauth`, `default`, or the id) is replaced by the email claim of the entry's OAuth token payload when it has one; nothing else from the token leaves the gateway. Display names come from a fixed table, else the slug title-cased.
- `POST …/{provider}/priority` `{ id }` moves one account to priority 0 and renumbers the rest.
- `POST …/{provider}/order` `{ order: [ids] }` assigns priorities in that order (unlisted entries keep their relative order after them).
- `POST …/{provider}/label` `{ id, label }` renames an account (at most 120 characters).
- `POST …/{provider}/reset` clears the last status, error and cooldown fields of every account of the provider.
- All writes go through Hermes's own `read_credential_pool` / `write_credential_pool`; a Hermes without them answers 501 on the list route.

### Rust ([`account_pool.rs`](../src-tauri/src/account_pool.rs))

`get_account_pool`, `set_account_pool_priority`, `reorder_account_pool_credentials`, `rename_account_pool_credential` and `reset_account_pool_cooldowns`, each taking an optional agent id. Without one, or with an unknown one, the first root-profile agent is used, else the first agent. Answers are rebuilt from an allow-list; provider ids are limited to 128 characters of `[A-Za-z0-9._-]`. 404 and 405 come back as `bridgeAvailable: false`.

### Account surfaces

- **Accounts menu in the top bar ([`AccountSwitcherPill.svelte`](../src/lib/components/AccountSwitcherPill.svelte)):** shown only when the gateway of the selected session's agent (with no session selected, the first root-profile agent) has a provider with more than one pooled account. The pill always reads **Accounts**; its tooltip lists the active account of each such provider. The menu (portaled, `Esc` or a click outside closes it) lists each multi-account provider with its accounts, their status, **Active**, **Refresh** and, when an account is not ready, **Reset cooldowns**. Clicking an account promotes it (`priority`) and then refreshes every session list. The pill re-reads the pool silently when the selected agent changes and every 60 seconds.
- **Settings → Accounts ([`AccountsSection.svelte`](../src/lib/settings/sections/AccountsSection.svelte)):** one card per host, queried through one agent of that host (its root profile when configured). Multi-account providers list their accounts in priority order with a drag handle (**⋮⋮**, pointer events), **Rename** (inline field, `Enter` saves, `Esc` cancels), **Use now** or **Active**, and **Reset cooldowns** when an account is not ready. **Single-account providers (N)** are folded away. Without the bridge route the card says to update `iris-gateway-bridge`, offers **Copy setup note**, and lists the host's connected providers from the model list. **Refresh** reloads every host.
- No gateway restart is involved: the pool order is read by Hermes on its next request.

## Configuration and local files

| Where | What | Notes |
|---|---|---|
| `config.json` → `ui.favoriteModels` | favorite models | complete `ui` object saved by `save_ui_preferences` |
| `config.json` → `agentSettings` | default, fallback, sub-agent, and computer-use models | own command `save_agent_settings`; migration from `ui.newSessionDefaults.model` |
| `session-models.json` (beside the config) | model, provider and `model_options` (the reasoning effort) per session | Rust only; never sent to a gateway as a whole |
| `session-state.json` → pending `reasoningEffort` | reasoning effort picked for a session that has no first message yet | only when a level was picked |
| `session-state.json` → `usualReasoningEffort` | the level the user last chose; new sessions start on it | absent until a level was chosen once |
| Gateway profile `config.yaml` → `fallback_providers` | the fallback chain in use | read and written through the bridge |
| Gateway profile `config.yaml` → `delegation` | default sub-agent provider, model, and reasoning effort | read and written through the bridge (`delegation_defaults.py`) |
| Gateway profile `config.yaml` → `tool_routes` | `name: computer_use` temporary tool route | read and written through the bridge (`tool_routes.py`); other routes preserved |
| Gateway credential pool and `.env` | provider credentials and account order | never read by Iris |

## Tests and checks

- **Unit (Vitest, Node):** [`modelPicker.test.ts`](../src/lib/modelPicker.test.ts) (sorting, search, markers, trigger text, placement, favorites, the provider opened first, the effort control's model and level, same-host merging), [`reasoningEffort.test.ts`](../src/lib/reasoningEffort.test.ts) (one row per family rule, the gateway's word, fitting), [`modelDisplay.test.ts`](../src/lib/modelDisplay.test.ts) (names, labs, logos including reseller cases, collisions), [`labIcons.test.ts`](../src/lib/labIcons.test.ts) (every file imported and listed in the README, 24 × 24 view box, nothing external, no fixed black or white, ink marks listed), [`modelDisplaySites.test.ts`](../src/lib/modelDisplaySites.test.ts) (fails when component markup prints a model id or puts one in `title` or `aria-label` without the helpers), [`agentModels.test.ts`](../src/lib/agentModels.test.ts), [`hostDelegation.test.ts`](../src/lib/settings/agents/hostDelegation.test.ts), [`hostToolRoutes.test.ts`](../src/lib/settings/agents/hostToolRoutes.test.ts), [`modelNotices.test.ts`](../src/lib/modelNotices.test.ts) (`routed` vs `fallback`, routed-then-failed-open, routed-and-finished), [`sessionSetup.test.ts`](../src/lib/sessionSetup.test.ts), [`sessionDefaults.test.ts`](../src/lib/sessionDefaults.test.ts), [`providerAuth.test.ts`](../src/lib/settings/providerAuth.test.ts).
- **Components (jsdom):** [`modelPickerSurfaces.svelte.test.ts`](../src/lib/components/modelPickerSurfaces.svelte.test.ts) (the shared picker, search, the effort control and the levels on rows, keyboard, shared favorites, the new-session defaults section), [`sessionSetupControls.svelte.test.ts`](../src/lib/components/sessionSetupControls.svelte.test.ts) (the composer picker inside the chat view, **Agent default**, served model ahead of session model, the level on the button), [`modelLabel.svelte.test.ts`](../src/lib/components/modelLabel.svelte.test.ts), [`modelNoticeLine.svelte.test.ts`](../src/lib/components/modelNoticeLine.svelte.test.ts) (routed, switched, and exhausted notices), [`computerUseModelRow.svelte.test.ts`](../src/lib/settings/agents/computerUseModelRow.svelte.test.ts), [`agentModelCard.svelte.test.ts`](../src/lib/settings/agents/agentModelCard.svelte.test.ts), [`agentsSection.svelte.test.ts`](../src/lib/settings/sections/agentsSection.svelte.test.ts) (layout, inheritance, fallback editor, sub-agent defaults, computer-use routing & MCP scopes, orphans, offline recovery, focus, host lists, confirmation, reconciliation).
- **Rust:** `session_models.rs` (store, restart, inheritance, run body, the effort a choice names) and `a_chosen_session_model_is_sent_with_every_run_and_survives_refresh_restart_and_fork` in `gateway.rs` (model and effort on the session); `agent_models.rs` (fallback chain, delegation defaults, tool routes, model events); `session_link/tests.rs` (`model_route` event capture); `provider_auth.rs` (allow-lists, `https` checks, ids); `account_pool.rs` (parsing, provider ids); `config.rs` (agent settings, migration, preserving unknown legacy keys).
- **Plugin (pytest):** [`test_model_chain.py`](../plugins/iris-gateway-bridge/tests/test_model_chain.py), [`test_delegation_defaults.py`](../plugins/iris-gateway-bridge/tests/test_delegation_defaults.py), [`test_tool_routes.py`](../plugins/iris-gateway-bridge/tests/test_tool_routes.py), [`test_provider_auth.py`](../plugins/iris-gateway-bridge/tests/test_provider_auth.py), [`test_account_pool.py`](../plugins/iris-gateway-bridge/tests/test_account_pool.py).
- **Dev pages:** `pnpm run dev`, then `/dev-checks/model-picker.html` (the picker as the composer and as a settings field use it, over sample models of several families; `?favorites=0`, `?default=1`, `?list=loading|error|empty`, `?open=composer|settings`), `/dev-checks/model-logos.html` (every logo at 12, 14, 16 and 24 px, model labels and provider headers on the theme surface and a light one) and `/dev-checks/settings-sections.html` (`?agents=1` for saved agent model settings, some stale; `?missing=1` for removed defaults). Neither is in the production build.
- **Not covered by tests:** the favorite-triggered reload, the Accounts menu and Settings → Accounts, and the account-pool routes' HTTP handlers.

## Known limitations

- **Fallback chains** are walked by the gateway and stored per Hermes profile, so they are shared with every client of that profile and need the bridge plugin to be set from Iris. The bridge has no compare-and-set.
- **Model notices** are kept in memory and are gone after Iris restarts. Switch events are recorded only for agents created by the gateway's API server and are lost when the gateway restarts. Without the plugin a notice appears only for a session whose model Iris sent, and a failed turn cannot list the models it tried.
- **Reasoning effort levels** come from a table in Iris for every model the gateway does not describe itself. The table follows one generation of Hermes: a gateway that sends a family differently runs a level it lacks at the nearest lower one without saying so, and a level it gained is missing until the table is updated. Through a router the levels of the underlying model are assumed. Iris cannot see the effort a session runs at when it never sent one (the agent's own setting applies).
- **The session model choice** is stored on this computer only; another computer running Iris does not see it, and a session started from another client shows what the gateway reports.
- **Same-host merging** in the composer can list a built-in provider's model that one profile offers under another profile on the same host. Custom endpoint models remain profile-specific. Settings → Agents does not merge profile lists, so the two can disagree about whether a default model is offered.
- **Provider sign-in** from Iris needs the bridge; subscription and other `external` logins are terminal-only by Hermes's design. Without the bridge, **Expired** and **Error** cannot be told from **Not signed in**.
- **Pooled accounts** are read through one agent per host, so a named profile with its own pool is not shown separately. A Hermes version without the pool helpers answers 501, which Iris shows as an error rather than as a missing plugin. The account-pool routes put the exception text into error messages, unlike the other bridge routes.
- **Timers:** the Accounts menu re-reads the pool every 60 seconds while Iris runs; Settings → Agents checks host health every 10 seconds while it is visible and something failed to load. Nothing else here polls.
