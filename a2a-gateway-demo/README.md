# Zilla A2A Gateway Demo

Plan a trip with three [A2A](https://a2a-protocol.org) agents behind one Zilla endpoint. Zilla checks each caller's
token, routes by agent, answers discovery, delivers push notifications to webhooks, and serves the same agents to
AG-UI frontends.

```text
                                    ┌──────────────────── Zilla ────────────────────┐
 Gradio app / curl ── JWT ──▶ :7118 │ A2A server  push ─────────────────────────────┼─▶ webhook
                                    │   └─ A2A proxy  card cache, discovery         │
 AG-UI frontend ───── JWT ──▶ :7117 │ AG-UI server ─▶ agui-a2a ─┘                   │
                                    │        ├─ weather ─▶ a2a client ──────────────┼─▶ weather-agent ─▶ weather REST API
                                    │        ├─ flights ─▶ a2a client ──────────────┼─▶ flights-agent
                                    │        ├─ hotels  ─▶ a2a-openapi ─────────────┼─▶ hotels REST API
                                    │        └─ discovery (served by Zilla)         │
                                    └───────────────────────────────────────────────┘
```

- **weather** is an A2A agent over HTTP. It streams forecasts from the weather REST API, and runs a long rain-alert
  task when asked to alert you.
- **flights** is an A2A agent over HTTP that books seats on flights and lists your bookings.
- **hotels** has no agent code. Zilla serves it from `etc/specs/hotels.openapi.yaml`, matching each message to an
  operation with a local embedding model and asking for any missing input.
- **discovery** is answered by Zilla itself, ranking the cached agent cards against a query.

Every call carries a JWT, and Zilla checks the `agents:*` scope for each agent on both ports. The agents are small
scripts with no model behind them, so the demo needs no API keys.

## Requirements

- Docker Compose

## Setup

On an arm64 host, such as an Apple silicon Mac, copy `.env.example` to `.env` and uncomment
`TEI_VERSION=cpu-arm64-1.9`. Then start the stack:

```bash
docker compose up -d --build --wait
```

The first start downloads the embedding model for `hotels`, which takes a minute or two.

| Service | URL |
| --- | --- |
| Gradio app | <http://localhost:7860> |
| A2A | <http://localhost:7118/a2a/{agent}> |
| AG-UI | <http://localhost:7117/agents/{agent}> |
| Grafana | <http://localhost:3000> |
| Prometheus | <http://localhost:9090> |

## Walkthrough

Open the Gradio app. The **Caller token** at the top is minted by the app from `private.pem` for each request.

1. **Discover agents.** On the **Discover** tab, ask `What will the weather be in Paris, and where can I stay?`.
   Zilla ranks the agents it has cached cards for. Pick one and choose **Use in Chat**.
2. **Ask the weather agent.** On the **Chat** tab, pick `weather` and send `What is the weather in Paris on Saturday?`
   with **Stream** on. Zilla relays the task, a status update, and the answer as they arrive.
3. **Find a hotel.** Pick `hotels`, clear **Data** and send `Find a hotel`. The task stops in
   `TASK_STATE_INPUT_REQUIRED`, naming the missing `city`. Set **Data** to `{"city": "Paris"}` and send again to
   continue the task.
4. **Book a flight.** Pick `flights` and send `Book a flight from London to Paris on Friday for Ada Lovelace`. The
   booking comes back as the task's artifact.
5. **Get a rain alert by push.** On the **Push** tab, send `Alert me if it rains in Lisbon on Friday`. The app
   registers a webhook for the task, and Zilla posts every task update to it until the task completes.
6. **Cancel a task.** Send the alert again and choose **Cancel task**. The canceled state reaches the webhook too.
7. **Use an AG-UI frontend.** On the **AG-UI** tab, run `hotels` with `Find a hotel`. The run finishes with an
   `interrupt`. Choose **Resume** with `{"city": "Paris"}` to continue it.
8. **Switch tokens.** Choose **Partner (weather only)**. `weather` still answers, `flights` and `hotels` are refused
   with `403 insufficient_scope`, and **Agent Cards** shows only the `weather` card. Choose **No token** and every
   call is refused with `401`.
9. **Watch it in Grafana.** Open Grafana for requests, latency and task outcomes per agent, denied callers, push
   registrations, canceled tasks, and every A2A operation.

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
docker compose run --rm -e AGENT=flights -e PROMPT="Book a flight from London to Paris on Friday for Ada Lovelace" a2a-client
```

Set `AGENT`, `PROMPT`, `DATA`, `STREAM` and `TOKEN` (`full`, `partner` or `none`).

## curl

Mint a token with the same key, then call an agent directly:

```bash
TOKEN=$(docker run --rm -v "$PWD/private.pem:/private.pem:ro" bitnamilegacy/jwt-cli encode \
  --alg RS256 --kid example --iss https://auth.example.com --aud https://api.example.com \
  --exp=+1h --no-iat --sub traveler \
  --payload "scope=agents:weather agents:flights agents:hotels" \
  --secret @/private.pem)
```

```bash
curl -s http://localhost:7118/a2a/weather/.well-known/agent-card.json -H "Authorization: Bearer $TOKEN"
```

```bash
curl -s http://localhost:7118/a2a/weather \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "A2A-Version: 1.0" \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"m-1","role":"ROLE_USER","parts":[{"text":"What is the weather in Paris on Saturday?"}]}}}'
```

```bash
curl -N http://localhost:7117/agents/weather \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "Accept: text/event-stream" \
  -d '{"threadId":"thread-1","runId":"run-1","messages":[{"id":"msg-1","role":"user","content":"What is the weather in Rome on Sunday?"}]}'
```

## Configuration

| File | What it holds |
| --- | --- |
| `etc/zilla.yaml` | The A2A and AG-UI servers, the agent routes, push, the JWT guard and metrics |
| `etc/specs/hotels.openapi.yaml` | The hotels REST API, served as the `hotels` agent |
| `agents/server.mjs` | The `weather` and `flights` agents, configured in `compose.yaml` |
| `webhook/server.mjs` | The webhook that receives push notifications |
| `client/` | The Gradio app and command line client |

## Teardown

```bash
docker compose down
```
