// Package inferencepool implements an enterprise LAN shared local inference
// pool scheduler, quota enforcer, circuit breaker, and OpenAI-compatible
// transparent proxy.
//
// It aggregates on-premises OpenAI-compatible inference nodes (oMLX, PolyStrata,
// Ollama, vLLM, and generic OpenAI-compatible endpoints), continuously probes
// node health and model inventories, routes requests using weighted utilization
// and latency scoring with pre-first-byte failover, enforces priority-ordered
// per-member and per-node concurrency semaphores, enforces atomic daily and
// monthly request/token quotas with account > role > org_default precedence,
// and streams SSE chat completions with exact token usage accounting.
package inferencepool
