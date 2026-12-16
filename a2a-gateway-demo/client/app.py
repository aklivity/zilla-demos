import json
import os
import time

import gradio as gr

import a2a

PUBLIC_A2A_URL = os.environ.get("PUBLIC_A2A_URL", a2a.A2A_URL)
PUBLIC_AGUI_URL = os.environ.get("PUBLIC_AGUI_URL", a2a.AGUI_URL)

INTRO = f"""
# Zilla A2A Gateway

Plan a trip with three agents behind one Zilla endpoint at `{PUBLIC_A2A_URL}/{{agent}}`.
`weather` and `flights` are A2A agents, and `hotels` has no agent code at all: Zilla serves it from an OpenAPI
document. Zilla checks each caller's JWT, routes by agent, caches agent cards, answers `discovery` itself, delivers
push notifications to webhooks, and serves the same agents to AG-UI frontends at `{PUBLIC_AGUI_URL}/{{agent}}`.
"""

EXAMPLES = {
    "weather": ("What is the weather in Paris on Saturday?", ""),
    "flights": ("Book a flight from London to Paris on Friday for Ada Lovelace", ""),
    "hotels": ("Find a hotel", '{"city": "Paris"}'),
    "discovery": ("What will the weather be in Paris, and where can I stay?", ""),
}


def traffic_text(entries):
    return "\n\n".join(json.dumps(entry, indent=2) for entry in entries)


def parse_data(data):
    if not data or not data.strip():
        return None, None
    try:
        return json.loads(data), None
    except json.JSONDecodeError as error:
        return None, f"**Error:** Data is not valid JSON: {error}"


def example(agent):
    return EXAMPLES.get(agent, ("", ""))


def send(agent, prompt, data, stream, token_name, task):
    payload, problem = parse_data(data)
    if problem:
        yield gr.update(), problem, task, gr.update()
        return
    continuing = task and task.get("agent") == agent and task.get("state") == "TASK_STATE_INPUT_REQUIRED"
    task_id = task.get("task_id") if continuing else None
    context_id = task.get("context_id") if task and task.get("agent") == agent else None
    exchange = None
    for exchange in a2a.send(agent, prompt, token_name, payload, stream, task_id, context_id):
        state = {"agent": agent, "task_id": exchange.task_id, "context_id": exchange.context_id, "state": exchange.state}
        summary = exchange.summary()
        if exchange.state == "TASK_STATE_INPUT_REQUIRED":
            summary += "  \nAdd the missing input under **Data** and send again to continue this task."
        yield exchange.reply, summary, state, traffic_text(exchange.traffic)


def cancel(token_name, task):
    if not task or not task.get("task_id"):
        return "No task to cancel.", gr.update()
    status, request, reply = a2a.cancel(task["agent"], task["task_id"], token_name)
    state = ((reply.get("result") or {}).get("status") or {}).get("state")
    note = f"CancelTask `{task['task_id']}` · HTTP `{status}`"
    if state:
        note += f" · state `{state}`"
    if "error" in reply:
        note += f"  \n**Error:** {reply['error'].get('message')}"
    return note, traffic_text([{"request": request}, {"response": reply}])


def discover(query, token_name):
    rows, exchange = a2a.discover(query, token_name)
    summary = exchange.summary() if exchange else ""
    agents = [row[0] for row in rows if row[0]]
    choice = gr.update(choices=agents, value=agents[0] if agents else None)
    return rows, summary, choice, traffic_text(exchange.traffic if exchange else [])


def watch(prompt, token_name):
    exchange = None
    for exchange in a2a.send("weather", prompt, token_name):
        pass
    traffic = list(exchange.traffic)
    if exchange.error or not exchange.task_id:
        yield [], exchange.summary(), {}, traffic_text(traffic)
        return
    task = {"agent": "weather", "task_id": exchange.task_id, "state": exchange.state}
    status, request, reply = a2a.register_push("weather", exchange.task_id, token_name)
    traffic += [{"request": request}, {"response": reply}]
    note = f"{exchange.summary()}  \nCreateTaskPushNotificationConfig · HTTP `{status}`"
    if "error" in reply:
        yield [], note + f"  \n**Error:** {reply['error'].get('message')}", task, traffic_text(traffic)
        return
    hook = ((reply.get("result") or {}).get("url"))
    note += f" · webhook `{hook}`"
    rows, state = [], exchange.state
    for _ in range(60):
        received = a2a.notifications(exchange.task_id)
        rows = [notification_row(n) for n in received]
        states = [row[2] for row in rows if row[2]]
        state = states[-1] if states else state
        yield rows, note + f"  \nNotifications received: **{len(rows)}**", task, traffic_text(traffic)
        if state in a2a.TERMINAL:
            break
        time.sleep(1)


