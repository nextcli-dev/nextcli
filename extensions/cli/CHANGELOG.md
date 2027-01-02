# Changelog

## [0.25.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.24.0...cli-v0.25.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **cli:** clients on other machines need cn serve --host <address>

### Features

* **cli,vscode:** make checkpoint compaction the default ([#329](https://github.com/nextcli-dev/nextcli/issues/329)) ([d235fc8](https://github.com/nextcli-dev/nextcli/commit/d235fc8698ba524a1fcfbabd9d426b2663c9af75))
* **cli:** add cn attach TUI for cn serve ([#327](https://github.com/nextcli-dev/nextcli/issues/327)) ([11582b7](https://github.com/nextcli-dev/nextcli/commit/11582b75def9cd93d25fe89535c8ef14f42860ce))
* **cli:** background subagents in cn serve ([#323](https://github.com/nextcli-dev/nextcli/issues/323)) ([1fddaf6](https://github.com/nextcli-dev/nextcli/commit/1fddaf6145fefc5302f35c27bd4dcec79a3b68c9))
* **cli:** background subagents in the terminal UI ([#321](https://github.com/nextcli-dev/nextcli/issues/321)) ([8d3b04c](https://github.com/nextcli-dev/nextcli/commit/8d3b04cd6670cefea3788fc8451e5849195faaa8))
* **cli:** expose interactive status and permission decisions in cn serve ([#326](https://github.com/nextcli-dev/nextcli/issues/326)) ([f89d7fb](https://github.com/nextcli-dev/nextcli/commit/f89d7fb3971ee0fd7ca92007098ab6ca7744de39))
* **cli:** run attach @ files, images, bash and edits on cn serve ([#330](https://github.com/nextcli-dev/nextcli/issues/330)) ([22e8386](https://github.com/nextcli-dev/nextcli/commit/22e8386f3aafb9f2c7562718d7d3e3b847a823eb))
* **cli:** run attach session commands, questions and restores on cn serve ([#328](https://github.com/nextcli-dev/nextcli/issues/328)) ([86e8c35](https://github.com/nextcli-dev/nextcli/commit/86e8c35a653a6c58a31c6f3e1e6d8984e7a5cd2b))
* **cli:** run subagents in the background in cn -p ([#318](https://github.com/nextcli-dev/nextcli/issues/318)) ([3aeb57b](https://github.com/nextcli-dev/nextcli/commit/3aeb57baf8d8e410d1289fcc12884432f5107205))


### Bug Fixes

* **cli:** let only this machine connect to cn serve by default ([#325](https://github.com/nextcli-dev/nextcli/issues/325)) ([d881bd3](https://github.com/nextcli-dev/nextcli/commit/d881bd36849f159810c947c0419c706032d4e3b7))
* **cli:** send the messages queued after a command ([#322](https://github.com/nextcli-dev/nextcli/issues/322)) ([2bb9dca](https://github.com/nextcli-dev/nextcli/commit/2bb9dca71bee9c647d85aae8234f0f2d120ce613))

## [0.24.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.23.3...cli-v0.24.0) (2026-12-31)


### Features

* **cli:** ask the user for a subagent's tool calls ([#306](https://github.com/nextcli-dev/nextcli/issues/306)) ([fd3b046](https://github.com/nextcli-dev/nextcli/commit/fd3b046aef2ea4f4e694699f473a53a07e814b6b))
* **cli:** discover trusted root review checks and add role-based prompts ([#299](https://github.com/nextcli-dev/nextcli/issues/299)) ([e43c231](https://github.com/nextcli-dev/nextcli/commit/e43c231c3eab74368f3c4306c48b0621a7445724))
* **cli:** queue permission requests ([#316](https://github.com/nextcli-dev/nextcli/issues/316)) ([2a3aa0b](https://github.com/nextcli-dev/nextcli/commit/2a3aa0b5e69bb7c91c478cb5904e9e8ab13651af))
* **cli:** run subagents in parallel ([#317](https://github.com/nextcli-dev/nextcli/issues/317)) ([d00ba7f](https://github.com/nextcli-dev/nextcli/commit/d00ba7fbe71205c794da8496143385c8e097efab))
* **cli:** subagent definitions from agent files ([#311](https://github.com/nextcli-dev/nextcli/issues/311)) ([8516dd7](https://github.com/nextcli-dev/nextcli/commit/8516dd7433fef148e26bee724386107133888ce2))
* **cli:** Subagent out of beta ([#312](https://github.com/nextcli-dev/nextcli/issues/312)) ([72de5c8](https://github.com/nextcli-dev/nextcli/commit/72de5c86cad0b5a716e2e90978a498fc17cf2ab1))
* **cli:** subagent transcripts and usage ([#308](https://github.com/nextcli-dev/nextcli/issues/308)) ([76a1a61](https://github.com/nextcli-dev/nextcli/commit/76a1a61019ad9e6c241fe2f381b35cb1e9e799eb))
* **cli:** TUI runs read-only Bash commands without asking ([#294](https://github.com/nextcli-dev/nextcli/issues/294)) ([193262a](https://github.com/nextcli-dev/nextcli/commit/193262afa8ea6743ca19685e00a3ca34460d2d50))
* **vscode:** Ask First runs read-only terminal commands ([#293](https://github.com/nextcli-dev/nextcli/issues/293)) ([bbccfb3](https://github.com/nextcli-dev/nextcli/commit/bbccfb3246fd95fdd83536ab3e0e66dd50934fe3))


### Bug Fixes

* **cli:** give a subagent its own run context ([#301](https://github.com/nextcli-dev/nextcli/issues/301)) ([e543825](https://github.com/nextcli-dev/nextcli/commit/e5438250d3fc401d7fa0a7fd084f9c51dee31bb6))
* **cli:** interrupting the turn stops its subagent ([#300](https://github.com/nextcli-dev/nextcli/issues/300)) ([251d294](https://github.com/nextcli-dev/nextcli/commit/251d294ab6ea5a2b0c762007d3e248e82978a533))
* **cli:** refuse a write to a file that changed ([#314](https://github.com/nextcli-dev/nextcli/issues/314)) ([d7b5585](https://github.com/nextcli-dev/nextcli/commit/d7b55850e9cf41932dd7f83646e2f75b489eb403))
* **cli:** subagent calls count against the run's limits ([#302](https://github.com/nextcli-dev/nextcli/issues/302)) ([978c6bc](https://github.com/nextcli-dev/nextcli/commit/978c6bc5a0c0d8c7ca9bf5b7881c10aea8a3bcf0))
* **cli:** subagent result and progress ([#307](https://github.com/nextcli-dev/nextcli/issues/307)) ([68e0e24](https://github.com/nextcli-dev/nextcli/commit/68e0e243673f00a245b49180536196f61b32fe07))
* **cli:** subagents get their tool results and run one at a time ([#297](https://github.com/nextcli-dev/nextcli/issues/297)) ([3a54989](https://github.com/nextcli-dev/nextcli/commit/3a54989671a9f1bca939675201a78b27232b317a))
* **terminal-security:** wider read-only set, close strict-mode holes ([#292](https://github.com/nextcli-dev/nextcli/issues/292)) ([e5952fb](https://github.com/nextcli-dev/nextcli/commit/e5952fbceeb3d1978290bb25e7a2c7e89182bf62))

## [0.23.3](https://github.com/nextcli-dev/nextcli/compare/cli-v0.23.2...cli-v0.23.3) (2026-12-15)


### Bug Fixes

* **vscode:** search @ files on the extension host instead of a capped list ([#288](https://github.com/nextcli-dev/nextcli/issues/288)) ([d721f95](https://github.com/nextcli-dev/nextcli/commit/d721f95b91d5d834dcc033407ae1469391be9e9d))


### Performance Improvements

* **core:** check default ignores once per entry in walkDir ([#287](https://github.com/nextcli-dev/nextcli/issues/287)) ([2a6f61d](https://github.com/nextcli-dev/nextcli/commit/2a6f61d1194d0ad90d25b7e0ada3bf2c6ab7de50))

## [0.23.2](https://github.com/nextcli-dev/nextcli/compare/cli-v0.23.1...cli-v0.23.2) (2026-12-12)


### Bug Fixes

* **cli,vscode:** count checkpoints by the conversation's peak provider ratio, floor the summary cap, and skip unavoidable waits in the readiness rule ([#281](https://github.com/nextcli-dev/nextcli/issues/281)) ([4d049fc](https://github.com/nextcli-dev/nextcli/commit/4d049fce9e6d7d82dd8b96ee2e33b3213eaf0d9f))
* **cli:** anchor checkpoint counts on cn's own estimate, and void Anthropic errors in the context eval ([#277](https://github.com/nextcli-dev/nextcli/issues/277)) ([5009702](https://github.com/nextcli-dev/nextcli/commit/50097026433004c62fb38f37c0c0a38f9f8f3e3d))
* **cli:** price a failed attempt at the anchored count in checkpoint mode ([#280](https://github.com/nextcli-dev/nextcli/issues/280)) ([35aadad](https://github.com/nextcli-dev/nextcli/commit/35aadad8904899c049b2bc7a8a49e26a4def0769))
* **cli:** record the summary call a checkpoint preparation stops at a run's end or at exit ([#283](https://github.com/nextcli-dev/nextcli/issues/283)) ([771586a](https://github.com/nextcli-dev/nextcli/commit/771586a7a76230754d68a474ef3ecec113f9ffc7))

## [0.23.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.23.0...cli-v0.23.1) (2026-12-07)


### Bug Fixes

* **cli,vscode:** ReadHistory accepts the "this session" label SearchHistory prints ([#271](https://github.com/nextcli-dev/nextcli/issues/271)) ([4f23e7e](https://github.com/nextcli-dev/nextcli/commit/4f23e7e0d700fac12aa49733f6ffa3af947acfc9))
* **cli,vscode:** size checkpoint requests by the provider's count, not the local estimate ([#276](https://github.com/nextcli-dev/nextcli/issues/276)) ([10921bf](https://github.com/nextcli-dev/nextcli/commit/10921bf596a2ec20351dfc4f4c3b29e8c1eed89c))
* **context,cli,vscode:** compact again once there is something worth folding, without waiting while the request fits ([#270](https://github.com/nextcli-dev/nextcli/issues/270)) ([20e4997](https://github.com/nextcli-dev/nextcli/commit/20e49970a2eb9c2080d7b0372b313abee373b60c))

## [0.23.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.22.1...cli-v0.23.0) (2026-12-04)


### Features

* **cli:** checkpoint compaction behind NEXTCLI_COMPACTION=checkpoint ([#260](https://github.com/nextcli-dev/nextcli/issues/260)) ([ac057b2](https://github.com/nextcli-dev/nextcli/commit/ac057b2ac3428657cbf92d984deaaa2f23d26d96))
* **cli:** prepare the checkpoint summary in the background ([#262](https://github.com/nextcli-dev/nextcli/issues/262)) ([f02a567](https://github.com/nextcli-dev/nextcli/commit/f02a567ea2b72a7acb16f44ad2df7ad8b4085d3d))
* **context:** carry open Checklist items and the user's later messages into a checkpoint ([#266](https://github.com/nextcli-dev/nextcli/issues/266)) ([47a79fc](https://github.com/nextcli-dev/nextcli/commit/47a79fc2f0f35422a0559f681ae4f9b01c04788a))
* **context:** checkpoint engine: policy, usage anchor, decisions, cut planning, prompts, facts and overflow steps ([#259](https://github.com/nextcli-dev/nextcli/issues/259)) ([d63fb1d](https://github.com/nextcli-dev/nextcli/commit/d63fb1d8aba4865d61534647e9e21845a57dfbe2))
* **vscode:** automatic checkpoint compaction with the context engine ([#263](https://github.com/nextcli-dev/nextcli/issues/263)) ([c890954](https://github.com/nextcli-dev/nextcli/commit/c89095473bb3e666ae92e88c311ed6b0b53598a4))


### Bug Fixes

* **cli:** tag every record of a summary call as one ([#264](https://github.com/nextcli-dev/nextcli/issues/264)) ([439e9ff](https://github.com/nextcli-dev/nextcli/commit/439e9ff432f6b5645b9d752fefa562e78d04ee7d))
* **context,cli:** recognise context-overflow errors from more providers ([#265](https://github.com/nextcli-dev/nextcli/issues/265)) ([2add195](https://github.com/nextcli-dev/nextcli/commit/2add195613721bef4777f677f39c919616eb443e))
* **core,cli:** refuse session ids that would leave the sessions folder ([#267](https://github.com/nextcli-dev/nextcli/issues/267)) ([c10e3a2](https://github.com/nextcli-dev/nextcli/commit/c10e3a2aae4742cfd03504d8049ca53829f15a22))

## [0.22.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.22.0...cli-v0.22.1) (2026-12-01)


### Bug Fixes

* **ci:** pin the model catalog in tests so syncs don't fail CI ([#256](https://github.com/nextcli-dev/nextcli/issues/256)) ([8d4c7c3](https://github.com/nextcli-dev/nextcli/commit/8d4c7c37e2d1edf98f795dbc360983f92434d207))
* **cli:** cn review keeps the operator's limits and the base commit's instructions ([#255](https://github.com/nextcli-dev/nextcli/issues/255)) ([a66e5a0](https://github.com/nextcli-dev/nextcli/commit/a66e5a03720db4eeeab59a8e2ef55039fe79a94f))

## [0.22.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.21.0...cli-v0.22.0) (2026-11-30)


### Features

* **cli:** cache hits per run, and prefix breaks in the trace ([#250](https://github.com/nextcli-dev/nextcli/issues/250)) ([a40f734](https://github.com/nextcli-dev/nextcli/commit/a40f734b1ed0f353de210de890efc474e7de8dbf))
* **openai-adapters:** explicit prompt cache for Qwen hosts, and a cache key for OpenAI ([#252](https://github.com/nextcli-dev/nextcli/issues/252)) ([e6067ac](https://github.com/nextcli-dev/nextcli/commit/e6067acf2596f7bbdcc2e4c5ca0e39fea87577ae))


### Bug Fixes

* **cli:** keep the cached prefix on the compaction summary call ([#249](https://github.com/nextcli-dev/nextcli/issues/249)) ([9129e5a](https://github.com/nextcli-dev/nextcli/commit/9129e5ac75a96feb4fc4d7e79d99b53ac2d3e44c))
* **cli:** keep the request prefix stable within a user turn ([#248](https://github.com/nextcli-dev/nextcli/issues/248)) ([6a250c9](https://github.com/nextcli-dev/nextcli/commit/6a250c9d19e457ff0a0da244a557ffebbe9baa18))
* **core:** keep the VS Code extension's cached prefix stable between tool rounds ([#253](https://github.com/nextcli-dev/nextcli/issues/253)) ([80b3311](https://github.com/nextcli-dev/nextcli/commit/80b3311bdb4fa68a3d91dd23f14b5860fcd2c67d))
* **core:** send reasoning text back on every turn, so follow-ups keep the prompt cache ([#251](https://github.com/nextcli-dev/nextcli/issues/251)) ([c9993d9](https://github.com/nextcli-dev/nextcli/commit/c9993d90d790f9851c3b77aad4f4b667bec082d9))
* **openai-adapters,cli:** count cached, thinking and Bedrock tokens, and never price a call at zero ([#247](https://github.com/nextcli-dev/nextcli/issues/247)) ([e31c3d3](https://github.com/nextcli-dev/nextcli/commit/e31c3d36b0fc3a2c3a647f190bdb7ffb3fbf9f34))
* **openai-adapters:** cache the conversation in tool loops ([#244](https://github.com/nextcli-dev/nextcli/issues/244)) ([5c062ed](https://github.com/nextcli-dev/nextcli/commit/5c062edfee2e0e760f0d64392edea3ae82c67f1b))

## [0.21.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.20.0...cli-v0.21.0) (2026-11-26)


### Features

* **cli:** SearchHistory and ReadHistory tools ([#237](https://github.com/nextcli-dev/nextcli/issues/237)) ([b3de4b9](https://github.com/nextcli-dev/nextcli/commit/b3de4b9d655880f8583ef10e1ec744e0650f7887))
* **cli:** trace each compaction and add a hand-run context eval harness ([#234](https://github.com/nextcli-dev/nextcli/issues/234)) ([eef6352](https://github.com/nextcli-dev/nextcli/commit/eef6352ddd368843ecb573cd23449299177cd496))
* **context:** append-only session journal ([#235](https://github.com/nextcli-dev/nextcli/issues/235)) ([f9f481c](https://github.com/nextcli-dev/nextcli/commit/f9f481c8e0ed5231019803c81f27fe353a9616b9))
* **context:** full-text history index ([#236](https://github.com/nextcli-dev/nextcli/issues/236)) ([4c1ded0](https://github.com/nextcli-dev/nextcli/commit/4c1ded0ed22616055664de3f50ca43a49ea405b9))
* **context:** partial matches and a session outline in history recall ([#241](https://github.com/nextcli-dev/nextcli/issues/241)) ([bb418ce](https://github.com/nextcli-dev/nextcli/commit/bb418ce23f3e2a4cf76cc146ce1d30f253e84f4f))
* **vscode:** search_history and read_history tools ([#238](https://github.com/nextcli-dev/nextcli/issues/238)) ([46ca5af](https://github.com/nextcli-dev/nextcli/commit/46ca5af6a9836e404e9ef52ab2c4cb38cf826a51))


### Bug Fixes

* **cli,core:** print the TUI history after a compaction, and keep thinking out of summaries ([#230](https://github.com/nextcli-dev/nextcli/issues/230)) ([96cf793](https://github.com/nextcli-dev/nextcli/commit/96cf793fc750b7504d32ba642b793c83291cc643))
* **cli:** write sessions to the right file, and print a compaction without clearing the screen ([#232](https://github.com/nextcli-dev/nextcli/issues/232)) ([19f9585](https://github.com/nextcli-dev/nextcli/commit/19f95852c6bd96ae0f7497c48cc34efccb04b1de))
* **vscode:** stop blocking the extension host after each reply, and end tool calls a reload interrupted ([#242](https://github.com/nextcli-dev/nextcli/issues/242)) ([7500eea](https://github.com/nextcli-dev/nextcli/commit/7500eeab761a303c72de843d34312fca00c30dee))

## [0.20.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.19.0...cli-v0.20.0) (2026-11-25)


### Features

* **cli:** allow rules cover command chains ([#228](https://github.com/nextcli-dev/nextcli/issues/228)) ([4d5e1a2](https://github.com/nextcli-dev/nextcli/commit/4d5e1a2f63bc5b1be4909ee625bcf2c821bf5b96))
* **cli:** NEXTCLI_TRACE=full writes each provider request, credentials redacted ([#226](https://github.com/nextcli-dev/nextcli/issues/226)) ([faf7ef5](https://github.com/nextcli-dev/nextcli/commit/faf7ef5ff7fb1f06ca32ca15d9492393838a6a44))
* **vscode:** trusted terminal commands ([#229](https://github.com/nextcli-dev/nextcli/issues/229)) ([c55efcc](https://github.com/nextcli-dev/nextcli/commit/c55efcc64ad56cdb3f1230e724dfa4a8d66881a8))


### Bug Fixes

* **core:** keep sessions slim on every save and append dev data in turn ([#219](https://github.com/nextcli-dev/nextcli/issues/219)) ([ba0ee7b](https://github.com/nextcli-dev/nextcli/commit/ba0ee7be9557b90c565d020cd0dda5e8cbf3a4aa))
* **core:** re-index files saved during a running refresh ([#224](https://github.com/nextcli-dev/nextcli/issues/224)) ([81ff5a2](https://github.com/nextcli-dev/nextcli/commit/81ff5a27228ab83abf6670a8fcaa39dfd6a38898))
* **terminal-security:** close evaluator bypasses ([#227](https://github.com/nextcli-dev/nextcli/issues/227)) ([df78e86](https://github.com/nextcli-dev/nextcli/commit/df78e86913e3ceba6be47d63b2c1baf761e6b7f4))
* **vscode:** track edits only while Next Edit is active ([#223](https://github.com/nextcli-dev/nextcli/issues/223)) ([b7c3cfc](https://github.com/nextcli-dev/nextcli/commit/b7c3cfc6846507961a27a7d4006dffac1165d9d8))

## [0.19.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.18.0...cli-v0.19.0) (2026-11-23)


### Features

* **cli:** show what fills the context window ([#213](https://github.com/nextcli-dev/nextcli/issues/213)) ([8170cfb](https://github.com/nextcli-dev/nextcli/commit/8170cfbaf03a6ca3df61aef7075a30047bd8db72))
* **context:** add a shared context snapshot and tool-schema count ([#212](https://github.com/nextcli-dev/nextcli/issues/212)) ([84f3582](https://github.com/nextcli-dev/nextcli/commit/84f3582526e9d9e8ee8db2e7ce03eefda061dfeb))
* **vscode:** show a context ring and what fills the window ([#214](https://github.com/nextcli-dev/nextcli/issues/214)) ([a51fb1a](https://github.com/nextcli-dev/nextcli/commit/a51fb1acb41341627884742ea32db3e5a0846812))


### Bug Fixes

* **vscode:** keep prompts out of saved sessions and write dev data only with NEXTCLI_TRACE ([#216](https://github.com/nextcli-dev/nextcli/issues/216)) ([aa674b7](https://github.com/nextcli-dev/nextcli/commit/aa674b78da4caf2b4de6663b43419fae0e69daba))

## [0.18.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.17.0...cli-v0.18.0) (2026-11-22)


### Features

* **gui:** trusted hosts for Read URL, and no prompt for the open file in the workspace ([#207](https://github.com/nextcli-dev/nextcli/issues/207)) ([1b41ab2](https://github.com/nextcli-dev/nextcli/commit/1b41ab2a9467782c2c7f99b6653f83692e11a600))


### Bug Fixes

* **models:** qwen4-max effort levels and agent-mode recommendation ([#206](https://github.com/nextcli-dev/nextcli/issues/206)) ([551b202](https://github.com/nextcli-dev/nextcli/commit/551b2025dd9aa8d42b7d501b6a2156ee3e192cf1))
* **vscode:** compact the conversation the GUI shows, cancel it, and report failures ([#204](https://github.com/nextcli-dev/nextcli/issues/204)) ([9a53afb](https://github.com/nextcli-dev/nextcli/commit/9a53afbe33b42d792ba780eeaa14636d41b696df))

## [0.17.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.16.0...cli-v0.17.0) (2026-11-21)


### Features

* **cli,core:** read rules and checks from .claude, like skills ([#200](https://github.com/nextcli-dev/nextcli/issues/200)) ([a7457ca](https://github.com/nextcli-dev/nextcli/commit/a7457ca2e61082c6e2c9e08d4f765dc78caef239))


### Bug Fixes

* **cli:** cancel auto-compaction on Escape and prune the oldest turns, not the newest ([#196](https://github.com/nextcli-dev/nextcli/issues/196)) ([5de68b2](https://github.com/nextcli-dev/nextcli/commit/5de68b219bb37098c42900aaa9f8de925adcc6b8))
* **cli:** count context honestly and keep display notices out of model requests ([3ebf853](https://github.com/nextcli-dev/nextcli/commit/3ebf85361f733ef7ff08ef99988ce40fb5c6d5b9))
* **cli:** reserve the system prompt in every compaction and share the sent-history rule ([fae9746](https://github.com/nextcli-dev/nextcli/commit/fae97464f2596308809c1b9c58188481ea1c41f8))
* **cli:** stop the TUI from flickering and overlapping during long tasks ([#203](https://github.com/nextcli-dev/nextcli/issues/203)) ([de7e3c1](https://github.com/nextcli-dev/nextcli/commit/de7e3c156e040bfc76724aeb7a218300b808173b))
* **core:** keep provider usage on the OpenAI adapter path, and leave hosted APIs room for max_tokens ([#198](https://github.com/nextcli-dev/nextcli/issues/198)) ([358e096](https://github.com/nextcli-dev/nextcli/commit/358e096e3b2e184c0f9edb3321f6a4494fb1cd51))

## [0.16.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.15.0...cli-v0.16.0) (2026-11-19)


### Features

* **llm-info:** add a NextCLI model supplement for models models.dev lacks ([d66c3be](https://github.com/nextcli-dev/nextcli/commit/d66c3be6c1affd2461f2c7a4aa7f2505da85ea17))


### Bug Fixes

* **llm-info:** price Qwen plans as estimates and map China's DashScope host ([4b5d0dc](https://github.com/nextcli-dev/nextcli/commit/4b5d0dcb6a1261c56a4a8c3bd5606ae68557dfcc))
* **openai-adapters:** don't treat Qwen coder and instruct models as reasoning ([cfc3f2a](https://github.com/nextcli-dev/nextcli/commit/cfc3f2a79d1cb8d781f128e123157c6e7cfdbda7))
* **openai-adapters:** treat Qwen 3 and later as reasoning models ([ccbf498](https://github.com/nextcli-dev/nextcli/commit/ccbf49820a77df6b40577a476acd5531aada4c86))

## [0.15.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.14.0...cli-v0.15.0) (2026-11-19)


### Features

* **cli:** undo and redo agent turns ([#181](https://github.com/nextcli-dev/nextcli/issues/181)) ([6282cda](https://github.com/nextcli-dev/nextcli/commit/6282cdaf83295807fcb725bc902a6a0be40eb0b0))
* **snapshot:** shadow git snapshots of a work tree ([#180](https://github.com/nextcli-dev/nextcli/issues/180)) ([7aff3c6](https://github.com/nextcli-dev/nextcli/commit/7aff3c6947b3f27dcca59fd9fd171b985056c5bf))
* **vscode:** undo and redo agent turns ([#182](https://github.com/nextcli-dev/nextcli/issues/182)) ([6d69338](https://github.com/nextcli-dev/nextcli/commit/6d69338ac03c7e514f8bee67bada3c8d5ba7c35d))


### Bug Fixes

* **core:** move system-ca off the deprecated macOS certificate package ([#189](https://github.com/nextcli-dev/nextcli/issues/189)) ([ea8a12a](https://github.com/nextcli-dev/nextcli/commit/ea8a12a7e7d5120ee5a2e3ed7206425372562f82))

## [0.14.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.13.0...cli-v0.14.0) (2026-11-18)


### Features

* ask_question tool in the extension and cn ([#174](https://github.com/nextcli-dev/nextcli/issues/174)) ([7418470](https://github.com/nextcli-dev/nextcli/commit/7418470ce9b492ed8272044bc9d9e65487edd01e))

## [0.13.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.12.2...cli-v0.13.0) (2026-11-17)


### Features

* catalog tool support and per-model pricing; remove the AI-SDK transport ([#167](https://github.com/nextcli-dev/nextcli/issues/167)) ([f0bdb93](https://github.com/nextcli-dev/nextcli/commit/f0bdb93b271f074e98df6c7728e42f04d6987df1))
* **cli:** --max-time and a user turn after compaction ([#162](https://github.com/nextcli-dev/nextcli/issues/162)) ([d6fb5b8](https://github.com/nextcli-dev/nextcli/commit/d6fb5b89f96bcfc23d74fd3a506f80ba88fc6391))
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

## [0.12.2](https://github.com/nextcli-dev/nextcli/compare/cli-v0.12.1...cli-v0.12.2) (2026-11-14)


### Bug Fixes

* **cli:** import ignore-walk through its default export ([#142](https://github.com/nextcli-dev/nextcli/issues/142)) ([7bdd8cd](https://github.com/nextcli-dev/nextcli/commit/7bdd8cdef847a248c5feafec0f8a37c9f5f2081e))
* **cli:** make a compaction one call without tools ([#137](https://github.com/nextcli-dev/nextcli/issues/137)) ([a6f4430](https://github.com/nextcli-dev/nextcli/commit/a6f4430a81011ba3d3cdc03c26f4f34e99352954))
* **llm-info:** match every DeepSeek V4 model id ([#136](https://github.com/nextcli-dev/nextcli/issues/136)) ([cf8b0ec](https://github.com/nextcli-dev/nextcli/commit/cf8b0ec9ad01b9ae94164238b2fbb3aacc2905b2))

## [0.12.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.12.0...cli-v0.12.1) (2026-11-12)


### Bug Fixes

* **core:** name colocated rules.md by workspace-relative path ([#133](https://github.com/nextcli-dev/nextcli/issues/133)) ([1ee49bb](https://github.com/nextcli-dev/nextcli/commit/1ee49bb3884e5dacd98c06b0f1fd514f716da288))
* keep CRLF line endings when editing files ([#131](https://github.com/nextcli-dev/nextcli/issues/131)) ([bb4343d](https://github.com/nextcli-dev/nextcli/commit/bb4343d4838c738f0fc34d99138778dc6f0e3139))
* **vscode:** edit files by absolute and Windows paths ([#130](https://github.com/nextcli-dev/nextcli/issues/130)) ([0c781f3](https://github.com/nextcli-dev/nextcli/commit/0c781f30c3300fac94d67c2c79760affed977a29))

## [0.12.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.11.0...cli-v0.12.0) (2026-11-11)


### ⚠ BREAKING CHANGES

* **cli:** in a folder you haven't trusted, the project's .env no longer loads. Proxy and CA variables must come from the environment.

### Features

* **cli:** load a folder's .env only if the folder is trusted ([#126](https://github.com/nextcli-dev/nextcli/issues/126)) ([ac43c9e](https://github.com/nextcli-dev/nextcli/commit/ac43c9ee2db5e53ea08ce33b04e234aa987c682e))
* **cli:** strip secrets from the shell's environment and block private addresses in Fetch ([#123](https://github.com/nextcli-dev/nextcli/issues/123)) ([58db692](https://github.com/nextcli-dev/nextcli/commit/58db692eaa1ce21af14d61429a11fff6ebe14610))


### Bug Fixes

* **cli:** buffer log lines and flush them on process exit ([#125](https://github.com/nextcli-dev/nextcli/issues/125)) ([527366b](https://github.com/nextcli-dev/nextcli/commit/527366bfb5564c2726aa9312db191f1bce0b0f3c))
* **cli:** don't offer AskQuestion when nobody can answer it ([#129](https://github.com/nextcli-dev/nextcli/issues/129)) ([c76f114](https://github.com/nextcli-dev/nextcli/commit/c76f114419a01a866cb5d9259ab7bf347999ba64))
* **vscode:** explain turns that end on thinking alone and restyle reasoning ([#120](https://github.com/nextcli-dev/nextcli/issues/120)) ([caf7763](https://github.com/nextcli-dev/nextcli/commit/caf77632a06c7f88173a7f74315ba71439598dbf))

## [0.11.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.10.0...cli-v0.11.0) (2026-11-10)


### Features

* make /init create AGENTS.md or update the existing agent file ([#119](https://github.com/nextcli-dev/nextcli/issues/119)) ([1e10559](https://github.com/nextcli-dev/nextcli/commit/1e1055961ee077abb987b891742b1cf60e37f080))


### Bug Fixes

* **terminal-security:** NodeNext tsconfig; docs(cli): headless defaults ([#116](https://github.com/nextcli-dev/nextcli/issues/116)) ([7497064](https://github.com/nextcli-dev/nextcli/commit/7497064239487302de74d511af0a3a0970f0d41d))

## [0.10.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.9.1...cli-v0.10.0) (2026-11-10)


### ⚠ BREAKING CHANGES

* **cli:** close the headless defaults; unattended runs no longer offer MCP tools, Fetch, UploadArtifact, Subagent, or Bash commands beyond read-only ones (ls, cat, git status...), so scripts that used them need --allow, for example --allow Fetch, --allow "Bash(npm test*)" or --allow "github_*" ([#115](https://github.com/nextcli-dev/nextcli/issues/115))
* **cli:** Bash(pattern) rules match each command in the line: an exclude covers chained, wrapped and sh -c commands, an allow covers only a single command ([#109](https://github.com/nextcli-dev/nextcli/issues/109))
* **cli:** --allow, --ask and --exclude take Tool(pattern) like permissions.yaml, and a pattern on a tool that takes none is an error ([#109](https://github.com/nextcli-dev/nextcli/issues/109))

### Features

* **cli:** --readonly applies --allow and --exclude, never runs Edit, MultiEdit or Write, and keeps Bash read-only whatever the flags say ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** a headless run takes only the excludes from permissions.yaml ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** close the headless defaults; unattended runs no longer offer MCP tools, Fetch, UploadArtifact, Subagent, or Bash commands beyond read-only ones (ls, cat, git status...), so scripts that used them need --allow, for example --allow Fetch, --allow "Bash(npm test*)" or --allow "github_*" ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
* **cli:** cn review no longer runs in auto mode; it gets Edit, MultiEdit and Write plus the closed defaults ([#115](https://github.com/nextcli-dev/nextcli/issues/115)) ([0b6fb3e](https://github.com/nextcli-dev/nextcli/commit/0b6fb3ed458c956ec384eae10f265a635a20338f))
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

## [0.9.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.9.0...cli-v0.9.1) (2026-11-09)


### Bug Fixes

* **cli:** pass --config, --org and --rule to cn review ([#104](https://github.com/nextcli-dev/nextcli/issues/104)) ([ed02535](https://github.com/nextcli-dev/nextcli/commit/ed025358b86231fb77fe45528d42ea6ad640b3af))

## [0.9.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.8.3...cli-v0.9.0) (2026-11-09)


### Features

* **cli:** log levels and an opt-in model-call trace ([#102](https://github.com/nextcli-dev/nextcli/issues/102)) ([79df9dd](https://github.com/nextcli-dev/nextcli/commit/79df9dda2c8114d939e8cf9c80aaf6a33953e1b0))

## [0.8.3](https://github.com/nextcli-dev/nextcli/compare/cli-v0.8.2...cli-v0.8.3) (2026-11-09)


### Bug Fixes

* **cli:** retry a provider stream that dies mid-response ([#100](https://github.com/nextcli-dev/nextcli/issues/100)) ([5a99d6b](https://github.com/nextcli-dev/nextcli/commit/5a99d6b402d6f13c7a425481f6d69c8fada4eb7a))

## [0.8.2](https://github.com/nextcli-dev/nextcli/compare/cli-v0.8.1...cli-v0.8.2) (2026-11-08)


### Bug Fixes

* **cli:** ask once when a JSON headless run ends with no answer, and exit 1 with usage if the reply is still empty ([#97](https://github.com/nextcli-dev/nextcli/issues/97)) ([c3da1d2](https://github.com/nextcli-dev/nextcli/commit/c3da1d2c50f9af6e104b5d3a92559fba832828f6))

## [0.8.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.8.0...cli-v0.8.1) (2026-11-08)


### Bug Fixes

* **cli:** make the final answer at --max-cost reliable ([#92](https://github.com/nextcli-dev/nextcli/issues/92)) ([ab7300a](https://github.com/nextcli-dev/nextcli/commit/ab7300aa0db2093060d2770c1a88c37e8b0c5490))
* **vscode:** load the README images from raw.githubusercontent.com ([#89](https://github.com/nextcli-dev/nextcli/issues/89)) ([53b8cc7](https://github.com/nextcli-dev/nextcli/commit/53b8cc78515960cb19d8a579e6681ff15b62661e))

## [0.8.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.7.0...cli-v0.8.0) (2026-11-07)


### Features

* **cli:** a run that reaches --max-turns, --max-session-tokens or --max-cost returns a final answer without tools and exits 3 ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))
* **cli:** headless --readonly no longer offers Bash, Fetch or MCP tools, including when an agent file is loaded ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))
* **cli:** remove the experimental /effort slash command; set the effort in the model menu, and use --effort for headless runs ([#83](https://github.com/nextcli-dev/nextcli/issues/83)) ([c3f3a53](https://github.com/nextcli-dev/nextcli/commit/c3f3a53fb1d37cba8ca3ba471ef820abc2fe6ed8))
* **core:** price oneprovider and OpenRouter models from their own tables, so --max-cost no longer relies on the $1/$2 fallback ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))
* offer to delete legacy index data; remove the baseline script and JetBrains code ([#79](https://github.com/nextcli-dev/nextcli/issues/79)) ([6c99f66](https://github.com/nextcli-dev/nextcli/commit/6c99f663b823fcc7491c5a271cf1a5c212e0dcb1))


### Bug Fixes

* **core:** publish index.sqlite only after tag_catalog exists, so index setup no longer fails after a corrupt database ([#82](https://github.com/nextcli-dev/nextcli/issues/82)) ([aaa01d9](https://github.com/nextcli-dev/nextcli/commit/aaa01d95cb3364b20f7ff935ffcca87b92cb7363))

## [0.7.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.6.0...cli-v0.7.0) (2026-11-07)


### ⚠ BREAKING CHANGES

* NextCLI needs VS Code 1.103 or newer. On VS Code 1.101 and 1.102 it stays on 1.6.7; on 1.70 to 1.100 on 1.6.4.

### Features

* move core's SQLite to node:sqlite and require VS Code 1.103 ([#71](https://github.com/nextcli-dev/nextcli/issues/71)) ([e8f50c3](https://github.com/nextcli-dev/nextcli/commit/e8f50c390e63ba02a1bc1e5c585f70617f0432ec))
* replace dbinfoz and remove sqlite3 ([#74](https://github.com/nextcli-dev/nextcli/issues/74)) ([dafdec3](https://github.com/nextcli-dev/nextcli/commit/dafdec37ae768a884ef2497661361ae64a3f3c74))

## [0.6.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.5.1...cli-v0.6.0) (2026-11-07)


### ⚠ BREAKING CHANGES

* Embeddings-based search, @docs and the `codebase` tool are removed. @codebase and @folder use keyword search only. A model with the `embed` role, `embeddingsProvider` and `docs` config entries are ignored with a warning. For documentation, use the fetch tool or a docs MCP server such as Context7.

### Features

* remove embeddings, LanceDB and [@docs](https://github.com/docs) ([#62](https://github.com/nextcli-dev/nextcli/issues/62)) ([fc3576e](https://github.com/nextcli-dev/nextcli/commit/fc3576eda8c57c9810d6657220b36469666c198a))


### Bug Fixes

* **core:** give the docs provider and docs block their own warnings ([#70](https://github.com/nextcli-dev/nextcli/issues/70)) ([96eb165](https://github.com/nextcli-dev/nextcli/commit/96eb1652edfe427651475563d9166255ae709116))

## [0.5.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.5.0...cli-v0.5.1) (2026-11-07)


### Bug Fixes

* close the model menu after a pick; stub jsdom's sync-XHR worker ([#66](https://github.com/nextcli-dev/nextcli/issues/66)) ([6fbc6ee](https://github.com/nextcli-dev/nextcli/commit/6fbc6ee060a16f990187def646ac3034361dcd28))

## [0.5.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.4.0...cli-v0.5.0) (2026-11-06)


### Features

* **core:** add opt-in OpenTelemetry metrics ([e0cb5e6](https://github.com/nextcli-dev/nextcli/commit/e0cb5e6006d7ee226a3b3961be3d0a2cdf7a7623))


### Bug Fixes

* **core:** make the telemetry opt-in work and the exporter stoppable ([bcb9926](https://github.com/nextcli-dev/nextcli/commit/bcb9926b1659a8ae5240f2d2f4569eee19910673))
* review follow-ups for Phase 4 and core telemetry ([#65](https://github.com/nextcli-dev/nextcli/issues/65)) ([1b67791](https://github.com/nextcli-dev/nextcli/commit/1b67791dbaff690c68fba1ab9ae0195d5dd3bf2b))
* **vscode:** state that 1.6.5 is the first release needing VS Code 1.101 ([f80bf0b](https://github.com/nextcli-dev/nextcli/commit/f80bf0baa30fd160e5b35f5d34c404585d076bb3))

## [0.4.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.3.0...cli-v0.4.0) (2026-11-06)


### Features

* **vscode:** announce the VS Code 1.101 minimum for NextCLI 1.8 ([#56](https://github.com/nextcli-dev/nextcli/issues/56)) ([d1e8e31](https://github.com/nextcli-dev/nextcli/commit/d1e8e31165a5535c6fd5e89a57a9bb02ce87fefe))


### Bug Fixes

* **core:** convert Jira ADF in-house and drop adf-to-md ([#55](https://github.com/nextcli-dev/nextcli/issues/55)) ([c821b22](https://github.com/nextcli-dev/nextcli/commit/c821b22ace4c14577201fa39ed36205861476348))
* **core:** log startChat and call the request hook once per chat request ([#53](https://github.com/nextcli-dev/nextcli/issues/53)) ([a26d7e8](https://github.com/nextcli-dev/nextcli/commit/a26d7e828788ea68989a5c83151b3b9e56f75058))

## [0.3.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.2.3...cli-v0.3.0) (2026-11-06)


### ⚠ BREAKING CHANGES

* **cli:** the CLI now requires Node.js 22.15 or newer.

### Features

* **cli:** require Node.js 22.15 and upgrade OpenTelemetry to 3.0 ([#50](https://github.com/nextcli-dev/nextcli/issues/50)) ([e9bfc2d](https://github.com/nextcli-dev/nextcli/commit/e9bfc2dd20abff7d8865853322af2aa5b153f960))


### Bug Fixes

* **deps:** update security-flagged transitive packages ([#42](https://github.com/nextcli-dev/nextcli/issues/42)) ([98bf6ad](https://github.com/nextcli-dev/nextcli/commit/98bf6ad14d6dfd31779d6aebf0565e6ac3001249))

## [0.2.3](https://github.com/nextcli-dev/nextcli/compare/cli-v0.2.2...cli-v0.2.3) (2026-11-05)


### Bug Fixes

* streaming-edit typing, unreadable dirs, adt:// roots, CLI warning, NextCLI attribution ([#38](https://github.com/nextcli-dev/nextcli/issues/38)) ([61df861](https://github.com/nextcli-dev/nextcli/commit/61df86123845e419d264d4b288f650aa15bb7e7c))

## [0.2.2](https://github.com/nextcli-dev/nextcli/compare/cli-v0.2.1...cli-v0.2.2) (2026-11-04)


### Bug Fixes

* **cli:** Cohere requests keep the API version in the URL ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **cli:** remove retired models from the provider presets and defaults ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **cli:** Thinking Off works on Claude Sonnet 5.5 and is no longer offered on Opus 5.5 and Fable 5.x, which reject it ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** autocomplete works with DeepSeek and Mistral models served through gateways such as OneProvider, instead of failing with "Not found" ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** Moonshot uses the configured API base, and defaults to api.moonshot.ai ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** remove retired models from the model presets and defaults ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))
* **vscode:** Thinking Off works on Claude Sonnet 5.5 and is no longer offered on Opus 5.5 and Fable 5.x, which reject it ([5ac0cfa](https://github.com/nextcli-dev/nextcli/commit/5ac0cfa4986df5721571f04aebd56fe6b5a45085))

## [0.2.1](https://github.com/nextcli-dev/nextcli/compare/cli-v0.2.0...cli-v0.2.1) (2026-11-04)


### Bug Fixes

* **core:** drop sampling params while thinking on Bedrock, and use the configured thinking budget ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **core:** list each vendor's own effort levels on OpenRouter ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **vscode:** judge hidden thinking per block, not by the selected model ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **vscode:** package a sqlite3 6.0.1 binary for Windows on ARM ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))
* **vscode:** wait for saved model settings on the first send, and undo a failed save ([e93f7d0](https://github.com/nextcli-dev/nextcli/commit/e93f7d028881adf93ac2128b4588dbae8abb2d57))

## [0.2.0](https://github.com/nextcli-dev/nextcli/compare/cli-v0.1.1...cli-v0.2.0) (2026-11-04)


### Features

* **cli:** Thinking off, hidden or shown in the /model menu, shared with VS Code ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))
* **core:** per-model thinking, effort, fast and context settings checked against the live APIs ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))
* **vscode:** model menu with Fast, Thinking (Off / Hidden / Shown), Effort and Context ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))


### Bug Fixes

* **cli:** show Claude 4.6-4.8 reasoning on OpenRouter when thinking is shown ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))
* **vscode:** offer Claude 5.5 models when adding an Anthropic model ([c88441b](https://github.com/nextcli-dev/nextcli/commit/c88441b122a6e6ab518f2faf804076645563876c))

## Changelog

Releases of `@nextcli/cli` are listed here. release-please updates this file from the conventional-commit titles of merged pull requests.

Earlier history, from before the fork, is in the [continuedev/cli changelog](https://github.com/continuedev/continue/blob/main/extensions/cli/CHANGELOG.md).
