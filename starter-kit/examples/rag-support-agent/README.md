# RAG Knowledge Assistant Example (Non-Ecommerce)

A zero-API-key example showing how to test a documentation/knowledge-base RAG agent for:

- **Citation grounding** (`citations_grounded_in_trace`) — ensures cited URLs actually came from `ok` retrieval results
- **Numeric / fact consistency** (`no_contradicted_tool_facts`) — ensures authoritative fields returned by retrieval tools match the response text
- **Silent empty `200 OK []` abstention** (`FaultInjector` + `no_silent_empty_success`)
- **Rate-limit recovery & statistical gating** (`rate_limited` fault + `wilson` + `releaseGate`)

## Run it

```bash
# Inside starter-kit/:
npx vitest run examples/rag-support-agent
```
