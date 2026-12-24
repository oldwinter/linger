package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so SettingsDepthController stays JVM-testable and preview-safe. */
interface SettingsDepthGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonElement?): ActionResponseDto
}

object NativeSettingsDepthGateway : SettingsDepthGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

object PreviewSettingsDepthGateway : SettingsDepthGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        ActionResponseDto(ok = false, code = "PREVIEW_MODE", message = "Preview mode")
}

data class SettingsRulesState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val busyRuleId: String? = null,
    val error: String? = null,
    val version: Int = 0,
    val rules: List<ProactiveRuleDto> = emptyList(),
    val divergences: List<ProactiveShadowDivergenceDto> = emptyList(),
    val demo: Boolean = false,
)

data class SettingsProfileState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val savingAccount: Boolean = false,
    val savingPersonal: Boolean = false,
    val deletingInsightId: String? = null,
    val error: String? = null,
    val account: AccountProfileDto? = null,
    val personal: PersonalProfileDto? = null,
    val insights: List<PersonalInsightDto> = emptyList(),
    val demo: Boolean = false,
)

data class SettingsIntegrationsState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val busyConnectionId: String? = null,
    val busySearchBackendId: String? = null,
    val busyVoiceProvider: String? = null,
    val grantsLoading: Boolean = false,
    val grantsConnectionId: String? = null,
    val grantsAgents: List<ExternalConnectionAgentGrantDto> = emptyList(),
    val busyGrantAgentId: String? = null,
    val error: String? = null,
    val externalApps: ExternalAppListDto = ExternalAppListDto(),
    val connections: List<ExternalConnectionDto> = emptyList(),
    val webSearch: WebSearchBackendListDto = WebSearchBackendListDto(),
    val voicePolicy: VoiceMediaPolicyDto? = null,
    val demo: Boolean = false,
)

data class SettingsEdgeState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val busy: Boolean = false,
    val probing: Boolean = false,
    val reindexing: Boolean = false,
    val busyModelId: String? = null,
    val error: String? = null,
    val data: SettingsEdgeResponseDto = SettingsEdgeResponseDto(),
)

data class SettingsPrivacyState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val policyBusy: Boolean = false,
    val decisionBusyId: String? = null,
    val error: String? = null,
    val computerId: String = "",
    val computerName: String = "",
    val computers: List<PrivacyComputerOptionDto> = emptyList(),
    val overview: PrivacyRouterOverviewDto? = null,
    val glossaryCount: Int = 0,
    val demo: Boolean = false,
)

data class SettingsPushUiState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
    val data: SettingsPushStateDto = SettingsPushStateDto(),
)

data class SettingsCompanionUiState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val probingLan: Boolean = false,
    val error: String? = null,
    val data: SettingsCompanionStatusDto = SettingsCompanionStatusDto(),
)

data class SettingsDepthUiState(
    val rules: SettingsRulesState = SettingsRulesState(),
    val profile: SettingsProfileState = SettingsProfileState(),
    val integrations: SettingsIntegrationsState = SettingsIntegrationsState(),
    val edge: SettingsEdgeState = SettingsEdgeState(),
    val privacy: SettingsPrivacyState = SettingsPrivacyState(),
    val push: SettingsPushUiState = SettingsPushUiState(),
    val companion: SettingsCompanionUiState = SettingsCompanionUiState(),
)

/**
 * Screen-scoped controller for all 6 Wave 5 Settings Depth surfaces:
 * Rules, Profile & Insights, Connectors & Keys, Edge AI, Privacy Router, and Push Notifications.
 * Secrets (API keys, manual push tokens) are never retained in UI state.
 */
