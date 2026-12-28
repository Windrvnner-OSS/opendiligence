"""A synthetic installed Code Mode calculation for the loopback North provider."""
import json
from pathlib import Path

PROMPT = "Calculate debt after both cash sweeps using the selected terms."
SOURCE = "synthetic-terms.json"
FORECAST = "forecast.xlsx"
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
        return tool_call(body, "calculator", call, {"code": PROGRAM, "source": SOURCE})
    step = last.get("tool_call_id")
    if step not in (call, "forecast-set", "forecast-read"):
        return None
    try:
        result = json.loads(message_text(last))
    except json.JSONDecodeError:
        return None
    if result == {"path": [95, 90.5], "tools": [], "isolated": ["undefined"] * 6}:
        return tool_call(body, "financial_model", "forecast-set", {
            "source": FORECAST, "action": "set", "changes": [{"cell": "Forecast!A1", "value": 2000}],
            "outputs": ["Forecast!A1"],
        })
    if result.get("engine") != "LibreOffice Calc" or result.get("warnings"):
        return None
    outputs = result["outputs"]
    if step == "forecast-set" and outputs[0]["value"] == 2000:
        return tool_call(body, "financial_model", "forecast-read", {
            "source": FORECAST, "action": "read", "outputs": ["Forecast!A4"],
        })
    if step == "forecast-read" and result.get("reused") and outputs[0]["value"] == 4000 and outputs[0]["saved"] == 2469.2:
        return {
            "conversation_id": call, "finish_reason": "COMPLETE",
            "messages": [{"role": "assistant", "content": ANSWER}],
        }


def check(project, selection, create_chat, expected, require_reply):
    source = project / SOURCE
    terms = b'{"debt":100,"rate":0.1,"flows":[15,14]}'
    source.write_bytes(terms)
    forecast = project / FORECAST
    original = (Path(__file__).resolve().parents[2] / "packages/core/test/fixtures/xlsx/financial-model.xlsx").read_bytes()
    forecast.write_bytes(original)
    selection(SOURCE, FORECAST)
    chat = create_chat("Synthetic financial analysis", agent="build")
    path = "/api/session/" + chat
    expected(path + "/prompt", 200, {"text": PROMPT})
    expected(f"/api/experimental/session/{chat}/wait", 204, method="POST")
    require_reply(expected(path + "/message", 200)["data"], ANSWER)
    if source.read_bytes() != terms or forecast.read_bytes() != original:
        raise ValueError("The financial model changed the selected terms")
    print("Installed Code Mode calculated both debt balances with no host tools and preserved the selected input")
    print("Installed financial_model recalculated and read a second cell without touching the selected workbook")
