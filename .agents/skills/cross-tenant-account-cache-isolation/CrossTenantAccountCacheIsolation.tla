---------------- MODULE CrossTenantAccountCacheIsolation ----------------
EXTENDS Integers

CONSTANTS MaxOps, MaxGen

Accounts == {"a1", "a2"}
OptAccounts == {"none", "a1", "a2"}
Creds == {"c1", "c2"}
OptCreds == {"none", "c1", "c2"}
Execs == {"e1", "e2"}
OptExecs == {"none", "e1", "e2"}

(*
 * Cooldown scope keys mirroring quotaCooldownScopeKeyWithIdentity
 * (quota_cooldown.go:997-1020):
 * - leg_c1_a1: antigravity:auth:<c1>:acct:<a1>:bucket:gemini
 * - leg_c1_a2: antigravity:auth:<c1>:acct:<a2>:bucket:gemini (wrapper adoption on c1)
 * - leg_c2_a2: antigravity:auth:<c2>:acct:<a2>:bucket:gemini
 * - login_a1:  antigravity:login:acct:<a1>:bucket:gemini
 * - login_a2:  antigravity:login:acct:<a2>:bucket:gemini
 *)
LegacyKeys == {"leg_c1_a1", "leg_c1_a2", "leg_c2_a2"}
LoginKeys == {"login_a1", "login_a2"}
CooldownKeys == LegacyKeys \cup LoginKeys
OptCooldownKeys == {"none"} \cup CooldownKeys

CooldownStates == {"empty", "live", "expired"}
LineageKinds == {"none", "auth", "acct"}
LineageTargets == {"none"} \cup Creds \cup Accounts
Surfaces == {"none", "cooldown", "observed", "refresh", "lkg"}
RefreshQualities == {"none", "valid", "inconclusive", "stale_or_invalid"}
ActionResults == {
  "none", "applied", "rejected", "hit", "miss",
  "conflict", "confirmed", "cleared", "updated", "saved", "ignored", "reloaded"
}

VARIABLES
  gen, lastClearGen, cdState,
  obsAcct, obsBaseCred, obsExec, obsConfirmed, obsWrapper, obsFromGen, obsToGen,
  linKind, linTarget, linFromGen, linToGen,
  opActive, opKey, opGen,
  refreshKey, refreshGen, refreshPtrMatch, refreshVerStale,
  lkgMemAcct, lkgMemExec, lkgMemExpired,
  lkgDiskAcct, lkgDiskExec, lkgDiskExpired,
  opCount,
  lastSurface, lastActionResult, lastRefreshQuality,
  lastQueryAcct, lastServedAcct,
  lastQueryExec, lastServedExec, lastMutatedKey

vars == <<
  gen, lastClearGen, cdState,
  obsAcct, obsBaseCred, obsExec, obsConfirmed, obsWrapper, obsFromGen, obsToGen,
  linKind, linTarget, linFromGen, linToGen,
  opActive, opKey, opGen,
  refreshKey, refreshGen, refreshPtrMatch, refreshVerStale,
  lkgMemAcct, lkgMemExec, lkgMemExpired,
  lkgDiskAcct, lkgDiskExec, lkgDiskExpired,
  opCount,
  lastSurface, lastActionResult, lastRefreshQuality,
  lastQueryAcct, lastServedAcct,
  lastQueryExec, lastServedExec, lastMutatedKey
>>

trackerGenVars == <<gen, lastClearGen>>
obsVars == <<obsAcct, obsBaseCred, obsExec, obsConfirmed, obsWrapper, obsFromGen, obsToGen>>
linVars == <<linKind, linTarget, linFromGen, linToGen>>
opVars == <<opActive, opKey, opGen>>
refreshVars == <<refreshKey, refreshGen, refreshPtrMatch, refreshVerStale>>
lkgDiskVars == <<lkgDiskAcct, lkgDiskExec, lkgDiskExpired>>
lkgVars == <<lkgMemAcct, lkgMemExec, lkgMemExpired, lkgDiskAcct, lkgDiskExec, lkgDiskExpired>>

Idle == ~opActive /\ refreshKey = "none"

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
MatchesSwitchLineageKey(k, expectedGen) ==
  /\ linKind /= "none"
  /\ gen = linToGen
  /\ expectedGen >= linFromGen
  /\ expectedGen < linToGen
  /\ \/ (linKind = "auth" /\ KeyAuth(k) = linTarget)
     \/ (linKind = "acct" /\ KeyAcct(k) = linTarget)

(* Mirrors matchesAdoptionLineageKeyLocked / matchesAdoptionLineageLocked (quota_cooldown.go:655-680). *)
MatchesAdoptionLineageKey(k, expectedGen) ==
  /\ obsAcct /= "none"
  /\ gen = obsToGen
  /\ expectedGen = obsFromGen
  /\ ~IsLoginKey(k)
  /\ KeyAuth(k) = obsBaseCred
  /\ KeyAcct(k) = obsAcct

(* Live pointer/version predicates mirroring antigravity_quota.go:282,317:
   refreshPtrMatch == (entries[k] == read.entry)
   refreshVerStale == (entries[k] == read.entry && entries[k].version != read.version). *)
RefreshPtrAfterRecord(k) ==
  IF refreshKey = k /\ cdState[k] /= "live" THEN FALSE ELSE refreshPtrMatch

RefreshVerStaleAfterRecord(k) ==
  IF refreshKey = k THEN
    IF cdState[k] = "live" /\ refreshPtrMatch THEN TRUE ELSE FALSE
  ELSE refreshVerStale

RefreshPtrAfterDelete(k) ==
  IF refreshKey = k THEN FALSE ELSE refreshPtrMatch

