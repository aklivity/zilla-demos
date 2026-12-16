import json
import os
import time
import uuid

import httpx
import jwt

A2A_URL = os.environ.get("A2A_URL", "http://zilla:7118/a2a").rstrip("/")
AGUI_URL = os.environ.get("AGUI_URL", "http://zilla:7117/agents").rstrip("/")
WEBHOOK_URL = os.environ.get("WEBHOOK_URL", "http://webhook:9000").rstrip("/")
PRIVATE_KEY_PATH = os.environ.get("PRIVATE_KEY_PATH", "/private.pem")

AGENTS = ["weather", "flights", "hotels", "discovery"]

TOKEN_FULL = "Full access"
TOKEN_PARTNER = "Partner (weather only)"
TOKEN_NONE = "No token"
TOKENS = [TOKEN_FULL, TOKEN_PARTNER, TOKEN_NONE]

SCOPES = {
    TOKEN_FULL: "agents:weather agents:flights agents:hotels",
    TOKEN_PARTNER: "agents:weather",
}

TERMINAL = {"TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"}

_tokens = {}


def token(name):
    scope = SCOPES.get(name)
    if scope is None:
        return None
    cached = _tokens.get(name)
    if cached and cached[1] > time.time() + 60:
        return cached[0]
    with open(PRIVATE_KEY_PATH) as key:
        private_key = key.read()
    expires = int(time.time()) + 3600
    claims = {
        "iss": "https://auth.example.com",
        "aud": "https://api.example.com",
        "sub": "partner" if name == TOKEN_PARTNER else "traveler",
        "scope": scope,
        "exp": expires,
    }
    encoded = jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "example"})
    _tokens[name] = (encoded, expires)
    return encoded


def headers(token_name, stream=False):
    result = {
        "content-type": "application/json",
        "accept": "text/event-stream" if stream else "application/json",
        "a2a-version": "1.0",
    }
    bearer = token(token_name)
    if bearer:
        result["authorization"] = f"Bearer {bearer}"
    return result


def message(text, data=None, task_id=None, context_id=None):
    parts = []
    if text:
        parts.append({"text": text})
    if data:
        parts.append({"data": data})
    result = {"messageId": str(uuid.uuid4()), "role": "ROLE_USER", "parts": parts}
    if task_id:
        result["taskId"] = task_id
    if context_id:
        result["contextId"] = context_id
    return result


def rpc(method, params):
    return {"jsonrpc": "2.0", "id": str(uuid.uuid4()), "method": method, "params": params}


def card(agent, token_name):
    response = httpx.get(f"{A2A_URL}/{agent}/.well-known/agent-card.json", headers=headers(token_name), timeout=30)
    if response.status_code != 200:
        return response.status_code, {"status": response.status_code, "body": response.text}
    return 200, response.json()


def text_of(parts):
    chunks = []
    for part in parts or []:
        if "text" in part:
            chunks.append(part["text"])
        elif "data" in part:
            chunks.append("```json\n" + json.dumps(part["data"], indent=2) + "\n```")
    return "\n\n".join(chunks)


class Exchange:
    def __init__(self, agent):
        self.agent = agent
        self.status = None
        self.task_id = None
        self.context_id = None
        self.state = None
        self.note = ""
        self.reply = ""
        self.data = None
        self.error = None
        self.traffic = []
        self.started = time.time()

    def apply(self, result):
        task = result.get("task") or (result if "status" in result and "id" in result else None)
        if task:
            self.task_id = task.get("id", self.task_id)
            self.context_id = task.get("contextId", self.context_id)
            self.apply_status(task.get("status") or {})
            for artifact in task.get("artifacts") or []:
                self.add_parts(artifact.get("parts"), False)
        if "message" in result:
            self.context_id = result["message"].get("contextId", self.context_id)
            self.add_parts(result["message"].get("parts"), True)
        if "statusUpdate" in result:
            update = result["statusUpdate"]
            self.task_id = update.get("taskId", self.task_id)
            self.context_id = update.get("contextId", self.context_id)
            self.apply_status(update.get("status") or {})
        if "artifactUpdate" in result:
            update = result["artifactUpdate"]
            self.add_parts(update.get("artifact", {}).get("parts"), update.get("append", False))

    def apply_status(self, status):
        self.state = status.get("state", self.state)
        note = text_of([part for part in (status.get("message") or {}).get("parts") or [] if "text" in part])
        if note:
            self.note = note

    def add_parts(self, parts, append):
        for part in parts or []:
            if "data" in part:
                self.data = part["data"]
        text = text_of([part for part in parts or [] if "text" in part])
        if not text and self.data is not None:
            text = text_of([{"data": self.data}])
        self.reply = self.reply + text if append else (text or self.reply)

    def summary(self):
        elapsed = time.time() - self.started
        fields = [f"agent `{self.agent}`", f"HTTP `{self.status}`"]
        if self.task_id:
            fields.append(f"task `{self.task_id}`")
        if self.state:
            fields.append(f"state `{self.state}`")
        fields.append(f"{elapsed:.1f}s")
        lines = [" · ".join(fields)]
        if self.note and self.state != "TASK_STATE_COMPLETED":
            lines.append(f"_{self.note}_")
        if self.error:
            lines.append(f"**Error:** {self.error}")
        return "  \n".join(lines)


