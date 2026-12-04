# Providers / smart playback (Phases 2, 3, 4-backend) — progress

Branch `wt/providers`. Status is updated at the end of each phase (see the bottom of this file for the API contract).

## Phase 2 — provider interface + TorBox adapter: done

- `api/app/providers/`: `errors.py` (ProviderError hierarchy), `base.py` (interface + capability tri-state),
  `resilience.py` (circuit breaker, hard timeouts, semaphore, single-flight, backoff), `registry.py` (config +
  strategies), `torbox.py` (adapter over the unchanged `app/torbox.py`), `media.py` (signed relay handles).
- `TorBoxError` now subclasses `ProviderError` (same name, same codes), so every existing `except TorBoxError` and the
  existing exception handler behave as before.
- playback / resolver / library / worker / admin status go through the registry. TorBox-only installs use the same
  endpoints, Redis keys and responses (test `test_torbox_play_flow_unchanged` pins the call sequence).
