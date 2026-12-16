import json
import os
import re
import sys

import a2a

TOKEN_NAMES = {"full": a2a.TOKEN_FULL, "partner": a2a.TOKEN_PARTNER, "none": a2a.TOKEN_NONE}


def flag(name):
    return os.environ.get(name, "").lower() in ("1", "true", "yes")


def main():
    agent = os.environ.get("AGENT", "weather")
    token_name = TOKEN_NAMES.get(os.environ.get("TOKEN", "full").lower(), a2a.TOKEN_FULL)
    prompt = os.environ.get("PROMPT", "What is the weather in Paris this Saturday?")
    data = json.loads(os.environ["DATA"]) if os.environ.get("DATA") else None

    exchange, printed = None, 0
    for exchange in a2a.send(agent, prompt, token_name, data, flag("STREAM")):
        if exchange.reply.startswith(exchange.reply[:printed]) and len(exchange.reply) > printed:
            sys.stdout.write(exchange.reply[printed:])
            sys.stdout.flush()
            printed = len(exchange.reply)

    print()
    summary = exchange.summary().replace("`", "").replace("**", "").replace("  \n", "\n")
    print(re.sub(r"^_(.*)_$", r"\1", summary, flags=re.M))
    return 0 if exchange.state == "TASK_STATE_COMPLETED" or (agent == "discovery" and not exchange.error) else 1


if __name__ == "__main__":
    sys.exit(main())
