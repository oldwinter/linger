---------------- MODULE CrossTenantAccountCacheIsolation ----------------
EXTENDS Integers

CONSTANTS MaxOps, MaxGen

Accounts == {"a1", "a2"}
OptAccounts == {"none", "a1", "a2"}
DiscHashes == {"none", "a1", "a2", "a3"}
Creds == {"c1", "c2"}
OptCreds == {"none", "c1", "c2"}
Homes == {"h1", "h2"}
OptHomes == {"none", "h1", "h2"}
Execs == {"e1", "e2"}
OptExecs == {"none", "e1", "e2"}
LegacyKeys == {"leg_c1_a1", "leg_c1_a2", "leg_c2_a2"}
LoginKeys == {"login_a1", "login_a2"}
CooldownKeys == LegacyKeys \cup LoginKeys
OptCooldownKeys == {"none"} \cup CooldownKeys
CooldownStates == {"empty", "live", "expired"}
LineageKinds == {"none", "auth", "acct"}
LineageTargets == {"none"} \cup Creds \cup Accounts
RefreshModes == {"none", "quota", "live"}
SnapAcctSets == {"none", "a1", "a2", "both"}
Surfaces == {"none", "cooldown", "observed", "refresh", "lkg"}
RefreshQualities == {"none", "valid", "inconclusive", "stale_or_invalid"}
ActionResults == {
  "none", "applied", "rejected", "hit", "miss", "conflict", "confirmed", "cleared",
  "updated", "saved", "ignored", "reloaded", "served_current", "served_post_invalidation"
}

VARIABLES
  gen, lastClearGen, cdState, cdSubj,
  obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded,
  obsConfirmed, obsWrapper, obsHasLineage, obsFromGen, obsToGen,
  linKind, linTarget, linFromGen, linToGen, opActive, opKey, opGen,
  refreshMode, refreshReads, refreshGen, refreshPtr, refreshVerStale,
  lkgMemAcct, lkgMemExec, lkgMemExpired, lkgDiskAcct, lkgDiskExec, lkgDiskExpired,
  lkgFbAcct, lkgFbExec, opCount,
  lastSurface, lastActionResult, lastRefreshQuality, lastQueryAcct, lastServedAcct,
  lastQueryCred, lastQueryHome, lastQueryExec, lastServedExec, lastMutatedKey

vars == <<
  gen, lastClearGen, cdState, cdSubj,
  obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded,
  obsConfirmed, obsWrapper, obsHasLineage, obsFromGen, obsToGen,
  linKind, linTarget, linFromGen, linToGen, opActive, opKey, opGen,
  refreshMode, refreshReads, refreshGen, refreshPtr, refreshVerStale,
  lkgMemAcct, lkgMemExec, lkgMemExpired, lkgDiskAcct, lkgDiskExec, lkgDiskExpired,
  lkgFbAcct, lkgFbExec, opCount,
  lastSurface, lastActionResult, lastRefreshQuality, lastQueryAcct, lastServedAcct,
  lastQueryCred, lastQueryHome, lastQueryExec, lastServedExec, lastMutatedKey
>>

trackerGenVars == <<gen, lastClearGen>>
cdVars == <<cdState, cdSubj>>
obsVars == <<obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded, obsConfirmed, obsWrapper, obsHasLineage, obsFromGen, obsToGen>>
linVars == <<linKind, linTarget, linFromGen, linToGen>>
opVars == <<opActive, opKey, opGen>>
refreshVars == <<refreshMode, refreshReads, refreshGen, refreshPtr, refreshVerStale>>
lkgDiskVars == <<lkgDiskAcct, lkgDiskExec, lkgDiskExpired>>
lkgVars == <<lkgMemAcct, lkgMemExec, lkgMemExpired, lkgDiskAcct, lkgDiskExec, lkgDiskExpired>>
lkgFbVars == <<lkgFbAcct, lkgFbExec>>
CoreView == <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgVars, lkgFbVars, opCount>>
witnessVars == <<lastSurface, lastActionResult, lastRefreshQuality, lastQueryAcct, lastServedAcct, lastQueryCred, lastQueryHome, lastQueryExec, lastServedExec, lastMutatedKey>>

lkgLookupActive == lkgFbAcct /= "none"
Idle == ~opActive /\ refreshMode = "none" /\ ~lkgLookupActive
OtherAccount(a) == IF a = "a1" THEN "a2" ELSE "a1"

KeyAuth(k) ==
  IF k \in {"leg_c1_a1", "leg_c1_a2"} THEN "c1"
  ELSE IF k = "leg_c2_a2" THEN "c2"
  ELSE "none"

KeyAcct(k) ==
  IF k \in {"leg_c1_a1", "login_a1"} THEN "a1"
  ELSE IF k \in {"leg_c1_a2", "leg_c2_a2", "login_a2"} THEN "a2"
  ELSE "none"

IsLoginKey(k) == k \in LoginKeys

(* Mirrors acceptsLoginLimitLocked (quota_cooldown.go:28-30). *)
AcceptsLoginLimit(k, expectedGen) ==
  IsLoginKey(k) /\ expectedGen >= lastClearGen

(* Mirrors matchesSwitchLineageKeyLocked (quota_cooldown.go:638-653). *)
MatchesSwitchLineageFor(cred, acct, expectedGen) ==
  /\ linKind /= "none"
  /\ gen = linToGen
  /\ expectedGen >= linFromGen
  /\ expectedGen < linToGen
  /\ \/ (linKind = "auth" /\ cred = linTarget)
     \/ (linKind = "acct" /\ acct = linTarget)

MatchesSwitchLineageKey(k, expectedGen) ==
  MatchesSwitchLineageFor(KeyAuth(k), KeyAcct(k), expectedGen)

(* Mirrors matchesAdoptionLineageKeyLocked (quota_cooldown.go:655-665). *)
MatchesAdoptionLineageKey(k, expectedGen) ==
  /\ obsAcct /= "none"
  /\ obsHasLineage
  /\ obsHome = "h1"
  /\ gen = obsToGen
  /\ expectedGen = obsFromGen
  /\ ~IsLoginKey(k)
  /\ KeyAuth(k) = obsBaseCred
  /\ KeyAcct(k) = obsAcct

(* Mirrors matchesAdoptionLineageLocked (quota_cooldown.go:667-680). *)
MatchesAdoptionLineageScope(cred, home, acct, k, expectedGen) ==
  /\ obsAcct /= "none"
  /\ obsHasLineage
  /\ home = "h1"
  /\ gen = obsToGen
  /\ expectedGen = obsFromGen
  /\ obsBaseCred = cred /\ obsHome = home /\ obsAcct = acct
  /\ ~IsLoginKey(k) /\ KeyAuth(k) = cred /\ KeyAcct(k) = acct

(* Mirrors setObservedIdentityLocked alias chaining (quota_cooldown.go:614-621). *)
ChainedSuperseded(cred, home, exec, sup) ==
  IF obsAcct /= "none" /\ obsConfirmed /\ obsBaseCred = cred /\ obsHome = home /\
     (obsExec = "none" \/ exec = "none" \/ obsExec = exec) /\ sup = obsSuperseded
  THEN obsAcct
  ELSE sup

(* Multi-entry refresh pointer & version tracking over LoginKeys (antigravity_quota.go:255-336). *)
RefreshPtrAfterRecord(k) ==
  [lk \in LoginKeys |->
    IF lk = k /\ cdState[lk] /= "live" THEN FALSE ELSE refreshPtr[lk]]

RefreshVerStaleAfterRecord(k) ==
  [lk \in LoginKeys |->
    IF lk = k THEN
      IF cdState[lk] = "live" /\ refreshPtr[lk] THEN TRUE ELSE FALSE
    ELSE refreshVerStale[lk]]

