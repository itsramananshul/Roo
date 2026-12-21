# Fallow baseline on origin/main

Compared with `5294a0d1` using `bun run fallow --format json --no-cache` in both source trees. Both runs used the same installed Fallow version, dependency tree and generated WXT aliases. The comparison matches rule, file and symbol while ignoring source offsets.

The baseline has 374 findings. The branch has 370 matching findings and introduces none. Four workspace-export observations appear only in the baseline and are marked with †. This branch does not edit those modules.

## Unused files (7)

- `apps/app/lib/conversations/active-conversation-buffer.helpers.ts`
- `apps/app/lib/getCurrentYear.ts`
- `apps/server/src/tools/filesystem/register-mcp.ts`
- `packages/acpx-ai-provider/test/helpers/fake-acp-agent.ts`
- `packages/acpx-ai-provider/test/helpers/set-model-probe.ts`
- `scripts/build/log.ts`
- `scripts/build/plugins/wasm-binary.ts`

## Unused exports (236)

- `apps/app/lib/attachments.ts` · `MAX_ATTACHMENTS_PER_MESSAGE`
- `apps/app/lib/llm-providers/provider-runtime.ts` · `findChatProviderById`
- `apps/app/lib/messaging/runtime/read-page-context.ts` · `PAGE_CONTEXT_WAIT_MS`
- `apps/app/lib/theme/look-storage.ts` · `DARK_LOOK_DEFAULT` · `LIGHT_LOOK_DEFAULT` · `applyLookClasses` · `darkLookStorage` · `lightLookStorage`
- `apps/app/lib/theme/queue-style-storage.ts` · `QUEUE_STYLE_DEFAULT` · `queueStyleStorage`
- `apps/app/lib/voice/engines/browserSpeechEngine.ts` · `speechRecognitionConstructor`
- `apps/app/lib/voice/engines/microphone.ts` · `systemBlockedError`
- `apps/app/lib/voice/micPermission.ts` · `MIC_PERMISSION_PAGE`
- `apps/app/lib/voice/shortcut.ts` · `OTHER_VOICE_SHORTCUT_PRESETS` · `isNonTypingKey` · `modifierOf`
- `apps/app/lib/voice/usePushToTalk.ts` · `VOICE_SETTINGS_URL` · `createVoiceEngine` · `openVoiceSettings` · `reportVoiceError`
- `apps/app/lib/voice/voiceSettings.ts` · `updateVoiceSettings`
- `apps/app/modules/agents/scan-refresh.hooks.ts` · `PROVIDER_MODEL_STATUS_QUERY_KEY`
- `apps/app/modules/ask-user/ask-user.hooks.ts` · `ASK_USER_QUERY_KEYS`
- `apps/app/modules/browser-import/browser-import.api.ts` · `BrowserImportRequestError`
- `apps/app/modules/browser-import/browser-import.hooks.ts` · `BROWSER_IMPORT_QUERY_KEYS`
- `apps/app/modules/browsing-memory/browsing-memory.hooks.ts` · `BROWSING_MEMORY_QUERY_KEYS`
- `apps/app/modules/chat/message-previews.ts` · `kindForName`
- `apps/app/modules/chat/run-timeline.ts` · `SITE_RECIPE_NOTE`
- `apps/app/modules/conversations/conversations.hooks.ts` · `deleteServerConversationRow`
- `apps/app/modules/llm-providers/llm-providers.api.ts` · `listProvidersOrNull`
- `apps/app/modules/llm-providers/llm-providers.revision.ts` · `providerRevisionStorage`
- `apps/app/modules/mcp/klavis-api-key.hooks.ts` · `KLAVIS_API_KEY_QUERY_KEYS`
- `apps/app/modules/playbooks/demo-recording.hooks.ts` · `DEMO_RECORDING_QUERY_KEYS`
- `apps/app/modules/schedules/schedules.hooks.ts` · `useScheduledJobRunsQuery` · `useScheduledJobsQuery`
- `apps/app/modules/schedules/schedules.revision.ts` · `scheduleRevisionStorage`
- `apps/app/modules/schedules/watches.hooks.ts` · `PAGE_WATCH_QUERY_KEYS`
- `apps/app/modules/secrets/secrets.hooks.ts` · `SECRETS_QUERY_KEYS`
- `apps/app/screens/ai-settings/add-provider.helpers.ts` · `ADD_PROVIDER_CATEGORY_LABELS`
- `apps/app/screens/ai-settings/add-provider.hooks.tsx` · `OAUTH_PROVIDERS_CONFIG`
- `apps/app/screens/ai-settings/models.ts` · `getModelInfo`
- `apps/app/screens/browser-import/PasswordFilePanel.tsx` · `PASSWORD_MANAGER_SETTINGS_URL`
- `apps/app/screens/sidepanel/history/components/utils.ts` · `extractLastUserMessage`
- `apps/server/src/agent/compaction/content.ts` · `toolResultOutputToText`
- `apps/server/src/agent/model-stream-watchdog.ts` · `MODEL_STREAM_SILENT_RETRIES` · `MODEL_STREAM_STALL_MS` · `ModelStreamStallError`
- `apps/server/src/agent/small-context.ts` · `SMALL_CONTEXT_CORE_TOOLS` · `SMALL_CONTEXT_WINDOW` · `TOOL_RUN_NAME` · `TOOL_SEARCH_NAME` · `createToolQueue` · `rankTools` · `shortenSchemaDescriptions`
- `apps/server/src/agent/steering.ts` · `promptTextForUndeliveredSteer`
- `apps/server/src/api/lan-listeners.ts` · `defaultLanAddresses`
- `apps/server/src/api/services/klavis/api-key-store.ts` · `KLAVIS_API_KEY_ENV`
- `apps/server/src/api/services/klavis/index.ts` · `MemoryConnectedAppsStore`
- `apps/server/src/api/services/mcp/browser-tool-dispatch.ts` · `runEffects` · `runGuards`
- `apps/server/src/api/services/mcp/guards/read-only.ts` · `guardReadOnlyCall`
- `apps/server/src/api/services/mcp/server-tools.ts` · `SERVER_TOOL_FACTORIES` · `SERVER_TOOL_SET_FACTORIES`
- `apps/server/src/api/services/mcp/tab-caller.ts` · `contextTabId`
- `apps/server/src/api/utils/cors.ts` · `MAC_EXTENSION_ORIGIN`
- `apps/server/src/lib/action-cache/action-cache-recorder.ts` · `scheduleScope`
- `apps/server/src/lib/action-cache/demonstration.ts` · `demonstrationMarkdown`
- `apps/server/src/lib/action-cache/site-recipe-store.ts` · `MAX_FAILURE_STREAK` · `recipesToEvict`
- `apps/server/src/lib/action-cache/site-recipes.ts` · `MAX_RECIPE_STEPS` · `MIN_RECIPE_STEPS` · `formatRecipeHint` · `pageOfCall` · `recipeCandidates` · `recipeStepFor` · `requestKey` · `summarizeSteps`
- `apps/server/src/lib/agents/acp/acp-agent-runtime.ts` · `ACP_CANCEL_GRACE_MS` · `ACP_MAX_SETUP_RESTARTS` · `ACP_MAX_STALL_RECOVERIES` · `ACP_SETUP_STALL_MS` · `ACP_STALL_TIMEOUT_MS` · `AcpAgentModelError`
- `apps/server/src/lib/agents/acp/mcp-tool-timeouts.ts` · `CALL_BUDGET_MARGIN_MS` · `CODEX_MCP_TOOL_TIMEOUT_MS` · `OPENCODE_ATTACHED_MCP_EXECUTION_MS` · `OPENCODE_CONFIG_CONTENT_ENV` · `UNKNOWN_CLIENT_MCP_TIMEOUT_MS`
- `apps/server/src/lib/agents/discovery/scan-acp-clis.ts` · `resolveScanEnvironment`
- `apps/server/src/lib/ask-user/ask-user-broker.ts` · `normalizeChoices`
- `apps/server/src/lib/ask-user/ask-user-tool.ts` · `formatAskUserResponse` · `formatStillWaiting`
- `apps/server/src/lib/browser-import/binary-plist.ts` · `PlistFormatError` · `isBinaryPlist`
- `apps/server/src/lib/browser-import/browsers.ts` · `findBrowser`
- `apps/server/src/lib/browser-import/chromium.ts` · `chromiumTimeToMs` · `parseChromiumBookmarks`
- `apps/server/src/lib/browser-import/safari.ts` · `parseSafariBookmarks`
- `apps/server/src/lib/browsing-memory/browsing-store.ts` · `DEFAULT_BROWSING_MEMORY_SETTINGS` · `DEFAULT_RETENTION_DAYS` · `MAX_PAGE_CONTENT_CHARS` · `MAX_PAGE_TITLE_CHARS` · `clampRetentionDays` · `cleanPageText` · `retentionCutoff`
- `apps/server/src/lib/browsing-memory/exclusions.ts` · `hostOf`
- `apps/server/src/lib/data-dir.ts` · `TOOL_OUTPUT_FILE_MODE` · `writeToolOutputBinaryFile`
- `apps/server/src/lib/db/client.ts` · `resolveMigrationsDir`
- `apps/server/src/lib/db/index.ts` · `getDbHandle`
- `apps/server/src/lib/default-browser/default-browser-service.ts` · `ROO_BROWSER_BUNDLE_ID` · `ROO_WINDOWS_PROG_ID` · `ROO_WINDOWS_REGISTERED_NAME`
- `apps/server/src/lib/mcp-manager/manager.ts` · `LEGACY_MCP_STDIO_SERVER_NAME` · `getMcpManagerWorkspaceDir`
- `apps/server/src/lib/memory/memory-service.ts` · `MemoryExtractionSchema`
- `apps/server/src/lib/playbooks/playbook-tools.ts` · `createPlaybookListTool`
- `apps/server/src/lib/site-api/site-api-tool.ts` · `callAdapter` · `createSiteApiTool`
- `apps/server/src/lib/transcription/local-transcription.ts` · `LOCAL_HELPER_NAME` · `LOCAL_UNSUPPORTED_OS_MESSAGE`
- `apps/server/src/lib/transcription/screen-text.ts` · `OCR_HELPER_NAME` · `ScreenTextUnavailableError`
- `apps/server/src/lib/transcription/transcription-providers.ts` · `NO_TRANSCRIPTION_PROVIDER_MESSAGE` · `defaultTranscriptionModel` · `isTranscriptionCapable`
- `apps/server/src/lib/updates/asset-download.ts` · `AssetDownloadError` · `MAX_ASSET_BYTES` · `assertSafeAssetName`
- `apps/server/src/lib/updates/current-version.ts` · `readBundleVersion` · `readPlistString`
- `apps/server/src/lib/updates/github-releases.ts` · `DEFAULT_UPDATE_REPO` · `GITHUB_API_BASE`
- `apps/server/src/lib/updates/installer.ts` · `INSTALL_HELPER_NAME` · `ROO_BUNDLE_ID` · `WINDOWS_INSTALL_HELPER_NAME` · `assertBundleReplaceable`
- `apps/server/src/lib/updates/update-service.ts` · `ERROR_CACHE_TTL_MS` · `defaultUpdatesDir`
- `apps/server/src/lib/vault/secret-vault.ts` · `VAULT_DIR_MODE` · `VAULT_FILE_MODE` · `defaultKeyProvider` · `sameSecret`
- `apps/server/src/lib/vault/storage-state.ts` · `STORAGE_STATE_LIMITS`
- `apps/server/src/lib/vault/totp-tool.ts` · `chooseEntry`
- `apps/server/src/lib/vault/totp.ts` · `DEFAULT_OTP` · `normalizeBase32`
- `apps/server/src/lib/watches/text-diff.ts` · `MAX_DIFF_CHARS`
- `apps/server/src/lib/watches/watch-store.ts` · `MAX_CHANGES_PER_POLL`
- `apps/server/src/tools/compute/check-compare.ts` · `closeEnough` · `normalizeLines`
- `apps/server/src/tools/compute/checker.ts` · `LANGUAGES`
- `apps/server/src/tools/compute/chemistry.ts` · `atomicWeight` · `nullspace` · `parseEquation` · `roundTo`
- `apps/server/src/tools/compute/citation-data.ts` · `dateParts` · `decodeEntities` · `todayParts`
- `apps/server/src/tools/compute/citations.ts` · `CITATION_STYLES`
- `apps/server/src/tools/compute/kernel.ts` · `KERNEL_IDLE_MS` · `MAX_KERNELS`
- `apps/server/src/tools/compute/mcp-tools.ts` · `toMcpResult`
- `apps/server/src/tools/compute/net.ts` · `LOOKUP_USER_AGENT`
- `apps/server/src/tools/compute/python-runtime.ts` · `PYTHON_SPEC_ID` · `PYTHON_VERSION` · `PythonRuntimeError` · `pythonRuntimeDir` · `pythonRuntimeReady`
- `apps/server/src/tools/compute/rational.ts` · `pow10`
- `apps/server/src/tools/compute/result.ts` · `guarded`
- `apps/server/src/tools/compute/sigfig.ts` · `formatSigFigs`
- `apps/server/src/tools/compute/toolchains.ts` · `resetToolchainCache`
- `apps/server/src/tools/mac-apps/keys.ts` · `KEY_CODES`
- `apps/server/src/tools/mac-apps/operations.ts` · `MAC_APPS_ACTIONS` · `MAC_FOREGROUND_WAIT_MS` · `SCREEN_RECORDING_STEPS` · `formatTree`
- `apps/server/src/tools/mac-apps/tree.ts` · `describeNode`
- `apps/server/src/tools/registration-log-sampling.ts` · `resetToolRegistrationLogSamplingForTests`
- `apps/server/src/tools/sandbox/exec.ts` · `BACKGROUND_DRAIN_MS` · `MAX_CAPTURED_BYTES`
- `apps/server/src/tools/sandbox/operations.ts` · `backgroundNote`
- `apps/server/src/tools/sandbox/workspace.ts` · `MAX_SANDBOX_READ_CHARS` · `MAX_SANDBOX_WRITE_BYTES` · `SANDBOX_DIR_NAME` · `sandboxWorkspacePath`
- `packages/acpx-ai-provider/test/helpers/streams.ts` · `convertArrayToAsyncIterable` · `convertArrayToReadableStream` · `convertAsyncIterableToArray` · `mockId`
- `packages/agent-mcp-manager/src/_catalog/client-configs.ts` · `amazonBedrock` · `amazonq` · `antigravity` · `boltai` · `enconvo` · `gemini` · `kiro` · `librechat` · `roocode` · `tome` · `trae` · `vscodeInsiders` · `witsy`
- `packages/agent-mcp-manager/src/_catalog/validate.ts` · `MAX_VERIFIED_AGE_DAYS`
- `packages/browser-core/src/core/input/focus.ts` · `INPUT_FOCUS_WAIT_MS`
- `packages/browser-core/src/core/input/keyboard.ts` · `getKeyInfo`† · `modifierBitmask`† · `normalizeKey`†
- `packages/browser-core/src/core/input/occlusion.ts` · `ROO_GLOW_OVERLAY_ID`
- `packages/browser-mcp/src/tools/video/captions.ts` · `cleanCueText`
- `packages/browser-mcp/src/tools/video/chapters.ts` · `CHAPTER_LIMITS` · `clusterSignals` · `defaultChapterCount`
- `packages/browser-mcp/src/tools/video/export.ts` · `EXPORT_LIMITS`
- `packages/browser-mcp/src/tools/video/gif.ts` · `medianCutPalette`
- `packages/browser-mcp/src/tools/video/native.ts` · `setScreenTextRecognizer`†
- `packages/browser-mcp/src/tools/video/screen-text.ts` · `SCREEN_TEXT_MIN_CONFIDENCE` · `ScreenTextUnavailable` · `layoutScreenText`
- `packages/browser-mcp/src/tools/video/slides.ts` · `SLIDE_LIMITS` · `slidesHtml`
- `packages/browser-mcp/src/tools/video/transcript.ts` · `SPEECH_PCM` · `pullPcm`
- `packages/browser-mcp/src/tools/video/workspace.ts` · `WORKSPACE_LIMITS`
- `packages/browser-mcp/src/tools/web-read/markdown-first.ts` · `MARKDOWN_FIRST_LIMITS`
- `packages/onboarding-video/src/roo/components/mocks.tsx` · `FILE_ICON` · `ModelPill` · `StatusIcon`
- `packages/onboarding-video/src/roo/components/stage.tsx` · `Headline`
- `packages/onboarding-video/src/roo/motion.ts` · `easeOut` · `settle`
- `packages/onboarding-video/src/roo/scenes/Act2.tsx` · `PROMPT_TEXT`
- `packages/onboarding-video/src/roo/timeline.ts` · `SCENES`
- `packages/onboarding-video/src/roo/ui/marks.tsx` · `ROO_LOGO_ASSET`
- `scripts/release/cap-release-changelog.mjs` · `DEFAULT_MAX_ENTRIES`

