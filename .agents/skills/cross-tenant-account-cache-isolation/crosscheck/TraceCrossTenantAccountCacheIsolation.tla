---------------- MODULE TraceCrossTenantAccountCacheIsolation ----------------
EXTENDS CrossTenantAccountCacheIsolation, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

BaseKeys == {
  "action",
  "gen", "lastClearGen",
  "cdLegC1A1", "cdLegC1A2", "cdLegC2A2", "cdLoginA1", "cdLoginA2",
  "obsAcct", "obsBaseCred", "obsExec", "obsConfirmed", "obsWrapper", "obsFromGen", "obsToGen",
  "linKind", "linTarget", "linFromGen", "linToGen",
  "opActive", "opKey", "opGen",
  "refreshKey", "refreshGen", "refreshPtrMatch", "refreshVerStale",
  "lkgMemAcct", "lkgMemExec", "lkgMemExpired",
  "lkgDiskAcct", "lkgDiskExec", "lkgDiskExpired",
  "opCount",
  "lastSurface", "lastActionResult", "lastRefreshQuality",
  "lastQueryAcct", "lastServedAcct",
  "lastQueryExec", "lastServedExec", "lastMutatedKey"
}

TraceInit ==
  /\ Init
  /\ i = 1

(*
 * Real-code observable state projection asserted on every logged step.
 * Every variable comes directly from live Go runtime observations
 * (QuotaCooldownTracker.generations, lastAntigravityClear, entries,
 * observedIdentities, switchLineages, antigravityQuotaRead pointer+version
 * checks, AntigravityLKGCache.entries, and live on-disk runtime-catalog-lkg.json
 * reads). Zero synthesized phases, zero silent steps, and exact per-action
 * DOMAIN enforcement on every trace entry.
 *)
StateMatches(e) ==
  /\ gen' = e.gen
  /\ lastClearGen' = e.lastClearGen
  /\ cdState' = [k \in CooldownKeys |->
       IF k = "leg_c1_a1" THEN e.cdLegC1A1
       ELSE IF k = "leg_c1_a2" THEN e.cdLegC1A2
       ELSE IF k = "leg_c2_a2" THEN e.cdLegC2A2
       ELSE IF k = "login_a1" THEN e.cdLoginA1
       ELSE e.cdLoginA2]
  /\ obsAcct' = e.obsAcct
  /\ obsBaseCred' = e.obsBaseCred
  /\ obsExec' = e.obsExec
  /\ obsConfirmed' = e.obsConfirmed
  /\ obsWrapper' = e.obsWrapper
  /\ obsFromGen' = e.obsFromGen
  /\ obsToGen' = e.obsToGen
  /\ linKind' = e.linKind
  /\ linTarget' = e.linTarget
  /\ linFromGen' = e.linFromGen
  /\ linToGen' = e.linToGen
  /\ opActive' = e.opActive
  /\ opKey' = e.opKey
  /\ opGen' = e.opGen
  /\ refreshKey' = e.refreshKey
  /\ refreshGen' = e.refreshGen
  /\ refreshPtrMatch' = e.refreshPtrMatch
  /\ refreshVerStale' = e.refreshVerStale
  /\ lkgMemAcct' = e.lkgMemAcct
  /\ lkgMemExec' = e.lkgMemExec
  /\ lkgMemExpired' = e.lkgMemExpired
  /\ lkgDiskAcct' = e.lkgDiskAcct
  /\ lkgDiskExec' = e.lkgDiskExec
  /\ lkgDiskExpired' = e.lkgDiskExpired
  /\ opCount' = e.opCount
  /\ lastSurface' = e.lastSurface
  /\ lastActionResult' = e.lastActionResult
  /\ lastRefreshQuality' = e.lastRefreshQuality
  /\ lastQueryAcct' = e.lastQueryAcct
  /\ lastServedAcct' = e.lastServedAcct
  /\ lastQueryExec' = e.lastQueryExec
  /\ lastServedExec' = e.lastServedExec
  /\ lastMutatedKey' = e.lastMutatedKey