RefreshPtrAfterDelete(k) ==
  [lk \in LoginKeys |-> IF lk = k THEN FALSE ELSE refreshPtr[lk]]

RefreshVerStaleAfterDelete(k) ==
  [lk \in LoginKeys |-> IF lk = k THEN FALSE ELSE refreshVerStale[lk]]

RefreshPtrAllFalse == [lk \in LoginKeys |-> FALSE]
RefreshVerAllFalse == [lk \in LoginKeys |-> FALSE]

(* Subject eligibility updates mirroring quotaSubject + recordEntryLocked (antigravity_quota.go:26-37, quota_cooldown.go:253). *)
SubjAfterRecord(k, hasSubj) ==
  [lk \in LoginKeys |->
    IF lk = k THEN
      IF cdState[lk] /= "live" THEN hasSubj
      ELSE (cdSubj[lk] /\ hasSubj)
    ELSE cdSubj[lk]]

SubjAfterDelete(k) ==
  [lk \in LoginKeys |-> IF lk = k THEN FALSE ELSE cdSubj[lk]]

SubjAllFalse == [lk \in LoginKeys |-> FALSE]

ClearObs ==
  /\ obsAcct' = "none" /\ obsBaseCred' = "none" /\ obsHome' = "none"
  /\ obsExec' = "none" /\ obsSuperseded' = "none"
  /\ obsConfirmed' = FALSE /\ obsWrapper' = FALSE /\ obsHasLineage' = FALSE
  /\ obsFromGen' = 0 /\ obsToGen' = 0

ClearLin ==
  /\ linKind' = "none" /\ linTarget' = "none"
  /\ linFromGen' = 0 /\ linToGen' = 0

ClearOp ==
  /\ opActive' = FALSE /\ opKey' = "none" /\ opGen' = 0

ClearRefresh ==
  /\ refreshMode' = "none" /\ refreshReads' = {} /\ refreshGen' = 0
  /\ refreshPtr' = RefreshPtrAllFalse /\ refreshVerStale' = RefreshVerAllFalse

SetWitnessFull(surf, res, qual, qAcct, sAcct, qCred, qHome, qExec, sExec, mKey) ==
  /\ lastSurface' = surf /\ lastActionResult' = res /\ lastRefreshQuality' = qual
  /\ lastQueryAcct' = qAcct /\ lastServedAcct' = sAcct
  /\ lastQueryCred' = qCred /\ lastQueryHome' = qHome
  /\ lastQueryExec' = qExec /\ lastServedExec' = sExec
  /\ lastMutatedKey' = mKey

SetWitness(surf, res, qual, qAcct, sAcct, qExec, sExec, mKey) ==
  SetWitnessFull(surf, res, qual, qAcct, sAcct, "none", "none", qExec, sExec, mKey)

ClearWitnesses ==
  SetWitness("none", "none", "none", "none", "none", "none", "none", "none")

TypeOK ==
  /\ gen \in 0..MaxGen /\ lastClearGen \in 0..MaxGen /\ lastClearGen <= gen
  /\ cdState \in [CooldownKeys -> CooldownStates]
  /\ cdSubj \in [LoginKeys -> BOOLEAN]
  /\ \A lk \in LoginKeys : cdState[lk] = "empty" => ~cdSubj[lk]
  /\ obsAcct \in OptAccounts /\ obsBaseCred \in OptCreds
  /\ obsHome \in OptHomes /\ obsExec \in OptExecs /\ obsSuperseded \in DiscHashes
  /\ obsConfirmed \in BOOLEAN /\ obsWrapper \in BOOLEAN /\ obsHasLineage \in BOOLEAN
  /\ obsFromGen \in 0..MaxGen /\ obsToGen \in 0..MaxGen
  /\ (obsAcct = "none") <=>
       (obsBaseCred = "none" /\ obsHome = "none" /\ obsExec = "none" /\ obsSuperseded = "none" /\
        ~obsConfirmed /\ ~obsWrapper /\ ~obsHasLineage /\ obsFromGen = 0 /\ obsToGen = 0)
  /\ (obsAcct /= "none") => (obsBaseCred \in Creds /\ obsHome \in Homes /\ obsExec \in Execs)
  /\ (obsAcct /= "none" /\ obsHasLineage) => (obsFromGen < obsToGen /\ obsToGen <= gen)
  /\ (obsAcct /= "none" /\ ~obsHasLineage) => (obsFromGen = 0 /\ obsToGen <= gen /\ obsWrapper /\ obsConfirmed)
  /\ linKind \in LineageKinds /\ linTarget \in LineageTargets
  /\ linFromGen \in 0..MaxGen /\ linToGen \in 0..MaxGen
  /\ (linKind = "none") <=> (linTarget = "none" /\ linFromGen = 0 /\ linToGen = 0)
  /\ (linKind = "auth") => (linTarget \in Creds /\ linFromGen < linToGen /\ linToGen <= gen)
  /\ (linKind = "acct") => (linTarget \in Accounts /\ linFromGen < linToGen /\ linToGen <= gen)
  /\ opActive \in BOOLEAN /\ opKey \in OptCooldownKeys /\ opGen \in 0..MaxGen
  /\ (~opActive) <=> (opKey = "none" /\ opGen = 0)
  /\ opActive => (opKey \in CooldownKeys /\ opGen <= gen)
  /\ refreshMode \in RefreshModes /\ refreshReads \subseteq LoginKeys /\ refreshGen \in 0..MaxGen
  /\ refreshPtr \in [LoginKeys -> BOOLEAN] /\ refreshVerStale \in [LoginKeys -> BOOLEAN]
  /\ (refreshMode = "none") <=> (refreshReads = {})
  /\ (refreshMode = "none") => (refreshGen = 0 /\ refreshPtr = RefreshPtrAllFalse /\ refreshVerStale = RefreshVerAllFalse)
  /\ (refreshMode /= "none") =>
       /\ refreshGen <= gen
       /\ \A lk \in LoginKeys :
            /\ (lk \notin refreshReads => (~refreshPtr[lk] /\ ~refreshVerStale[lk]))
            /\ (refreshVerStale[lk] => refreshPtr[lk])
  /\ lkgMemAcct \in OptAccounts /\ lkgMemExec \in OptExecs /\ lkgMemExpired \in BOOLEAN
  /\ (lkgMemAcct = "none") <=> (lkgMemExec = "none" /\ ~lkgMemExpired)
  /\ lkgDiskAcct \in OptAccounts /\ lkgDiskExec \in OptExecs /\ lkgDiskExpired \in BOOLEAN
  /\ (lkgDiskAcct = "none") <=> (lkgDiskExec = "none" /\ ~lkgDiskExpired)
  /\ lkgFbAcct \in OptAccounts /\ lkgFbExec \in OptExecs
  /\ (lkgFbAcct = "none") <=> (lkgFbExec = "none")
  /\ opCount \in 0..MaxOps
  /\ lastSurface \in Surfaces /\ lastActionResult \in ActionResults
  /\ lastRefreshQuality \in RefreshQualities
  /\ lastQueryAcct \in DiscHashes /\ lastServedAcct \in DiscHashes
  /\ lastQueryCred \in OptCreds /\ lastQueryHome \in OptHomes
  /\ lastQueryExec \in OptExecs /\ lastServedExec \in OptExecs
  /\ lastMutatedKey \in OptCooldownKeys