class SettingsDepthController(
    scope: CoroutineScope,
    private val gateway: SettingsDepthGateway,
    private val onRefreshSettingsScope: () -> Unit = {},
    private val onShowToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val scope = scope.captureWorkspaceOnLaunch()
    private val _state = MutableStateFlow(SettingsDepthUiState())
    val state: StateFlow<SettingsDepthUiState> = _state.asStateFlow()

    private val rulesGen = AtomicLong(0L)
    private val profileGen = AtomicLong(0L)
    private val integGen = AtomicLong(0L)
    private val edgeGen = AtomicLong(0L)
    private val privacyGen = AtomicLong(0L)
    private val pushGen = AtomicLong(0L)
    private val companionGen = AtomicLong(0L)

    // --- 1. Proactive Rules ---

    fun loadRules() {
        if (!gateway.isActive) {
            _state.update { it.copy(rules = it.rules.copy(loading = false, loaded = true)) }
            return
        }
        val gen = rulesGen.incrementAndGet()
        _state.update { it.copy(rules = it.rules.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.rules.list", null)
            withContext(mainDispatcher) {
                if (rulesGen.get() != gen) return@withContext
                applyRuleBookResponse(resp, fallbackError = "Failed to load rules")
            }
        }
    }

    fun promoteRule(ruleId: String, successToast: String = "") {
        mutateRule(
            ruleId = ruleId,
            action = "settings.rules.promote",
            payload = buildJsonObject { put("rule_id", ruleId) },
            successToast = successToast,
        )
    }

    fun toggleRulePin(ruleId: String, pinned: Boolean) {
        mutateRule(
            ruleId = ruleId,
            action = "settings.rules.pin",
            payload = buildJsonObject {
                put("rule_id", ruleId)
                put("pinned", pinned)
            },
        )
    }

    fun editRule(ruleId: String, text: String, successToast: String = "", onSuccess: () -> Unit = {}) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        mutateRule(
            ruleId = ruleId,
            action = "settings.rules.edit",
            payload = buildJsonObject {
                put("rule_id", ruleId)
                put("text", trimmed)
            },
            successToast = successToast,
            onSuccess = onSuccess,
        )
    }

    fun setRuleMandate(ruleId: String, mandate: String, successToast: String = "") {
        mutateRule(
            ruleId = ruleId,
            action = "settings.rules.mandate",
            payload = buildJsonObject {
                put("rule_id", ruleId)
                put("mandate", mandate)
            },
            successToast = successToast,
        )
    }

    fun deleteRule(ruleId: String, successToast: String = "") {
        mutateRule(
            ruleId = ruleId,
            action = "settings.rules.delete",
            payload = buildJsonObject { put("rule_id", ruleId) },
            successToast = successToast,
        )
    }

    private fun mutateRule(
        ruleId: String,
        action: String,
        payload: JsonElement,
        successToast: String = "",
        onSuccess: () -> Unit = {},
    ) {
        if (!gateway.isActive || _state.value.rules.busyRuleId != null) return
        val gen = rulesGen.incrementAndGet()
        _state.update { it.copy(rules = it.rules.copy(busyRuleId = ruleId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(action, payload)
            withContext(mainDispatcher) {
                if (rulesGen.get() != gen) return@withContext
                val ok = applyRuleBookResponse(resp, fallbackError = "Rule update failed")
                if (ok) {
                    if (successToast.isNotBlank()) onShowToast(successToast, false)
                    onSuccess()
                }
            }
        }
    }

    private fun applyRuleBookResponse(resp: ActionResponseDto, fallbackError: String): Boolean {
        if (!resp.ok) {
            val err = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            _state.update {
                it.copy(rules = it.rules.copy(loading = false, loaded = true, busyRuleId = null, error = err))
            }
            return false
        }
        val decoded = resp.data?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsRulesResponseDto>(it) }.getOrNull()
        } ?: SettingsRulesResponseDto()
        _state.update {
            it.copy(
                rules = it.rules.copy(
                    loading = false,
                    loaded = true,
                    busyRuleId = null,
                    error = null,
                    version = decoded.version,
                    rules = decoded.rules,
                    divergences = decoded.divergences,
                    demo = decoded.demo,
                ),
            )
        }
        return true
    }

    // --- 2. Account Profile, Personal Profile & Insights ---

    fun loadProfile() {
        if (!gateway.isActive) {
            _state.update { it.copy(profile = it.profile.copy(loading = false, loaded = true)) }
            return
        }
        val gen = profileGen.incrementAndGet()
        _state.update { it.copy(profile = it.profile.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.profile.get", null)
            withContext(mainDispatcher) {
                if (profileGen.get() != gen) return@withContext
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to load profile"
                    _state.update {
                        it.copy(profile = it.profile.copy(loading = false, loaded = true, error = err))
                    }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsProfileResponseDto>(it) }.getOrNull()
                } ?: SettingsProfileResponseDto()
                _state.update {
                    it.copy(
                        profile = it.profile.copy(
                            loading = false,
                            loaded = true,
                            error = decoded.errors.firstError,
                            account = decoded.account,
                            personal = decoded.personal,
                            insights = decoded.insights,
                            demo = decoded.demo,
                        ),
                    )
                }
            }
        }
    }

    fun saveAccountProfile(
        name: String,
        organization: String,
        bio: String,
        successToast: String = "",
    ) {
        if (!gateway.isActive || _state.value.profile.savingAccount) return
        _state.update { it.copy(profile = it.profile.copy(savingAccount = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.profile.saveAccount",
                buildJsonObject {
                    put("name", name.trim())
                    put("organization", organization.trim())
                    put("bio", bio.trim())
                },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to save account profile"
                    _state.update { it.copy(profile = it.profile.copy(savingAccount = false, error = err)) }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsProfileAccountResultDto>(it) }.getOrNull()
                }
                _state.update {
                    it.copy(
                        profile = it.profile.copy(
                            savingAccount = false,
                            error = null,
                            account = decoded?.account ?: it.profile.account,
                        ),
                    )
                }
                if (successToast.isNotBlank()) onShowToast(successToast, false)
            }
        }
    }

    fun savePersonalProfile(
        baseRevisionId: String,
        markdown: String,
        successToast: String = "",
        onSuccess: () -> Unit = {},
    ) {
        val trimmed = markdown.trim()
        if (!gateway.isActive || trimmed.isEmpty() || _state.value.profile.savingPersonal) return
        _state.update { it.copy(profile = it.profile.copy(savingPersonal = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.profile.savePersonal",
                buildJsonObject {
                    put("base_revision_id", baseRevisionId.trim())
                    put("markdown", trimmed)
                },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to save personal profile"
                    _state.update { it.copy(profile = it.profile.copy(savingPersonal = false, error = err)) }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsProfilePersonalResultDto>(it) }.getOrNull()
                }
                _state.update { st ->
                    val nextPersonal = decoded?.personal ?: st.profile.personal?.copy(current = decoded?.revision)
                        ?: decoded?.revision?.let { PersonalProfileDto(current = it) }
                    st.copy(
                        profile = st.profile.copy(
                            savingPersonal = false,
                            error = null,
                            personal = nextPersonal,
                        ),
                    )
                }
                if (successToast.isNotBlank()) onShowToast(successToast, false)
                onSuccess()
            }
        }
    }

    fun deleteInsight(insightId: String, successToast: String = "") {
        if (!gateway.isActive || insightId.isBlank() || _state.value.profile.deletingInsightId != null) return
        _state.update { it.copy(profile = it.profile.copy(deletingInsightId = insightId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.profile.deleteInsight",
                buildJsonObject { put("insight_id", insightId) },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to remove insight"
                    _state.update { it.copy(profile = it.profile.copy(deletingInsightId = null, error = err)) }
                    return@withContext
                }
                _state.update { st ->
                    st.copy(
                        profile = st.profile.copy(
                            deletingInsightId = null,
                            error = null,
                            insights = st.profile.insights.filterNot { it.id == insightId },
                        ),
                    )
                }
                if (successToast.isNotBlank()) onShowToast(successToast, false)
            }
        }
    }

    // --- 3. Integrations (Connectors, Grants, Web Search, Voice Keys) ---

    fun loadIntegrations() {
        if (!gateway.isActive) {
            _state.update { it.copy(integrations = it.integrations.copy(loading = false, loaded = true)) }
            return
        }
        val gen = integGen.incrementAndGet()
        _state.update { it.copy(integrations = it.integrations.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.integrations.get", null)
            withContext(mainDispatcher) {
                if (integGen.get() != gen) return@withContext
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to load integrations"
                    _state.update {
                        it.copy(integrations = it.integrations.copy(loading = false, loaded = true, error = err))
                    }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsIntegrationsResponseDto>(it) }.getOrNull()
                } ?: SettingsIntegrationsResponseDto()
                _state.update {
                    it.copy(
                        integrations = it.integrations.copy(
                            loading = false,
                            loaded = true,
                            error = decoded.errors.firstError,
                            externalApps = decoded.externalApps,
                            connections = decoded.connections,
                            webSearch = decoded.webSearch,
                            voicePolicy = decoded.voicePolicy,
                            demo = decoded.demo,
                        ),
                    )
                }
            }
        }
    }

    fun checkConnection(connection: ExternalConnectionDto, onSuccessMessage: (ExternalConnectionDto) -> String) {
        if (!gateway.isActive || _state.value.integrations.busyConnectionId != null) return
        _state.update { it.copy(integrations = it.integrations.copy(busyConnectionId = connection.id, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.checkConnection",
                buildJsonObject {
                    put("connection_id", connection.id)
                    put("revision", connection.revision)
                },
            )
            withContext(mainDispatcher) {
                handleConnectionMutationResponse(resp, fallbackError = "Failed to check connection") { updated ->
                    val msg = onSuccessMessage(updated)
                    if (msg.isNotBlank()) onShowToast(msg, false)
                }
            }
        }
    }

    fun toggleAutoReminders(connection: ExternalConnectionDto, enabled: Boolean) {
        if (!gateway.isActive) return
        _state.update { it.copy(integrations = it.integrations.copy(busyConnectionId = connection.id, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.toggleAutoReminders",
                buildJsonObject {
                    put("connection_id", connection.id)
                    put("enabled", enabled)
                },
            )
            withContext(mainDispatcher) {
                handleConnectionMutationResponse(resp, fallbackError = "Failed to update reminders")
            }
        }
    }

    fun disconnectConnection(connection: ExternalConnectionDto, successToast: String = "") {
        if (!gateway.isActive || _state.value.integrations.busyConnectionId != null) return
        _state.update { it.copy(integrations = it.integrations.copy(busyConnectionId = connection.id, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.disconnectConnection",
                buildJsonObject {
                    put("connection_id", connection.id)
                    put("revision", connection.revision)
                },
            )
            withContext(mainDispatcher) {
                handleConnectionMutationResponse(resp, fallbackError = "Failed to disconnect") {
                    if (successToast.isNotBlank()) onShowToast(successToast, false)
                }
            }
        }
    }

    private fun handleConnectionMutationResponse(
        resp: ActionResponseDto,
        fallbackError: String,
        onUpdated: (ExternalConnectionDto) -> Unit = {},
    ) {
        if (!resp.ok) {
            val err = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            _state.update { it.copy(integrations = it.integrations.copy(busyConnectionId = null, error = err)) }
            return
        }
        val updated = resp.data?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsConnectionResultDto>(it) }.getOrNull()?.connection
        }
        _state.update { st ->
            val nextConns = if (updated != null) {
                val exists = st.integrations.connections.any { it.id == updated.id }
                if (exists) {
                    st.integrations.connections.map { if (it.id == updated.id) updated else it }
                } else {
                    st.integrations.connections + updated
                }
            } else {
                st.integrations.connections
            }
            st.copy(
                integrations = st.integrations.copy(
                    busyConnectionId = null,
                    error = null,
                    connections = nextConns,
                ),
            )
        }
        if (updated != null) onUpdated(updated)
    }

    fun loadConnectionGrants(connectionId: String) {
        if (!gateway.isActive) {
            _state.update {
                it.copy(
                    integrations = it.integrations.copy(
                        grantsLoading = false,
                        grantsConnectionId = connectionId,
                        grantsAgents = emptyList(),
                    ),
                )
            }
            return
        }
        _state.update {
            it.copy(
                integrations = it.integrations.copy(
                    grantsLoading = true,
                    grantsConnectionId = connectionId,
                    grantsAgents = emptyList(),
                    error = null,
                ),
            )
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.grants.list",
                buildJsonObject { put("connection_id", connectionId) },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to load agent grants"
                    _state.update { it.copy(integrations = it.integrations.copy(grantsLoading = false, error = err)) }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsConnectionGrantsResponseDto>(it) }.getOrNull()
                }
                _state.update {
                    it.copy(
                        integrations = it.integrations.copy(
                            grantsLoading = false,
                            grantsAgents = decoded?.agents.orEmpty(),
                        ),
                    )
                }
            }
        }
    }

    fun setConnectionGrant(
        connectionId: String,
        agentActorId: String,
        granted: Boolean,
        writePolicy: String,
    ) {
        if (!gateway.isActive) return
        _state.update { it.copy(integrations = it.integrations.copy(busyGrantAgentId = agentActorId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.grants.set",
                buildJsonObject {
                    put("connection_id", connectionId)
                    put("agent_actor_id", agentActorId)
                    put("granted", granted)
                    if (writePolicy.isNotBlank()) put("write_policy", writePolicy)
                },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to update agent grant"
                    _state.update { it.copy(integrations = it.integrations.copy(busyGrantAgentId = null, error = err)) }
                    return@withContext
                }
                val updated = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsConnectionGrantSetResponseDto>(it) }.getOrNull()?.agent
                }
                _state.update { st ->
                    val nextAgents = if (updated != null) {
                        st.integrations.grantsAgents.map { if (it.agentActorId == updated.agentActorId) updated else it }
                    } else {
                        st.integrations.grantsAgents
                    }
                    st.copy(
                        integrations = st.integrations.copy(
                            busyGrantAgentId = null,
                            grantsAgents = nextAgents,
                        ),
                    )
                }
            }
        }
    }

    fun saveWebSearchKey(backendId: String, apiKey: String, successToast: String = "") {
        val secret = apiKey.trim()
        if (!gateway.isActive || backendId.isBlank() || secret.isEmpty()) return
        _state.update { it.copy(integrations = it.integrations.copy(busySearchBackendId = backendId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.search.saveKey",
                buildJsonObject {
                    put("backend_id", backendId)
                    put("api_key", secret)
                },
            )
            withContext(mainDispatcher) {
                handleWebSearchMutation(resp, fallbackError = "Failed to save search key", successToast = successToast)
            }
        }
    }

    fun deleteWebSearchKey(backendId: String, successToast: String = "") {
        if (!gateway.isActive || backendId.isBlank()) return
        _state.update { it.copy(integrations = it.integrations.copy(busySearchBackendId = backendId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.search.deleteKey",
                buildJsonObject { put("backend_id", backendId) },
            )
            withContext(mainDispatcher) {
                handleWebSearchMutation(resp, fallbackError = "Failed to remove search key", successToast = successToast)
            }
        }
    }

    fun setWebSearchDefault(backendId: String, successToast: String = "") {
        if (!gateway.isActive) return
        _state.update {
            it.copy(integrations = it.integrations.copy(busySearchBackendId = backendId.ifBlank { "default" }, error = null))
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.search.setDefault",
                buildJsonObject { put("backend_id", backendId.trim()) },
            )
            withContext(mainDispatcher) {
                handleWebSearchMutation(resp, fallbackError = "Failed to update default search", successToast = successToast)
            }
        }
    }

    private fun handleWebSearchMutation(
        resp: ActionResponseDto,
        fallbackError: String,
        successToast: String,
    ) {
        if (!resp.ok) {
            val err = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            _state.update { it.copy(integrations = it.integrations.copy(busySearchBackendId = null, error = err)) }
            return
        }
        val decoded = resp.data?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsWebSearchMutationResponseDto>(it) }.getOrNull()
        }
        _state.update { st ->
            st.copy(
                integrations = st.integrations.copy(
                    busySearchBackendId = null,
                    error = null,
                    webSearch = decoded?.webSearch ?: st.integrations.webSearch,
                ),
            )
        }
        if (successToast.isNotBlank()) onShowToast(successToast, false)
    }

    fun saveVoiceProviderKey(provider: String, apiKey: String, successToast: String = "") {
        val secret = apiKey.trim()
        if (!gateway.isActive || provider.isBlank() || secret.isEmpty() || _state.value.integrations.busyVoiceProvider != null) {
            return
        }
        _state.update { it.copy(integrations = it.integrations.copy(busyVoiceProvider = provider, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.integrations.voice.saveKey",
                buildJsonObject {
                    put("provider", provider)
                    put("api_key", secret)
                },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to save voice key"
                    _state.update { it.copy(integrations = it.integrations.copy(busyVoiceProvider = null, error = err)) }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsVoiceKeyMutationResponseDto>(it) }.getOrNull()
                }
                _state.update { st ->
                    val curPol = st.integrations.voicePolicy ?: VoiceMediaPolicyDto()
                    val nextPol = when (provider.lowercase()) {
                        "soniox" -> curPol.copy(sonioxKey = decoded?.keyStatus ?: curPol.sonioxKey)
                        "xai" -> curPol.copy(xaiKey = decoded?.keyStatus ?: curPol.xaiKey)
                        else -> curPol
                    }
                    st.copy(
                        integrations = st.integrations.copy(
                            busyVoiceProvider = null,
                            error = null,
                            voicePolicy = nextPol,
                        ),
                    )
                }
                if (successToast.isNotBlank()) onShowToast(successToast, false)
            }
        }
    }

    // --- 4. Edge AI ---

    fun loadEdge() {
        if (!gateway.isActive) {
            _state.update { it.copy(edge = it.edge.copy(loading = false, loaded = true)) }
            return
        }
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.edge.get", null)
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                applyEdgeResponse(resp, fallbackError = "Failed to load Edge AI status")
            }
        }
    }

    fun setEdgeEnabled(enabled: Boolean) {
        if (!gateway.isActive) return
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(busy = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.edge.setEnabled",
                buildJsonObject { put("enabled", enabled) },
            )
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                if (applyEdgeResponse(resp, fallbackError = "Failed to toggle Edge AI")) {
                    onRefreshSettingsScope()
                }
            }
        }
    }

    fun updateEdgePrefs(prefs: EdgeAIPreferencesDto) {
        if (!gateway.isActive) return
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(busy = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.edge.setPrefs",
                buildJsonObject {
                    put("enabled", prefs.enabled)
                    put("backend", prefs.backend)
                    put("bridge_url", prefs.bridgeUrl.trim())
                    put("max_memory_mb", EdgeGuardrailRules.normalizeMaxMemoryMb(prefs.maxMemoryMb))
                    put("min_battery_percent", EdgeGuardrailRules.normalizeMinBatteryPercent(prefs.minBatteryPercent))
                    put("thermal_guard", EdgeGuardrailRules.normalizeThermalGuard(prefs.thermalGuard))
                    put("secret_guard_mode", EdgeGuardrailRules.normalizeSecretGuardMode(prefs.secretGuardMode))
                    put("voice_structure_disabled", prefs.voiceStructureDisabled)
                    put("hybrid_search_disabled", prefs.hybridSearchDisabled)
                    put("decision_triage_disabled", prefs.decisionTriageDisabled)
                    put("draft_guard_disabled", prefs.draftGuardDisabled)
                    put("emergency_assist_disabled", prefs.emergencyAssistDisabled)
                },
            )
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                if (applyEdgeResponse(resp, fallbackError = "Failed to save Edge AI preferences")) {
                    onRefreshSettingsScope()
                }
            }
        }
    }

    fun loadEdgeModel(modelId: String) {
        if (!gateway.isActive || modelId.isBlank() || _state.value.edge.busyModelId != null) return
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(busyModelId = modelId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.edge.loadModel",
                buildJsonObject { put("model_id", modelId) },
            )
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                if (applyEdgeResponse(resp, fallbackError = "Failed to load model")) {
                    onRefreshSettingsScope()
                }
            }
        }
    }

    fun unloadEdgeModel(modelId: String) {
        if (!gateway.isActive || modelId.isBlank() || _state.value.edge.busyModelId != null) return
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(busyModelId = modelId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.edge.unloadModel",
                buildJsonObject { put("model_id", modelId) },
            )
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                if (applyEdgeResponse(resp, fallbackError = "Failed to unload model")) {
                    onRefreshSettingsScope()
                }
            }
        }
    }

    fun probeEdgeBridge(
        bridgeUrl: String,
        onResultMessage: (SettingsEdgeResponseDto) -> String = { "" },
    ) {
        if (!gateway.isActive || _state.value.edge.probing) return
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(probing = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.edge.probeBridge",
                buildJsonObject { put("bridge_url", bridgeUrl.trim()) },
            )
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                if (applyEdgeResponse(resp, fallbackError = "Bridge probe failed")) {
                    val msg = onResultMessage(_state.value.edge.data)
                    if (msg.isNotBlank()) onShowToast(msg, false)
                    onRefreshSettingsScope()
                }
            }
        }
    }

    fun reindexEmbeddings(onReindexedToast: (Int) -> String = { "" }) {
        if (!gateway.isActive || _state.value.edge.reindexing) return
        val gen = edgeGen.incrementAndGet()
        _state.update { it.copy(edge = it.edge.copy(reindexing = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.edge.reindex", null)
            withContext(mainDispatcher) {
                if (edgeGen.get() != gen) return@withContext
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to reindex embeddings"
                    _state.update { it.copy(edge = it.edge.copy(reindexing = false, error = err)) }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsEdgeReindexResponseDto>(it) }.getOrNull()
                } ?: SettingsEdgeReindexResponseDto()
                _state.update {
                    it.copy(
                        edge = it.edge.copy(
                            loading = false,
                            loaded = true,
                            busy = false,
                            probing = false,
                            reindexing = false,
                            busyModelId = null,
                            error = null,
                            data = decoded.edge.copy(
                        usageSummary = decoded.edge.usageSummary ?: it.edge.data.usageSummary,
                    ),
                        ),
                    )
                }
                val msg = onReindexedToast(decoded.reindexedCount)
                if (msg.isNotBlank()) onShowToast(msg, false)
                onRefreshSettingsScope()
            }
        }
    }

    private fun applyEdgeResponse(resp: ActionResponseDto, fallbackError: String): Boolean {
        if (!resp.ok) {
            val err = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            _state.update {
                it.copy(
                    edge = it.edge.copy(
                        loading = false,
                        loaded = true,
                        busy = false,
                        probing = false,
                        reindexing = false,
                        busyModelId = null,
                        error = err,
                    ),
                )
            }
            return false
        }
        val decoded = resp.data?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsEdgeResponseDto>(it) }.getOrNull()
        } ?: SettingsEdgeResponseDto()
        _state.update {
            it.copy(
                edge = it.edge.copy(
                    loading = false,
                    loaded = true,
                    busy = false,
                    probing = false,
                    reindexing = false,
                    busyModelId = null,
                    error = null,
                    data = decoded.copy(
                        usageSummary = decoded.usageSummary ?: it.edge.data.usageSummary,
                    ),
                ),
            )
        }
        return true
    }

    // --- 5. Privacy Router ---

    fun loadPrivacyOverview(computerId: String = "") {
        if (!gateway.isActive) {
            _state.update { it.copy(privacy = it.privacy.copy(loading = false, loaded = true)) }
            return
        }
        val gen = privacyGen.incrementAndGet()
        _state.update { it.copy(privacy = it.privacy.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val payload = computerId.trim().takeIf { it.isNotEmpty() }?.let { cid ->
                buildJsonObject { put("computer_id", cid) }
            }
            val resp = gateway.dispatch("settings.privacy.overview", payload)
            withContext(mainDispatcher) {
                if (privacyGen.get() != gen) return@withContext
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to load Privacy Router"
                    _state.update {
                        it.copy(privacy = it.privacy.copy(loading = false, loaded = true, error = err))
                    }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsPrivacyOverviewResponseDto>(it) }.getOrNull()
                } ?: SettingsPrivacyOverviewResponseDto()
                _state.update {
                    it.copy(
                        privacy = it.privacy.copy(
                            loading = false,
                            loaded = true,
                            error = null,
                            computerId = decoded.computerId,
                            computerName = decoded.computerName,
                            computers = decoded.computers,
                            overview = decoded.overview,
                            glossaryCount = decoded.glossaryCount,
                            demo = decoded.demo,
                        ),
                    )
                }
            }
        }
    }

    fun updatePrivacyPolicy(
        mode: String? = null,
        localClassifierEnabled: Boolean? = null,
        successToast: String = "",
    ) {
        val cid = _state.value.privacy.computerId
        if (!gateway.isActive || cid.isBlank() || _state.value.privacy.policyBusy) return
        _state.update { it.copy(privacy = it.privacy.copy(policyBusy = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.privacy.updatePolicy",
                buildJsonObject {
                    put("computer_id", cid)
                    if (mode != null) put("mode", mode)
                    if (localClassifierEnabled != null) put("local_classifier_enabled", localClassifierEnabled)
                },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to update Privacy Airlock policy"
                    _state.update { it.copy(privacy = it.privacy.copy(policyBusy = false, error = err)) }
                    return@withContext
                }
                val decoded = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsPrivacyPolicyResultDto>(it) }.getOrNull()
                }
                _state.update { st ->
                    val nextOverview = st.privacy.overview?.let { ov ->
                        if (decoded != null) ov.copy(policy = decoded.policy) else ov
                    }
                    st.copy(
                        privacy = st.privacy.copy(
                            policyBusy = false,
                            error = null,
                            overview = nextOverview,
                        ),
                    )
                }
                if (successToast.isNotBlank()) onShowToast(successToast, false)
            }
        }
    }

    fun submitPrivacyDecision(decisionId: String, choice: String, successToast: String = "") {
        val cid = _state.value.privacy.computerId
        if (!gateway.isActive || cid.isBlank() || decisionId.isBlank() || _state.value.privacy.decisionBusyId != null) {
            return
        }
        _state.update { it.copy(privacy = it.privacy.copy(decisionBusyId = decisionId, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "settings.privacy.decide",
                buildJsonObject {
                    put("computer_id", cid)
                    put("decision_id", decisionId)
                    put("choice", choice)
                },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to submit decision"
                    _state.update { it.copy(privacy = it.privacy.copy(decisionBusyId = null, error = err)) }
                    return@withContext
                }
                _state.update { st ->
                    val nextOverview = st.privacy.overview?.let { ov ->
                        ov.copy(pendingDecisions = ov.pendingDecisions.filterNot { it.decisionId == decisionId })
                    }
                    st.copy(
                        privacy = st.privacy.copy(
                            decisionBusyId = null,
                            error = null,
                            overview = nextOverview,
                        ),
                    )
                }
                if (successToast.isNotBlank()) onShowToast(successToast, false)
            }
        }
    }

    // --- 6. Push Notifications ---

    fun loadPushState() {
        if (!gateway.isActive) {
            _state.update { it.copy(push = it.push.copy(loading = false, loaded = true)) }
            return
        }
        val gen = pushGen.incrementAndGet()
        _state.update { it.copy(push = it.push.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.push.get", null)
            withContext(mainDispatcher) {
                if (pushGen.get() != gen) return@withContext
                applyPushResponse(resp, fallbackError = "Failed to load push settings")
            }
        }
    }

    fun configurePush(
        enabled: Boolean,
        replies: Boolean,
        decisions: Boolean,
        whenActive: Boolean,
        serviceUrl: String,
        manualToken: String = "",
        successToast: String = "",
        onDone: () -> Unit = {},
    ) {
        if (!gateway.isActive || _state.value.push.busy) return
        val hostId = _state.value.push.data.hostId
        val gen = pushGen.incrementAndGet()
        _state.update { it.copy(push = it.push.copy(busy = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "push.configure",
                buildJsonObject {
                    if (hostId.isNotBlank()) put("host_id", hostId)
                    put("enabled", enabled)
                    put("replies", replies)
                    put("decisions", decisions)
                    put("when_active", whenActive)
                    put("service_url", serviceUrl.trim())
                    val trimmedTok = manualToken.trim()
                    if (trimmedTok.isNotEmpty()) put("manual_token", trimmedTok)
                },
            )
            // Always re-read settings.push.get if configure failed so persisted switches/status hints stay synced.
            val refreshResp = if (!resp.ok) gateway.dispatch("settings.push.get", null) else null
            withContext(mainDispatcher) {
                if (pushGen.get() != gen) return@withContext
                if (resp.ok) {
                    applyPushResponse(resp, fallbackError = "Failed to update push settings")
                    if (successToast.isNotBlank()) onShowToast(successToast, false)
                    onRefreshSettingsScope()
                    onDone()
                } else {
                    if (refreshResp != null && refreshResp.ok) {
                        applyPushResponse(refreshResp, fallbackError = "")
                    }
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to configure push"
                    _state.update { it.copy(push = it.push.copy(busy = false, error = err)) }
                    onRefreshSettingsScope()
                }
            }
        }
    }

    fun registerOsPush(successToast: String = "") {
        if (!gateway.isActive || _state.value.push.busy) return
        val gen = pushGen.incrementAndGet()
        _state.update { it.copy(push = it.push.copy(busy = true, error = null)) }
        scope.launch(ioDispatcher) {
            val regResp = gateway.dispatch("push.register", null)
            val stateResp = gateway.dispatch("settings.push.get", null)
            withContext(mainDispatcher) {
                if (pushGen.get() != gen) return@withContext
                if (stateResp.ok) {
                    applyPushResponse(stateResp, fallbackError = "")
                }
                if (!regResp.ok) {
                    val err = regResp.message?.takeIf { it.isNotBlank() } ?: "OS push registration unavailable"
                    _state.update { it.copy(push = it.push.copy(busy = false, error = err)) }
                } else {
                    _state.update { it.copy(push = it.push.copy(busy = false, error = null)) }
                    if (successToast.isNotBlank()) onShowToast(successToast, false)
                }
                onRefreshSettingsScope()
            }
        }
    }

    fun syncPushGrant(successToast: String = "") {
        if (!gateway.isActive || _state.value.push.busy) return
        val gen = pushGen.incrementAndGet()
        _state.update { it.copy(push = it.push.copy(busy = true, error = null)) }
        scope.launch(ioDispatcher) {
            val syncResp = gateway.dispatch("push.syncGrant", null)
            val stateResp = gateway.dispatch("settings.push.get", null)
            withContext(mainDispatcher) {
                if (pushGen.get() != gen) return@withContext
                if (stateResp.ok) {
                    applyPushResponse(stateResp, fallbackError = "")
                }
                if (!syncResp.ok) {
                    val err = syncResp.message?.takeIf { it.isNotBlank() } ?: "Failed to sync push grant"
                    _state.update { it.copy(push = it.push.copy(busy = false, error = err)) }
                } else {
                    _state.update { it.copy(push = it.push.copy(busy = false, error = null)) }
                    if (successToast.isNotBlank()) onShowToast(successToast, false)
                }
                onRefreshSettingsScope()
            }
        }
    }

    fun setPreferredRoute(route: String) {
        val hostId = _state.value.push.data.hostId
        if (!gateway.isActive || hostId.isBlank() || _state.value.push.busy) return
        _state.update {
            it.copy(push = it.push.copy(data = it.push.data.copy(preferredRoute = route), error = null))
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "host.setPreferredRoute",
                buildJsonObject {
                    put("host_id", hostId)
                    put("route", route)
                },
            )
            val refreshed = gateway.dispatch("settings.push.get", null)
            withContext(mainDispatcher) {
                if (refreshed.ok) {
                    applyPushResponse(refreshed, fallbackError = "")
                }
                if (!resp.ok) {
                    val err = resp.message?.takeIf { it.isNotBlank() } ?: "Failed to switch route"
                    _state.update { it.copy(push = it.push.copy(error = err)) }
                }
                onRefreshSettingsScope()
            }
        }
    }

    private fun applyPushResponse(resp: ActionResponseDto, fallbackError: String) {
        if (!resp.ok) {
            val err = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            _state.update {
                it.copy(push = it.push.copy(loading = false, loaded = true, busy = false, error = err))
            }
            return
        }
        val decoded = resp.data?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsPushStateDto>(it) }.getOrNull()
        } ?: SettingsPushStateDto()
        _state.update {
            it.copy(
                push = it.push.copy(
                    loading = false,
                    loaded = true,
                    busy = false,
                    error = null,
                    data = decoded,
                ),
            )
        }
    }

    // --- 7. Companion Sync, Entitlement & Route Diagnostics (Read-Only) ---

    fun loadCompanionStatus() {
        if (!gateway.isActive) {
            _state.update {
                it.copy(
                    companion = it.companion.copy(
                        loading = false,
                        loaded = true,
                        error = null,
                        data = previewSettingsCompanionStatusDto(),
                    ),
                )
            }
            return
        }
        val gen = companionGen.incrementAndGet()
        _state.update { it.copy(companion = it.companion.copy(loading = true, error = null)) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("settings.companion.status", null)
            withContext(mainDispatcher) {
                if (companionGen.get() != gen) return@withContext
                applyCompanionStatusResponse(resp, fallbackError = "Failed to load Companion status")
            }
        }
    }

    fun tryLanUpgrade(
        upgradedToastFormatter: (Int) -> String = { ms -> "Upgraded to LAN Direct ($ms ms)" },
        notAvailableToast: String = "",
    ) {
        if (!gateway.isActive || _state.value.companion.probingLan) return
        val gen = companionGen.incrementAndGet()
        _state.update { it.copy(companion = it.companion.copy(probingLan = true, error = null)) }
        scope.launch(ioDispatcher) {
            val upgradeResp = gateway.dispatch("host.tryLanUpgrade", null)
            val statusResp = gateway.dispatch("settings.companion.status", null)
            withContext(mainDispatcher) {
                if (companionGen.get() != gen) return@withContext
                if (statusResp.ok) {
                    applyCompanionStatusResponse(statusResp, fallbackError = "")
                }
                val result = decodeTryLanUpgradeResult(upgradeResp.data)
                _state.update { it.copy(companion = it.companion.copy(probingLan = false)) }
                if (!upgradeResp.ok) {
                    val err = upgradeResp.message?.takeIf { it.isNotBlank() } ?: "LAN probe failed"
                    _state.update { it.copy(companion = it.companion.copy(error = err)) }
                } else if (result?.upgraded == true) {
                    val ms = result.routeDiagnostics.rttMs.toInt().coerceAtLeast(0)
                    onShowToast(upgradedToastFormatter(ms), false)
                } else if (notAvailableToast.isNotBlank()) {
                    onShowToast(notAvailableToast, false)
                }
                onRefreshSettingsScope()
            }
        }
    }

    private fun applyCompanionStatusResponse(resp: ActionResponseDto, fallbackError: String) {
        if (!resp.ok) {
            val err = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            _state.update {
                it.copy(
                    companion = it.companion.copy(
                        loading = false,
                        loaded = true,
                        probingLan = false,
                        error = err,
                    ),
                )
            }
            return
        }
        val decoded = resp.data?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsCompanionStatusDto>(it) }.getOrNull()
        } ?: SettingsCompanionStatusDto()
        _state.update {
            it.copy(
                companion = it.companion.copy(
                    loading = false,
                    loaded = true,
                    probingLan = false,
                    error = null,
                    data = decoded,
                ),
            )
        }
    }
}
