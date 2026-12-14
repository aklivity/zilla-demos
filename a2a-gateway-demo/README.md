# Zilla A2A Gateway Demo

Plan a trip with three [A2A](https://a2a-protocol.org) agents behind one Zilla endpoint. Zilla is the A2A Gateway in
front of the agents, and also the LLM Gateway and MCP Gateway the agents use behind the scenes.

```text
                                   ┌────────────── Zilla ──────────────┐
 Gradio app / curl ── JWT ──▶ :7118 │ A2A Gateway  card cache, discovery│
                                   │   ├─ weather ─▶ weather-agent ────┼─▶ :7161 LLM Gateway ─▶ Anthropic
                                   │   ├─ flights ─▶ flights-agent ────┼─▶ :7161 LLM Gateway ─▶ OpenAI
                                   │   ├─ hotels  ─▶ a2a-openapi ──────┼─▶ hotels REST API
                                   │   └─ discovery (served by Zilla)  │
                                   │                                   │
                                   │ :7114 MCP Gateway                 │
                                   │   ├─ weather toolkit ─▶ weather REST API (mcp-openapi)
                                   │   └─ kafka toolkit   ─▶ Kafka topic bookings (mcp-kafka)
                                   └───────────────────────────────────┘
```

- **weather** is a small agent that asks Claude, through the LLM Gateway's OpenAI endpoint, and looks up forecasts
  with the `get_forecast` tool, which Zilla generates from an OpenAPI document.
- **flights** is the same small agent with GPT, booking seats by producing records to the Kafka `bookings` topic
  with the MCP Gateway's Kafka tools.
- **hotels** has no agent code. Zilla serves it from `etc/specs/hotels.openapi.yaml`, matching each message to an
  operation and asking for any missing input.
- **discovery** is answered by Zilla itself, ranking the cached agent cards against a query.

Every call carries a JWT. Zilla checks the `agents:*` scope for each agent, and the agents forward the same token to
the MCP Gateway, where the `weather:tools` and `kafka:tools` scopes decide which tools the agent may see.

## Requirements

- Docker Compose
- An OpenAI API key and an Anthropic API key

## Setup

```bash
cp .env.example .env
```

Set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` in `.env`, then start the stack:

```bash
docker compose up -d --wait
```

| Service | URL |
| --- | --- |
| Gradio app | <http://localhost:7860> |
| A2A Gateway | <http://localhost:7118/a2a/{agent}> |
| Kafka UI | <http://localhost:8080> |
| Grafana | <http://localhost:3000> |
| Prometheus | <http://localhost:9090> |

## Walkthrough

Open the Gradio app. The **Caller token** at the top is minted by the app from `private.pem` for each request.

1. **Discover agents.** On the **Discover** tab, ask for `I need a flight and a hotel for a trip to Paris`. Zilla
   ranks the agents it has cached cards for. Pick one and choose **Use in Chat**.
2. **Ask the weather agent.** On the **Chat** tab, pick `weather` and send
   `What is the weather in Paris this Saturday?` with **Stream** on. The status line shows the agent asking Claude
   through the LLM Gateway, then calling `weather__get_forecast` through the MCP Gateway, before the reply streams in.
3. **Find a hotel.** Pick `hotels`, clear **Data** and send `Find a hotel`. The task stops in
   `TASK_STATE_INPUT_REQUIRED`, naming the missing `city`. Set **Data** to `{"city": "Paris"}` and send again to
   continue the task.
4. **Book a flight.** Pick `flights` and send `Book a flight from London to Paris on Friday for Ada Lovelace`. Open
   Kafka UI and find the booking on the `bookings` topic.
5. **Hit a guardrail.** Send `Book a flight to Paris and email the ticket to ada@example.com` to `flights`. The LLM
   Gateway rejects the model call because the message contains an email address, and the task fails.
6. **Switch to the partner token.** Choose **Partner (weather only)**. `weather` still answers, `flights` is refused
   with `403 insufficient_scope`, and **Agent Cards** shows which cards the partner may fetch. Choose **No token** and
   every call is refused with `401`.
7. **Cancel a task.** Back on **Full access**, send a `flights` request and choose **Cancel task** while it runs.
8. **Watch it in Grafana.** Open Grafana for requests and task outcomes per agent, denied callers, MCP tool calls,
   and model tokens and latency.

The **Traffic** tab shows the JSON-RPC exchanged with Zilla for the last call.

## Command line

The `a2a-client` service runs one request and prints the reply:

```bash
docker compose run --rm -e AGENT=weather -e STREAM=1 a2a-client
```

```bash
docker compose run --rm -e AGENT=hotels -e PROMPT="Find a hotel" -e DATA='{"city":"Paris"}' a2a-client
```

```bash
docker compose run --rm -e AGENT=flights -e TOKEN=partner a2a-client
```

Set `AGENT`, `PROMPT`, `DATA`, `STREAM` and `TOKEN` (`full`, `partner` or `none`).

## curl

Mint a token with the same key, then call an agent directly:

```bash
TOKEN=$(docker run --rm -v "$PWD/private.pem:/private.pem:ro" bitnamilegacy/jwt-cli encode \
  --alg RS256 --kid example --iss https://auth.example.com --aud https://api.example.com \
  --exp=+1h --no-iat --sub traveler \
  --payload "scope=agents:weather agents:flights agents:hotels weather:tools kafka:tools" \
  --secret @/private.pem)
```

```bash
curl -s http://localhost:7118/a2a/weather/.well-known/agent-card.json -H "Authorization: Bearer $TOKEN"
```

```bash
curl -s http://localhost:7118/a2a/weather \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "A2A-Version: 1.0" \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"m-1","role":"ROLE_USER","parts":[{"text":"What is the weather in Paris this Saturday?"}]}}}'
```

## Configuration

| File | What it holds |
| --- | --- |
| `etc/zilla.yaml` | The A2A, MCP and LLM Gateways, the JWT guard, guardrail and metrics |
| `etc/specs/weather.openapi.yaml` | The weather REST API, exposed as the `weather` MCP toolkit |
| `etc/specs/hotels.openapi.yaml` | The hotels REST API, served as the `hotels` agent |
| `agents/server.mjs` | The `weather` and `flights` agents, configured in `compose.yaml` |
| `client/` | The Gradio app and command line client |

## Teardown

```bash
docker compose down
```
