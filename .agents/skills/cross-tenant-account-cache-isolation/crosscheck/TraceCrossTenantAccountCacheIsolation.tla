---------------- MODULE TraceCrossTenantAccountCacheIsolation ----------------
EXTENDS CrossTenantAccountCacheIsolation, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

(*
 * Pure live-observable state schema: intentionally omits TLC-only search bound opCount.
 * Every key is projected directly from live Go runtime objects and on-disk LKG reads.
 *)
BaseKeys == {
  "action",
  "gen", "lastClearGen",
  "cdLegC1A1", "cdLegC1A2", "cdLegC2A2", "cdLoginA1", "cdLoginA2",
  "cdSubjLoginA1", "cdSubjLoginA2",
  "obsAcct", "obsBaseCred", "obsHome", "obsExec", "obsSuperseded",
  "obsConfirmed", "obsWrapper", "obsHasLineage", "obsFromGen", "obsToGen",
  "linKind", "linTarget", "linFromGen", "linToGen",
  "opActive", "opKey", "opGen",
  "refreshMode", "refreshReads", "refreshGen",
  "refreshPtrLoginA1", "refreshPtrLoginA2",
  "refreshVerStaleLoginA1", "refreshVerStaleLoginA2",
  "lkgMemAcct", "lkgMemExec", "lkgMemExpired",
  "lkgDiskAcct", "lkgDiskExec", "lkgDiskExpired",
  "lkgFbAcct", "lkgFbExec",
  "lastSurface", "lastActionResult", "lastRefreshQuality",
  "lastQueryAcct", "lastServedAcct",
  "lastQueryCred", "lastQueryHome",
  "lastQueryExec", "lastServedExec", "lastMutatedKey"
}

TraceInit ==
  /\ Init
  /\ i = 1

SeqToSet(seq) == {seq[k] : k \in 1..Len(seq)}