Init ==
  /\ gen = 0 /\ lastClearGen = 0
  /\ cdState = [k \in CooldownKeys |-> "empty"]
  /\ cdSubj = SubjAllFalse
  /\ obsAcct = "none" /\ obsBaseCred = "none" /\ obsHome = "none"
  /\ obsExec = "none" /\ obsSuperseded = "none"
  /\ obsConfirmed = FALSE /\ obsWrapper = FALSE /\ obsHasLineage = FALSE
  /\ obsFromGen = 0 /\ obsToGen = 0
  /\ linKind = "none" /\ linTarget = "none" /\ linFromGen = 0 /\ linToGen = 0
  /\ opActive = FALSE /\ opKey = "none" /\ opGen = 0
  /\ refreshMode = "none" /\ refreshReads = {} /\ refreshGen = 0
  /\ refreshPtr = RefreshPtrAllFalse /\ refreshVerStale = RefreshVerAllFalse
  /\ lkgMemAcct = "none" /\ lkgMemExec = "none" /\ lkgMemExpired = FALSE
  /\ lkgDiskAcct = "none" /\ lkgDiskExec = "none" /\ lkgDiskExpired = FALSE
  /\ lkgFbAcct = "none" /\ lkgFbExec = "none"
  /\ opCount = 0
  /\ lastSurface = "none" /\ lastActionResult = "none" /\ lastRefreshQuality = "none"
  /\ lastQueryAcct = "none" /\ lastServedAcct = "none"
  /\ lastQueryCred = "none" /\ lastQueryHome = "none"
  /\ lastQueryExec = "none" /\ lastServedExec = "none" /\ lastMutatedKey = "none"

(* ---- 1. In-Flight Operation Start & Deferred Generation-Fenced Completions ---- *)

(* Captures pinnedOperationIdentity.quotaGeneration at operation start (antigravity_identity.go:275,326). *)
OpStartFor(k) ==
  /\ opCount < MaxOps /\ ~opActive /\ k \in CooldownKeys
  /\ opActive' = TRUE /\ opKey' = k /\ opGen' = gen
  /\ opCount' = opCount + 1
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, refreshVars, lkgVars, lkgFbVars>>

OpStart ==
  /\ opCount < MaxOps /\ ~opActive
  /\ \E k \in CooldownKeys : OpStartFor(k)

(* Deferred 429 via RecordIfGeneration (quota_cooldown.go:196-222); only non-adopted login keys carry quotaSubject. *)
OpFinishRecord429 ==
  /\ opActive
  /\ LET allowed ==
       \/ opGen = gen
       \/ AcceptsLoginLimit(opKey, opGen)
       \/ MatchesAdoptionLineageKey(opKey, opGen)
       \/ MatchesSwitchLineageKey(opKey, opGen)
     IN
       IF allowed THEN
         /\ cdState' = [cdState EXCEPT ![opKey] = "live"]
         /\ cdSubj' = SubjAfterRecord(opKey, IsLoginKey(opKey))
         /\ refreshPtr' = RefreshPtrAfterRecord(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterRecord(opKey)
         /\ SetWitness("cooldown", "applied", "none", KeyAcct(opKey), KeyAcct(opKey), "none", "none", opKey)
       ELSE
         /\ UNCHANGED <<cdVars, refreshPtr, refreshVerStale>>
         /\ SetWitness("cooldown", "rejected", "none", KeyAcct(opKey), "none", "none", "none", "none")
  /\ ClearOp
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars, opCount>>

(* Deferred success via ClearIfGeneration (quota_cooldown.go:327-352). *)
OpFinishClear ==
  /\ opActive
  /\ LET allowed ==
       /\ cdState[opKey] /= "empty"
       /\ (opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen))
     IN
       IF allowed THEN
         /\ cdState' = [cdState EXCEPT ![opKey] = "empty"]
         /\ cdSubj' = SubjAfterDelete(opKey)
         /\ refreshPtr' = RefreshPtrAfterDelete(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterDelete(opKey)
         /\ SetWitness("cooldown", "cleared", "none", KeyAcct(opKey), "none", "none", "none", opKey)
       ELSE
         /\ UNCHANGED <<cdVars, refreshPtr, refreshVerStale>>
         /\ SetWitness("cooldown", "rejected", "none", KeyAcct(opKey), "none", "none", "none", "none")
  /\ ClearOp
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars, opCount>>

(* Deferred observed-identity adoption without 429 on BOTH legacy & login operations
   (antigravity_identity.go:599-600,632-644; quota_cooldown.go:720-750). *)
OpFinishAdoptOnlyWith(baseCred, home, exec, wrapper, superseded) ==
  /\ opCount < MaxOps /\ opActive /\ baseCred \in Creds /\ home \in Homes /\ exec \in Execs
  /\ wrapper \in BOOLEAN /\ superseded \in (DiscHashes \ {KeyAcct(opKey)})
  /\ (~IsLoginKey(opKey) => baseCred = KeyAuth(opKey))
  /\ LET acct == KeyAcct(opKey)
         allowed == (opGen = gen \/ MatchesSwitchLineageFor(baseCred, acct, opGen))
     IN
       IF allowed /\ gen < MaxGen THEN
         /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
         /\ cdState' = [k \in CooldownKeys |-> IF IsLoginKey(k) THEN cdState[k] ELSE "empty"]
         /\ cdSubj' = cdSubj
         /\ obsAcct' = acct /\ obsBaseCred' = baseCred /\ obsHome' = home /\ obsExec' = exec
         /\ obsSuperseded' = ChainedSuperseded(baseCred, home, exec, superseded)
         /\ obsConfirmed' = FALSE /\ obsWrapper' = wrapper /\ obsHasLineage' = TRUE
         /\ obsFromGen' = opGen /\ obsToGen' = gen + 1
         /\ SetWitness("observed", "applied", "none", superseded, acct, exec, exec, "none")
       ELSE
         /\ ~allowed
         /\ UNCHANGED <<trackerGenVars, cdVars, obsVars>>
         /\ SetWitness("observed", "rejected", "none", superseded, "none", exec, "none", "none")
  /\ opCount' = opCount + 1
  /\ ClearOp
  /\ UNCHANGED <<linVars, refreshVars, lkgVars, lkgFbVars>>

OpFinishAdoptOnly ==
  /\ opCount < MaxOps /\ opActive
  /\ \E baseCred \in (IF IsLoginKey(opKey) THEN Creds ELSE {KeyAuth(opKey)}),
        home \in Homes, exec \in Execs, wrapper \in BOOLEAN, superseded \in (DiscHashes \ {KeyAcct(opKey)}) :
       OpFinishAdoptOnlyWith(baseCred, home, exec, wrapper, superseded)

(* Deferred observed-identity adoption + 429 record on BOTH legacy & login operations
   (antigravity_identity.go:658-678; quota_cooldown.go:764-805).
   Note: shouldAdoptObserved == true forces event.antigravitySubject = "" (antigravity_identity.go:658). *)