def send(agent, text, token_name, data=None, stream=False, task_id=None, context_id=None):
    exchange = Exchange(agent)
    method = "SendStreamingMessage" if stream else "SendMessage"
    body = rpc(method, {"message": message(text, data, task_id, context_id)})
    exchange.traffic.append({"request": {"POST": f"{A2A_URL}/{agent}", "body": body}})
    try:
        with httpx.stream("POST", f"{A2A_URL}/{agent}", headers=headers(token_name, stream), json=body, timeout=180) as response:
            exchange.status = response.status_code
            if response.status_code != 200:
                payload = response.read().decode() or response.headers.get("www-authenticate", "")
                exchange.error = f"{response.status_code} {response.reason_phrase} {payload}".strip()
                exchange.traffic.append({"response": {"status": response.status_code, "body": payload}})
                yield exchange
                return
            if "text/event-stream" in response.headers.get("content-type", ""):
                for line in response.iter_lines():
                    if not line.startswith("data:"):
                        continue
                    event = json.loads(line[5:].strip())
                    exchange.traffic.append({"event": event})
                    if "error" in event:
                        exchange.error = event["error"].get("message")
                    else:
                        exchange.apply(event.get("result") or {})
                    yield exchange
            else:
                reply = json.loads(response.read())
                exchange.traffic.append({"response": reply})
                if "error" in reply:
                    exchange.error = reply["error"].get("message")
                else:
                    exchange.apply(reply.get("result") or {})
                yield exchange
    except httpx.HTTPError as error:
        exchange.error = str(error)
        yield exchange


def cancel(agent, task_id, token_name):
    body = rpc("CancelTask", {"id": task_id})
    response = httpx.post(f"{A2A_URL}/{agent}", headers=headers(token_name), json=body, timeout=30)
    try:
        reply = response.json()
    except ValueError:
        reply = {"status": response.status_code, "body": response.text}
    return response.status_code, body, reply


def discover(query, token_name):
    exchange = None
    for exchange in send("discovery", query, token_name):
        pass
    agents = (exchange.data or {}).get("agents", []) if exchange else []
    rows = [[a.get("agent"), a.get("name"), a.get("description"),
             ", ".join(s.get("name", s.get("id", "")) for s in a.get("skills", [])), a.get("score")] for a in agents]
    return rows, exchange


def register_push(agent, task_id, token_name):
    hook = f"{WEBHOOK_URL}/hooks/{task_id}"
    params = {"taskId": task_id, "configId": f"push-{task_id}",
              "config": {"url": hook, "token": uuid.uuid4().hex[:12]}}
    body = rpc("CreateTaskPushNotificationConfig", params)
    response = httpx.post(f"{A2A_URL}/{agent}", headers=headers(token_name), json=body, timeout=30)
    try:
        reply = response.json()
    except ValueError:
        reply = {"status": response.status_code, "body": response.text}
    return response.status_code, body, reply


def notifications(task_id):
    response = httpx.get(f"{WEBHOOK_URL}/notifications", params={"hook": task_id}, timeout=10)
    return response.json() if response.status_code == 200 else []


def agui_run(agent, token_name, thread_id, text=None, resume=None):
    body = {"threadId": thread_id, "runId": str(uuid.uuid4()), "messages": []}
    if text:
        body["messages"] = [{"id": str(uuid.uuid4()), "role": "user", "content": text}]
    if resume:
        body["resume"] = [resume]
    request_headers = {"content-type": "application/json", "accept": "text/event-stream"}
    bearer = token(token_name)
    if bearer:
        request_headers["authorization"] = f"Bearer {bearer}"
    events = []
    try:
        with httpx.stream("POST", f"{AGUI_URL}/{agent}", headers=request_headers, json=body, timeout=180) as response:
            if response.status_code != 200:
                yield response.status_code, body, events, f"{response.status_code} {response.reason_phrase}"
                return
            for line in response.iter_lines():
                if line.startswith("data:"):
                    events.append(json.loads(line[5:].strip()))
                    yield 200, body, events, None
    except httpx.HTTPError as error:
        yield None, body, events, str(error)