RefreshVerStaleAfterDelete(k) ==
  IF refreshKey = k THEN FALSE ELSE refreshVerStale

ClearObs ==
  /\ obsAcct' = "none" /\ obsBaseCred' = "none" /\ obsExec' = "none"
  /\ obsConfirmed' = FALSE /\ obsWrapper' = FALSE
  /\ obsFromGen' = 0 /\ obsToGen' = 0

ClearLin ==
  /\ linKind' = "none" /\ linTarget' = "none"
  /\ linFromGen' = 0 /\ linToGen' = 0

ClearOp ==
  /\ opActive' = FALSE /\ opKey' = "none" /\ opGen' = 0

ClearRefresh ==
  /\ refreshKey' = "none" /\ refreshGen' = 0
  /\ refreshPtrMatch' = FALSE /\ refreshVerStale' = FALSE

SetWitness(surf, res, qual, qAcct, sAcct, qExec, sExec, mKey) ==
  /\ lastSurface' = surf /\ lastActionResult' = res /\ lastRefreshQuality' = qual
  /\ lastQueryAcct' = qAcct /\ lastServedAcct' = sAcct
  /\ lastQueryExec' = qExec /\ lastServedExec' = sExec
  /\ lastMutatedKey' = mKey

ClearWitnesses ==
  SetWitness("none", "none", "none", "none", "none", "none", "none", "none")

TypeOK ==
  /\ gen \in 0..MaxGen
  /\ lastClearGen \in 0..MaxGen
  /\ lastClearGen <= gen
  /\ cdState \in [CooldownKeys -> CooldownStates]
  /\ obsAcct \in OptAccounts /\ obsBaseCred \in OptCreds /\ obsExec \in OptExecs
  /\ obsConfirmed \in BOOLEAN /\ obsWrapper \in BOOLEAN
  /\ obsFromGen \in 0..MaxGen /\ obsToGen \in 0..MaxGen
  /\ (obsAcct = "none") <=> (obsBaseCred = "none" /\ obsExec = "none" /\ ~obsConfirmed /\ ~obsWrapper /\ obsFromGen = 0 /\ obsToGen = 0)
  /\ (obsAcct /= "none") => (obsBaseCred \in Creds /\ obsExec \in Execs /\ obsFromGen < obsToGen /\ obsToGen <= gen)
  /\ linKind \in LineageKinds /\ linTarget \in LineageTargets
  /\ linFromGen \in 0..MaxGen /\ linToGen \in 0..MaxGen
  /\ (linKind = "none") <=> (linTarget = "none" /\ linFromGen = 0 /\ linToGen = 0)
  /\ (linKind = "auth") => (linTarget \in Creds /\ linFromGen < linToGen /\ linToGen <= gen)
  /\ (linKind = "acct") => (linTarget \in Accounts /\ linFromGen < linToGen /\ linToGen <= gen)
  /\ opActive \in BOOLEAN /\ opKey \in OptCooldownKeys /\ opGen \in 0..MaxGen
  /\ (~opActive) <=> (opKey = "none" /\ opGen = 0)
  /\ opActive => (opKey \in CooldownKeys /\ opGen <= gen)
  /\ refreshKey \in OptCooldownKeys /\ refreshGen \in 0..MaxGen
  /\ refreshPtrMatch \in BOOLEAN /\ refreshVerStale \in BOOLEAN
  /\ (refreshKey = "none") => (refreshGen = 0 /\ ~refreshPtrMatch /\ ~refreshVerStale)
  /\ (refreshKey /= "none") => (refreshGen <= gen /\ (refreshVerStale => refreshPtrMatch))
  /\ lkgMemAcct \in OptAccounts /\ lkgMemExec \in OptExecs /\ lkgMemExpired \in BOOLEAN
  /\ (lkgMemAcct = "none") <=> (lkgMemExec = "none" /\ ~lkgMemExpired)
  /\ lkgDiskAcct \in OptAccounts /\ lkgDiskExec \in OptExecs /\ lkgDiskExpired \in BOOLEAN
  /\ (lkgDiskAcct = "none") <=> (lkgDiskExec = "none" /\ ~lkgDiskExpired)
  /\ opCount \in 0..MaxOps
  /\ lastSurface \in Surfaces /\ lastActionResult \in ActionResults
  /\ lastRefreshQuality \in RefreshQualities
  /\ lastQueryAcct \in OptAccounts /\ lastServedAcct \in OptAccounts
  /\ lastQueryExec \in OptExecs /\ lastServedExec \in OptExecs
  /\ lastMutatedKey \in OptCooldownKeys

Init ==
  /\ gen = 0 /\ lastClearGen = 0
  /\ cdState = [k \in CooldownKeys |-> "empty"]
  /\ obsAcct = "none" /\ obsBaseCred = "none" /\ obsExec = "none"
  /\ obsConfirmed = FALSE /\ obsWrapper = FALSE /\ obsFromGen = 0 /\ obsToGen = 0
  /\ linKind = "none" /\ linTarget = "none" /\ linFromGen = 0 /\ linToGen = 0
  /\ opActive = FALSE /\ opKey = "none" /\ opGen = 0
  /\ refreshKey = "none" /\ refreshGen = 0 /\ refreshPtrMatch = FALSE /\ refreshVerStale = FALSE
  /\ lkgMemAcct = "none" /\ lkgMemExec = "none" /\ lkgMemExpired = FALSE
  /\ lkgDiskAcct = "none" /\ lkgDiskExec = "none" /\ lkgDiskExpired = FALSE
  /\ opCount = 0
  /\ lastSurface = "none" /\ lastActionResult = "none" /\ lastRefreshQuality = "none"
  /\ lastQueryAcct = "none" /\ lastServedAcct = "none"
  /\ lastQueryExec = "none" /\ lastServedExec = "none" /\ lastMutatedKey = "none"