ActionStep(e) ==
  \/ (e.action = "OpStart"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ OpStartFor(e.key))
  \/ (e.action = "OpFinishRecord429"
        /\ DOMAIN e = BaseKeys
        /\ OpFinishRecord429)
  \/ (e.action = "OpFinishClear"
        /\ DOMAIN e = BaseKeys
        /\ OpFinishClear)
  \/ (e.action = "OpFinishAdoptOnly"
        /\ DOMAIN e = BaseKeys \cup {"exec", "wrapper"}
        /\ e.exec \in Execs
        /\ e.wrapper \in BOOLEAN
        /\ OpFinishAdoptOnlyWith(e.exec, e.wrapper))
  \/ (e.action = "OpFinishAdoptAndRecord"
        /\ DOMAIN e = BaseKeys \cup {"exec", "wrapper"}
        /\ e.exec \in Execs
        /\ e.wrapper \in BOOLEAN
        /\ OpFinishAdoptAndRecordWith(e.exec, e.wrapper))
  \/ (e.action = "DirectRecord429"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ DirectRecord429For(e.key))
  \/ (e.action = "DirectClear"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ DirectClearFor(e.key))
  \/ (e.action = "DirectAdopt"
        /\ DOMAIN e = BaseKeys \cup {"key", "exec", "wrapper"}
        /\ e.key \in LegacyKeys
        /\ e.exec \in Execs
        /\ e.wrapper \in BOOLEAN
        /\ DirectAdoptFor(e.key, e.exec, e.wrapper))
  \/ (e.action = "ClearRuntime"
        /\ DOMAIN e = BaseKeys
        /\ ClearRuntime)
  \/ (e.action = "InvalidateOAuth"
        /\ DOMAIN e = BaseKeys
        /\ InvalidateOAuth)
  \/ (e.action = "CredSwitch"
        /\ DOMAIN e = BaseKeys \cup {"prevCred", "currCred"}
        /\ e.prevCred \in Creds
        /\ e.currCred \in Creds
        /\ e.prevCred /= e.currCred
        /\ CredSwitchFor(e.prevCred, e.currCred))
  \/ (e.action = "ClearExceptAccount"
        /\ DOMAIN e = BaseKeys \cup {"currAcct"}
        /\ e.currAcct \in Accounts
        /\ ClearExceptAccountFor(e.currAcct))
  \/ (e.action = "ExpireCooldown"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ ExpireCooldownFor(e.key))
  \/ (e.action = "CheckActive"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ CheckActiveFor(e.key))
  \/ (e.action = "ConfirmObserved"
        /\ DOMAIN e = BaseKeys \cup {"discAcct"}
        /\ e.discAcct \in Accounts
        /\ ConfirmObservedFor(e.discAcct))
  \/ (e.action = "ResolveObserved"
        /\ DOMAIN e = BaseKeys \cup {"baseCred", "exec", "discAcct", "fileWrapper"}
        /\ e.baseCred \in Creds
        /\ e.exec \in Execs
        /\ e.discAcct \in OptAccounts
        /\ e.fileWrapper \in BOOLEAN
        /\ ResolveObservedFor(e.baseCred, e.exec, e.discAcct, e.fileWrapper))
  \/ (e.action = "BeginRefresh"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ BeginRefreshFor(e.key))
  \/ (e.action = "CompleteRefreshQuota"
        /\ DOMAIN e = BaseKeys \cup {"snapAcct", "inconclusive", "snapFresh", "clearLimit"}
        /\ e.snapAcct \in OptAccounts
        /\ e.inconclusive \in BOOLEAN
        /\ e.snapFresh \in BOOLEAN
        /\ e.clearLimit \in BOOLEAN
        /\ CompleteRefreshQuotaWith(e.snapAcct, e.inconclusive, e.snapFresh, e.clearLimit))
  \/ (e.action = "CompleteRefreshLive"
        /\ DOMAIN e = BaseKeys \cup {"readingValid", "clearLimit"}
        /\ e.readingValid \in BOOLEAN
        /\ e.clearLimit \in BOOLEAN
        /\ CompleteRefreshLiveWith(e.readingValid, e.clearLimit))
  \/ (e.action = "LkgSaveReady"
        /\ DOMAIN e = BaseKeys \cup {"acct", "exec"}
        /\ e.acct \in Accounts
        /\ e.exec \in Execs
        /\ LkgSaveReadyFor(e.acct, e.exec))
  \/ (e.action = "LkgSaveRejected"
        /\ DOMAIN e = BaseKeys
        /\ LkgSaveRejectedFor)
  \/ (e.action = "LkgExpire"
        /\ DOMAIN e = BaseKeys
        /\ LkgExpire)
  \/ (e.action = "LkgInvalidate"
        /\ DOMAIN e = BaseKeys
        /\ LkgInvalidate)
  \/ (e.action = "LkgLookupFallback"
        /\ DOMAIN e = BaseKeys \cup {"queryAcct", "queryExec"}
        /\ e.queryAcct \in Accounts
        /\ e.queryExec \in Execs
        /\ LkgLookupFallbackFor(e.queryAcct, e.queryExec))
  \/ (e.action = "LkgRestartReload"
        /\ DOMAIN e = BaseKeys
        /\ LkgRestartReloadFor)
  \/ (e.action = "Quiescent"
        /\ DOMAIN e = BaseKeys
        /\ Quiescent)

Logged(e) ==
  /\ ActionStep(e)
  /\ StateMatches(e)

(* Zero silent transitions: every step in Trace must match an explicit logged action. *)
Silent == FALSE

TraceNext ==
  \/ (i <= Len(Trace) /\ Logged(Trace[i]) /\ i' = i + 1)
  \/ (i <= Len(Trace) /\ Silent /\ UNCHANGED i)

(*
 * Violating TraceUnfinished (COUNTEREXAMPLE) means TLC found a valid model path
 * reproducing every logged step and observable state projection (AGREES).
 * Exhausting all states without violating TraceUnfinished (PASS) means the real
 * trace is forbidden by CrossTenantAccountCacheIsolation (DISAGREES).
 *)
TraceUnfinished == i <= Len(Trace)

=============================================================================
