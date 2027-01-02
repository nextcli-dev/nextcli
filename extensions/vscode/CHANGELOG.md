# Changelog

## [1.6.35](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.34...vscode-v1.6.35) (2027-01-02)


### Features

* **cli,vscode:** make checkpoint compaction the default ([#329](https://github.com/nextcli-dev/nextcli/issues/329)) ([d235fc8](https://github.com/nextcli-dev/nextcli/commit/d235fc8698ba524a1fcfbabd9d426b2663c9af75))
* **cli:** background subagents in the terminal UI ([#321](https://github.com/nextcli-dev/nextcli/issues/321)) ([8d3b04c](https://github.com/nextcli-dev/nextcli/commit/8d3b04cd6670cefea3788fc8451e5849195faaa8))
* **cli:** run subagents in the background in cn -p ([#318](https://github.com/nextcli-dev/nextcli/issues/318)) ([3aeb57b](https://github.com/nextcli-dev/nextcli/commit/3aeb57baf8d8e410d1289fcc12884432f5107205))

## [1.6.34](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.33...vscode-v1.6.34) (2026-12-31)


### Features

* **cli:** discover trusted root review checks and add role-based prompts ([#299](https://github.com/nextcli-dev/nextcli/issues/299)) ([e43c231](https://github.com/nextcli-dev/nextcli/commit/e43c231c3eab74368f3c4306c48b0621a7445724))
* **cli:** run subagents in parallel ([#317](https://github.com/nextcli-dev/nextcli/issues/317)) ([d00ba7f](https://github.com/nextcli-dev/nextcli/commit/d00ba7fbe71205c794da8496143385c8e097efab))
* **cli:** subagent definitions from agent files ([#311](https://github.com/nextcli-dev/nextcli/issues/311)) ([8516dd7](https://github.com/nextcli-dev/nextcli/commit/8516dd7433fef148e26bee724386107133888ce2))
* **cli:** subagent transcripts and usage ([#308](https://github.com/nextcli-dev/nextcli/issues/308)) ([76a1a61](https://github.com/nextcli-dev/nextcli/commit/76a1a61019ad9e6c241fe2f381b35cb1e9e799eb))
* **cli:** TUI runs read-only Bash commands without asking ([#294](https://github.com/nextcli-dev/nextcli/issues/294)) ([193262a](https://github.com/nextcli-dev/nextcli/commit/193262afa8ea6743ca19685e00a3ca34460d2d50))
* **vscode:** Ask First runs read-only terminal commands ([#293](https://github.com/nextcli-dev/nextcli/issues/293)) ([bbccfb3](https://github.com/nextcli-dev/nextcli/commit/bbccfb3246fd95fdd83536ab3e0e66dd50934fe3))


### Bug Fixes

* **terminal-security:** wider read-only set, close strict-mode holes ([#292](https://github.com/nextcli-dev/nextcli/issues/292)) ([e5952fb](https://github.com/nextcli-dev/nextcli/commit/e5952fbceeb3d1978290bb25e7a2c7e89182bf62))

## [1.6.33](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.32...vscode-v1.6.33) (2026-12-15)


### Bug Fixes

* **vscode:** search @ files on the extension host instead of a capped list ([#288](https://github.com/nextcli-dev/nextcli/issues/288)) ([d721f95](https://github.com/nextcli-dev/nextcli/commit/d721f95b91d5d834dcc033407ae1469391be9e9d))


### Performance Improvements

* **core:** check default ignores once per entry in walkDir ([#287](https://github.com/nextcli-dev/nextcli/issues/287)) ([2a6f61d](https://github.com/nextcli-dev/nextcli/commit/2a6f61d1194d0ad90d25b7e0ada3bf2c6ab7de50))

## [1.6.32](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.31...vscode-v1.6.32) (2026-12-12)


### Bug Fixes

* **cli,vscode:** count checkpoints by the conversation's peak provider ratio, floor the summary cap, and skip unavoidable waits in the readiness rule ([#281](https://github.com/nextcli-dev/nextcli/issues/281)) ([4d049fc](https://github.com/nextcli-dev/nextcli/commit/4d049fce9e6d7d82dd8b96ee2e33b3213eaf0d9f))

## [1.6.31](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.30...vscode-v1.6.31) (2026-12-07)


### Bug Fixes

* **cli,vscode:** ReadHistory accepts the "this session" label SearchHistory prints ([#271](https://github.com/nextcli-dev/nextcli/issues/271)) ([4f23e7e](https://github.com/nextcli-dev/nextcli/commit/4f23e7e0d700fac12aa49733f6ffa3af947acfc9))
* **cli,vscode:** size checkpoint requests by the provider's count, not the local estimate ([#276](https://github.com/nextcli-dev/nextcli/issues/276)) ([10921bf](https://github.com/nextcli-dev/nextcli/commit/10921bf596a2ec20351dfc4f4c3b29e8c1eed89c))
* **context,cli,vscode:** compact again once there is something worth folding, without waiting while the request fits ([#270](https://github.com/nextcli-dev/nextcli/issues/270)) ([20e4997](https://github.com/nextcli-dev/nextcli/commit/20e49970a2eb9c2080d7b0372b313abee373b60c))

## [1.6.30](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.29...vscode-v1.6.30) (2026-12-04)


### Features

* **cli:** checkpoint compaction behind NEXTCLI_COMPACTION=checkpoint ([#260](https://github.com/nextcli-dev/nextcli/issues/260)) ([ac057b2](https://github.com/nextcli-dev/nextcli/commit/ac057b2ac3428657cbf92d984deaaa2f23d26d96))
* **context:** carry open Checklist items and the user's later messages into a checkpoint ([#266](https://github.com/nextcli-dev/nextcli/issues/266)) ([47a79fc](https://github.com/nextcli-dev/nextcli/commit/47a79fc2f0f35422a0559f681ae4f9b01c04788a))
* **context:** checkpoint engine: policy, usage anchor, decisions, cut planning, prompts, facts and overflow steps ([#259](https://github.com/nextcli-dev/nextcli/issues/259)) ([d63fb1d](https://github.com/nextcli-dev/nextcli/commit/d63fb1d8aba4865d61534647e9e21845a57dfbe2))
* **vscode:** automatic checkpoint compaction with the context engine ([#263](https://github.com/nextcli-dev/nextcli/issues/263)) ([c890954](https://github.com/nextcli-dev/nextcli/commit/c89095473bb3e666ae92e88c311ed6b0b53598a4))


### Bug Fixes

* **ci:** pin the model catalog in tests so syncs don't fail CI ([#256](https://github.com/nextcli-dev/nextcli/issues/256)) ([8d4c7c3](https://github.com/nextcli-dev/nextcli/commit/8d4c7c37e2d1edf98f795dbc360983f92434d207))
* **cli:** cn review keeps the operator's limits and the base commit's instructions ([#255](https://github.com/nextcli-dev/nextcli/issues/255)) ([a66e5a0](https://github.com/nextcli-dev/nextcli/commit/a66e5a03720db4eeeab59a8e2ef55039fe79a94f))
* **context,cli:** recognise context-overflow errors from more providers ([#265](https://github.com/nextcli-dev/nextcli/issues/265)) ([2add195](https://github.com/nextcli-dev/nextcli/commit/2add195613721bef4777f677f39c919616eb443e))
* **core,cli:** refuse session ids that would leave the sessions folder ([#267](https://github.com/nextcli-dev/nextcli/issues/267)) ([c10e3a2](https://github.com/nextcli-dev/nextcli/commit/c10e3a2aae4742cfd03504d8049ca53829f15a22))
* **vscode:** Compact now makes a checkpoint in checkpoint mode ([#268](https://github.com/nextcli-dev/nextcli/issues/268)) ([44fb895](https://github.com/nextcli-dev/nextcli/commit/44fb895c292e20e10dccdd055b7b20f94d2b8b59))

## [1.6.29](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.28...vscode-v1.6.29) (2026-11-30)


### Features

* **openai-adapters:** explicit prompt cache for Qwen hosts, and a cache key for OpenAI ([#252](https://github.com/nextcli-dev/nextcli/issues/252)) ([e6067ac](https://github.com/nextcli-dev/nextcli/commit/e6067acf2596f7bbdcc2e4c5ca0e39fea87577ae))


### Bug Fixes

* **core:** keep the VS Code extension's cached prefix stable between tool rounds ([#253](https://github.com/nextcli-dev/nextcli/issues/253)) ([80b3311](https://github.com/nextcli-dev/nextcli/commit/80b3311bdb4fa68a3d91dd23f14b5860fcd2c67d))
* **core:** send reasoning text back on every turn, so follow-ups keep the prompt cache ([#251](https://github.com/nextcli-dev/nextcli/issues/251)) ([c9993d9](https://github.com/nextcli-dev/nextcli/commit/c9993d90d790f9851c3b77aad4f4b667bec082d9))
* **openai-adapters,cli:** count cached, thinking and Bedrock tokens, and never price a call at zero ([#247](https://github.com/nextcli-dev/nextcli/issues/247)) ([e31c3d3](https://github.com/nextcli-dev/nextcli/commit/e31c3d36b0fc3a2c3a647f190bdb7ffb3fbf9f34))
* **openai-adapters:** cache the conversation in tool loops ([#244](https://github.com/nextcli-dev/nextcli/issues/244)) ([5c062ed](https://github.com/nextcli-dev/nextcli/commit/5c062edfee2e0e760f0d64392edea3ae82c67f1b))

## [1.6.28](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.27...vscode-v1.6.28) (2026-11-27)


### Features

* **cli:** SearchHistory and ReadHistory tools ([#237](https://github.com/nextcli-dev/nextcli/issues/237)) ([b3de4b9](https://github.com/nextcli-dev/nextcli/commit/b3de4b9d655880f8583ef10e1ec744e0650f7887))
* **context:** append-only session journal ([#235](https://github.com/nextcli-dev/nextcli/issues/235)) ([f9f481c](https://github.com/nextcli-dev/nextcli/commit/f9f481c8e0ed5231019803c81f27fe353a9616b9))
* **context:** full-text history index ([#236](https://github.com/nextcli-dev/nextcli/issues/236)) ([4c1ded0](https://github.com/nextcli-dev/nextcli/commit/4c1ded0ed22616055664de3f50ca43a49ea405b9))
* **context:** partial matches and a session outline in history recall ([#241](https://github.com/nextcli-dev/nextcli/issues/241)) ([bb418ce](https://github.com/nextcli-dev/nextcli/commit/bb418ce23f3e2a4cf76cc146ce1d30f253e84f4f))
* **vscode:** search_history and read_history tools ([#238](https://github.com/nextcli-dev/nextcli/issues/238)) ([46ca5af](https://github.com/nextcli-dev/nextcli/commit/46ca5af6a9836e404e9ef52ab2c4cb38cf826a51))


### Bug Fixes

* **cli,core:** print the TUI history after a compaction, and keep thinking out of summaries ([#230](https://github.com/nextcli-dev/nextcli/issues/230)) ([96cf793](https://github.com/nextcli-dev/nextcli/commit/96cf793fc750b7504d32ba642b793c83291cc643))
* **cli:** write sessions to the right file, and print a compaction without clearing the screen ([#232](https://github.com/nextcli-dev/nextcli/issues/232)) ([19f9585](https://github.com/nextcli-dev/nextcli/commit/19f95852c6bd96ae0f7497c48cc34efccb04b1de))
* **vscode:** stop blocking the extension host after each reply, and end tool calls a reload interrupted ([#242](https://github.com/nextcli-dev/nextcli/issues/242)) ([7500eea](https://github.com/nextcli-dev/nextcli/commit/7500eeab761a303c72de843d34312fca00c30dee))

## [1.6.27](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.26...vscode-v1.6.27) (2026-11-25)


### Features

* **cli:** allow rules cover command chains ([#228](https://github.com/nextcli-dev/nextcli/issues/228)) ([4d5e1a2](https://github.com/nextcli-dev/nextcli/commit/4d5e1a2f63bc5b1be4909ee625bcf2c821bf5b96))
* **cli:** NEXTCLI_TRACE=full writes each provider request, credentials redacted ([#226](https://github.com/nextcli-dev/nextcli/issues/226)) ([faf7ef5](https://github.com/nextcli-dev/nextcli/commit/faf7ef5ff7fb1f06ca32ca15d9492393838a6a44))
* **vscode:** trusted terminal commands ([#229](https://github.com/nextcli-dev/nextcli/issues/229)) ([c55efcc](https://github.com/nextcli-dev/nextcli/commit/c55efcc64ad56cdb3f1230e724dfa4a8d66881a8))


### Bug Fixes

* **core:** keep sessions slim on every save and append dev data in turn ([#219](https://github.com/nextcli-dev/nextcli/issues/219)) ([ba0ee7b](https://github.com/nextcli-dev/nextcli/commit/ba0ee7be9557b90c565d020cd0dda5e8cbf3a4aa))
* **core:** re-index files saved during a running refresh ([#224](https://github.com/nextcli-dev/nextcli/issues/224)) ([81ff5a2](https://github.com/nextcli-dev/nextcli/commit/81ff5a27228ab83abf6670a8fcaa39dfd6a38898))
* **terminal-security:** close evaluator bypasses ([#227](https://github.com/nextcli-dev/nextcli/issues/227)) ([df78e86](https://github.com/nextcli-dev/nextcli/commit/df78e86913e3ceba6be47d63b2c1baf761e6b7f4))
* **vscode:** track edits only while Next Edit is active ([#223](https://github.com/nextcli-dev/nextcli/issues/223)) ([b7c3cfc](https://github.com/nextcli-dev/nextcli/commit/b7c3cfc6846507961a27a7d4006dffac1165d9d8))

## [1.6.26](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.25...vscode-v1.6.26) (2026-11-23)


### Bug Fixes

* **vscode:** keep prompts out of saved sessions and write dev data only with NEXTCLI_TRACE ([#216](https://github.com/nextcli-dev/nextcli/issues/216)) ([aa674b7](https://github.com/nextcli-dev/nextcli/commit/aa674b78da4caf2b4de6663b43419fae0e69daba))

## [1.6.25](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.24...vscode-v1.6.25) (2026-11-23)


### Features

* **context:** add a shared context snapshot and tool-schema count ([#212](https://github.com/nextcli-dev/nextcli/issues/212)) ([84f3582](https://github.com/nextcli-dev/nextcli/commit/84f3582526e9d9e8ee8db2e7ce03eefda061dfeb))
* **vscode:** show a context ring and what fills the window ([#214](https://github.com/nextcli-dev/nextcli/issues/214)) ([a51fb1a](https://github.com/nextcli-dev/nextcli/commit/a51fb1acb41341627884742ea32db3e5a0846812))


### Bug Fixes

* **vscode:** delete summaries by message, keep deleted chats deleted, and document compaction ([#210](https://github.com/nextcli-dev/nextcli/issues/210)) ([165fa64](https://github.com/nextcli-dev/nextcli/commit/165fa645d0b0c12180ad78cd0a309c0987582234))

## [1.6.24](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.23...vscode-v1.6.24) (2026-11-22)


### Features

* **cli,core:** read rules and checks from .claude, like skills ([#200](https://github.com/nextcli-dev/nextcli/issues/200)) ([a7457ca](https://github.com/nextcli-dev/nextcli/commit/a7457ca2e61082c6e2c9e08d4f765dc78caef239))
* **gui:** trusted hosts for Read URL, and no prompt for the open file in the workspace ([#207](https://github.com/nextcli-dev/nextcli/issues/207)) ([1b41ab2](https://github.com/nextcli-dev/nextcli/commit/1b41ab2a9467782c2c7f99b6653f83692e11a600))


### Bug Fixes

* **core:** keep provider usage on the OpenAI adapter path, and leave hosted APIs room for max_tokens ([#198](https://github.com/nextcli-dev/nextcli/issues/198)) ([358e096](https://github.com/nextcli-dev/nextcli/commit/358e096e3b2e184c0f9edb3321f6a4494fb1cd51))
* **gui:** keep the chat panel mounted when a plan turn cannot render ([#209](https://github.com/nextcli-dev/nextcli/issues/209)) ([6ab6c98](https://github.com/nextcli-dev/nextcli/commit/6ab6c9863d696e40f183034386a0c5cdb7e34fef))
* **gui:** write each session's file in order, so a compaction summary isn't lost ([#208](https://github.com/nextcli-dev/nextcli/issues/208)) ([c9390b7](https://github.com/nextcli-dev/nextcli/commit/c9390b7aa5e91fa5f9fd5ff44586bee40bf0352b))
* **models:** qwen4-max effort levels and agent-mode recommendation ([#206](https://github.com/nextcli-dev/nextcli/issues/206)) ([551b202](https://github.com/nextcli-dev/nextcli/commit/551b2025dd9aa8d42b7d501b6a2156ee3e192cf1))
* **vscode:** compact the conversation the GUI shows, cancel it, and report failures ([#204](https://github.com/nextcli-dev/nextcli/issues/204)) ([9a53afb](https://github.com/nextcli-dev/nextcli/commit/9a53afbe33b42d792ba780eeaa14636d41b696df))

## [1.6.23](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.22...vscode-v1.6.23) (2026-11-19)


### Features

* **llm-info:** add a NextCLI model supplement for models models.dev lacks ([d66c3be](https://github.com/nextcli-dev/nextcli/commit/d66c3be6c1affd2461f2c7a4aa7f2505da85ea17))


### Bug Fixes

* **llm-info:** price Qwen plans as estimates and map China's DashScope host ([4b5d0dc](https://github.com/nextcli-dev/nextcli/commit/4b5d0dcb6a1261c56a4a8c3bd5606ae68557dfcc))
* **openai-adapters:** don't treat Qwen coder and instruct models as reasoning ([cfc3f2a](https://github.com/nextcli-dev/nextcli/commit/cfc3f2a79d1cb8d781f128e123157c6e7cfdbda7))
* **openai-adapters:** treat Qwen 3 and later as reasoning models ([ccbf498](https://github.com/nextcli-dev/nextcli/commit/ccbf49820a77df6b40577a476acd5531aada4c86))

## [1.6.22](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.21...vscode-v1.6.22) (2026-11-19)


### Features

* **cli:** undo and redo agent turns ([#181](https://github.com/nextcli-dev/nextcli/issues/181)) ([6282cda](https://github.com/nextcli-dev/nextcli/commit/6282cdaf83295807fcb725bc902a6a0be40eb0b0))
* **snapshot:** shadow git snapshots of a work tree ([#180](https://github.com/nextcli-dev/nextcli/issues/180)) ([7aff3c6](https://github.com/nextcli-dev/nextcli/commit/7aff3c6947b3f27dcca59fd9fd171b985056c5bf))
* **vscode:** undo and redo agent turns ([#182](https://github.com/nextcli-dev/nextcli/issues/182)) ([6d69338](https://github.com/nextcli-dev/nextcli/commit/6d69338ac03c7e514f8bee67bada3c8d5ba7c35d))


### Bug Fixes

* **core:** move system-ca off the deprecated macOS certificate package ([#189](https://github.com/nextcli-dev/nextcli/issues/189)) ([ea8a12a](https://github.com/nextcli-dev/nextcli/commit/ea8a12a7e7d5120ee5a2e3ed7206425372562f82))
* **gui:** stream replies smoothly and keep the chat in view ([#188](https://github.com/nextcli-dev/nextcli/issues/188)) ([a7bb051](https://github.com/nextcli-dev/nextcli/commit/a7bb05120a9b37de2ec8492ffc3d87955bc2e2ec))

## [1.6.21](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.20...vscode-v1.6.21) (2026-11-18)


### Bug Fixes

* **gui:** find files by name in the @ mention dropdown ([#185](https://github.com/nextcli-dev/nextcli/issues/185)) ([b5d7afd](https://github.com/nextcli-dev/nextcli/commit/b5d7afdc24009b5198e76730dc649182f0df11d3))
* **gui:** keep the chat responsive while a reply streams ([#183](https://github.com/nextcli-dev/nextcli/issues/183)) ([0f0d28c](https://github.com/nextcli-dev/nextcli/commit/0f0d28c0492c94994457107f262a02fae3f50a9b))

## [1.6.20](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.19...vscode-v1.6.20) (2026-11-18)


### Bug Fixes

* **vscode:** keep chat content inside the panel at narrow widths and high zoom ([#179](https://github.com/nextcli-dev/nextcli/issues/179)) ([233d76f](https://github.com/nextcli-dev/nextcli/commit/233d76f8b83ef11ab3e78d8e4f7a36dc238cf79f))
* **vscode:** keep the animated ellipsis dots on one line ([#177](https://github.com/nextcli-dev/nextcli/issues/177)) ([0abc1e7](https://github.com/nextcli-dev/nextcli/commit/0abc1e7a4b02d68bcf9181248fa3ad7fa11b9842))

## [1.6.19](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.18...vscode-v1.6.19) (2026-11-18)


### Features

* ask_question tool in the extension and cn ([#174](https://github.com/nextcli-dev/nextcli/issues/174)) ([7418470](https://github.com/nextcli-dev/nextcli/commit/7418470ce9b492ed8272044bc9d9e65487edd01e))

## [1.6.18](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.17...vscode-v1.6.18) (2026-11-17)


### Features

* catalog tool support and per-model pricing; remove the AI-SDK transport ([#167](https://github.com/nextcli-dev/nextcli/issues/167)) ([f0bdb93](https://github.com/nextcli-dev/nextcli/commit/f0bdb93b271f074e98df6c7728e42f04d6987df1))
* models.dev catalog for model controls and prices ([#161](https://github.com/nextcli-dev/nextcli/issues/161)) ([86ffce2](https://github.com/nextcli-dev/nextcli/commit/86ffce2a9c1f130a5f35527061ad7ebbf9cd9413))
* **openai-adapters:** AI SDK 7 and an AI-SDK path that matches the native adapters ([#158](https://github.com/nextcli-dev/nextcli/issues/158)) ([01b7d95](https://github.com/nextcli-dev/nextcli/commit/01b7d9568976942f3d80743b601847c86207be97))
* opt-in AI-SDK transport for OpenAI-compatible endpoints, autocomplete by endpoint, Claude finish reasons ([#164](https://github.com/nextcli-dev/nextcli/issues/164)) ([26533cc](https://github.com/nextcli-dev/nextcli/commit/26533cc6b9baab1090e4f4bf7e55f60c837e8382))


### Bug Fixes

* clear gui and vscode lint warnings and make the rules errors ([#153](https://github.com/nextcli-dev/nextcli/issues/153)) ([3144fe6](https://github.com/nextcli-dev/nextcli/commit/3144fe6c2674c0cb22ea47ed205d6a302b6c2b34))
* **cli:** NEXTCLI_ names for the AI SDK and Bedrock env variables ([#157](https://github.com/nextcli-dev/nextcli/issues/157)) ([2fb228d](https://github.com/nextcli-dev/nextcli/commit/2fb228d405cdfb169b2a04ce8d829f52327f233d))
* **core:** autocomplete on chat for providers without a completions endpoint ([#170](https://github.com/nextcli-dev/nextcli/issues/170)) ([e535caa](https://github.com/nextcli-dev/nextcli/commit/e535caa1301fdbf10b91c2d48fd33a1d71f6e525))
* **core:** cache OpenRouter Claude prompts only when the model asks ([#168](https://github.com/nextcli-dev/nextcli/issues/168)) ([62120ed](https://github.com/nextcli-dev/nextcli/commit/62120edc7d86ab66fbdcbb4bec381fcdc5383074))
* **core:** hosted Chat Completions providers get chat as messages ([#166](https://github.com/nextcli-dev/nextcli/issues/166)) ([ed8f6ea](https://github.com/nextcli-dev/nextcli/commit/ed8f6ea88d36cf2b9911e061c045a005b573f56e))
* **openai-adapters:** send Vertex Mistral streaming to Vertex ([#165](https://github.com/nextcli-dev/nextcli/issues/165)) ([7a0a239](https://github.com/nextcli-dev/nextcli/commit/7a0a239a561adf1f047ccf0da448b04568184edb))
* **openai-adapters:** system prompt and tools for non-streamed Vertex Gemini ([#169](https://github.com/nextcli-dev/nextcli/issues/169)) ([d2b0051](https://github.com/nextcli-dev/nextcli/commit/d2b0051b44e2b699eb0c388c679f778fa1a745a8))

## [1.6.17](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.16...vscode-v1.6.17) (2026-11-14)


### Bug Fixes

* **ci:** keep the commit-stamped VS Code version valid semver ([#143](https://github.com/nextcli-dev/nextcli/issues/143)) ([73a9294](https://github.com/nextcli-dev/nextcli/commit/73a9294c2c9e9edbf7b4b88566f1fa808687533a))
* **vscode:** drop the doubled "NextCLI:" from command palette titles ([#147](https://github.com/nextcli-dev/nextcli/issues/147)) ([841b907](https://github.com/nextcli-dev/nextcli/commit/841b9072eab2b483eabfd6f8f1e3a40c644ccb3c))
* **vscode:** keep Cmd+I from replacing the code being edited while its diff is open ([#148](https://github.com/nextcli-dev/nextcli/issues/148)) ([000ee75](https://github.com/nextcli-dev/nextcli/commit/000ee75da5af9941d7e01dcbbe64bf1678461955))
* **vscode:** keep diff CodeLenses refreshing after a config reload ([#146](https://github.com/nextcli-dev/nextcli/issues/146)) ([61cf1d7](https://github.com/nextcli-dev/nextcli/commit/61cf1d7b12e1a5bf083b3acac968d47f1350671d))

## [1.6.16](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.15...vscode-v1.6.16) (2026-11-13)


### Bug Fixes

* **vscode:** ask before a session switch stops a running turn ([#140](https://github.com/nextcli-dev/nextcli/issues/140)) ([b420b0d](https://github.com/nextcli-dev/nextcli/commit/b420b0d7c1a682ade053efceee687c56d7f1c9d7))

## [1.6.15](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.14...vscode-v1.6.15) (2026-11-13)


### Bug Fixes

* **llm-info:** match every DeepSeek V4 model id ([#136](https://github.com/nextcli-dev/nextcli/issues/136)) ([cf8b0ec](https://github.com/nextcli-dev/nextcli/commit/cf8b0ec9ad01b9ae94164238b2fbb3aacc2905b2))

## [1.6.14](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.13...vscode-v1.6.14) (2026-11-12)


### ⚠ BREAKING CHANGES

* **cli:** in a folder you haven't trusted, the project's .env no longer loads. Proxy and CA variables must come from the environment.

### Features

* **cli:** load a folder's .env only if the folder is trusted ([#126](https://github.com/nextcli-dev/nextcli/issues/126)) ([ac43c9e](https://github.com/nextcli-dev/nextcli/commit/ac43c9ee2db5e53ea08ce33b04e234aa987c682e))
* **cli:** strip secrets from the shell's environment and block private addresses in Fetch ([#123](https://github.com/nextcli-dev/nextcli/issues/123)) ([58db692](https://github.com/nextcli-dev/nextcli/commit/58db692eaa1ce21af14d61429a11fff6ebe14610))


### Bug Fixes

* **core:** name colocated rules.md by workspace-relative path ([#133](https://github.com/nextcli-dev/nextcli/issues/133)) ([1ee49bb](https://github.com/nextcli-dev/nextcli/commit/1ee49bb3884e5dacd98c06b0f1fd514f716da288))
* keep CRLF line endings when editing files ([#131](https://github.com/nextcli-dev/nextcli/issues/131)) ([bb4343d](https://github.com/nextcli-dev/nextcli/commit/bb4343d4838c738f0fc34d99138778dc6f0e3139))
* **vscode:** edit files by absolute and Windows paths ([#130](https://github.com/nextcli-dev/nextcli/issues/130)) ([0c781f3](https://github.com/nextcli-dev/nextcli/commit/0c781f30c3300fac94d67c2c79760affed977a29))

## [1.6.13](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.12...vscode-v1.6.13) (2026-11-11)


### Bug Fixes

* **vscode:** explain turns that end on thinking alone and restyle reasoning ([#120](https://github.com/nextcli-dev/nextcli/issues/120)) ([caf7763](https://github.com/nextcli-dev/nextcli/commit/caf77632a06c7f88173a7f74315ba71439598dbf))

## [1.6.12](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.11...vscode-v1.6.12) (2026-11-10)


### ⚠ BREAKING CHANGES

* **cli:** close the headless defaults; unattended runs no longer offer MCP tools, Fetch, UploadArtifact, Subagent, or Bash commands beyond read-only ones (ls, cat, git status...), so scripts that used them need --allow, for example --allow Fetch, --allow "Bash(npm test*)" or --allow "github_*" ([#115](https://github.com/nextcli-dev/nextcli/issues/115))
* **cli:** Bash(pattern) rules match each command in the line: an exclude covers chained, wrapped and sh -c commands, an allow covers only a single command ([#109](https://github.com/nextcli-dev/nextcli/issues/109))
* **cli:** --allow, --ask and --exclude take Tool(pattern) like permissions.yaml, and a pattern on a tool that takes none is an error ([#109](https://github.com/nextcli-dev/nextcli/issues/109))

### Features

* **cli:** --readonly applies --allow and --exclude, never runs Edit, MultiEdit or Write, and keeps Bash read-only whatever the flags say ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** a headless run takes only the excludes from permissions.yaml ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** close the headless defaults; unattended runs no longer offer MCP tools, Fetch, UploadArtifact, Subagent, or Bash commands beyond read-only ones (ls, cat, git status...), so scripts that used them need --allow, for example --allow Fetch, --allow "Bash(npm test*)" or --allow "github_*" ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** cn review no longer runs in auto mode; it gets Edit, MultiEdit and Write plus the closed defaults ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* make /init create AGENTS.md or update the existing agent file ([#119](https://github.com/nextcli-dev/nextcli/issues/119)) ([1e10559](https://github.com/nextcli-dev/nextcli/commit/1e1055961ee077abb987b891742b1cf60e37f080))
* **terminal-security:** add splitCommand and a strict evaluation mode ([#108](https://github.com/nextcli-dev/nextcli/issues/108)) ([483fcd9](https://github.com/nextcli-dev/nextcli/commit/483fcd934fa94b93f166f1f9179374c09ff577ac))


### Bug Fixes

* **cli:** --allow and --exclude apply on top of an agent file ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **cli:** --allow, --ask and --exclude take Tool(pattern) like permissions.yaml, and a pattern on a tool that takes none is an error ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **cli:** --readonly with an agent file stays read-only, and an agent file's exclusions still apply in auto mode ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **cli:** "don't ask again" no longer remembers a wrapper, a shell or a chain as a Bash rule ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **cli:** a permissions reload keeps the agent file, the command line flags and headless mode ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **cli:** a subagent runs under the parent session's permissions and can't start another subagent ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** Bash(pattern) rules match each command in the line: an exclude covers chained, wrapped and sh -c commands, an allow covers only a single command ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **cli:** cn serve tool calls can be approved through POST /permission again ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** scoped rules in permissions.yaml match the tool's real argument, so exclude: [Read(.env*)] excludes .env ([#109](https://github.com/nextcli-dev/nextcli/issues/109)) ([88985e6](https://github.com/nextcli-dev/nextcli/commit/88985e6d07a14fddf5183dfc1ce93e5fa90a7073))
* **terminal-security:** NodeNext tsconfig; docs(cli): headless defaults ([#116](https://github.com/nextcli-dev/nextcli/issues/116)) ([7497064](https://github.com/nextcli-dev/nextcli/commit/7497064239487302de74d511af0a3a0970f0d41d))

## [1.6.11](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.10...vscode-v1.6.11) (2026-11-08)


### Bug Fixes

* **cli:** make the final answer at --max-cost reliable ([#92](https://github.com/nextcli-dev/nextcli/issues/92)) ([ab7300a](https://github.com/nextcli-dev/nextcli/commit/ab7300aa0db2093060d2770c1a88c37e8b0c5490))

## [1.6.10](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.9...vscode-v1.6.10) (2026-11-08)


### Bug Fixes

* **vscode:** load the README images from raw.githubusercontent.com ([#89](https://github.com/nextcli-dev/nextcli/issues/89)) ([53b8cc7](https://github.com/nextcli-dev/nextcli/commit/53b8cc78515960cb19d8a579e6681ff15b62661e))

## [1.6.9](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.8...vscode-v1.6.9) (2026-11-07)


### Features

* **cli:** a run that reaches --max-turns, --max-session-tokens or --max-cost returns a final answer without tools and exits 3 ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))
* **cli:** headless --readonly no longer offers Bash, Fetch or MCP tools, including when an agent file is loaded ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))
* **core:** price oneprovider and OpenRouter models from their own tables, so --max-cost no longer relies on the $1/$2 fallback ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))
* offer to delete legacy index data; remove the baseline script and JetBrains code ([#79](https://github.com/nextcli-dev/nextcli/issues/79)) ([6c99f66](https://github.com/nextcli-dev/nextcli/commit/6c99f663b823fcc7491c5a271cf1a5c212e0dcb1))


### Bug Fixes

* **core:** publish index.sqlite only after tag_catalog exists, so index setup no longer fails after a corrupt database ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))

## [1.6.8](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.7...vscode-v1.6.8) (2026-11-07)


### ⚠ BREAKING CHANGES

* NextCLI needs VS Code 1.103 or newer. On VS Code 1.101 and 1.102 it stays on 1.6.7; on 1.70 to 1.100 on 1.6.4.

### Features

* move core's SQLite to node:sqlite and require VS Code 1.103 ([#71](https://github.com/nextcli-dev/nextcli/issues/71)) ([e8f50c3](https://github.com/nextcli-dev/nextcli/commit/e8f50c390e63ba02a1bc1e5c585f70617f0432ec))
* replace dbinfoz and remove sqlite3 ([#74](https://github.com/nextcli-dev/nextcli/issues/74)) ([dafdec3](https://github.com/nextcli-dev/nextcli/commit/dafdec37ae768a884ef2497661361ae64a3f3c74))

## [1.6.7](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.6...vscode-v1.6.7) (2026-11-07)


### ⚠ BREAKING CHANGES

* Embeddings-based search, @docs and the `codebase` tool are removed. @codebase and @folder use keyword search only. A model with the `embed` role, `embeddingsProvider` and `docs` config entries are ignored with a warning. For documentation, use the fetch tool or a docs MCP server such as Context7.

### Features

* remove embeddings, LanceDB and [@docs](https://github.com/docs) ([#62](https://github.com/nextcli-dev/nextcli/issues/62)) ([fc3576e](https://github.com/nextcli-dev/nextcli/commit/fc3576eda8c57c9810d6657220b36469666c198a))


### Bug Fixes

* **core:** give the docs provider and docs block their own warnings ([#70](https://github.com/nextcli-dev/nextcli/issues/70)) ([96eb165](https://github.com/nextcli-dev/nextcli/commit/96eb1652edfe427651475563d9166255ae709116))

## [1.6.6](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.5...vscode-v1.6.6) (2026-11-07)


### Features

* **core:** add opt-in OpenTelemetry metrics ([e0cb5e6](https://github.com/nextcli-dev/nextcli/commit/e0cb5e6006d7ee226a3b3961be3d0a2cdf7a7623))


### Bug Fixes

* close the model menu after a pick; stub jsdom's sync-XHR worker ([#66](https://github.com/nextcli-dev/nextcli/issues/66)) ([6fbc6ee](https://github.com/nextcli-dev/nextcli/commit/6fbc6ee060a16f990187def646ac3034361dcd28))
* **core:** make the telemetry opt-in work and the exporter stoppable ([bcb9926](https://github.com/nextcli-dev/nextcli/commit/bcb9926b1659a8ae5240f2d2f4569eee19910673))
* review follow-ups for Phase 4 and core telemetry ([#65](https://github.com/nextcli-dev/nextcli/issues/65)) ([1b67791](https://github.com/nextcli-dev/nextcli/commit/1b67791dbaff690c68fba1ab9ae0195d5dd3bf2b))
* **vscode:** state that 1.6.5 is the first release needing VS Code 1.101 ([f80bf0b](https://github.com/nextcli-dev/nextcli/commit/f80bf0baa30fd160e5b35f5d34c404585d076bb3))

## [1.6.5](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.4...vscode-v1.6.5) (2026-11-06)


### ⚠ BREAKING CHANGES

* **vscode:** NextCLI for VS Code now requires VS Code 1.101 or newer. Older VS Code (and forks based on it) stays on NextCLI 1.6.x.

### Features

* **vscode:** require VS Code 1.101 or newer ([d917259](https://github.com/nextcli-dev/nextcli/commit/d91725908e05d69404fa29af0776e02d76d13d72))

## [1.6.4](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.3...vscode-v1.6.4) (2026-11-06)


### Features

* **vscode:** announce the VS Code 1.101 minimum for NextCLI 1.8 ([#56](https://github.com/nextcli-dev/nextcli/issues/56)) ([d1e8e31](https://github.com/nextcli-dev/nextcli/commit/d1e8e31165a5535c6fd5e89a57a9bb02ce87fefe))


### Bug Fixes

* **core:** convert Jira ADF in-house and drop adf-to-md ([#55](https://github.com/nextcli-dev/nextcli/issues/55)) ([c821b22](https://github.com/nextcli-dev/nextcli/commit/c821b22ace4c14577201fa39ed36205861476348))
* **core:** log startChat and call the request hook once per chat request ([#53](https://github.com/nextcli-dev/nextcli/issues/53)) ([a26d7e8](https://github.com/nextcli-dev/nextcli/commit/a26d7e828788ea68989a5c83151b3b9e56f75058))
* **deps:** update security-flagged transitive packages ([#42](https://github.com/nextcli-dev/nextcli/issues/42)) ([98bf6ad](https://github.com/nextcli-dev/nextcli/commit/98bf6ad14d6dfd31779d6aebf0565e6ac3001249))

## [1.6.3](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.2...vscode-v1.6.3) (2026-11-05)


### Bug Fixes

* streaming-edit typing, unreadable dirs, adt:// roots, CLI warning, NextCLI attribution ([#38](https://github.com/nextcli-dev/nextcli/issues/38)) ([61df861](https://github.com/nextcli-dev/nextcli/commit/61df86123845e419d264d4b288f650aa15bb7e7c))

## [1.6.2](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.1...vscode-v1.6.2) (2026-11-04)


### Bug Fixes

* **vscode:** autocomplete works with DeepSeek and Mistral models served through gateways such as OneProvider, instead of failing with "Not found" ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** Moonshot uses the configured API base, and defaults to api.moonshot.ai ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** remove retired models from the model presets and defaults ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** Thinking Off works on Claude Sonnet 5.5 and is no longer offered on Opus 5.5 and Fable 5.x, which reject it ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))

## [1.6.1](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.6.0...vscode-v1.6.1) (2026-11-04)


### Bug Fixes

* **vscode:** keep the model menu open when opening Model, Thinking or Effort, so the model can be switched ([4a1aeeb](https://github.com/nextcli-dev/nextcli/commit/4a1aeeb395ca863cd2d235cfb361eca613aff691))
* **vscode:** show the model menu in the same font size as the rest of the chat input ([4a1aeeb](https://github.com/nextcli-dev/nextcli/commit/4a1aeeb395ca863cd2d235cfb361eca613aff691))

## [1.6.0](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.4.5...vscode-v1.6.0) (2026-11-04)


### Miscellaneous Chores

* **vscode:** release 1.6.0 and publish pre-releases to the Marketplace only ([15f2e5f](https://github.com/nextcli-dev/nextcli/commit/15f2e5faaa162854593fbb0926e6b6a36c98669a))

## [1.4.5](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.4.4...vscode-v1.4.5) (2026-11-04)


### Bug Fixes

* **core:** drop sampling params while thinking on Bedrock, and use the configured thinking budget ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **core:** list each vendor's own effort levels on OpenRouter ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **vscode:** judge hidden thinking per block, not by the selected model ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **vscode:** package a sqlite3 6.0.1 binary for Windows on ARM ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **vscode:** wait for saved model settings on the first send, and undo a failed save ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))

## [1.4.4](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.4.3...vscode-v1.4.4) (2026-11-04)


### Features

* **cli:** Thinking off, hidden or shown in the /model menu, shared with VS Code ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))
* **core:** per-model thinking, effort, fast and context settings checked against the live APIs ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))
* **vscode:** model menu with Fast, Thinking (Off / Hidden / Shown), Effort and Context ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))


### Bug Fixes

* **cli:** show Claude 4.6-4.8 reasoning on OpenRouter when thinking is shown ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))
* **vscode:** offer Claude 5.5 models when adding an Anthropic model ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))

## [1.4.3](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.4.2...vscode-v1.4.3) (2026-11-03)


### Bug Fixes

* **vscode:** rename the extension to "NextCLI: Bring Your Own Model AI Agent" for the Marketplace ([#22](https://github.com/nextcli-dev/nextcli/issues/22)) ([812d34e](https://github.com/nextcli-dev/nextcli/commit/812d34eb636b2dd22dc47b124e417a551dc46f90))

## [1.4.2](https://github.com/nextcli-dev/nextcli/compare/vscode-v1.4.1...vscode-v1.4.2) (2026-11-03)


### Bug Fixes

* **vscode:** show NextCLI instead of Continue in the autocomplete status bar item ([#17](https://github.com/nextcli-dev/nextcli/issues/17)) ([26a9475](https://github.com/nextcli-dev/nextcli/commit/26a94753dd503ee5b6a36346e628a8117e6e12f3))
* **vscode:** stop autocomplete from dropping every other completion when Next Edit is off ([a1f7ca5](https://github.com/nextcli-dev/nextcli/commit/a1f7ca5789ed86229c5883536718dcdacb3c26be))
