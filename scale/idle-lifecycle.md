# Idle lifecycle: no pod by default, spin-up on login, down after 30 min idle

## The requirement

1. Nothing runs by default: onboarding creates objects, no pod.
2. First portal login (or every portal visit while down) spins the pod up.
3. The pod mounts the user's PVC — history and configuration are exactly as
   they were (DSH sessions are JSONL files on the PVC; replay is automatic).
4. 30 minutes without activity → pod scales to zero again.

## Ownership of the replica count (the part that must not fight itself)

| Event | Who acts | Rule |
|---|---|---|
| Onboarding (CR created) | operator | creates Deployment with **replicas: 0** — nothing runs |
| Portal visit (`/dsh`) | portal | patches scale to 1, waits ready, deep-links (only if not suspended) |
| Suspend (`spec.suspended: true`) | operator | patches scale to 0 permanently |
| **Idle > timeout** | operator timer | patches scale to 0, status phase `IdleScaled` |
| Never | operator (running, not suspended) | does NOT touch replicas — the idler's scale-down and the portal's scale-up are the only writers while active |

Without this split, an operator enforcing "replicas: 1" would immediately
undo the idler's scale-down.

## Activity: what counts, and how it is observed

DSH has no web-session idle shutdown, and Kubernetes cannot see app-level
requests — so a tiny **in-path proxy** provides the activity signal:

```
oauth2-proxy (:8080) → idler (:3081) → dsh (:3080)
```

`idler.js` (in the dsh container, started by the entrypoint) forwards
everything unchanged and counts as activity:

- any HTTP request through it (the browser GUI polls while it is open), and
- any currently open stream — WebSocket upgrade or in-flight SSE response.

Open streams count as activity because a turn mid-generation holds an open
SSE connection: the 30-min idle rule can therefore never scale down a pod
that is still answering a model call.

The idler writes its state to the **PVC** every 15 s:
`/data/dsh/.idler-state` = `{"last": <epoch ms>, "open": <open streams>}`.
Writing to the PVC means "idle since" survives scale cycles.

The operator's timer (every 60 s, for non-suspended users with a running
pod) reads that file via one `exec cat` — cheap because it only runs for
pods that are actually up; suspended users cost nothing to check.

## The timeline the user experiences

```
portal login ─▶ ensure DshUser CR (operator reconciles, < 5 s)
             ─▶ portal patches scale 1 ─▶ PVC attach (5–20 s, storage-class dependent)
             ─▶ containers start, oauth2-proxy ready ─▶ token exchange ─▶ DSH UI
             total cold start: ~15–40 s — set this expectation in the portal
             ("starting your workspace…") instead of a bare redirect.

30 min idle  ─▶ operator scales to 0 ─▶ Route/portal keep working; next visit
             repeats the warm-up, replays every session from the PVC.
```

## Races and edge cases (all handled by the rules above)

- **Login during idle-scale-down**: the token exchange and first API calls
  are themselves requests → the idler resets the timer, so the idler never
  scales down a just-warmed pod.
- **Turn in flight at the 30-min mark**: an open SSE counts as activity →
  not scaled down. Only a truly silent, stream-less session idles out.
- **Suspended user opens the portal**: portal checks the CR first and
  refuses; it does not wake the pod.
- **Node failure while idle**: Deployment at 0 replicas needs nothing; a
  running pod is recreated by the Deployment, PVC reattaches.
- **Timer crash**: missed checks are harmless — idleness is recomputed from
  the persisted timestamp on the next tick, not from "time since last tick".
- **Clock**: the idler writes its own epoch (same node clock as the
  operator); use the idler's timestamp, not the operator's local now, if
  nodes' clocks could drift — compare against the pod's file value.

## Warm pool (optional): instant startup for the handful of hottest users

**Why generic warm containers cannot work:** Kubernetes mounts a PVC when the
pod is created; volumes are immutable in a running pod spec. A pre-running
"empty" warm container can never retroactively mount *the user's* PVC — and
swapping the PVC into the pod template would recreate the pod (cold start
again). Warmth is therefore necessarily **per-user**.

**The LRU warm pool:** the operator keeps the `WARM_POOL_SIZE` most recently
active users' pods **running past the idle timeout** (containers up, DSH
ready); everyone else scales to zero exactly as before.

- **Ranking signal**: the portal stamps `status.lastSeenAt` on the DshUser CR
  at every `/dsh` visit. The pod's PVC copy of the idler state cannot serve
  suspended users (no pod to exec), so the CR status is the only cheap
  cross-user signal.
- **Membership rule**: warm = ranked in the top N **and** `lastSeenAt` within
  `WARM_MAX_AGE_HOURS` (a user away for a week must not hold a slot forever).
- **Effect**: a returning hot user skips the PVC attach + container start
  entirely — portal → token → UI in ~1–2 s. Everyone else keeps the
  15–40 s cold start. A brand-new user's first login can never be warmed
  (no PVC history to mount yet).
- **Decision consolidation**: the pool manager (one namespace-wide loop in
  the operator, every 60 s) is the single replica decision-maker:
  suspended → 0; warm → 1; otherwise running pods are evaluated against the
  30-min idle rule; stopped pods stay stopped until the portal warms them.
  Pre-warming is safe: the pod boots, prints a fresh launch token, and sits
  ready — the next login deep-links instantly.

**Interaction with the egress token (real, must be decided):** a warm pod
does not restart, so with Option A (boot-time client-credentials exchange)
its token ages. nginx read the header from the environment at config load;
DSH resolves credential references per request but that does not reach the
sidecar's env. Pick one:
1. **Long TTL for egress tokens** (≥ 24 h) — simplest; the token is already
   audience-restricted to Kong's LLM routes and Kong still attributes every
   call, so the added exposure is small.
2. **Sidecar refresh loop** — re-fetch the token every TTL/2 and rewrite the
   nginx conf + `nginx -s reload`. Graceful reloads drain old workers, which
   can cut an in-flight SSE stream mid-turn — accept only if DSH's
   `llm/retry` covers your upstreams, or refresh only when idle.

**Cost:** 8 warm pods ≈ 8 × (0.35 core, 0.6 Gi *requests*) reserved; actual
idle usage is far lower. Node-drains restart warm pods (they are plain
Deployments) — the pool self-heals.

## Sizing note

1000 users, ~50 concurrent: ~50 running pods at any moment, ~950 CRs with
zero running containers. The idle timer does 50 `exec cat` calls per minute —
negligible. This is the cheap steady state; no external autoscaler (KEDA et
al.) is needed for this shape.