## Unused exported types (23)

- `apps/app-onboard/src/onboarding/roo-onboarding-api.ts` · `RooOnboardingClient`
- `apps/app/lib/messaging/runtime/runtimeMessages.ts` · `RuntimeWorkingConversationResponse`
- `apps/app/modules/agents/acp-agent-probe.hooks.ts` · `ProbeCustomAgentInput`
- `apps/app/modules/browser-import/browser-import.hooks.ts` · `ImportProgress`
- `apps/app/modules/chat/chat-session.hooks.ts` · `ConversationGoalView`
- `apps/app/modules/chat/conversation-search.hooks.ts` · `SearchResults`
- `apps/app/modules/mcp/klavis-api-key.hooks.ts` · `KlavisApiKeyStatus`
- `apps/app/modules/memory/memory.hooks.ts` · `AddMemoryNoteInput`
- `apps/server/src/agent/steering.ts` · `UndeliveredSteerMetadata`
- `apps/server/src/api/routes/demo-recording.ts` · `DemoRecordingRoutes`
- `apps/server/src/api/routes/point.ts` · `PointRoutes`
- `apps/server/src/api/routes/provider-models.ts` · `ProviderModelsReportItem`
- `apps/server/src/api/services/conversation-runs.ts` · `ConversationRunActivity`
- `apps/server/src/api/services/klavis/index.ts` · `ConnectedAppsStore` · `ConnectorToolScope`
- `apps/server/src/api/services/run-recovery.ts` · `RunAbandonedMetadata`
- `apps/server/src/api/types.ts` · `GoalRequest` · `SteerRequest`
- `apps/server/src/lib/browser-import/browsers.ts` · `WindowsDataDir`
- `apps/server/src/lib/browsing-memory/page-reader.ts` · `PageProbe`
- `apps/server/src/lib/watches/watch-store.ts` · `PublicPageWatch`
- `apps/server/src/tools/compute/checker.ts` · `CheckLanguage`
- `packages/browser-mcp/src/tools/web-read/walls.ts` · `WallKind`

