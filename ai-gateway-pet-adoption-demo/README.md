# Zilla Plus AI Gateway Pet Adoption Demo

Adopt a dog with a team of [A2A](https://a2a-protocol.org) agents from different organisations, all behind one Zilla
Plus gateway. An adoption coordinator searches two shelters, asks a vet about the best match, checks the adopter's
tenancy with their consent, then applies and books a meet-and-greet. Every agent acts on the adopter's behalf with a
token made for it alone, every agent call travels over Kafka, and every model and tool call goes through Zilla.

```text
                                    ┌─────────────────────────── Zilla Plus ───────────────────────────┐
   chat UI ── Ada's token ──▶ :7117 │ public A2A    coordinator ─────────▶ a2a client ─────────────────┼─▶ coordinator
                                    │               happy-paws, northside ──┐                          │       │
 coordinator ─ Ada's token ─▶ :7118 │ internal A2A  happy-paws, northside ──┤                          │ ◀─────┘
                                    │               city-vets ──────────────┼─▶ a2a-kafka              │
                                    │               tenancy, needs consent ─┘   exchanges the token    │
                                    │                                           for each partner       │
                                    │                                              │                   │
                                    │                                      encrypts token and values ──┼─▶ Kafka
                                    │                                              │                   │
                                    │               kafka-a2a checks the partner token ─▶ a2a client ──┼─▶ partner agents
  agents ───────────────────▶ :7114 │ MCP           shelters, vets, tenancy, breeds ─▶ mcp-openapi ────┼─▶ tool REST APIs
  agents ───────────────────▶ :7161 │ LLM           gpt-*, claude-*, gemini-* ─────────────────────────┼─▶ model providers
                                    └──────────────────────────────────────────────────────────────────┘
```

| Agent | Organisation | Model | Skills | Reachable from the chat UI |
|---|---|---|---|---|
| `coordinator` | Adoption platform | Anthropic | `plan_adoption` | Yes |
| `happy-paws` | Happy Paws Rescue | OpenAI | `search_pets`, `submit_application`, `book_meeting` | Yes |
| `northside` | Northside Dogs Trust | Gemini | `search_pets`, `submit_application`, `book_meeting` | Yes |
| `city-vets` | City Vets | Gemini | `health_summary` | No, private |
| `tenancy` | Tenancy reference service | OpenAI | `verify_tenancy` | No, private |

What the demo shows:

- **Public and private agents on one gateway.** The chat UI's listener, `:7117`, routes only to the coordinator and the
  two shelters. City Vets and the tenancy service are reachable only on the internal listener, `:7118`, which only the
  coordinator uses.
- **Agents act on the user's behalf.** Ada signs in with Keycloak. For each partner, Zilla exchanges her token for one
  with that partner's audience (RFC 8693 token exchange), caches it per user, and puts it on the Kafka record. The
  partner's side of Zilla decrypts and checks it before calling the agent.
- **Consent the gateway enforces.** The tenancy check needs the `tenancy:verify` scope, which Keycloak adds to Ada's
  token only after she approves it on a consent screen. Without it, Zilla answers 403 and nothing reaches Kafka.
- **Kafka between agents.** Every call to a partner agent goes through a request topic and a reply topic per partner.
- **Encrypted in Kafka.** The exchanged token travels in each record's `zilla:credentials` header as a JWE, encrypted
  with one key from a filesystem vault, and Zilla encrypts every record value with a second key. A reply is decrypted
  only for the caller who is waiting for it, and a request only for `kafka-a2a`, which has a fetch identity of its own.
  Kafka never stores a token or a message in the clear.
- **Tools over MCP.** Agents call their REST APIs as MCP tools that Zilla generates from OpenAPI specs. Each agent calls
  with the token it was given, and Zilla checks that Keycloak issued it.
- **Several LLM providers.** Agents send OpenAI-style requests to one Zilla listener, and the model name picks the
  provider.

The coordinator follows a fixed plan. The models write the replies; they don't choose the steps.

## Requirements

- Docker Compose
- A Zilla Plus licence key
- OpenAI, Anthropic and Gemini API keys. An agent without its provider's key skips the model and replies with a plain
  summary.

The demo runs `ghcr.io/aklivity/zilla-plus:2.4.0-rc1`. To use a different image, set `ZILLA_IMAGE` in `.env`.

## Setup

Copy `.env.example` to `.env` and set `ZILLA_PLUS_LICENSE_KEY`. Add `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY` and `GEMINI_API_KEY`. Then start the stack:

```bash
docker compose up -d --wait
```

| Service | URL |
|---|---|
| Chat UI | http://localhost:7860 |
| Keycloak (admin / admin) | http://localhost:8080 |
| Grafana | http://localhost:3000 |
| Prometheus | http://localhost:9090 |

If a host port is taken, change it in `.env`. The chat UI must stay on port 7860, because Keycloak only redirects
there.

## Walkthrough

1. Open http://localhost:7860 and sign in as `ada` with password `ada-secret`. **Your token** shows Ada's token: its
   audience includes `pet-adoption`, and its scope is `openid`.
2. Send the suggested request: *I'd like to adopt a calm dog that's good with kids. I live in a flat.* The coordinator
   reports each step in the chat, and **What Zilla does** draws every call as it passes through Zilla:
   - It searches Happy Paws and Northside in parallel.
   - It scores the dogs with the breeds tool: a flat rules out the high-energy breeds.
   - It asks City Vets about the best match.
   - It tries the tenancy check. Zilla refuses it, because Ada's token has no `tenancy:verify` scope.

   The map shows Zilla as one band with five parts: the public and internal A2A listeners, A2A over Kafka, MCP and
   LLM. Each call is a line through it, colored by protocol, and a refused call ends in a red cross. Below the map, the
   trace lists each call with its timing and what Zilla did: which token it checked, the audience and scope it
   exchanged the token for, and the Kafka topic it used. Each partner's own MCP and LLM calls appear under the call
   that triggered them. Select a row to replay it on the map.
3. The coordinator asks for consent. Select **Allow tenancy check**. Keycloak shows its consent screen: *Let the
   adoption platform verify your tenancy with your landlord*. Approve it.
4. The chat UI resumes the coordinator's task with Ada's new token, now with scope `openid tenancy:verify`. The
   coordinator verifies the tenancy, applies for the dog and books a meet-and-greet, then replies.
5. Use **Call directly** above the map:
   - **Happy Paws** and **Northside** answer through the public listener and Kafka, and the trace shows which token
     audience the shelter's agent received.
   - **City Vets** and **Tenancy** get a 404 from Zilla: the public listener has no route to them.

To decline instead, select **Decline** on the consent card, or decline on Keycloak's consent screen. The coordinator
stops before applying.

Keycloak remembers a consent once it is given. To see the consent screen again, select **sign out and reset consent**.

## Look inside

Each partner agent logs the token it received. The audience is the partner's own, and the subject is Ada's user ID:

```bash
docker compose logs tenancy
```

```text
SendMessage aud="tenancy" azp=zilla-exchange sub=a6a0c1f4-7d2c-4c1a-9a51-0000000000ad scope="tenancy:verify"
```

Read a topic straight from Kafka. The value is ciphertext, and the token in the `zilla:credentials` header is a JWE:
five dot-separated parts, starting with `eyJhbGciOiJ2YXVsdC13cmFwIiwiZW5jIjoiQTI1NkdDTSIsImN0eSI6IkpXVCJ9`, the header
`{"alg":"vault-wrap","enc":"A256GCM","cty":"JWT"}`:

```bash
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:29092 \
  --topic tenancy-requests --from-beginning --property print.headers=true --timeout-ms 5000
```

Zilla logs each token exchange:

```bash
docker compose logs zilla | grep GUARD_OAUTH_TOKEN_ACQUIRED
```

Grafana's home dashboard shows the adoptions, consent requests, calls Zilla blocked, A2A calls per listener and agent,
MCP tool calls, and LLM calls, tokens and latency per model.

## Configuration

| Path | What it holds |
|---|---|
| `etc/zilla.yaml` | The gateway: A2A listeners and routes, token exchange guards, Kafka, MCP and LLM |
| `etc/specs/` | OpenAPI specs that Zilla turns into MCP tools |
| `etc/vault/secrets.p12` | Two AES-256 keys: `kek` encrypts the token in each Kafka record, and `payload-key` encrypts record values (demo keys, password `generated`) |
| `keycloak/realm.json` | The `pet-adoption` realm: Ada, the clients, the partner audiences and the `tenancy:verify` scope |
| `agents/` | The coordinator and the partner agents |
| `apis/` | The shelters, vets, tenancy and breeds REST APIs |
| `chat-ui/` | The chat UI and its Keycloak sign-in |

## Known limitations

- Streaming calls through Kafka answer 502, so the chat UI calls the shelters directly with a plain message.
- The first request after Zilla starts can take several seconds longer.
- Zilla reads Keycloak's signing keys when it starts. If you recreate Keycloak, restart Zilla.
- Kafka headers other than `zilla:credentials`, such as the agent, operation and correlation ID, are stored as plain
  text.
- `kafka-a2a` also accepts a signed token that is not encrypted, written straight to a request topic, so only Zilla
  should be allowed to write to the request topics.
- The keys in `etc/vault/secrets.p12` and the `kafka_fetch` token, `KAFKA_FETCH_TOKEN` in `compose.yaml`, are demo
  fixtures. Generate your own before using this anywhere real.

## Teardown

```bash
docker compose down -v
```
