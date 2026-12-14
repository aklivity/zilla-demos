import json
import os

import gradio as gr

import a2a

PUBLIC_A2A_URL = os.environ.get("PUBLIC_A2A_URL", a2a.A2A_URL)

INTRO = f"""
# Zilla A2A Gateway

Plan a trip with three agents behind one Zilla endpoint at `{PUBLIC_A2A_URL}/{{agent}}`.
`weather` and `flights` are small agents that call their models through Zilla's LLM Gateway and their tools through
Zilla's MCP Gateway, while `hotels` has no agent code at all: Zilla serves it from an OpenAPI document.
Zilla checks each caller's JWT, routes by agent, caches agent cards and answers `discovery` itself.
"""

EXAMPLES = {
    "weather": ("What is the weather in Paris this Saturday?", ""),
    "flights": ("Book a flight from London to Paris on Friday for Ada Lovelace", ""),
    "hotels": ("Find a hotel", '{"city": "Paris"}'),
    "discovery": ("I need a flight and a hotel for a trip to Paris", ""),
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


def use_in_chat(agent):
    prompt, data = example(agent) if agent else ("", "")
    return gr.update(value=agent), prompt, data, gr.update(selected="chat")


def show_card(agent, token_name):
    status, body = a2a.card(agent, token_name)
    return f"GET `{PUBLIC_A2A_URL}/{agent}/.well-known/agent-card.json` · HTTP `{status}`", body


with gr.Blocks(title="Zilla A2A Gateway") as demo:
    gr.Markdown(INTRO)
    task = gr.State({})

    token_name = gr.Radio(a2a.TOKENS, value=a2a.TOKEN_FULL, label="Caller token",
                          info="Full access may call every agent and tool. Partner may only call weather.")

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
    discover_button.click(discover, [query, token_name], [results, discover_meta, pick, traffic])
    use_button.click(use_in_chat, pick, [agent, prompt, data, tabs])
    card_button.click(show_card, [card_agent, token_name], [card_meta, card_json])

if __name__ == "__main__":
    demo.queue(default_concurrency_limit=4).launch(server_name="0.0.0.0", server_port=int(os.environ.get("GRADIO_SERVER_PORT", "7860")))