OpFinishAdoptAndRecordWith(baseCred, home, exec, wrapper, superseded) ==
  /\ opCount < MaxOps /\ opActive /\ baseCred \in Creds /\ home \in Homes /\ exec \in Execs
  /\ wrapper \in BOOLEAN /\ superseded \in (DiscHashes \ {KeyAcct(opKey)})
  /\ (~IsLoginKey(opKey) => baseCred = KeyAuth(opKey))
  /\ LET acct == KeyAcct(opKey)
         mergeOnly ==
           /\ opGen /= gen
           /\ (AcceptsLoginLimit(opKey, opGen) \/ MatchesAdoptionLineageScope(baseCred, home, acct, opKey, opGen))
         adoptAndWrite ==
           /\ (opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen))
     IN
       IF mergeOnly THEN
         /\ cdState' = [cdState EXCEPT ![opKey] = "live"]
         /\ cdSubj' = SubjAfterRecord(opKey, FALSE)
         /\ refreshPtr' = RefreshPtrAfterRecord(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterRecord(opKey)
         /\ UNCHANGED <<trackerGenVars, obsVars>>
         /\ SetWitness("cooldown", "applied", "none", acct, acct, exec, "none", opKey)
       ELSE IF adoptAndWrite /\ gen < MaxGen THEN
         /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
         /\ cdState' = [k \in CooldownKeys |-> IF k = opKey THEN "live" ELSE IF IsLoginKey(k) THEN cdState[k] ELSE "empty"]
         /\ cdSubj' = SubjAfterRecord(opKey, FALSE)
         /\ obsAcct' = acct /\ obsBaseCred' = baseCred /\ obsHome' = home /\ obsExec' = exec
         /\ obsSuperseded' = ChainedSuperseded(baseCred, home, exec, superseded)
         /\ obsConfirmed' = FALSE /\ obsWrapper' = wrapper /\ obsHasLineage' = TRUE
         /\ obsFromGen' = opGen /\ obsToGen' = gen + 1
         /\ refreshPtr' = RefreshPtrAfterRecord(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterRecord(opKey)
         /\ SetWitness("cooldown", "applied", "none", acct, acct, exec, exec, opKey)
       ELSE
         /\ ~mergeOnly /\ ~adoptAndWrite
         /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, refreshPtr, refreshVerStale>>
         /\ SetWitness("cooldown", "rejected", "none", acct, "none", exec, "none", "none")
  /\ opCount' = opCount + 1
  /\ ClearOp
  /\ UNCHANGED <<linVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars>>

OpFinishAdoptAndRecord ==
  /\ opCount < MaxOps /\ opActive
  /\ \E baseCred \in (IF IsLoginKey(opKey) THEN Creds ELSE {KeyAuth(opKey)}),
        home \in Homes, exec \in Execs, wrapper \in BOOLEAN, superseded \in (DiscHashes \ {KeyAcct(opKey)}) :
       OpFinishAdoptAndRecordWith(baseCred, home, exec, wrapper, superseded)

(* ---- 2. Synchronous Concurrent Cooldown & Wrapper Observations ---- *)

DirectRecord429For(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys
  /\ cdState' = [cdState EXCEPT ![k] = "live"]
  /\ cdSubj' = SubjAfterRecord(k, IsLoginKey(k))
  /\ refreshPtr' = RefreshPtrAfterRecord(k)
  /\ refreshVerStale' = RefreshVerStaleAfterRecord(k)
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "applied", "none", KeyAcct(k), KeyAcct(k), "none", "none", k)
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars>>

DirectRecord429 ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys : DirectRecord429For(k)