(* ---- 1. In-Flight Operation Start & Deferred Generation-Fenced Completions ---- *)

(* Captures tracker.Generation("antigravity") at operation start before I/O (quota_cooldown.go:135). *)
OpStartFor(k) ==
  /\ opCount < MaxOps /\ ~opActive /\ k \in CooldownKeys
  /\ opActive' = TRUE /\ opKey' = k /\ opGen' = gen
  /\ opCount' = opCount + 1
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, refreshVars, lkgVars>>

OpStart ==
  /\ opCount < MaxOps /\ ~opActive
  /\ \E k \in CooldownKeys : OpStartFor(k)

(* Deferred 429 completion via RecordIfGeneration(opKey, ev, "antigravity", opGen) (quota_cooldown.go:196-222). *)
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
         /\ refreshPtrMatch' = RefreshPtrAfterRecord(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterRecord(opKey)
         /\ SetWitness("cooldown", "applied", "none", KeyAcct(opKey), KeyAcct(opKey), "none", "none", opKey)
       ELSE
         /\ cdState' = cdState /\ refreshPtrMatch' = refreshPtrMatch /\ refreshVerStale' = refreshVerStale
         /\ SetWitness("cooldown", "rejected", "none", KeyAcct(opKey), "none", "none", "none", "none")
  /\ ClearOp
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, refreshKey, refreshGen, lkgVars, opCount>>

(* Deferred success completion via ClearIfGeneration(opKey, "antigravity", opGen) (quota_cooldown.go:327-352). *)
OpFinishClear ==
  /\ opActive
  /\ LET allowed ==
       /\ cdState[opKey] /= "empty"
       /\ (opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen))
     IN
       IF allowed THEN
         /\ cdState' = [cdState EXCEPT ![opKey] = "empty"]
         /\ refreshPtrMatch' = RefreshPtrAfterDelete(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterDelete(opKey)
         /\ SetWitness("cooldown", "cleared", "none", KeyAcct(opKey), "none", "none", "none", opKey)
       ELSE
         /\ cdState' = cdState /\ refreshPtrMatch' = refreshPtrMatch /\ refreshVerStale' = refreshVerStale
         /\ SetWitness("cooldown", "rejected", "none", KeyAcct(opKey), "none", "none", "none", "none")
  /\ ClearOp
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, refreshKey, refreshGen, lkgVars, opCount>>

(* Deferred observed-identity adoption without 429 (quota_cooldown.go:720-750). *)
OpFinishAdoptOnlyWith(exec, wrapper) ==
  /\ opActive /\ ~IsLoginKey(opKey) /\ exec \in Execs /\ wrapper \in BOOLEAN
  /\ LET allowed == (opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen))
     IN
       IF allowed /\ gen < MaxGen THEN
         /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
         /\ cdState' = [k \in CooldownKeys |-> IF IsLoginKey(k) THEN cdState[k] ELSE "empty"]
         /\ obsAcct' = KeyAcct(opKey) /\ obsBaseCred' = KeyAuth(opKey) /\ obsExec' = exec
         /\ obsConfirmed' = FALSE /\ obsWrapper' = wrapper
         /\ obsFromGen' = opGen /\ obsToGen' = gen + 1
         /\ refreshPtrMatch' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) THEN FALSE ELSE refreshPtrMatch
         /\ refreshVerStale' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) THEN FALSE ELSE refreshVerStale
         /\ SetWitness("observed", "applied", "none", KeyAcct(opKey), KeyAcct(opKey), exec, exec, "none")
       ELSE
         /\ ~allowed
         /\ UNCHANGED <<trackerGenVars, cdState, obsVars, refreshPtrMatch, refreshVerStale>>
         /\ SetWitness("observed", "rejected", "none", KeyAcct(opKey), "none", exec, "none", "none")
  /\ ClearOp
  /\ UNCHANGED <<linVars, refreshKey, refreshGen, lkgVars, opCount>>

OpFinishAdoptOnly ==
  /\ opActive /\ ~IsLoginKey(opKey)
  /\ \E exec \in Execs, wrapper \in BOOLEAN :
       /\ ((opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen)) \/ (exec = "e1" /\ ~wrapper))
       /\ OpFinishAdoptOnlyWith(exec, wrapper)

(* Deferred observed-identity adoption + 429 record (quota_cooldown.go:764-805). *)
OpFinishAdoptAndRecordWith(exec, wrapper) ==
  /\ opActive /\ exec \in Execs /\ wrapper \in BOOLEAN
  /\ LET mergeOnly ==
           /\ opGen /= gen
           /\ (AcceptsLoginLimit(opKey, opGen) \/ MatchesAdoptionLineageKey(opKey, opGen))
         adoptAndWrite ==
           /\ ~IsLoginKey(opKey)
           /\ (opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen))
     IN
       IF mergeOnly THEN
         /\ cdState' = [cdState EXCEPT ![opKey] = "live"]
         /\ refreshPtrMatch' = RefreshPtrAfterRecord(opKey)
         /\ refreshVerStale' = RefreshVerStaleAfterRecord(opKey)
         /\ UNCHANGED <<trackerGenVars, obsVars>>
         /\ SetWitness("cooldown", "applied", "none", KeyAcct(opKey), KeyAcct(opKey), exec, "none", opKey)
       ELSE IF adoptAndWrite /\ gen < MaxGen THEN
         /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
         /\ cdState' = [k \in CooldownKeys |-> IF k = opKey THEN "live" ELSE IF IsLoginKey(k) THEN cdState[k] ELSE "empty"]
         /\ obsAcct' = KeyAcct(opKey) /\ obsBaseCred' = KeyAuth(opKey) /\ obsExec' = exec
         /\ obsConfirmed' = FALSE /\ obsWrapper' = wrapper
         /\ obsFromGen' = opGen /\ obsToGen' = gen + 1
         /\ refreshPtrMatch' = IF refreshKey /= "none" /\ (~IsLoginKey(refreshKey) \/ refreshKey = opKey) THEN FALSE ELSE refreshPtrMatch
         /\ refreshVerStale' = IF refreshKey /= "none" /\ (~IsLoginKey(refreshKey) \/ refreshKey = opKey) THEN FALSE ELSE refreshVerStale
         /\ SetWitness("cooldown", "applied", "none", KeyAcct(opKey), KeyAcct(opKey), exec, exec, opKey)
       ELSE
         /\ ~mergeOnly /\ ~adoptAndWrite
         /\ UNCHANGED <<trackerGenVars, cdState, obsVars, refreshPtrMatch, refreshVerStale>>
         /\ SetWitness("cooldown", "rejected", "none", KeyAcct(opKey), "none", exec, "none", "none")
  /\ ClearOp
  /\ UNCHANGED <<linVars, refreshKey, refreshGen, lkgVars, opCount>>