StateMatches(e) ==
  /\ gen' = e.gen
  /\ lastClearGen' = e.lastClearGen
  /\ cdState' = [k \in CooldownKeys |->
       IF k = "leg_c1_a1" THEN e.cdLegC1A1
       ELSE IF k = "leg_c1_a2" THEN e.cdLegC1A2
       ELSE IF k = "leg_c2_a2" THEN e.cdLegC2A2
       ELSE IF k = "login_a1" THEN e.cdLoginA1
       ELSE e.cdLoginA2]
  /\ cdSubj' = [lk \in LoginKeys |->
       IF lk = "login_a1" THEN e.cdSubjLoginA1 ELSE e.cdSubjLoginA2]
  /\ obsAcct' = e.obsAcct
  /\ obsBaseCred' = e.obsBaseCred
  /\ obsHome' = e.obsHome
  /\ obsExec' = e.obsExec
  /\ obsSuperseded' = e.obsSuperseded
  /\ obsConfirmed' = e.obsConfirmed
  /\ obsWrapper' = e.obsWrapper
  /\ obsHasLineage' = e.obsHasLineage
  /\ obsFromGen' = e.obsFromGen
  /\ obsToGen' = e.obsToGen
  /\ linKind' = e.linKind
  /\ linTarget' = e.linTarget
  /\ linFromGen' = e.linFromGen
  /\ linToGen' = e.linToGen
  /\ opActive' = e.opActive
  /\ opKey' = e.opKey
  /\ opGen' = e.opGen
  /\ refreshMode' = e.refreshMode
  /\ refreshReads' = SeqToSet(e.refreshReads)
  /\ refreshGen' = e.refreshGen
  /\ refreshPtr' = [lk \in LoginKeys |->
       IF lk = "login_a1" THEN e.refreshPtrLoginA1 ELSE e.refreshPtrLoginA2]
  /\ refreshVerStale' = [lk \in LoginKeys |->
       IF lk = "login_a1" THEN e.refreshVerStaleLoginA1 ELSE e.refreshVerStaleLoginA2]
  /\ lkgMemAcct' = e.lkgMemAcct
  /\ lkgMemExec' = e.lkgMemExec
  /\ lkgMemExpired' = e.lkgMemExpired
  /\ lkgDiskAcct' = e.lkgDiskAcct
  /\ lkgDiskExec' = e.lkgDiskExec
  /\ lkgDiskExpired' = e.lkgDiskExpired
  /\ lkgFbAcct' = e.lkgFbAcct
  /\ lkgFbExec' = e.lkgFbExec
  /\ lastSurface' = e.lastSurface
  /\ lastActionResult' = e.lastActionResult
  /\ lastRefreshQuality' = e.lastRefreshQuality
  /\ lastQueryAcct' = e.lastQueryAcct
  /\ lastServedAcct' = e.lastServedAcct
  /\ lastQueryCred' = e.lastQueryCred
  /\ lastQueryHome' = e.lastQueryHome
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
        /\ DOMAIN e = BaseKeys \cup {"baseCred", "home", "exec", "wrapper", "superseded"}
        /\ e.baseCred \in Creds /\ e.home \in Homes /\ e.exec \in Execs
        /\ e.wrapper \in BOOLEAN /\ e.superseded \in (DiscHashes \ {KeyAcct(opKey)})
        /\ OpFinishAdoptOnlyWith(e.baseCred, e.home, e.exec, e.wrapper, e.superseded))
  \/ (e.action = "OpFinishAdoptAndRecord"
        /\ DOMAIN e = BaseKeys \cup {"baseCred", "home", "exec", "wrapper", "superseded"}
        /\ e.baseCred \in Creds /\ e.home \in Homes /\ e.exec \in Execs
        /\ e.wrapper \in BOOLEAN /\ e.superseded \in (DiscHashes \ {KeyAcct(opKey)})
        /\ OpFinishAdoptAndRecordWith(e.baseCred, e.home, e.exec, e.wrapper, e.superseded))
  \/ (e.action = "DirectRecord429"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ DirectRecord429For(e.key))
  \/ (e.action = "DirectClear"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in CooldownKeys
        /\ DirectClearFor(e.key))
  \/ (e.action = "DirectAdopt"
        /\ DOMAIN e = BaseKeys \cup {"key", "home", "exec", "wrapper", "superseded"}
        /\ e.key \in LegacyKeys /\ e.home \in Homes /\ e.exec \in Execs
        /\ e.wrapper \in BOOLEAN /\ e.superseded \in (DiscHashes \ {KeyAcct(e.key)})
        /\ DirectAdoptFor(e.key, e.home, e.exec, e.wrapper, e.superseded))
  \/ (e.action = "ConfirmWrapper"
        /\ DOMAIN e = BaseKeys \cup {"baseCred", "home", "exec", "acct"}
        /\ e.baseCred \in Creds /\ e.home \in Homes /\ e.exec \in Execs /\ e.acct \in Accounts
        /\ ConfirmWrapperFor(e.baseCred, e.home, e.exec, e.acct))
  \/ (e.action = "ClearRuntime"
        /\ DOMAIN e = BaseKeys
        /\ ClearRuntime)
  \/ (e.action = "InvalidateOAuth"
        /\ DOMAIN e = BaseKeys
        /\ InvalidateOAuth)
  \/ (e.action = "CredSwitch"
        /\ DOMAIN e = BaseKeys \cup {"prevCred", "currCred"}
        /\ e.prevCred \in Creds /\ e.currCred \in Creds /\ e.prevCred /= e.currCred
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
        /\ DOMAIN e = BaseKeys \cup {"baseCred", "home", "exec", "discAcct", "fileWrapper"}
        /\ e.baseCred \in Creds /\ e.home \in Homes /\ e.exec \in Execs
        /\ e.discAcct \in DiscHashes /\ e.fileWrapper \in BOOLEAN
        /\ ResolveObservedFor(e.baseCred, e.home, e.exec, e.discAcct, e.fileWrapper))
  \/ (e.action = "BeginRefreshQuota"
        /\ DOMAIN e = BaseKeys
        /\ BeginRefreshQuotaOp)
  \/ (e.action = "BeginRefreshLive"
        /\ DOMAIN e = BaseKeys \cup {"key"}
        /\ e.key \in LoginKeys
        /\ BeginRefreshLiveFor(e.key))
  \/ (e.action = "CompleteRefreshQuota"
        /\ DOMAIN e = BaseKeys \cup {"snapAccts", "inconclusive", "snapFresh", "clearLimit"}
        /\ e.snapAccts \in SnapAcctSets /\ e.inconclusive \in BOOLEAN
        /\ e.snapFresh \in BOOLEAN /\ e.clearLimit \in BOOLEAN
        /\ CompleteRefreshQuotaWith(e.snapAccts, e.inconclusive, e.snapFresh, e.clearLimit))
  \/ (e.action = "CompleteRefreshLive"
        /\ DOMAIN e = BaseKeys \cup {"readingValid", "clearLimit"}
        /\ e.readingValid \in BOOLEAN /\ e.clearLimit \in BOOLEAN
        /\ CompleteRefreshLiveWith(e.readingValid, e.clearLimit))
  \/ (e.action = "LkgSaveReady"
        /\ DOMAIN e = BaseKeys \cup {"acct", "exec"}
        /\ e.acct \in Accounts /\ e.exec \in Execs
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
  \/ (e.action = "LkgLookupBegin"
        /\ DOMAIN e = BaseKeys \cup {"queryAcct", "queryExec"}
        /\ e.queryAcct \in Accounts /\ e.queryExec \in Execs
        /\ LkgLookupBeginFor(e.queryAcct, e.queryExec))
  \/ (e.action = "LkgApplyFallbackComplete"
        /\ DOMAIN e = BaseKeys
        /\ LkgApplyFallbackComplete)
  \/ (e.action = "LkgRestartReload"
        /\ DOMAIN e = BaseKeys
        /\ LkgRestartReloadFor)
  \/ (e.action = "Quiescent"
        /\ DOMAIN e = BaseKeys
        /\ QuiescentOp)

Logged(e) ==
  /\ ActionStep(e)
  /\ StateMatches(e)

(* Zero silent transitions: every step in Trace must match an explicit logged action. *)
Silent == FALSE

TraceNext ==
  \/ (i <= Len(Trace) /\ Logged(Trace[i]) /\ i' = i + 1)
  \/ (i <= Len(Trace) /\ Silent /\ UNCHANGED i)

TraceUnfinished == i <= Len(Trace)

=============================================================================