DirectClearFor(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys /\ cdState[k] /= "empty"
  /\ cdState' = [cdState EXCEPT ![k] = "empty"]
  /\ cdSubj' = SubjAfterDelete(k)
  /\ refreshPtr' = RefreshPtrAfterDelete(k)
  /\ refreshVerStale' = RefreshVerStaleAfterDelete(k)
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", KeyAcct(k), "none", "none", "none", k)
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars>>

DirectClear ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys : DirectClearFor(k)

(* Concurrent caller at current generation adopts an observed identity (quota_cooldown.go:720-750). *)
DirectAdoptFor(k, home, exec, wrapper, superseded) ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ k \in LegacyKeys /\ home \in Homes /\ exec \in Execs /\ wrapper \in BOOLEAN /\ superseded \in (DiscHashes \ {KeyAcct(k)})
  /\ LET cred == KeyAuth(k)
         acct == KeyAcct(k)
     IN
       /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
       /\ cdState' = [ck \in CooldownKeys |-> IF IsLoginKey(ck) THEN cdState[ck] ELSE "empty"]
       /\ cdSubj' = cdSubj
       /\ obsAcct' = acct /\ obsBaseCred' = cred /\ obsHome' = home /\ obsExec' = exec
       /\ obsSuperseded' = ChainedSuperseded(cred, home, exec, superseded)
       /\ obsConfirmed' = FALSE /\ obsWrapper' = wrapper /\ obsHasLineage' = TRUE
       /\ obsFromGen' = gen /\ obsToGen' = gen + 1
       /\ opCount' = opCount + 1
       /\ SetWitness("observed", "applied", "none", superseded, acct, exec, exec, "none")
  /\ UNCHANGED <<linVars, opVars, refreshVars, lkgVars, lkgFbVars>>

DirectAdopt ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ \E k \in LegacyKeys :
       \E home \in Homes, exec \in Execs, wrapper \in BOOLEAN, superseded \in (DiscHashes \ {KeyAcct(k)}) :
         DirectAdoptFor(k, home, exec, wrapper, superseded)

(* Wrapper starts on discovered account without advancing generation or creating adoption lineage
   (quota_cooldown.go:546-567: confirmWrapperIdentity). *)
ConfirmWrapperFor(baseCred, home, exec, acct) ==
  /\ opCount < MaxOps /\ baseCred \in Creds /\ home \in Homes /\ exec \in Execs /\ acct \in Accounts
  /\ IF obsAcct = acct /\ obsExec = exec THEN
       /\ obsWrapper' = TRUE /\ obsConfirmed' = TRUE
       /\ UNCHANGED <<obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded, obsHasLineage, obsFromGen, obsToGen>>
     ELSE
       /\ obsAcct' = acct /\ obsBaseCred' = baseCred /\ obsHome' = home /\ obsExec' = exec
       /\ obsSuperseded' = "none" /\ obsConfirmed' = TRUE /\ obsWrapper' = TRUE
       /\ obsHasLineage' = FALSE /\ obsFromGen' = 0 /\ obsToGen' = 0
  /\ opCount' = opCount + 1
  /\ SetWitness("observed", "confirmed", "none", acct, acct, exec, exec, "none")
  /\ UNCHANGED <<trackerGenVars, cdVars, linVars, opVars, refreshVars, lkgVars, lkgFbVars>>

ConfirmWrapper ==
  /\ opCount < MaxOps /\ (obsAcct = "none" \/ obsHasLineage)
  /\ ConfirmWrapperFor("c1", "h1", "e1", "a1")

(* ---- 3. Account Switch, Credential Switch, OAuth Refresh, & Logout Clear ---- *)

(* Full logout / runtime reset: ClearRuntime("antigravity") (quota_cooldown.go:359-386). *)
ClearRuntime ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ gen' = gen + 1 /\ lastClearGen' = gen + 1
  /\ cdState' = [k \in CooldownKeys |-> "empty"]
  /\ cdSubj' = SubjAllFalse
  /\ ClearObs /\ ClearLin
  /\ refreshPtr' = RefreshPtrAllFalse /\ refreshVerStale' = RefreshVerAllFalse
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars>>

(* OAuth refresh: InvalidateAntigravityOAuth() preserves independent login limits (quota_cooldown.go:364-386). *)
InvalidateOAuth ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [k \in CooldownKeys |-> IF IsLoginKey(k) THEN cdState[k] ELSE "empty"]
  /\ cdSubj' = cdSubj
  /\ ClearObs /\ ClearLin
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshVars, lkgVars, lkgFbVars>>

(* Credential switch: ClearRuntimeForCredentialSwitch (quota_cooldown.go:420-482). *)
CredSwitchFor(prevCred, currCred) ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ prevCred \in Creds /\ currCred \in Creds /\ prevCred /= currCred
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [k \in CooldownKeys |-> IF KeyAuth(k) = prevCred THEN "empty" ELSE cdState[k]]
  /\ cdSubj' = cdSubj
  /\ IF obsAcct /= "none" /\ obsBaseCred = currCred THEN
       /\ obsToGen' = gen + 1
       /\ UNCHANGED <<obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded, obsConfirmed, obsWrapper, obsHasLineage, obsFromGen>>
     ELSE IF obsAcct /= "none" /\ (obsBaseCred /= prevCred \/ (obsWrapper /\ obsExec /= "none")) THEN
       UNCHANGED obsVars
     ELSE
       ClearObs
  /\ linKind' = "auth" /\ linTarget' = currCred
  /\ linFromGen' = IF linKind = "auth" /\ linToGen = gen /\ linTarget = currCred THEN linFromGen ELSE gen
  /\ linToGen' = gen + 1
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshVars, lkgVars, lkgFbVars>>

CredSwitch ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ \E prevCred \in Creds, currCred \in Creds :
       prevCred /= currCred /\ CredSwitchFor(prevCred, currCred)

(* Account switch: ClearRuntimeExceptAccount (quota_cooldown.go:486-541). *)
ClearExceptAccountFor(currAcct) ==
  /\ opCount < MaxOps /\ gen < MaxGen /\ currAcct \in Accounts
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [k \in CooldownKeys |-> IF ~IsLoginKey(k) /\ KeyAcct(k) /= currAcct THEN "empty" ELSE cdState[k]]
  /\ cdSubj' = cdSubj
  /\ IF obsAcct = currAcct THEN
       /\ obsToGen' = gen + 1
       /\ UNCHANGED <<obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded, obsConfirmed, obsWrapper, obsHasLineage, obsFromGen>>
     ELSE
       ClearObs
  /\ linKind' = "acct" /\ linTarget' = currAcct
  /\ linFromGen' = IF linKind = "acct" /\ linToGen = gen /\ linTarget = currAcct THEN linFromGen ELSE gen
  /\ linToGen' = gen + 1
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", currAcct, "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshVars, lkgVars, lkgFbVars>>

ClearExceptAccount ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ \E currAcct \in Accounts : ClearExceptAccountFor(currAcct)

(* ---- 4. Cooldown Expiry, Lookup, & Observed-Identity Confirmation/Resolution ---- *)

ExpireCooldownFor(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys /\ cdState[k] = "live"
  /\ cdState' = [cdState EXCEPT ![k] = "expired"]
  /\ opCount' = opCount + 1
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdSubj, obsVars, linVars, opVars, refreshVars, lkgVars, lkgFbVars>>

ExpireCooldown ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys : ExpireCooldownFor(k)

(* Cooldown read: Active(k) prunes expired entries on read (quota_cooldown.go:157-185). *)
CheckActiveFor(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys
  /\ IF cdState[k] = "live" THEN
       /\ UNCHANGED <<cdVars, refreshPtr, refreshVerStale>>
       /\ SetWitness("cooldown", "hit", "none", KeyAcct(k), KeyAcct(k), "none", "none", k)
     ELSE IF cdState[k] = "expired" THEN
       /\ cdState' = [cdState EXCEPT ![k] = "empty"]
       /\ cdSubj' = SubjAfterDelete(k)
       /\ refreshPtr' = RefreshPtrAfterDelete(k)
       /\ refreshVerStale' = RefreshVerStaleAfterDelete(k)
       /\ SetWitness("cooldown", "miss", "none", KeyAcct(k), "none", "none", "none", k)
     ELSE
       /\ UNCHANGED <<cdVars, refreshPtr, refreshVerStale>>
       /\ SetWitness("cooldown", "miss", "none", KeyAcct(k), "none", "none", "none", k)
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshMode, refreshReads, refreshGen, lkgVars, lkgFbVars>>

CheckActive ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys :
       (cdState[k] /= "empty" \/ k = "leg_c1_a1") /\ CheckActiveFor(k)

(* Discovery confirms or conflicts with adopted observed identity (quota_cooldown.go:810-867). *)
ConfirmObservedFor(discAcct) ==
  /\ opCount < MaxOps /\ discAcct \in Accounts /\ obsAcct /= "none"
  /\ IF obsAcct = discAcct THEN
       /\ obsConfirmed' = TRUE
       /\ SetWitness("observed", "confirmed", "none", discAcct, obsAcct, "none", obsExec, "none")
     ELSE
       /\ obsConfirmed' = obsConfirmed
       /\ SetWitness("observed", "conflict", "none", discAcct, obsAcct, "none", obsExec, "none")
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, cdVars, obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded,
                 obsWrapper, obsHasLineage, obsFromGen, obsToGen, linVars, opVars, refreshVars, lkgVars, lkgFbVars>>

ConfirmObserved ==
  /\ opCount < MaxOps /\ obsAcct /= "none"
  /\ \E discAcct \in Accounts : ConfirmObservedFor(discAcct)

(* Observed-identity lookup: resolveObservedIdentityForExecutable (quota_cooldown.go:689-718).
   Faithfully enforces home == oldHome, hasAdoptionLineage, sameExecutable, and exact supersededDiscoveryHash. *)
ResolveObservedFor(baseCred, home, exec, discAcct, fileWrapper) ==
  /\ opCount < MaxOps /\ obsAcct /= "none"
  /\ baseCred \in Creds /\ home \in Homes /\ exec \in Execs
  /\ discAcct \in DiscHashes /\ fileWrapper \in BOOLEAN
  /\ LET sameHome == obsHome = home
         sameExec == obsExec = "none" \/ obsExec = exec
         independent == fileWrapper /\ obsWrapper /\ obsHasLineage /\ obsExec /= "none" /\ sameExec /\ sameHome
         lineageOK == independent \/ (obsBaseCred = baseCred /\ sameHome /\ sameExec /\ (~obsHasLineage \/ gen = obsToGen))
         discMatches == (discAcct = obsSuperseded \/ discAcct = obsAcct)
     IN
       IF lineageOK /\ discMatches THEN
         SetWitnessFull("observed", "hit", "none", discAcct, obsAcct, baseCred, home, exec, obsExec, "none")
       ELSE
         SetWitnessFull("observed", "miss", "none", discAcct, discAcct, baseCred, home, exec, "none", "none")
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgVars, lkgFbVars>>

ResolveObserved ==
  /\ opCount < MaxOps /\ obsAcct /= "none"
  /\ \/ (\E discAcct \in {obsAcct, obsSuperseded, OtherAccount(obsAcct)} :
           ResolveObservedFor(obsBaseCred, obsHome, obsExec, discAcct, FALSE))
     \/ (\E baseCred \in (Creds \ {obsBaseCred}) :
           ResolveObservedFor(baseCred, obsHome, obsExec, obsAcct, TRUE))
     \/ (\E home \in (Homes \ {obsHome}) :
           ResolveObservedFor(obsBaseCred, home, obsExec, obsAcct, TRUE))
     \/ (\E exec \in (Execs \ {obsExec}) :
           ResolveObservedFor(obsBaseCred, obsHome, exec, obsAcct, TRUE))

(* ---- 5. Multi-Entry & Live Async Quota Refresh Fencing (antigravity_quota.go) ---- *)

(* Full multi-entry BeginAntigravityQuotaRefresh() capturing ALL live subject-eligible login entries
   (antigravity_quota.go:261-278). *)
BeginRefreshQuotaOp ==
  /\ opCount < MaxOps /\ refreshMode = "none"
  /\ LET eligible == {lk \in LoginKeys : cdState[lk] = "live" /\ cdSubj[lk]}
     IN
       /\ eligible /= {}
       /\ refreshMode' = "quota"
       /\ refreshReads' = eligible
       /\ refreshGen' = gen
       /\ refreshPtr' = [lk \in LoginKeys |-> lk \in eligible]
       /\ refreshVerStale' = RefreshVerAllFalse
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, lkgVars, lkgFbVars, opCount>>

BeginRefreshQuota ==
  /\ opCount < MaxOps /\ refreshMode = "none"
  /\ BeginRefreshQuotaOp

(* Single-key quotaReadLocked capture for live CLI usage refresh (antigravity_quota.go:255-257,495). *)
BeginRefreshLiveFor(k) ==
  /\ opCount < MaxOps /\ refreshMode = "none" /\ k \in LoginKeys /\ cdState[k] = "live"
  /\ refreshMode' = "live"
  /\ refreshReads' = {k}
  /\ refreshGen' = gen
  /\ refreshPtr' = [lk \in LoginKeys |-> lk = k]
  /\ refreshVerStale' = RefreshVerAllFalse
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, lkgVars, lkgFbVars, opCount>>

BeginRefreshLive ==
  /\ opCount < MaxOps /\ refreshMode = "none"
  /\ \E k \in LoginKeys : BeginRefreshLiveFor(k)

(* Completes multi-entry BeginAntigravityQuotaRefresh closure over all captured reads
   (antigravity_quota.go:273-309). *)
CompleteRefreshQuotaWith(snapAccts, inconclusive, snapFresh, clearLimit) ==
  /\ refreshMode = "quota"
  /\ snapAccts \in SnapAcctSets /\ inconclusive \in BOOLEAN /\ snapFresh \in BOOLEAN /\ clearLimit \in BOOLEAN
  /\ LET quality == IF inconclusive THEN "inconclusive" ELSE IF ~snapFresh THEN "stale_or_invalid" ELSE "valid"
         canApply(lk) ==
           /\ lk \in refreshReads
           /\ cdState[lk] = "live"
           /\ cdSubj[lk]
           /\ refreshPtr[lk]
           /\ ~refreshVerStale[lk]
           /\ gen = refreshGen
           /\ ~inconclusive
           /\ snapFresh
           /\ (snapAccts = "both" \/ snapAccts = KeyAcct(lk))
         appliedSet == {lk \in LoginKeys : canApply(lk)}
         mutKey ==
           IF appliedSet = {"login_a1"} THEN "login_a1"
           ELSE IF appliedSet = {"login_a2"} THEN "login_a2"
           ELSE "none"
         qAcct == IF snapAccts \in Accounts THEN snapAccts ELSE "none"
         sAcct == IF mutKey /= "none" THEN KeyAcct(mutKey) ELSE "none"
     IN
       IF appliedSet /= {} /\ clearLimit THEN
         /\ cdState' = [k \in CooldownKeys |-> IF k \in appliedSet THEN "empty" ELSE cdState[k]]
         /\ cdSubj' = [lk \in LoginKeys |-> IF lk \in appliedSet THEN FALSE ELSE cdSubj[lk]]
         /\ SetWitness("refresh", "cleared", quality, qAcct, sAcct, "none", "none", mutKey)
       ELSE IF appliedSet /= {} /\ ~clearLimit THEN
         /\ UNCHANGED cdVars
         /\ SetWitness("refresh", "updated", quality, qAcct, sAcct, "none", "none", mutKey)
       ELSE
         /\ UNCHANGED cdVars
         /\ SetWitness("refresh", "rejected", quality, qAcct, "none", "none", "none", "none")
  /\ ClearRefresh
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, lkgVars, lkgFbVars, opCount>>

CompleteRefreshQuota ==
  /\ refreshMode = "quota"
  /\ LET anyReady == \E lk \in refreshReads : cdState[lk] = "live" /\ cdSubj[lk] /\ refreshPtr[lk] /\ ~refreshVerStale[lk] /\ gen = refreshGen
     IN \/ CompleteRefreshQuotaWith("both", FALSE, TRUE, TRUE)
        \/ (anyReady /\ CompleteRefreshQuotaWith("a1", FALSE, TRUE, TRUE))
        \/ (anyReady /\ CompleteRefreshQuotaWith("a2", FALSE, TRUE, TRUE))
        \/ (anyReady /\ CompleteRefreshQuotaWith("both", FALSE, TRUE, FALSE))
        \/ (anyReady /\ CompleteRefreshQuotaWith("both", TRUE, TRUE, TRUE))
        \/ (anyReady /\ CompleteRefreshQuotaWith("both", FALSE, FALSE, TRUE))

(* Completes live CLI agy usage reading via applyAntigravityLiveReading (antigravity_quota.go:311-336). *)
CompleteRefreshLiveWith(readingValid, clearLimit) ==
  /\ refreshMode = "live" /\ readingValid \in BOOLEAN /\ clearLimit \in BOOLEAN
  /\ LET lk == CHOOSE k \in refreshReads : TRUE
         quality == IF readingValid THEN "valid" ELSE "stale_or_invalid"
         canApply ==
           /\ cdState[lk] = "live"
           /\ refreshPtr[lk]
           /\ ~refreshVerStale[lk]
           /\ gen = refreshGen
           /\ readingValid
     IN
       IF canApply /\ clearLimit THEN
         /\ cdState' = [cdState EXCEPT ![lk] = "empty"]
         /\ cdSubj' = SubjAfterDelete(lk)
         /\ SetWitness("refresh", "cleared", quality, "none", KeyAcct(lk), "none", "none", lk)
       ELSE IF canApply /\ ~clearLimit THEN
         /\ UNCHANGED cdVars
         /\ SetWitness("refresh", "updated", quality, "none", KeyAcct(lk), "none", "none", lk)
       ELSE
         /\ UNCHANGED cdVars
         /\ SetWitness("refresh", "rejected", quality, "none", "none", "none", "none", "none")
  /\ ClearRefresh
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, lkgVars, lkgFbVars, opCount>>

CompleteRefreshLive ==
  /\ refreshMode = "live"
  /\ LET lk == CHOOSE k \in refreshReads : TRUE
         entryReady == cdState[lk] = "live" /\ refreshPtr[lk] /\ ~refreshVerStale[lk] /\ gen = refreshGen
     IN \/ CompleteRefreshLiveWith(TRUE, TRUE)
        \/ (entryReady /\ CompleteRefreshLiveWith(TRUE, FALSE))
        \/ (entryReady /\ CompleteRefreshLiveWith(FALSE, TRUE))

(* ---- 6. AntigravityLKGCache Memory, Disk, & Atomic c.mu Lookup/ApplyFallback Isolation ---- *)

LkgSaveReadyFor(acct, exec) ==
  /\ opCount < MaxOps /\ ~lkgLookupActive /\ acct \in Accounts /\ exec \in Execs
  /\ lkgMemAcct' = acct /\ lkgMemExec' = exec /\ lkgMemExpired' = FALSE
  /\ lkgDiskAcct' = acct /\ lkgDiskExec' = exec /\ lkgDiskExpired' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "saved", "none", acct, acct, exec, exec, "none")
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgFbVars>>

LkgSaveReady ==
  /\ opCount < MaxOps
  /\ \E acct \in Accounts, exec \in Execs : LkgSaveReadyFor(acct, exec)

LkgSaveRejectedFor ==
  /\ opCount < MaxOps
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "ignored", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgVars, lkgFbVars>>

LkgSaveRejected ==
  /\ opCount < MaxOps /\ (lkgMemAcct /= "none" \/ opCount = 0)
  /\ LkgSaveRejectedFor

(* Models the sampled-clock TTL boundary outside ApplyFallback's Phase 3 linearization
   point: lookupOrApplyFallback Phase 3 samples c.now() under c.mu (antigravity_lkg_cache.go:455-460), so
   wall-clock expiry after Phase 3 re-verification is not observed by the in-flight fallback
   and is observed only by subsequent lookups or daemon restart reload. *)
LkgExpire ==
  /\ opCount < MaxOps /\ ~lkgLookupActive
  /\ (lkgMemAcct /= "none" /\ ~lkgMemExpired) \/ (lkgDiskAcct /= "none" /\ ~lkgDiskExpired)
  /\ lkgMemExpired' = (lkgMemAcct /= "none")
  /\ lkgDiskExpired' = (lkgDiskAcct /= "none")
  /\ opCount' = opCount + 1
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars,
                 lkgMemAcct, lkgMemExec, lkgDiskAcct, lkgDiskExec, lkgFbVars>>

LkgInvalidate ==
  /\ opCount < MaxOps /\ ~lkgLookupActive /\ (lkgMemAcct /= "none" \/ lkgDiskAcct /= "none")
  /\ lkgMemAcct' = "none" /\ lkgMemExec' = "none" /\ lkgMemExpired' = FALSE
  /\ lkgDiskAcct' = "none" /\ lkgDiskExec' = "none" /\ lkgDiskExpired' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgFbVars>>

(* Step 1 of ApplyFallback: executes lookupOrApplyFallback Phase 3 under c.mu (antigravity_lkg_cache.go:426-468,617-633).
   On hit, retains c.mu (lkgLookupActive) until LkgApplyFallbackComplete returns,
   mutually excluding concurrent LkgInvalidate, LkgSaveReady, and LkgLookupBegin; any
   conflict or expiry immediately purges BOTH memory and disk and releases c.mu. *)
LkgLookupBeginFor(queryAcct, queryExec) ==
  /\ opCount < MaxOps /\ ~lkgLookupActive /\ queryAcct \in Accounts /\ queryExec \in Execs
  /\ IF lkgMemAcct = "none" THEN
       /\ UNCHANGED <<lkgVars, lkgFbVars>>
       /\ SetWitness("lkg", "miss", "none", queryAcct, "none", queryExec, "none", "none")
     ELSE IF lkgMemAcct = queryAcct /\ lkgMemExec = queryExec /\ ~lkgMemExpired THEN
       /\ UNCHANGED lkgVars
       /\ lkgFbAcct' = lkgMemAcct /\ lkgFbExec' = lkgMemExec
       /\ SetWitness("lkg", "hit", "none", queryAcct, lkgMemAcct, queryExec, lkgMemExec, "none")
     ELSE
       /\ lkgMemAcct' = "none" /\ lkgMemExec' = "none" /\ lkgMemExpired' = FALSE
       /\ lkgDiskAcct' = "none" /\ lkgDiskExec' = "none" /\ lkgDiskExpired' = FALSE
       /\ UNCHANGED lkgFbVars
       /\ SetWitness("lkg", "miss", "none", queryAcct, "none", queryExec, "none", "none")
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars>>

LkgLookupBegin ==
  /\ opCount < MaxOps /\ ~lkgLookupActive
  /\ \E queryAcct \in Accounts, queryExec \in Execs :
       (lkgMemAcct /= "none" \/ (queryAcct = "a1" /\ queryExec = "e1"))
       /\ LkgLookupBeginFor(queryAcct, queryExec)

(* Step 2 of ApplyFallback: finishes buildAntigravityLKGFallbackDiagnostic under c.mu and
   releases c.mu (antigravity_lkg_cache.go:426-468,617-661). Because c.mu excludes concurrent
   LkgInvalidate and LkgSaveReady (while LkgExpire models sampled-once lookup clock
   linearization and LkgRestartReload models quiescent LKG-only reconstruction),
   served_post_invalidation is provably unreachable and forbidden by
   NoCrossAccountCacheLeakage. *)
LkgApplyFallbackComplete ==
  /\ lkgLookupActive
  /\ LET res ==
       IF lkgMemAcct = lkgFbAcct /\ lkgMemExec = lkgFbExec /\ ~lkgMemExpired
       THEN "served_current"
       ELSE "served_post_invalidation"
     IN SetWitness("lkg", res, "none", lkgFbAcct, lkgFbAcct, lkgFbExec, lkgFbExec, "none")
  /\ lkgFbAcct' = "none" /\ lkgFbExec' = "none"
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgVars, opCount>>

(* Models quiescent LKG-only reconstruction via NewAntigravityLKGCacheWithClock -> loadFromDisk
   (antigravity_lkg_cache.go:98-114,742-806) while leaving cooldown/op/refresh state untouched,
   not a concurrent constructor racing under c.mu. *)
LkgRestartReloadFor ==
  /\ opCount < MaxOps /\ ~lkgLookupActive
  /\ IF lkgDiskAcct /= "none" /\ ~lkgDiskExpired THEN
       /\ lkgMemAcct' = lkgDiskAcct /\ lkgMemExec' = lkgDiskExec /\ lkgMemExpired' = FALSE
     ELSE
       /\ lkgMemAcct' = "none" /\ lkgMemExec' = "none" /\ lkgMemExpired' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "reloaded", "none", "none", lkgMemAcct', "none", lkgMemExec', "none")
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgDiskVars, lkgFbVars>>

LkgRestartReload ==
  /\ opCount < MaxOps /\ (lkgDiskAcct /= "none" \/ opCount = 0)
  /\ LkgRestartReloadFor

QuiescentOp ==
  /\ Idle
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdVars, obsVars, linVars, opVars, refreshVars, lkgVars, lkgFbVars, opCount>>

Quiescent ==
  /\ opCount = MaxOps
  /\ QuiescentOp

Next ==
  \/ OpStart \/ OpFinishRecord429 \/ OpFinishClear \/ OpFinishAdoptOnly \/ OpFinishAdoptAndRecord
  \/ DirectRecord429 \/ DirectClear \/ DirectAdopt \/ ConfirmWrapper
  \/ ClearRuntime \/ InvalidateOAuth \/ CredSwitch \/ ClearExceptAccount
  \/ ExpireCooldown \/ CheckActive \/ ConfirmObserved \/ ResolveObserved
  \/ BeginRefreshQuota \/ BeginRefreshLive \/ CompleteRefreshQuota \/ CompleteRefreshLive
  \/ LkgSaveReady \/ LkgSaveRejected \/ LkgExpire \/ LkgInvalidate
  \/ LkgLookupBegin \/ LkgApplyFallbackComplete \/ LkgRestartReload \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ---- Safety Invariants & Action Properties ---- *)

LkgMemoryDiskCoherence ==
  /\ (lkgMemAcct /= "none") =>
       (lkgDiskAcct = lkgMemAcct /\ lkgDiskExec = lkgMemExec /\ lkgDiskExpired = lkgMemExpired)
  /\ (lkgMemAcct = "none") =>
       (lkgDiskAcct = "none" \/ lkgDiskExpired)
  /\ lkgLookupActive =>
       (lkgMemAcct = lkgFbAcct /\ lkgMemExec = lkgFbExec /\ ~lkgMemExpired)

NoCrossAccountCacheLeakageStep ==
  /\ (lkgLookupActive /\ lastSurface' = "lkg") =>
       lastActionResult' \in {"ignored", "served_current"}
  /\ lkgLookupActive =>
       /\ UNCHANGED lkgVars
       /\ ~lkgMemExpired' /\ ~lkgDiskExpired'
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "hit") =>
       /\ lkgMemAcct /= "none" /\ ~lkgMemExpired
       /\ lastServedAcct' = lastQueryAcct' /\ lastServedAcct' = lkgMemAcct
       /\ lastServedExec' = lastQueryExec' /\ lastServedExec' = lkgMemExec
       /\ lkgFbAcct' = lkgMemAcct /\ lkgFbExec' = lkgMemExec
  /\ (lastSurface' = "lkg" /\ lastActionResult' \in {"served_current", "served_post_invalidation"}) =>
       /\ lastActionResult' = "served_current"
       /\ lkgLookupActive /\ ~lkgLookupActive'
       /\ lastServedAcct' = lkgFbAcct /\ lastServedExec' = lkgFbExec
       /\ lkgMemAcct = lkgFbAcct /\ lkgMemExec = lkgFbExec /\ ~lkgMemExpired
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "miss" /\ lkgMemAcct /= "none") =>
       (lkgMemAcct' = "none" /\ lkgDiskAcct' = "none")
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "cleared") =>
       (lkgMemAcct' = "none" /\ lkgDiskAcct' = "none")
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "ignored") =>
       UNCHANGED lkgVars
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "reloaded") =>
       /\ (lkgDiskAcct = "none" \/ lkgDiskExpired) => lkgMemAcct' = "none"
       /\ (lkgDiskAcct /= "none" /\ ~lkgDiskExpired) =>
            (lkgMemAcct' = lkgDiskAcct /\ lkgMemExec' = lkgDiskExec /\ ~lkgMemExpired')
  /\ (lastSurface' = "cooldown" /\ lastActionResult' = "hit") =>
       /\ lastMutatedKey' \in CooldownKeys /\ cdState[lastMutatedKey'] = "live"
       /\ lastServedAcct' = lastQueryAcct' /\ KeyAcct(lastMutatedKey') = lastQueryAcct'
  /\ (lastSurface' = "cooldown" /\ lastActionResult' = "miss" /\ lastMutatedKey' \in CooldownKeys) =>
       (cdState'[lastMutatedKey'] = "empty")
  /\ (lastClearGen' > lastClearGen) =>
       /\ (\A k \in CooldownKeys : cdState'[k] = "empty")
       /\ obsAcct' = "none" /\ linKind' = "none"
  /\ (gen' > gen /\ lastClearGen' = lastClearGen /\ linKind' = "none" /\ obsAcct' = "none") =>
       (\A k \in LegacyKeys : cdState'[k] = "empty")
  /\ (lastSurface' = "observed" /\ lastActionResult' = "applied") =>
       (\A k \in LegacyKeys : cdState'[k] = "empty")
  /\ (gen' > gen /\ lastSurface' = "cooldown" /\ lastActionResult' = "applied") =>
       /\ (\A k \in LegacyKeys : k /= lastMutatedKey' => cdState'[k] = "empty")
       /\ (lastMutatedKey' \in LoginKeys => ~cdSubj'[lastMutatedKey'])
  /\ (gen' > gen /\ linKind' = "auth" /\ linToGen' = gen') =>
       (\A k \in LegacyKeys : KeyAuth(k) /= linTarget' => cdState'[k] = "empty")
  /\ (gen' > gen /\ linKind' = "acct" /\ linToGen' = gen') =>
       (\A k \in LegacyKeys : KeyAcct(k) /= linTarget' => cdState'[k] = "empty")

NoCrossAccountCacheLeakage == [][NoCrossAccountCacheLeakageStep]_vars

StaleGenerationFenceAndLineageSafetyStep ==
  /\ (opActive /\ ~opActive' /\ lastActionResult' = "applied") =>
       \/ opGen = gen
       \/ /\ IsLoginKey(opKey) /\ opGen >= lastClearGen
          /\ gen' = gen /\ obsAcct' = obsAcct
       \/ /\ obsAcct /= "none" /\ obsHasLineage /\ gen = obsToGen /\ opGen = obsFromGen
          /\ ~IsLoginKey(opKey) /\ obsHome = "h1" /\ KeyAuth(opKey) = obsBaseCred /\ KeyAcct(opKey) = obsAcct
          /\ gen' = gen /\ obsAcct' = obsAcct
       \/ /\ linKind /= "none" /\ gen = linToGen
          /\ opGen >= linFromGen /\ opGen < linToGen
          /\ \/ (linKind = "auth" /\ (KeyAuth(opKey) = linTarget \/ (IsLoginKey(opKey) /\ obsAcct' /= "none" /\ obsBaseCred' = linTarget)))
             \/ (linKind = "acct" /\ KeyAcct(opKey) = linTarget)
  /\ (opActive /\ ~opActive' /\ lastActionResult' = "cleared") =>
       /\ cdState[opKey] /= "empty"
       /\ \/ opGen = gen
          \/ /\ linKind /= "none" /\ gen = linToGen
             /\ opGen >= linFromGen /\ opGen < linToGen
             /\ \/ (linKind = "auth" /\ KeyAuth(opKey) = linTarget)
                \/ (linKind = "acct" /\ KeyAcct(opKey) = linTarget)

StaleGenerationFenceAndLineageSafety == [][StaleGenerationFenceAndLineageSafetyStep]_vars

RefreshPointerVersionAndGenIsolationStep ==
  /\ (refreshMode = "none" /\ refreshMode' = "quota") =>
       (\A lk \in refreshReads' : cdState[lk] = "live" /\ cdSubj[lk])
  /\ (lastSurface' = "refresh" /\ lastActionResult' \in {"cleared", "updated"}) =>
       /\ refreshMode /= "none"
       /\ gen = refreshGen
       /\ lastRefreshQuality' = "valid"
       /\ (\A k \in LegacyKeys : cdState'[k] = cdState[k])
       /\ (\A lk \in LoginKeys :
            (cdState'[lk] /= cdState[lk] \/ lastMutatedKey' = lk) =>
              /\ lk \in refreshReads
              /\ cdState[lk] = "live"
              /\ (refreshMode = "quota" => cdSubj[lk])
              /\ refreshPtr[lk]
              /\ ~refreshVerStale[lk]
              /\ (lastQueryAcct' /= "none" => lastQueryAcct' = KeyAcct(lk)))
       /\ (lastActionResult' = "cleared" => (\E lk \in refreshReads : cdState[lk] = "live" /\ cdState'[lk] = "empty"))
       /\ (lastActionResult' = "updated" =>
            (\E lk \in refreshReads :
              cdState[lk] = "live" /\ (refreshMode = "quota" => cdSubj[lk]) /\ refreshPtr[lk] /\ ~refreshVerStale[lk]))

RefreshPointerVersionAndGenIsolation == [][RefreshPointerVersionAndGenIsolationStep]_vars

ObservedIdentityIsolationStep ==
  /\ (lastSurface' = "observed" /\ lastActionResult' = "hit") =>
       /\ obsAcct /= "none"
       /\ lastServedAcct' = obsAcct
       /\ lastServedExec' = obsExec
       /\ lastQueryExec' = obsExec
       /\ lastQueryHome' = obsHome
       /\ lastQueryAcct' \in {obsAcct, obsSuperseded}
       /\ \/ (obsWrapper /\ obsHasLineage)
          \/ (lastQueryCred' = obsBaseCred /\ (~obsHasLineage \/ gen = obsToGen))
  /\ (lastSurface' = "observed" /\ lastActionResult' = "confirmed") =>
       /\ obsAcct' /= "none" /\ lastQueryAcct' = obsAcct' /\ obsConfirmed' = TRUE
  /\ (lastSurface' = "observed" /\ lastActionResult' = "conflict") =>
       /\ obsAcct /= "none" /\ lastQueryAcct' /= obsAcct /\ obsConfirmed' = obsConfirmed
  /\ (lastSurface' = "observed" /\ lastActionResult' = "applied" /\ obsAcct /= "none" /\
      obsBaseCred' = obsBaseCred /\ obsHome' = obsHome /\ obsExec' = obsExec /\ lastQueryAcct' = obsSuperseded) =>
       /\ (obsConfirmed => obsSuperseded' = obsAcct)
       /\ (~obsConfirmed => obsSuperseded' = lastQueryAcct')

ObservedIdentityIsolation == [][ObservedIdentityIsolationStep]_vars

=============================================================================