OpFinishAdoptAndRecord ==
  /\ opActive
  /\ \E exec \in Execs, wrapper \in BOOLEAN :
       /\ ((~IsLoginKey(opKey) /\ (opGen = gen \/ MatchesSwitchLineageKey(opKey, opGen))) \/ (exec = "e1" /\ ~wrapper))
       /\ OpFinishAdoptAndRecordWith(exec, wrapper)

(* ---- 2. Synchronous Concurrent Cooldown Operations (2nd Goroutine Interleaving) ---- *)

DirectRecord429For(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys
  /\ cdState' = [cdState EXCEPT ![k] = "live"]
  /\ refreshPtrMatch' = RefreshPtrAfterRecord(k)
  /\ refreshVerStale' = RefreshVerStaleAfterRecord(k)
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "applied", "none", KeyAcct(k), KeyAcct(k), "none", "none", k)
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshKey, refreshGen, lkgVars>>

DirectRecord429 ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys : DirectRecord429For(k)

DirectClearFor(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys /\ cdState[k] /= "empty"
  /\ cdState' = [cdState EXCEPT ![k] = "empty"]
  /\ refreshPtrMatch' = RefreshPtrAfterDelete(k)
  /\ refreshVerStale' = RefreshVerStaleAfterDelete(k)
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", KeyAcct(k), "none", "none", "none", k)
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshKey, refreshGen, lkgVars>>

DirectClear ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys : DirectClearFor(k)

(* Concurrent caller at current generation adopts an observed identity while opActive is in flight (quota_cooldown.go:720-750). *)
DirectAdoptFor(k, exec, wrapper) ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ k \in LegacyKeys /\ exec \in Execs /\ wrapper \in BOOLEAN
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [ck \in CooldownKeys |-> IF IsLoginKey(ck) THEN cdState[ck] ELSE "empty"]
  /\ obsAcct' = KeyAcct(k) /\ obsBaseCred' = KeyAuth(k) /\ obsExec' = exec
  /\ obsConfirmed' = FALSE /\ obsWrapper' = wrapper
  /\ obsFromGen' = gen /\ obsToGen' = gen + 1
  /\ refreshPtrMatch' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) THEN FALSE ELSE refreshPtrMatch
  /\ refreshVerStale' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) THEN FALSE ELSE refreshVerStale
  /\ opCount' = opCount + 1
  /\ SetWitness("observed", "applied", "none", KeyAcct(k), KeyAcct(k), exec, exec, "none")
  /\ UNCHANGED <<linVars, opVars, refreshKey, refreshGen, lkgVars>>

DirectAdopt ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ \E k \in LegacyKeys : DirectAdoptFor(k, "e1", TRUE)

(* ---- 3. Account Switch, Credential Switch, OAuth Refresh, & Logout Clear ---- *)

(* Full logout / runtime reset: ClearRuntime("antigravity") (quota_cooldown.go:359-386). *)
ClearRuntime ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ gen' = gen + 1 /\ lastClearGen' = gen + 1
  /\ cdState' = [k \in CooldownKeys |-> "empty"]
  /\ ClearObs /\ ClearLin
  /\ refreshPtrMatch' = FALSE /\ refreshVerStale' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshKey, refreshGen, lkgVars>>

(* OAuth refresh: InvalidateAntigravityOAuth() preserves independent login limits (quota_cooldown.go:364-386). *)
InvalidateOAuth ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [k \in CooldownKeys |-> IF IsLoginKey(k) THEN cdState[k] ELSE "empty"]
  /\ ClearObs /\ ClearLin
  /\ refreshPtrMatch' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) THEN FALSE ELSE refreshPtrMatch
  /\ refreshVerStale' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) THEN FALSE ELSE refreshVerStale
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshKey, refreshGen, lkgVars>>

(* Credential switch: ClearRuntimeForCredentialSwitch("antigravity", prevCred, currCred) (quota_cooldown.go:420-481). *)
CredSwitchFor(prevCred, currCred) ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ prevCred \in Creds /\ currCred \in Creds /\ prevCred /= currCred
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [k \in CooldownKeys |-> IF KeyAuth(k) = prevCred THEN "empty" ELSE cdState[k]]
  /\ IF obsAcct /= "none" /\ obsBaseCred = currCred THEN
       /\ obsToGen' = gen + 1
       /\ UNCHANGED <<obsAcct, obsBaseCred, obsExec, obsConfirmed, obsWrapper, obsFromGen>>
     ELSE IF obsAcct /= "none" /\ (obsBaseCred /= prevCred \/ (obsWrapper /\ obsExec /= "none")) THEN
       UNCHANGED obsVars
     ELSE
       ClearObs
  /\ linKind' = "auth" /\ linTarget' = currCred
  /\ linFromGen' = IF linKind = "auth" /\ linToGen = gen /\ linTarget = currCred THEN linFromGen ELSE gen
  /\ linToGen' = gen + 1
  /\ refreshPtrMatch' = IF refreshKey /= "none" /\ KeyAuth(refreshKey) = prevCred THEN FALSE ELSE refreshPtrMatch
  /\ refreshVerStale' = IF refreshKey /= "none" /\ KeyAuth(refreshKey) = prevCred THEN FALSE ELSE refreshVerStale
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshKey, refreshGen, lkgVars>>

CredSwitch ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ \E prevCred \in Creds, currCred \in Creds :
       prevCred /= currCred /\ CredSwitchFor(prevCred, currCred)

(* Account switch: ClearRuntimeExceptAccount("antigravity", currAcct) (quota_cooldown.go:486-540). *)
ClearExceptAccountFor(currAcct) ==
  /\ opCount < MaxOps /\ gen < MaxGen /\ currAcct \in Accounts
  /\ gen' = gen + 1 /\ lastClearGen' = lastClearGen
  /\ cdState' = [k \in CooldownKeys |-> IF ~IsLoginKey(k) /\ KeyAcct(k) /= currAcct THEN "empty" ELSE cdState[k]]
  /\ IF obsAcct = currAcct THEN
       /\ obsToGen' = gen + 1
       /\ UNCHANGED <<obsAcct, obsBaseCred, obsExec, obsConfirmed, obsWrapper, obsFromGen>>
     ELSE
       ClearObs
  /\ linKind' = "acct" /\ linTarget' = currAcct
  /\ linFromGen' = IF linKind = "acct" /\ linToGen = gen /\ linTarget = currAcct THEN linFromGen ELSE gen
  /\ linToGen' = gen + 1
  /\ refreshPtrMatch' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) /\ KeyAcct(refreshKey) /= currAcct THEN FALSE ELSE refreshPtrMatch
  /\ refreshVerStale' = IF refreshKey /= "none" /\ ~IsLoginKey(refreshKey) /\ KeyAcct(refreshKey) /= currAcct THEN FALSE ELSE refreshVerStale
  /\ opCount' = opCount + 1
  /\ SetWitness("cooldown", "cleared", "none", currAcct, "none", "none", "none", "none")
  /\ UNCHANGED <<opVars, refreshKey, refreshGen, lkgVars>>

ClearExceptAccount ==
  /\ opCount < MaxOps /\ gen < MaxGen
  /\ \E currAcct \in Accounts : ClearExceptAccountFor(currAcct)

(* ---- 4. Cooldown Expiry, Lookup, & Observed-Identity Confirmation/Resolution ---- *)

ExpireCooldownFor(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys /\ cdState[k] = "live"
  /\ cdState' = [cdState EXCEPT ![k] = "expired"]
  /\ opCount' = opCount + 1
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshVars, lkgVars>>

ExpireCooldown ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys : ExpireCooldownFor(k)

(* Cooldown read: Active(k) prunes expired entries on read (quota_cooldown.go:157-185). *)
CheckActiveFor(k) ==
  /\ opCount < MaxOps /\ k \in CooldownKeys
  /\ IF cdState[k] = "live" THEN
       /\ cdState' = cdState /\ refreshPtrMatch' = refreshPtrMatch /\ refreshVerStale' = refreshVerStale
       /\ SetWitness("cooldown", "hit", "none", KeyAcct(k), KeyAcct(k), "none", "none", k)
     ELSE IF cdState[k] = "expired" THEN
       /\ cdState' = [cdState EXCEPT ![k] = "empty"]
       /\ refreshPtrMatch' = RefreshPtrAfterDelete(k)
       /\ refreshVerStale' = RefreshVerStaleAfterDelete(k)
       /\ SetWitness("cooldown", "miss", "none", KeyAcct(k), "none", "none", "none", k)
     ELSE
       /\ cdState' = cdState /\ refreshPtrMatch' = refreshPtrMatch /\ refreshVerStale' = refreshVerStale
       /\ SetWitness("cooldown", "miss", "none", KeyAcct(k), "none", "none", "none", k)
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, refreshKey, refreshGen, lkgVars>>

CheckActive ==
  /\ opCount < MaxOps
  /\ \E k \in CooldownKeys :
       (cdState[k] /= "empty" \/ k = "leg_c1_a1") /\ CheckActiveFor(k)

(* Discovery confirms or conflicts with adopted observed identity (quota_cooldown.go:810-865). *)
ConfirmObservedFor(discAcct) ==
  /\ opCount < MaxOps /\ discAcct \in Accounts /\ obsAcct /= "none"
  /\ IF obsAcct = discAcct THEN
       /\ obsConfirmed' = TRUE
       /\ SetWitness("observed", "confirmed", "none", discAcct, obsAcct, "none", obsExec, "none")
     ELSE
       /\ obsConfirmed' = obsConfirmed
       /\ SetWitness("observed", "conflict", "none", discAcct, obsAcct, "none", obsExec, "none")
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, cdState, obsAcct, obsBaseCred, obsExec, obsWrapper, obsFromGen, obsToGen,
                 linVars, opVars, refreshVars, lkgVars>>

ConfirmObserved ==
  /\ opCount < MaxOps /\ obsAcct /= "none"
  /\ \E discAcct \in Accounts : ConfirmObservedFor(discAcct)

(* Observed-identity lookup: resolveObservedIdentityForExecutable (quota_cooldown.go:689-718). *)
ResolveObservedFor(baseCred, exec, discAcct, fileWrapper) ==
  /\ opCount < MaxOps /\ obsAcct /= "none"
  /\ baseCred \in Creds /\ exec \in Execs /\ discAcct \in OptAccounts /\ fileWrapper \in BOOLEAN
  /\ LET independent == fileWrapper /\ obsWrapper /\ obsExec /= "none" /\ obsExec = exec
         sameExec == obsExec = "none" \/ obsExec = exec
         lineageOK == independent \/ (obsBaseCred = baseCred /\ sameExec /\ gen = obsToGen)
         discMatches == discAcct \in {obsAcct, OtherAccount(obsAcct)}
     IN
       IF lineageOK /\ discMatches THEN
         SetWitness("observed", "hit", "none", discAcct, obsAcct, exec, obsExec, "none")
       ELSE
         SetWitness("observed", "miss", "none", discAcct, discAcct, exec, "none", "none")
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars, lkgVars>>

ResolveObserved ==
  /\ opCount < MaxOps /\ obsAcct /= "none"
  /\ \E baseCred \in Creds, exec \in Execs, discAcct \in OptAccounts, fileWrapper \in BOOLEAN :
       /\ \/ (baseCred = obsBaseCred /\ exec = obsExec /\ discAcct \in OptAccounts /\ ~fileWrapper)
          \/ (baseCred /= obsBaseCred /\ exec = obsExec /\ discAcct = obsAcct /\ fileWrapper \in BOOLEAN)
          \/ (baseCred = obsBaseCred /\ exec /= obsExec /\ discAcct = obsAcct /\ fileWrapper \in BOOLEAN)
       /\ ResolveObservedFor(baseCred, exec, discAcct, fileWrapper)

(* ---- 5. Async Quota Refresh Pointer+Version+Generation Fencing (antigravity_quota.go) ---- *)

(* Captures quotaReadLocked(k, entry) before unlocked I/O (antigravity_quota.go:254-276). *)
BeginRefreshFor(k) ==
  /\ opCount < MaxOps /\ refreshKey = "none" /\ k \in CooldownKeys /\ cdState[k] = "live"
  /\ refreshKey' = k /\ refreshGen' = gen /\ refreshPtrMatch' = TRUE /\ refreshVerStale' = FALSE
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, lkgVars, opCount>>

BeginRefresh ==
  /\ opCount < MaxOps /\ refreshKey = "none" /\ lastSurface /= "refresh"
  /\ \E k \in CooldownKeys : BeginRefreshFor(k)

(* Completes refresh via applyAntigravityQuota(read, snapshot) (antigravity_quota.go:278-308). *)
CompleteRefreshQuotaWith(snapAcct, inconclusive, snapFresh, clearLimit) ==
  /\ refreshKey /= "none"
  /\ snapAcct \in OptAccounts /\ inconclusive \in BOOLEAN /\ snapFresh \in BOOLEAN /\ clearLimit \in BOOLEAN
  /\ LET quality == IF inconclusive THEN "inconclusive" ELSE IF ~snapFresh THEN "stale_or_invalid" ELSE "valid"
         canApply ==
           /\ cdState[refreshKey] = "live"
           /\ refreshPtrMatch
           /\ ~refreshVerStale
           /\ gen = refreshGen
           /\ ~inconclusive
           /\ snapAcct = KeyAcct(refreshKey)
           /\ snapFresh
     IN
       IF canApply /\ clearLimit THEN
         /\ cdState' = [cdState EXCEPT ![refreshKey] = "empty"]
         /\ SetWitness("refresh", "cleared", quality, snapAcct, KeyAcct(refreshKey), "none", "none", refreshKey)
       ELSE IF canApply /\ ~clearLimit THEN
         /\ cdState' = cdState
         /\ SetWitness("refresh", "updated", quality, snapAcct, KeyAcct(refreshKey), "none", "none", refreshKey)
       ELSE
         /\ cdState' = cdState
         /\ SetWitness("refresh", "rejected", quality, snapAcct, "none", "none", "none", "none")
  /\ ClearRefresh
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, lkgVars, opCount>>

CompleteRefreshQuota ==
  /\ refreshKey /= "none"
  /\ LET entryReady == cdState[refreshKey] = "live" /\ refreshPtrMatch /\ ~refreshVerStale /\ gen = refreshGen
     IN \E snapAcct \in Accounts, inconclusive \in BOOLEAN, snapFresh \in BOOLEAN, clearLimit \in BOOLEAN :
          /\ \/ (snapAcct = KeyAcct(refreshKey) /\ ~inconclusive /\ snapFresh /\ clearLimit)
             \/ (entryReady /\ snapAcct = KeyAcct(refreshKey) /\ ~inconclusive /\ snapFresh /\ ~clearLimit)
             \/ (entryReady /\ snapAcct /= KeyAcct(refreshKey) /\ ~inconclusive /\ snapFresh /\ clearLimit)
             \/ (entryReady /\ snapAcct = KeyAcct(refreshKey) /\ inconclusive /\ snapFresh /\ clearLimit)
             \/ (entryReady /\ snapAcct = KeyAcct(refreshKey) /\ ~inconclusive /\ ~snapFresh /\ clearLimit)
          /\ CompleteRefreshQuotaWith(snapAcct, inconclusive, snapFresh, clearLimit)

(* Completes refresh via applyAntigravityLiveReading(read, reading) (antigravity_quota.go:310-335). *)
CompleteRefreshLiveWith(readingValid, clearLimit) ==
  /\ refreshKey /= "none" /\ readingValid \in BOOLEAN /\ clearLimit \in BOOLEAN
  /\ LET quality == IF readingValid THEN "valid" ELSE "stale_or_invalid"
         canApply ==
           /\ cdState[refreshKey] = "live"
           /\ refreshPtrMatch
           /\ ~refreshVerStale
           /\ gen = refreshGen
           /\ readingValid
     IN
       IF canApply /\ clearLimit THEN
         /\ cdState' = [cdState EXCEPT ![refreshKey] = "empty"]
         /\ SetWitness("refresh", "cleared", quality, "none", KeyAcct(refreshKey), "none", "none", refreshKey)
       ELSE IF canApply /\ ~clearLimit THEN
         /\ cdState' = cdState
         /\ SetWitness("refresh", "updated", quality, "none", KeyAcct(refreshKey), "none", "none", refreshKey)
       ELSE
         /\ cdState' = cdState
         /\ SetWitness("refresh", "rejected", quality, "none", "none", "none", "none", "none")
  /\ ClearRefresh
  /\ UNCHANGED <<trackerGenVars, obsVars, linVars, opVars, lkgVars, opCount>>

CompleteRefreshLive ==
  /\ refreshKey /= "none"
  /\ LET entryReady == cdState[refreshKey] = "live" /\ refreshPtrMatch /\ ~refreshVerStale /\ gen = refreshGen
     IN \E readingValid \in BOOLEAN, clearLimit \in BOOLEAN :
          /\ ((readingValid /\ clearLimit) \/ (entryReady /\ (readingValid \/ clearLimit)))
          /\ CompleteRefreshLiveWith(readingValid, clearLimit)

(* ---- 6. AntigravityLKGCache Memory & Disk Cross-Account / Cross-Binary Isolation ---- *)

(* Persists a fresh, conclusive, non-degraded ready diagnostic to memory + 0600 disk (antigravity_lkg_cache.go:110-139). *)
LkgSaveReadyFor(acct, exec) ==
  /\ opCount < MaxOps /\ acct \in Accounts /\ exec \in Execs
  /\ lkgMemAcct' = acct /\ lkgMemExec' = exec /\ lkgMemExpired' = FALSE
  /\ lkgDiskAcct' = acct /\ lkgDiskExec' = exec /\ lkgDiskExpired' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "saved", "none", acct, acct, exec, exec, "none")
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars>>

LkgSaveReady ==
  /\ opCount < MaxOps
  /\ \E acct \in Accounts, exec \in Execs : LkgSaveReadyFor(acct, exec)

(* Rejects failed, degraded, inconclusive, or empty diagnostic without modifying LKG (antigravity_lkg_cache.go:114-120). *)
LkgSaveRejectedFor ==
  /\ opCount < MaxOps
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "ignored", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars, lkgVars>>

LkgSaveRejected ==
  /\ opCount < MaxOps /\ (lkgMemAcct /= "none" \/ opCount = 0)
  /\ LkgSaveRejectedFor

(* Advances wall clock past 24h LKG TTL (antigravity_lkg_cache.go:179,328). *)
LkgExpire ==
  /\ opCount < MaxOps
  /\ (lkgMemAcct /= "none" /\ ~lkgMemExpired) \/ (lkgDiskAcct /= "none" /\ ~lkgDiskExpired)
  /\ lkgMemExpired' = (lkgMemAcct /= "none")
  /\ lkgDiskExpired' = (lkgDiskAcct /= "none")
  /\ opCount' = opCount + 1
  /\ ClearWitnesses
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars,
                 lkgMemAcct, lkgMemExec, lkgDiskAcct, lkgDiskExec>>

(* Purges memory + disk LKG on authentication_required or credential change (antigravity_lkg_cache.go:189-201,227-231). *)
LkgInvalidate ==
  /\ opCount < MaxOps /\ (lkgMemAcct /= "none" \/ lkgDiskAcct /= "none")
  /\ lkgMemAcct' = "none" /\ lkgMemExec' = "none" /\ lkgMemExpired' = FALSE
  /\ lkgDiskAcct' = "none" /\ lkgDiskExec' = "none" /\ lkgDiskExpired' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "cleared", "none", "none", "none", "none", "none", "none")
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars>>

(* Transient-failure fallback lookup: hits only on exact (acct, exec, unexpired);
   any conflict or expiry immediately purges BOTH memory and disk (antigravity_lkg_cache.go:145-185,223-257). *)
LkgLookupFallbackFor(queryAcct, queryExec) ==
  /\ opCount < MaxOps /\ queryAcct \in Accounts /\ queryExec \in Execs
  /\ IF lkgMemAcct = "none" THEN
       /\ UNCHANGED lkgVars
       /\ SetWitness("lkg", "miss", "none", queryAcct, "none", queryExec, "none", "none")
     ELSE IF lkgMemAcct = queryAcct /\ lkgMemExec = queryExec /\ ~lkgMemExpired THEN
       /\ UNCHANGED lkgVars
       /\ SetWitness("lkg", "hit", "none", queryAcct, lkgMemAcct, queryExec, lkgMemExec, "none")
     ELSE
       /\ lkgMemAcct' = "none" /\ lkgMemExec' = "none" /\ lkgMemExpired' = FALSE
       /\ lkgDiskAcct' = "none" /\ lkgDiskExec' = "none" /\ lkgDiskExpired' = FALSE
       /\ SetWitness("lkg", "miss", "none", queryAcct, "none", queryExec, "none", "none")
  /\ opCount' = opCount + 1
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars>>

LkgLookupFallback ==
  /\ opCount < MaxOps
  /\ \E queryAcct \in Accounts, queryExec \in Execs :
       (lkgMemAcct /= "none" \/ (queryAcct = "a1" /\ queryExec = "e1"))
       /\ LkgLookupFallbackFor(queryAcct, queryExec)

(* Daemon restart reloads LKG from disk, skipping expired entries (antigravity_lkg_cache.go:78-97,307-336). *)
LkgRestartReloadFor ==
  /\ opCount < MaxOps
  /\ IF lkgDiskAcct /= "none" /\ ~lkgDiskExpired THEN
       /\ lkgMemAcct' = lkgDiskAcct /\ lkgMemExec' = lkgDiskExec /\ lkgMemExpired' = FALSE
     ELSE
       /\ lkgMemAcct' = "none" /\ lkgMemExec' = "none" /\ lkgMemExpired' = FALSE
  /\ opCount' = opCount + 1
  /\ SetWitness("lkg", "reloaded", "none", "none", lkgMemAcct', "none", lkgMemExec', "none")
  /\ UNCHANGED <<trackerGenVars, cdState, obsVars, linVars, opVars, refreshVars, lkgDiskVars>>

LkgRestartReload ==
  /\ opCount < MaxOps /\ (lkgDiskAcct /= "none" \/ opCount = 0)
  /\ LkgRestartReloadFor

Quiescent ==
  /\ Idle
  /\ UNCHANGED vars

Next ==
  \/ OpStart
  \/ OpFinishRecord429
  \/ OpFinishClear
  \/ OpFinishAdoptOnly
  \/ OpFinishAdoptAndRecord
  \/ DirectRecord429
  \/ DirectClear
  \/ DirectAdopt
  \/ ClearRuntime
  \/ InvalidateOAuth
  \/ CredSwitch
  \/ ClearExceptAccount
  \/ ExpireCooldown
  \/ CheckActive
  \/ ConfirmObserved
  \/ ResolveObserved
  \/ BeginRefresh
  \/ CompleteRefreshQuota
  \/ CompleteRefreshLive
  \/ LkgSaveReady
  \/ LkgSaveRejected
  \/ LkgExpire
  \/ LkgInvalidate
  \/ LkgLookupFallback
  \/ LkgRestartReload
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ---- Safety Invariants & Action Properties ---- *)

LkgMemoryDiskCoherence ==
  /\ (lkgMemAcct /= "none") =>
       (lkgDiskAcct = lkgMemAcct /\ lkgDiskExec = lkgMemExec /\ lkgDiskExpired = lkgMemExpired)
  /\ (lkgMemAcct = "none") =>
       (lkgDiskAcct = "none" \/ lkgDiskExpired)

NoCrossAccountCacheLeakageStep ==
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "hit") =>
       /\ lkgMemAcct /= "none" /\ ~lkgMemExpired
       /\ lastServedAcct' = lastQueryAcct' /\ lastServedAcct' = lkgMemAcct
       /\ lastServedExec' = lastQueryExec' /\ lastServedExec' = lkgMemExec
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "miss" /\ lkgMemAcct /= "none") =>
       (lkgMemAcct' = "none" /\ lkgDiskAcct' = "none")
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "cleared") =>
       (lkgMemAcct' = "none" /\ lkgDiskAcct' = "none")
  /\ (lastSurface' = "lkg" /\ lastActionResult' = "ignored") =>
       /\ lkgMemAcct' = lkgMemAcct /\ lkgMemExec' = lkgMemExec /\ lkgMemExpired' = lkgMemExpired
       /\ lkgDiskAcct' = lkgDiskAcct /\ lkgDiskExec' = lkgDiskExec /\ lkgDiskExpired' = lkgDiskExpired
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
       \/ /\ obsAcct /= "none" /\ gen = obsToGen /\ opGen = obsFromGen
          /\ ~IsLoginKey(opKey) /\ KeyAuth(opKey) = obsBaseCred /\ KeyAcct(opKey) = obsAcct
          /\ gen' = gen /\ obsAcct' = obsAcct
       \/ /\ linKind /= "none" /\ gen = linToGen
          /\ opGen >= linFromGen /\ opGen < linToGen
          /\ \/ (linKind = "auth" /\ KeyAuth(opKey) = linTarget)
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
  (lastSurface' = "refresh" /\ lastActionResult' \in {"cleared", "updated"}) =>
    /\ refreshKey /= "none"
    /\ cdState[refreshKey] = "live"
    /\ refreshPtrMatch
    /\ ~refreshVerStale
    /\ gen = refreshGen
    /\ lastRefreshQuality' = "valid"
    /\ lastMutatedKey' = refreshKey
    /\ lastServedAcct' = KeyAcct(refreshKey)
    /\ (lastQueryAcct' /= "none") => (lastQueryAcct' = KeyAcct(refreshKey))
    /\ (\A k \in CooldownKeys : k /= refreshKey => cdState'[k] = cdState[k])

RefreshPointerVersionAndGenIsolation == [][RefreshPointerVersionAndGenIsolationStep]_vars

ObservedIdentityIsolationStep ==
  /\ (lastSurface' = "observed" /\ lastActionResult' = "hit") =>
       /\ obsAcct /= "none"
       /\ lastServedAcct' = obsAcct
       /\ lastServedExec' = obsExec
       /\ lastQueryAcct' \in {obsAcct, OtherAccount(obsAcct)}
       /\ \/ (obsWrapper /\ lastQueryExec' = obsExec)
          \/ (lastQueryExec' = obsExec /\ gen = obsToGen)
  /\ (lastSurface' = "observed" /\ lastActionResult' = "confirmed") =>
       /\ obsAcct /= "none" /\ lastQueryAcct' = obsAcct /\ obsConfirmed' = TRUE
  /\ (lastSurface' = "observed" /\ lastActionResult' = "conflict") =>
       /\ obsAcct /= "none" /\ lastQueryAcct' /= obsAcct /\ obsConfirmed' = obsConfirmed

ObservedIdentityIsolation == [][ObservedIdentityIsolationStep]_vars

=============================================================================