def notification_row(notification):
    payload = notification.get("payload") or {}
    kind = next(iter(payload), "")
    body = payload.get(kind) or {}
    status = body.get("status") or {}
    parts = ((status.get("message") or {}).get("parts")) or (body.get("artifact") or {}).get("parts") or []
    text = " ".join(part.get("text", "") for part in parts if "text" in part)
    return [notification.get("received", "")[11:19], kind, status.get("state", ""), text, notification.get("token", "")]


def agui_events(events):
    rows, reply, interrupt, data = [], "", None, None
    for event in events:
        kind = event.get("type")
        detail = event.get("delta") or (event.get("content") or {}).get("text") or ""
        if kind == "CUSTOM":
            detail = json.dumps(event.get("value"))[:160]
        if kind == "RUN_FINISHED":
            outcome = event.get("outcome") or {}
            detail = outcome.get("type", "")
            if outcome.get("type") == "interrupt":
                interrupt = outcome.get("interrupts", [{}])[0]
                detail += f": {interrupt.get('message', '')}"
        if kind == "RUN_ERROR":
            detail = f"{event.get('code', '')} {event.get('message', '')}".strip()
        if kind == "TEXT_MESSAGE_CONTENT":
            reply += event.get("delta", "")
        if kind == "CUSTOM" and event.get("name") == "agent.data":
            data = event.get("value")
        rows.append([kind, detail])
    if not reply and data is not None:
        reply = "```json\n" + json.dumps(data, indent=2) + "\n```"
    return rows, reply, interrupt


def agui_start(agent, prompt, token_name):
    thread = {"agent": agent, "thread_id": f"thread-{os.urandom(4).hex()}"}
    yield from agui_stream(agent, token_name, thread, text=prompt)


def agui_resume(payload, token_name, thread):
    if not thread or not thread.get("interrupt"):
        yield gr.update(), gr.update(), "No interrupted run to resume.", thread, gr.update()
        return
    value, problem = parse_data(payload)
    if problem:
        yield gr.update(), gr.update(), problem, thread, gr.update()
        return
    resume = {"interruptId": thread["interrupt"]["id"], "status": "resolved", "payload": value}
    yield from agui_stream(thread["agent"], token_name, thread, resume=resume)


def agui_stream(agent, token_name, thread, text=None, resume=None):
    for status, body, events, error in a2a.agui_run(agent, token_name, thread["thread_id"], text, resume):
        rows, reply, interrupt = agui_events(events)
        thread = {**thread, "interrupt": interrupt}
        note = f"POST `{PUBLIC_AGUI_URL}/{agent}` · thread `{thread['thread_id']}` · HTTP `{status}`"
        if error:
            note += f"  \n**Error:** {error}"
        if interrupt:
            note += "  \nThe run is interrupted. Add the missing input under **Resume payload** and resume the run."
        yield rows, reply, note, thread, traffic_text([{"request": body}] + [{"event": e} for e in events])


def use_in_chat(agent):
    prompt, data = example(agent) if agent else ("", "")
    return gr.update(value=agent), prompt, data, gr.update(selected="chat")


def show_card(agent, token_name):
    status, body = a2a.card(agent, token_name)
    return f"GET `{PUBLIC_A2A_URL}/{agent}/.well-known/agent-card.json` · HTTP `{status}`", body


