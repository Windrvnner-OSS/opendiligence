"""A synthetic installed Code Mode calculation for the loopback North provider."""
import json

PROMPT = "Calculate debt after both cash sweeps using the selected terms."
SOURCE = "synthetic-terms.json"
ANSWER = "Closing debt is 90.50."
PROGRAM = """
let debt = input.debt
const path = input.flows.map(flow => {
  debt += debt * input.rate - flow
  return debt
})
return {
  path,
  tools: Object.keys(tools),
  isolated: [typeof process, typeof Bun, typeof fetch, typeof WebSocket, typeof agent, typeof llm]
}
"""


def reply(body, last, tool_call, message_text):
    call = "fixture-model"
    if last["role"] == "user":
        return tool_call(body, "financial_model", call, {"code": PROGRAM, "source": SOURCE})
    if last.get("tool_call_id") != call:
        return None
    try:
        result = json.loads(message_text(last))
    except json.JSONDecodeError:
        return None
    if result == {"path": [95, 90.5], "tools": [], "isolated": ["undefined"] * 6}:
        return {
            "conversation_id": call, "finish_reason": "COMPLETE",
            "messages": [{"role": "assistant", "content": ANSWER}],
        }


def check(project, selection, create_chat, expected, require_reply):
    source = project / SOURCE
    terms = b'{"debt":100,"rate":0.1,"flows":[15,14]}'
    source.write_bytes(terms)
    selection(SOURCE)
    chat = create_chat("Synthetic financial analysis", agent="build")
    path = "/api/session/" + chat
    expected(path + "/prompt", 200, {"text": PROMPT})
    expected(f"/api/experimental/session/{chat}/wait", 204, method="POST")
    require_reply(expected(path + "/message", 200)["data"], ANSWER)
    if source.read_bytes() != terms:
        raise ValueError("The financial model changed the selected terms")
    print("Installed Code Mode calculated both debt balances with no host tools and preserved the selected input")
