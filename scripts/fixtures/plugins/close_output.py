"""A plugin that closes its output mid-call and keeps running (design §20.4).

Node.js cannot close its own stdout handle on Windows, so this case is in
Python, where os.close(1) closes the handle and the kernel sees the output end.
"""
import json
import os
import sys
import time


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    if not line.strip():
        continue
    message = json.loads(line)
    if "id" not in message:
        if message.get("method") == "exit":
            sys.exit(0)
        continue
    if message["method"] == "initialize":
        send({"jsonrpc": "2.0", "id": message["id"], "result": {"protocolVersion": "1.0"}})
    elif message["method"] == "shutdown":
        send({"jsonrpc": "2.0", "id": message["id"], "result": None})
    else:
        os.close(1)
        time.sleep(60)