with gr.Blocks(title="Zilla A2A Gateway") as demo:
    gr.Markdown(INTRO)
    task = gr.State({})
    watched = gr.State({})
    thread = gr.State({})

    token_name = gr.Radio(a2a.TOKENS, value=a2a.TOKEN_FULL, label="Caller token",
                          info="Full access may call every agent. Partner may only call weather.")

    with gr.Tabs() as tabs:
        with gr.Tab("Chat", id="chat"):
            with gr.Row(equal_height=False):
                with gr.Column(scale=1):
                    agent = gr.Dropdown(a2a.AGENTS, value="weather", label="Agent")
                    stream = gr.Checkbox(value=True, label="Stream (SendStreamingMessage)")
                    data = gr.Code(language="json", label="Data (optional JSON part)", lines=4)
                with gr.Column(scale=2):
                    prompt = gr.Textbox(label="Message", lines=3, max_lines=8, value=EXAMPLES["weather"][0])
                    with gr.Row():
                        send_button = gr.Button("Send", variant="primary")
                        cancel_button = gr.Button("Cancel task", variant="stop")
                    reply = gr.Markdown(label="Reply", container=True, min_height=160)
                    meta = gr.Markdown()

        with gr.Tab("Push", id="push"):
            gr.Markdown("Start a long-running task, then register a webhook for it. Zilla follows the task and "
                        "posts every update to the webhook, so the caller holds no connection open.")
            watch_prompt = gr.Textbox(label="Message to the weather agent", value="Alert me if it rains in Lisbon on Friday")
            with gr.Row():
                watch_button = gr.Button("Start task and register webhook", variant="primary")
                watch_cancel = gr.Button("Cancel task", variant="stop")
            watch_meta = gr.Markdown()
            watch_rows = gr.Dataframe(headers=["received", "event", "state", "text", "token"], interactive=False, wrap=True)

        with gr.Tab("AG-UI", id="agui"):
            gr.Markdown("Run the same agents as an AG-UI frontend would: a run request answered by a stream of AG-UI events.")
            with gr.Row(equal_height=False):
                with gr.Column(scale=1):
                    agui_agent = gr.Dropdown(["weather", "hotels"], value="hotels", label="Agent")
                    agui_payload = gr.Code(language="json", label="Resume payload", lines=3, value='{"city": "Paris"}')
                with gr.Column(scale=2):
                    agui_prompt = gr.Textbox(label="Message", value="Find a hotel")
                    with gr.Row():
                        agui_button = gr.Button("Run", variant="primary")
                        agui_resume_button = gr.Button("Resume")
                    agui_reply = gr.Markdown(container=True, min_height=60)
                    agui_meta = gr.Markdown()
            agui_rows = gr.Dataframe(headers=["event", "detail"], interactive=False, wrap=True)

        with gr.Tab("Discover", id="discover"):
            query = gr.Textbox(label="What do you need?", value=EXAMPLES["discovery"][0])
            discover_button = gr.Button("Discover agents", variant="primary")
            results = gr.Dataframe(headers=["agent", "name", "description", "skills", "score"], interactive=False, wrap=True)
            discover_meta = gr.Markdown()
            with gr.Row():
                pick = gr.Dropdown([], label="Agent", scale=3)
                use_button = gr.Button("Use in Chat", scale=1)

        with gr.Tab("Agent Cards", id="cards"):
            card_agent = gr.Dropdown(a2a.AGENTS[:3], value="weather", label="Agent")
            card_button = gr.Button("Fetch card", variant="primary")
            card_meta = gr.Markdown()
            card_json = gr.JSON(label="Agent card")

        with gr.Tab("Traffic", id="traffic"):
            gr.Markdown("The JSON-RPC requests and responses of the last call, as sent to and received from Zilla.")
            traffic = gr.Code(language="json", lines=24)

    agent.change(lambda a: example(a), agent, [prompt, data])
    send_button.click(send, [agent, prompt, data, stream, token_name, task], [reply, meta, task, traffic])
    cancel_button.click(cancel, [token_name, task], [meta, traffic])
    watch_button.click(watch, [watch_prompt, token_name], [watch_rows, watch_meta, watched, traffic])
    watch_cancel.click(cancel, [token_name, watched], [watch_meta, traffic])
    agui_agent.change(lambda a: example(a)[0], agui_agent, agui_prompt)
    agui_button.click(agui_start, [agui_agent, agui_prompt, token_name], [agui_rows, agui_reply, agui_meta, thread, traffic])
    agui_resume_button.click(agui_resume, [agui_payload, token_name, thread], [agui_rows, agui_reply, agui_meta, thread, traffic])
    discover_button.click(discover, [query, token_name], [results, discover_meta, pick, traffic])
    use_button.click(use_in_chat, pick, [agent, prompt, data, tabs])
    card_button.click(show_card, [card_agent, token_name], [card_meta, card_json])

if __name__ == "__main__":
    demo.queue(default_concurrency_limit=4).launch(server_name="0.0.0.0", server_port=int(os.environ.get("GRADIO_SERVER_PORT", "7860")))