## Private type leaks (95)

- `apps/app-onboard/src/onboarding/components/AgentBrandMarks.tsx` · `Hermes` exposes `MarkProps` · `OpenClaw` exposes `MarkProps`
- `apps/app-onboard/src/onboarding/components/ImportItemChecklist.tsx` · `ImportItemChecklist` exposes `ImportItemChecklistProps`
- `apps/app-onboard/src/onboarding/components/ImportSourceTile.tsx` · `ImportSourceTile` exposes `ImportSourceTileProps`
- `apps/app-onboard/src/onboarding/components/ImportedSummaryCard.tsx` · `ImportedSummaryCard` exposes `ImportedSummaryCardProps`
- `apps/app-onboard/src/onboarding/components/ImportingProgressCard.tsx` · `ImportingProgressCard` exposes `ImportingProgressCardProps`
- `apps/app-onboard/src/onboarding/components/MacKeychainDialog.tsx` · `MacKeychainDialog` exposes `MacKeychainDialogProps`
- `apps/app-onboard/src/onboarding/components/OnboardingShell.tsx` · `OnboardingShell` exposes `OnboardingShellProps`
- `apps/app-onboard/src/onboarding/components/StepDots.tsx` · `StepDots` exposes `StepDotsProps`
- `apps/app-onboard/src/onboarding/components/StepWrap.tsx` · `StepWrap` exposes `StepWrapProps`
- `apps/app-onboard/src/onboarding/roo-onboarding-bridge.ts` · `createRooOnboardingBridge` exposes `RooOnboardingBridgeOptions`
- `apps/app-onboard/src/onboarding/steps/ImportStep.tsx` · `ImportStep` exposes `ImportStepProps`
- `apps/app-onboard/src/onboarding/steps/SetupAgentStep.tsx` · `SetupAgentStep` exposes `SetupAgentStepProps`
- `apps/app-onboard/src/onboarding/steps/SetupStep.tsx` · `SetupStep` exposes `SetupStepProps`
- `apps/app-onboard/src/onboarding/steps/WelcomeStep.tsx` · `WelcomeStep` exposes `WelcomeStepProps`
- `apps/app/lib/voice/engines/browserSpeechEngine.ts` · `speechRecognitionConstructor` exposes `RecognitionConstructor`
- `apps/app/lib/voice/engines/microphone.ts` · `microphoneError` exposes `MicrophoneErrorDeps`
- `apps/app/lib/voice/shortcut.ts` · `modifierOf` exposes `ModifierToken`
- `apps/app/modules/browser/agent-server-url.helpers.ts` · `resolveAgentServerUrl` exposes `ResolveAgentServerUrlOptions`
- `apps/app/modules/chat/chat-session-restore.ts` · `restoreServerConversation` exposes `RestoreServerConversationOptions`
- `apps/app/modules/chat/conversation-branch.ts` · `queueSendAfterOpen` exposes `PendingSend` · `takeSendAfterOpen` exposes `PendingSend`
- `apps/app/modules/chat/pending-home-message.ts` · `consumePendingHomeMessage` exposes `PendingHomeMessage`
- `apps/app/modules/chat/tool-part-merge.ts` · `mergeDuplicateToolParts` exposes `Part`
- `apps/app/screens/ai-settings/add-provider.hooks.tsx` · `AddProviderController` exposes `AddProviderDialogState`
- `apps/app/screens/sidepanel/index/StarterPromptEditor.tsx` · `StarterPromptEditor` exposes `StarterPromptEditorProps`
- `apps/server/src/agent/computer-use.ts` · `McpResult` exposes `McpContent` · `runActions` exposes `McpContent`
- `apps/server/src/agent/model-stream-watchdog.ts` · `modelStreamWatchdog` exposes `WatchdogOptions`
- `apps/server/src/agent/reasoning-config.ts` · `AgentReasoningConfig` exposes `ProviderOptions` · `AgentReasoningConfig` exposes `ReasoningLevel`
- `apps/server/src/api/services/conversation-runs.ts` · `ConversationRuns` exposes `ConversationRunsDeps`
- `apps/server/src/api/services/mcp/browser-tool-dispatch.ts` · `runEffects` exposes `NamedToolEffect` · `runGuards` exposes `NamedToolGuard`
- `apps/server/src/api/services/run-recovery.ts` · `browserContextForResume` exposes `LivePage` · `matchSavedTab` exposes `LivePage`
- `apps/server/src/lib/action-cache/site-recipe-store.ts` · `createMemorySiteRecipeStore` exposes `RecipeFields`
- `apps/server/src/lib/action-cache/site-recipes.ts` · `recipeCandidates` exposes `Segment`
- `apps/server/src/lib/ai-sdk-warnings.ts` · `createAiSdkWarningLogger` exposes `WarningSink`
- `apps/server/src/lib/ask-user/ask-user-broker.ts` · `AskUserBroker` exposes `Listener`
- `apps/server/src/lib/browser-import/browsers.ts` · `ChromiumBrowser` exposes `BrowserBase` · `SafariBrowser` exposes `BrowserBase`
- `apps/server/src/lib/browser-import/chromium.ts` · `decryptLoginRows` exposes `LoginRow` · `readChromiumLoginRows` exposes `LoginRow`
- `apps/server/src/lib/browsing-memory/page-reader.ts` · `readWithEvaluate` exposes `Evaluate`
- `apps/server/src/lib/providers/provider-models.ts` · `fetchProviderModelIds` exposes `ListableProvider`
- `apps/server/src/lib/remote/remote-service.ts` · `onRemoteEnabled` exposes `EnabledListener`
- `apps/server/src/lib/schedules/run-diff.ts` · `computeRunDiff` exposes `RunText` · `runResultText` exposes `RunText`
- `apps/server/src/lib/transcription/local-transcription.ts` · `LocalTranscriptionService` exposes `LocalTranscriptionDeps`
- `apps/server/src/lib/transcription/transcription-providers.ts` · `isTranscriptionCapable` exposes `ProviderFields`
- `apps/server/src/lib/updates/update-service.ts` · `UpdateService` exposes `InstallStarted`
- `apps/server/src/tools/compute/citation-data.ts` · `openLibraryToCsl` exposes `OpenLibraryBook`
- `apps/server/src/tools/mac-apps/operations.ts` · `formatOcrLines` exposes `ShotTarget` · `pickApp` exposes `AppEntry`
- `apps/server/tests/lib/browser-import/fixtures.ts` · `encodeBinaryPlist` exposes `PlistInput` · `writeSafari` exposes `PlistInput`
- `packages/agent-mcp-manager/src/_catalog/client-configs.ts` · `CATALOG_BY_ID` exposes `CatalogById`
- `packages/browser-mcp/src/action-cache/replay.ts` · `locate` exposes `Located`
- `packages/browser-mcp/src/tools/act-field-readback.ts` · `fieldReadback` exposes `InputApi` · `fieldReadback` exposes `ReadbackArgs`
- `packages/browser-mcp/src/tools/act.ts` · `resolveMarks` exposes `ActArgs`
- `packages/browser-mcp/src/tools/crawl-plan.ts` · `RobotsPolicy` exposes `RobotsRule` · `fieldKind` exposes `FieldKind`
- `packages/browser-mcp/src/tools/crawl.ts` · `CrawlState` exposes `CrawlConfig` · `CrawlState` exposes `CrawlSchema` · `CrawlState` exposes `FrontierEntry` · `CrawlState` exposes `PageRecord` · `CrawlState` exposes `StopInfo`
- `packages/browser-mcp/src/tools/downloads-tracker.ts` · `DownloadTracker` exposes `BrowserDomain`
- `packages/browser-mcp/src/tools/emulate.ts` · `DEVICE_PRESETS` exposes `DevicePreset` · `EmulationOverrides` exposes `NetworkPreset` · `networkConditionsFor` exposes `NetworkPreset`
- `packages/browser-mcp/src/tools/fake-browser.test-support.ts` · `createFakeBrowser` exposes `Hook`
- `packages/browser-mcp/src/tools/fill-concepts.ts` · `CONCEPTS` exposes `ConceptSpec`
- `packages/browser-mcp/src/tools/fill-plan.ts` · `deriveFacts` exposes `ConceptFact`
- `packages/browser-mcp/src/tools/find.ts` · `boxFromQuad` exposes `ViewportSize`
- `packages/browser-mcp/src/tools/parked-work.ts` · `parkedWorkOf` exposes `ParkedWorkStore`
- `packages/browser-mcp/src/tools/register.ts` · `BrowserToolRegistrationOptions` exposes `BrowserToolLogger`
- `packages/browser-mcp/src/tools/screenshot.ts` · `buildRegionClip` exposes `ScreenshotRegion`
- `packages/browser-mcp/src/tools/verify.ts` · `compareCount` exposes `Outcome` · `compareString` exposes `Outcome` · `judgeElements` exposes `Outcome`
- `packages/browser-mcp/src/tools/video/slides.ts` · `dedupeSlides` exposes `SlideCandidate`
- `packages/browser-mcp/src/tools/voice-memos.ts` · `setSettingsOpener` exposes `Opener`
- `packages/build-server-tools/src/archive.ts` · `validateArtifactArchive` exposes `ArtifactArchiveIdentity`
- `packages/diagnostics/src/extension.ts` · `collectBrowserDiagnostics` exposes `Product` · `registerDiagnostics` exposes `Product`
- `packages/shared/src/data-dir.ts` · `DataDirOptions` exposes `EnvSource` · `getDataDirOverride` exposes `EnvSource`
- `packages/shared/src/env/roo-env.ts` · `readEnv` exposes `EnvSource`
- `scripts/env/migrate-local.ts` · `LocalEnvMigrationPlan` exposes `DroppedEnvKey` · `LocalEnvMigrationPlan` exposes `EnvConflict` · `LocalEnvMigrationPlan` exposes `HarvestedValue` · `LocalEnvMigrationPlan` exposes `PlannedRootFile`

## Unused dependencies (4)

- `apps/app/package.json` · `better-auth`
- `apps/server/package.json` · `@modelcontextprotocol/hono` · `jsonc-parser` · `zod-to-json-schema`

## Unused development dependencies (4)

- `apps/app/package.json` · `@eslint/compat` · `web-ext`
- `packages/onboarding-video/package.json` · `@remotion/bundler` · `@remotion/renderer`

## Unlisted dependencies (1)

- `linkedom` · imported by `apps/app/entrypoints/glow.content/index.test.ts`, `apps/app/lib/browser/faviconMarker.test.ts`

## Import cycles (1)

- `packages/browser-mcp/src/tools/framework.ts` · imports and is imported by `packages/browser-mcp/src/tools/webmcp.ts`

## Stale suppressions (3)

- `packages/agent-mcp-manager/src/_catalog/client-configs.ts` · `unused-files`
- `packages/agent-mcp-manager/src/_catalog/types.ts` · `unused-files`
- `packages/agent-mcp-manager/src/_catalog/validate.ts` · `unused-files`
