# Changelog

## [0.1.11](https://github.com/amitray007/shelf/compare/v0.1.10...v0.1.11) (2026-12-24)


### Bug Fixes

* make Shelf reliable under failures, retries and lost connections ([#77](https://github.com/amitray007/shelf/issues/77)) ([b72f0f4](https://github.com/amitray007/shelf/commit/b72f0f4992bdf399951d9cd8305c2935736b5224))

## [0.1.10](https://github.com/amitray007/shelf/compare/v0.1.9...v0.1.10) (2026-11-30)


### Features

* **live:** default board shape props and absolute share links ([#66](https://github.com/amitray007/shelf/issues/66)) ([8423365](https://github.com/amitray007/shelf/commit/8423365d98858fd1a693050591b7d11914b2f4a6))


### Bug Fixes

* **live:** never export a board image with an empty source ([#57](https://github.com/amitray007/shelf/issues/57)) ([225502f](https://github.com/amitray007/shelf/commit/225502f964e264b1e188047467c756facb78a078))

## [0.1.9](https://github.com/amitray007/shelf/compare/v0.1.8...v0.1.9) (2026-11-30)


### Features

* **cli:** inspect live artifacts and slots, infer edit type, read stdin ([#55](https://github.com/amitray007/shelf/issues/55)) ([3f596ba](https://github.com/amitray007/shelf/commit/3f596ba08e874e60923837887cf44908a2ec6909))
* live docs, sheets, slides, dashboards, and whiteboards that agents and people edit together ([#49](https://github.com/amitray007/shelf/issues/49)) ([d09e30b](https://github.com/amitray007/shelf/commit/d09e30bb57ea2daa334afd5007dcf11f073fae2c))
* **live:** show slot data freshness and a stale badge ([#54](https://github.com/amitray007/shelf/issues/54)) ([fa1b951](https://github.com/amitray007/shelf/commit/fa1b951287f12395bb04f385f952aa8aa1553c14))

## [0.1.8](https://github.com/amitray007/shelf/compare/v0.1.7...v0.1.8) (2026-10-23)


### Performance

* reduce folder publish and preview work ([72c2069](https://github.com/amitray007/shelf/commit/72c2069bf70678dd7c5ccafa3849d921474dff7e))
* reduce folder publish and preview work ([2470f9a](https://github.com/amitray007/shelf/commit/2470f9aba1c722fa07eb5a83307cf44c00bb5f0c))

## [0.1.7](https://github.com/amitray007/shelf/compare/v0.1.6...v0.1.7) (2026-10-16)


### Features

* **cli:** warn about folder references the viewer cannot load ([#36](https://github.com/amitray007/shelf/issues/36)) ([d1440f0](https://github.com/amitray007/shelf/commit/d1440f0f15f78b2c93da0fb61ba57c14f0304e3f))

## [0.1.6](https://github.com/amitray007/shelf/compare/v0.1.5...v0.1.6) (2026-08-29)


### Features

* add shared revision navigation ([29dc60c](https://github.com/amitray007/shelf/commit/29dc60c361e40516fe962bf3eaf4af3f44ae6365))
* add shared revision navigation ([c6128d9](https://github.com/amitray007/shelf/commit/c6128d96928209e0e2690e78138840c5e81d96db))

## [0.1.5](https://github.com/amitray007/shelf/compare/v0.1.4...v0.1.5) (2026-08-24)


### Features

* **trash:** add permanent deletion controls ([d9ae080](https://github.com/amitray007/shelf/commit/d9ae080ee411c650c2d63d63103287950c36d72a))

## [0.1.4](https://github.com/amitray007/shelf/compare/v0.1.3...v0.1.4) (2026-08-23)


### Features

* add artifact retention and Trash lifecycle ([15ee7c0](https://github.com/amitray007/shelf/commit/15ee7c06955e5e3a1f17c3707b5ddf502670af41))
* add artifact retention and Trash lifecycle ([802642a](https://github.com/amitray007/shelf/commit/802642a8b416cdf4e40195505a243ff6930028f6))
* **web:** add rich previews for common artifact formats ([0d2a47c](https://github.com/amitray007/shelf/commit/0d2a47c8d67221612a145958077a88da917daac2))
* **web:** add rich previews for common artifact formats ([2cdb960](https://github.com/amitray007/shelf/commit/2cdb96064900afb72449299c9422e8c00a7953d4))

## [0.1.3](https://github.com/amitray007/shelf/compare/v0.1.2...v0.1.3) (2026-08-21)


### Features

* **cli:** add machine-readable command schema ([fef0e2d](https://github.com/amitray007/shelf/commit/fef0e2d58d41566456ff20d425e1c9e019a20d99))

## [0.1.2](https://github.com/amitray007/shelf/compare/v0.1.1...v0.1.2) (2026-08-21)


### Features

* **cli:** fall back to the "default" profile for bare commands ([fbfb749](https://github.com/amitray007/shelf/commit/fbfb749d8fc20a893fe7e622a8219bbaa8e96f95))
* **cli:** ship the native keyring in the distribution tarball ([026fff9](https://github.com/amitray007/shelf/commit/026fff9beb40641796876d8d4d63fd185dbe2db7))


### Performance

* **cli:** per-platform distribution tarballs ([b79683e](https://github.com/amitray007/shelf/commit/b79683e5ae403ad7d8187659e29944c45f3173ff))

## [0.1.1](https://github.com/amitray007/shelf/compare/v0.1.0...v0.1.1) (2026-08-21)


### Features

* **dashboard:** use a comments select in the share overview ([510fc6a](https://github.com/amitray007/shelf/commit/510fc6a04bcb6f3d471026622724d97ddfbc14f5))

## 0.1.0 (2026-08-21)


### Features

* add artifact rename and restore (U15) ([5afe19e](https://github.com/amitray007/shelf/commit/5afe19e02a9b0478dd1c04f47b364d040832981b))
* add atomic folder snapshots (U16) ([f66661f](https://github.com/amitray007/shelf/commit/f66661fe3f1341d5ab13d89de2964d10f54865b2))
* add host-local development workflow ([759ae2a](https://github.com/amitray007/shelf/commit/759ae2aaa4ad9c1cb264cf6554d400358a01a813))
* add provider-neutral revision comparison (U17) ([604f1d6](https://github.com/amitray007/shelf/commit/604f1d6eb177644d8733f77f80d8b2b6c45e3a73))
* add read-only storage reconciliation (U12) ([593b2f9](https://github.com/amitray007/shelf/commit/593b2f954b32ff3e2e738dd006f6cd4f3eae2f28))
* add revocable share domain contracts (U18) ([b07223a](https://github.com/amitray007/shelf/commit/b07223ad8f948159a179b716c492aa04baf33b8d))
* add stable artifact history (U14) ([459c064](https://github.com/amitray007/shelf/commit/459c0641b51c450ac36ff43d56ea4fad4e69a28a))
* add verified local backup and restore (U13) ([3ea09d2](https://github.com/amitray007/shelf/commit/3ea09d20007f6ddfaef637d1e0aa928209f6dffa))
* **api:** assemble durable share runtime (U18) ([81116ce](https://github.com/amitray007/shelf/commit/81116ced6e67672f9a5ae00f73fd7bfe87f727f3))
* **api:** expose secure share access (U18) ([dd1d51c](https://github.com/amitray007/shelf/commit/dd1d51c78564776e5656d198df81f97566b7856c))
* **artifacts:** add recoverable deletion and compact workflows ([69eef17](https://github.com/amitray007/shelf/commit/69eef17797c1fd25ae211e01c633056670635326))
* **cli:** manage revocable shares (U18) ([a1ad82b](https://github.com/amitray007/shelf/commit/a1ad82baa28d81e38bf92b09a66552e5005e1248))
* **cli:** profiles everywhere, summaries, folder-entry download ([3eefa58](https://github.com/amitray007/shelf/commit/3eefa58bd81994e7c6a6be7ffc072e6f1bbfb427))
* **cli:** standardize artifact metadata ([acb7ac1](https://github.com/amitray007/shelf/commit/acb7ac1e67780da14a10bcf441adbd00a83d1476))
* **cli:** support share access policies ([2d878a3](https://github.com/amitray007/shelf/commit/2d878a3a6cfc163ceee7f5acae2346625681715f))
* **comments:** named moderator replies with Shelf team fallback ([bbc43f5](https://github.com/amitray007/shelf/commit/bbc43f5fdde3f7060c57a110b8bb750dc3eda99a))
* **dashboard:** collapse folder review sidebar ([e57c679](https://github.com/amitray007/shelf/commit/e57c6793aea3cc90c81a95af5c503c76f58f52bb))
* **dashboard:** compact share link overview ([8f6c41c](https://github.com/amitray007/shelf/commit/8f6c41cf718de0a8055ed64dc6807e2a39e163ee))
* **dashboard:** improve artifact comment activity popover ([f651bd2](https://github.com/amitray007/shelf/commit/f651bd2609fcbbe3abd60e942e26da42403248d4))
* **dashboard:** redesign share link dialogs ([4699dbc](https://github.com/amitray007/shelf/commit/4699dbc3330f5e1572a96ca6fbe892c9e61df1b1))
* **dashboard:** show the fourth avatar instead of a +1 chip ([0fb5815](https://github.com/amitray007/shelf/commit/0fb581577e8c154888d9db09235ed24203769790))
* **dashboard:** stack comment avatars in the artifact list ([f120fc4](https://github.com/amitray007/shelf/commit/f120fc4b4eca84ce71934a4e4254a60c4f370a04))
* **dashboard:** workspace deletion for empty workspaces ([b235dde](https://github.com/amitray007/shelf/commit/b235dde5292d3b7b11882c344b6282cdd7247c03))
* establish runnable Shelf alpha ([a046d76](https://github.com/amitray007/shelf/commit/a046d7650b6cf1d11fe96b0af20fce932929b40d))
* **postgres:** persist revocable shares (U18) ([6521b41](https://github.com/amitray007/shelf/commit/6521b41518645e642368ce670d8c2bb0c74f8266))
* **review:** add inline comment controls ([aac9fc0](https://github.com/amitray007/shelf/commit/aac9fc07f75f32646db47f8bd38fa60e826dac6f))
* **review:** collapse discussion file groups ([fd5c00e](https://github.com/amitray007/shelf/commit/fd5c00e7cbae479651d2ccaeff1ad65a4778f524))
* **review:** group discussions by file ([0d4f27e](https://github.com/amitray007/shelf/commit/0d4f27e4d6bddbeacaa236bdcf168c6821f5b548))
* **review:** navigate discussions to source lines ([7717aff](https://github.com/amitray007/shelf/commit/7717affc45b13ee106181cdb9f2b2afcbe0ae5ac))
* **shares:** add discussions and unified viewer controls ([bf9a6e5](https://github.com/amitray007/shelf/commit/bf9a6e5e55885b178a9c34f7d2eb139f66855148))
* **shares:** complete default links, search, and viewer polish ([cbb65fe](https://github.com/amitray007/shelf/commit/cbb65fe1af88d8cc4fce6003075a547014a00bad))
* **shares:** define access policy contracts ([d5201a9](https://github.com/amitray007/shelf/commit/d5201a9cef4fb3d28d8455b79bacf2ce8e0997a8))
* **shares:** establish viewer sessions ([966f8e0](https://github.com/amitray007/shelf/commit/966f8e021579400ca51f116d1d345e5e92f11144))
* **shares:** expose protected and public access routes ([9dc207a](https://github.com/amitray007/shelf/commit/9dc207a371bdbb93a6446a582cdf16bd401bf547))
* **shares:** implement access policy semantics ([95cbeae](https://github.com/amitray007/shelf/commit/95cbeae0f8fab521ed7d375e7554a0ef9dd508ad))
* **shares:** persist access policies atomically ([9be6411](https://github.com/amitray007/shelf/commit/9be641181c33d5e1d40dd127be3f11cc7c4bdc07))
* ship secure shares and short publish workflow (U18-U19) ([ec30e9d](https://github.com/amitray007/shelf/commit/ec30e9dd5e0279ad12b558896e4ec59b24dacbc6))
* **viewer:** add read-only folder preview sidebar ([2c8900d](https://github.com/amitray007/shelf/commit/2c8900d61f1ca9fa221f8c32dd260c0a77013101))
* **viewer:** add resizable sidebars ([cec8602](https://github.com/amitray007/shelf/commit/cec860249c0517164a37281dbfcb3cea63ada862))
* **viewer:** unify collapsible review sidebars ([a696b62](https://github.com/amitray007/shelf/commit/a696b62fd78f6a7f874d1d16d31f83cfb3775faf))
* **web:** add private artifact preview ([90deaa8](https://github.com/amitray007/shelf/commit/90deaa8fe6f425a4f72bc20844a7da43e90942fe))
* **web:** build the artifact inspection workbench ([8fa8c1b](https://github.com/amitray007/shelf/commit/8fa8c1b3c8a6d81f57d79aab6195930a0d7d21a6))
* **web:** establish packaged dark interface shell ([ce6aa05](https://github.com/amitray007/shelf/commit/ce6aa057085f51f647af670b2abdb910be945dae))
* **web:** refine sharing and artifact metadata ([c6a10ed](https://github.com/amitray007/shelf/commit/c6a10ed796657721d69845fc2ab2dc0f7c223c02))
* **web:** refine the public artifact viewer ([950f9e2](https://github.com/amitray007/shelf/commit/950f9e20e1c279c80ad6057e7a3114d640bf475b))
* **web:** refine workspace navigation and artifact catalog ([af5463a](https://github.com/amitray007/shelf/commit/af5463af3e64e7c56365f3648d36e3fa906bc3fa))
* **web:** render GitHub-flavored artifacts ([fde25a1](https://github.com/amitray007/shelf/commit/fde25a129ffbaee77856a8e054bc625bc720d7b2))
* **web:** render historical artifact revisions ([5061fab](https://github.com/amitray007/shelf/commit/5061faba5dbcda812519dd8846ce2252ede5968f))
* **web:** rework discussions as chat ([e399df9](https://github.com/amitray007/shelf/commit/e399df96edbb8b2ca411e91c8fc0571fa4c6978a))
* **web:** ship authenticated dashboard utility (U20) ([2533af0](https://github.com/amitray007/shelf/commit/2533af0c81ea4b442b1145322c06d4d0501908c1))
* **web:** turn access into a credential ledger ([cadf6f0](https://github.com/amitray007/shelf/commit/cadf6f0f70dfb764a8ad09d9c56375201dfec69c))
* **workspaces:** let the owner create isolated workspaces ([359e5c3](https://github.com/amitray007/shelf/commit/359e5c37e95bfdf3857c63ab7e7c78a48602ee5e))


### Bug Fixes

* **api:** serve the SPA shell for private preview routes ([5716f8c](https://github.com/amitray007/shelf/commit/5716f8c9e985bd29d115f8597ec7382b09e550e6))
* **dashboard:** align artifact header with titles ([a9a2d5e](https://github.com/amitray007/shelf/commit/a9a2d5e82b4738454b3114729de2a37d547834c3))
* **dashboard:** collapse the folder sidebar by default ([9a12629](https://github.com/amitray007/shelf/commit/9a12629a1e5337c2c2081bb1597e29834c22f1d9))
* **dashboard:** navigate to the anchored source line from discussions ([f09eee9](https://github.com/amitray007/shelf/commit/f09eee99da741b5d0c11a8fe194a00303997b44b))
* **dashboard:** remove updated header ellipsis ([becf5ad](https://github.com/amitray007/shelf/commit/becf5ad95459e177c1cf2beb89a923c645be6fb6))
* **postgres:** allow actor display names on comment posts ([09e8471](https://github.com/amitray007/shelf/commit/09e847186baa256417b5400c6b5278765cfee32a))
* **review:** align source comment actions in header ([7871ffd](https://github.com/amitray007/shelf/commit/7871ffd6a83b0f6d81ef821bb6ac3f93d4eafcec))
* **review:** complete avatar and inline discussion flows ([fdc5515](https://github.com/amitray007/shelf/commit/fdc551553851e619d3cb9ce2cec17fca320736a7))
* **review:** complete CLI and share viewer parity ([c237e6c](https://github.com/amitray007/shelf/commit/c237e6cf21afbe2aad7b1fb2fb185bbf56f3ed21))
* **review:** focus comment composers when opened ([6a5bbe0](https://github.com/amitray007/shelf/commit/6a5bbe076549215f3936b067edec5c915b22cee6))
* **review:** harden credential and dialog states ([c62b60c](https://github.com/amitray007/shelf/commit/c62b60c7fa48ae1cd000bc88b4d0f35899c0555f))
* **review:** hide empty source annotations ([79a1f42](https://github.com/amitray007/shelf/commit/79a1f42d69c6218c11c4875b18d78a23b929f0cd))
* **review:** prevent discussion state resurrection ([213715d](https://github.com/amitray007/shelf/commit/213715d100a26fca00bb57080af42a3e7ffec806))
* **review:** release source focus after navigation ([40691ff](https://github.com/amitray007/shelf/commit/40691ff26a8eefcbacd3729d211b35bf5a0270c8))
* **review:** remove avatar from discussion edits ([5e02807](https://github.com/amitray007/shelf/commit/5e02807fc97da3beaa58b0ec052f163ac7f39e61))
* **shares:** discriminate anonymous resolution routes ([ba307e9](https://github.com/amitray007/shelf/commit/ba307e98b08cc0c9cf2c502353ddc07da7a0443f))
* **shares:** require session establishment authority ([e9ba59d](https://github.com/amitray007/shelf/commit/e9ba59d124d6cf641d05b92a12855e4d0bcd6c2e))
* **viewer:** center sidebar rail control ([3397350](https://github.com/amitray007/shelf/commit/33973504f176007fa895ab30fd875485c18810d7))
* **viewer:** drop comment affordances outside review contexts ([b098b03](https://github.com/amitray007/shelf/commit/b098b038cb566aefcdc5598b5a22258f94652bb6))
* **viewer:** preserve source file state on refresh ([db9568f](https://github.com/amitray007/shelf/commit/db9568fde8841cd56cbf7b05fd0c1e76f7564e7a))
* **viewer:** reduce review sidebar toolbar height ([87c7192](https://github.com/amitray007/shelf/commit/87c71927b4f37ee30b182f19cc12f6152b66d650))
* **viewer:** remove sidebar split gap ([a3a9d94](https://github.com/amitray007/shelf/commit/a3a9d940353d678c9013345091fb1a70e4f1abd1))
* **viewer:** restore folder source mode after loading ([be4206f](https://github.com/amitray007/shelf/commit/be4206ffadb2ddbef8db76681883a528a501c422))
* **viewer:** restore full-height folder sidebar ([4e2ca20](https://github.com/amitray007/shelf/commit/4e2ca2048b175a2d7b72396760bdd0059dd9d1c8))
* **viewer:** seed actor comment avatars from the display name ([0d26ccf](https://github.com/amitray007/shelf/commit/0d26ccff15c58393f5db11a96fe6f23deff91f54))
* **viewer:** show gutter plus only where comments can be created ([4d4fb93](https://github.com/amitray007/shelf/commit/4d4fb9377476cd78f3d27e01506a91994655cc55))
* **web:** align terminal publish hint ([1e62062](https://github.com/amitray007/shelf/commit/1e62062ac6e9b671719378437c8f12df7b6b21e4))
* **web:** drop the inset-shadow autofill repaint ([442d73c](https://github.com/amitray007/shelf/commit/442d73cd005e34304d5d5cac7b04ea864afd32d4))
* **web:** finish responsive route composition ([9e27459](https://github.com/amitray007/shelf/commit/9e27459926f4d23edc7c2213ed78e6eadbf5b13f))
* **web:** isolate renderer cookies across hostnames (U20) ([f0ba1fc](https://github.com/amitray007/shelf/commit/f0ba1fc39857d0012e6fcfa2864b323fbcff60d7))
* **web:** keep the focus halo off form controls ([cf49c1a](https://github.com/amitray007/shelf/commit/cf49c1a8acf77b544b904611351a0bacccffc798))
* **web:** make artifact sharing reusable and explicit ([bbb7b21](https://github.com/amitray007/shelf/commit/bbb7b21b458da9d15f9e4f8756858bdab83f1aa6))
* **web:** polish review sidebar and discussions ([2f124af](https://github.com/amitray007/shelf/commit/2f124afd8bd196f4490da2576d28abbc0c7bd865))
* **web:** raise desktop type and control scale ([69e2c08](https://github.com/amitray007/shelf/commit/69e2c08141249d153b6d1acaae91c2de682b6d2e))
* **web:** refine dashboard surface and type hierarchy ([46effc2](https://github.com/amitray007/shelf/commit/46effc2ac525160e02d5d5d9094add0f8f04ea2d))
* **web:** remove review toolbar counters ([6991c8d](https://github.com/amitray007/shelf/commit/6991c8da12e15ae34b17342a6833a55d319035a0))
* **web:** remove unused review filter control ([4e92d69](https://github.com/amitray007/shelf/commit/4e92d69505a7ac78a400cb5ac0f79aa8bcde4438))
* **web:** reorder revision labels ([7101d98](https://github.com/amitray007/shelf/commit/7101d98d1193d99e6f46636640e8a4cafde98290))
* **web:** restore readable action color and utility type scale ([0d3652f](https://github.com/amitray007/shelf/commit/0d3652faccf9cad5f7636c298f7e2760d1da9e1e))
* **web:** simplify artifact workspace controls ([b9f41be](https://github.com/amitray007/shelf/commit/b9f41beb279360f801c0e781598ca87858264d78))
* **web:** stop Chrome autofill from repainting dark inputs ([c9c8b3e](https://github.com/amitray007/shelf/commit/c9c8b3e4c695f8bc456184c32b7ed4a9bd214e17))
* **web:** stop the sign-in panel from clipping input edges ([2178e1f](https://github.com/amitray007/shelf/commit/2178e1fcab695ac1dcdc26f17568e4732ae13c60))
* **web:** tighten dashboard page spacing ([418bbd0](https://github.com/amitray007/shelf/commit/418bbd0ae9a15cc78b06aa8857703facf6c72450))
* **web:** tighten discussion sidebar spacing ([dcfb368](https://github.com/amitray007/shelf/commit/dcfb368fbbd04bd883b91beadd1dd84109f216a5))
* **web:** unify artifact navigation and page framing ([ea3576a](https://github.com/amitray007/shelf/commit/ea3576af5f9e58ef01007d7b639bb0f6366f1496))


### Performance

* **web:** precompress assets and prefetch route and renderer chunks ([05ab76f](https://github.com/amitray007/shelf/commit/05ab76f1b69dd7304a49fef61242ae2d29557098))
* **web:** slim the entry bundle and lazy-load heavy renderers ([6bf8b11](https://github.com/amitray007/shelf/commit/6bf8b111ebb6823443baac3f7119d1d0fae82935))


### Documentation

* add MIT license and OSS community files ([1e95f4a](https://github.com/amitray007/shelf/commit/1e95f4a09a392db508173ef6386a555266c1421f))
* define explicit CLI profile authority (U19) ([041049b](https://github.com/amitray007/shelf/commit/041049bc54714249516aab7f639d27f3319a79dd))
* define secure sharing and dark web roadmap ([d6434ff](https://github.com/amitray007/shelf/commit/d6434ff002480054f6e26b93ba82cd324933bd41))
* make Shelf CLI-first and remove collections ([65d91f7](https://github.com/amitray007/shelf/commit/65d91f7240d8bcf4c6251a4f4f14b1a5b1411f47))
* move known limitations into the self-hosting guide ([3621766](https://github.com/amitray007/shelf/commit/3621766552550b00749a589e2259969a20c459c1))
* **plan:** define share access policies ([21b0439](https://github.com/amitray007/shelf/commit/21b0439b95ef6313f749781b1730b10ccf191eec))
* record share access policies ([e5bb1bf](https://github.com/amitray007/shelf/commit/e5bb1bfe7e827f7b12ce653aa88b76cbeb267634))
* rewrite README in plain, structured form ([e4f3dc2](https://github.com/amitray007/shelf/commit/e4f3dc261a1e86b3a1d4941e866625a34daf3a7a))
* state known limitations plainly ([01f454c](https://github.com/amitray007/shelf/commit/01f454cf3b73d8054041e463d2f76bb4be75229f))
* **web:** adopt package-first interface system ([4c374a3](https://github.com/amitray007/shelf/commit/4c374a3222bbd22d7c4f13e69f35e63b378a1f22))


### Refactoring

* **dashboard:** move discussion toggle into file toolbar ([c008551](https://github.com/amitray007/shelf/commit/c008551b344ba950382872d01b112123b20e2361))
* **dashboard:** simplify artifact list layout ([eebc0fe](https://github.com/amitray007/shelf/commit/eebc0fe308dc5d70d5d04082a700c32aae00af1b))
* **review:** move moderation into comment menu ([92140c9](https://github.com/amitray007/shelf/commit/92140c92c5dd09c97dd8276d99d576da24c41356))
* **review:** share comment edit composer ([5fdff25](https://github.com/amitray007/shelf/commit/5fdff25c8e5be8cd4e645a891a70556f0ad31998))
* **shares:** consolidate access policy helpers ([0590e11](https://github.com/amitray007/shelf/commit/0590e11c89dfe9f6e385ba3a29b624da602ea987))
* **viewer:** keep sidebar toggle in file header ([7896ee4](https://github.com/amitray007/shelf/commit/7896ee45cc738ccc694a915a4aad72ab461cec89))
* **viewer:** move sidebar reopen action to file header ([e6e9de7](https://github.com/amitray007/shelf/commit/e6e9de75282b35023d78c9222680f62b426b3083))
