"""The sdk-py implementation of the conformance worker profile (../../PROFILE.md).

Run by the conformance runner against dibbla-sdk as pinned in
requirements.txt, or against a local checkout (SDK_PY_DIR). Scenarios this
SDK does not pass yet are listed in ../../known-gaps.json under "py".
"""

from __future__ import annotations

import json
import os
from typing import Dict, List

from pydantic import BaseModel

import dibbla_sdk as sdk


class EchoItem(BaseModel):
    name: str
    qty: int


class Nested(BaseModel):
    inner: str


class Echo(BaseModel):
    text: str
    count: int
    ratio: float
    flag: bool
    tags: List[str]
    items: List[EchoItem]
    attrs: Dict[str, str]
    nested: Nested


class TextIn(BaseModel):
    text: str


class TextOut(BaseModel):
    text: str


class Query(BaseModel):
    query: str


class WhoAmI(BaseModel):
    present: bool
    is_user: bool
    identity: str
    user_id: str
    email: str
    name: str
    org_id: str
    org_role: str


class History(BaseModel):
    history: List[str]


class Token(BaseModel):
    access_token: str
    token_type: str
    provider: str


class Providers(BaseModel):
    providers: List[str]


class Reply(BaseModel):
    reply: str


class Ok(BaseModel):
    ok: bool


server = sdk.Server(ping_interval_sec=float(os.environ.get("CONFORMANCE_PING_INTERVAL_SEC", "0")))


def echo(input: Echo, ctx: sdk.InvocationContext) -> Echo:
    return input


def fail(input: TextIn, ctx: sdk.InvocationContext) -> TextOut:
    raise RuntimeError("boom")


def whoami(input: Query, ctx: sdk.InvocationContext) -> WhoAmI:
    c = ctx.caller
    return WhoAmI(
        present=c is not None,
        is_user=c.is_user() if c else False,
        identity=c.identity if c else "",
        user_id=c.user_id if c else "",
        email=c.email if c else "",
        name=c.name if c else "",
        org_id=c.org_id if c else "",
        org_role=c.org_role if c else "",
    )


def cached_upper(input: TextIn, event: sdk.EventMessage, state: sdk.GlobalState) -> TextOut:
    return TextOut(text=input.text.upper())


async def store_append(input: TextIn, event: sdk.EventMessage, state: sdk.GlobalState) -> History:
    history: List[str] = []
    try:
        data = await state.store.get(event.workflow, "history", timeout=10)
        if data:
            parsed = json.loads(data)
            if isinstance(parsed, list):
                history = parsed
    except Exception:  # noqa: BLE001 - missing or undecodable counts as empty
        history = []
    history.append(input.text)
    await state.store.set(event.workflow, "history", json.dumps(history, separators=(",", ":")).encode())
    return History(history=history)


async def oauth_token(input: TextIn, event: sdk.EventMessage, state: sdk.GlobalState) -> Token:
    token = await state.oauth.get_access_token("google", event.run, timeout=10)
    return Token(access_token=token.access_token, token_type=token.token_type, provider=token.provider)


async def oauth_status(input: TextIn, event: sdk.EventMessage, state: sdk.GlobalState) -> Providers:
    status = await state.oauth.get_connected_providers(event.run, timeout=10)
    return Providers(providers=sorted(name for name, s in status.items() if s.connected))


async def rpc_echo(input: TextIn, event: sdk.EventMessage, state: sdk.GlobalState) -> Reply:
    node = sdk.ExecutionNode(id="rpc-node", type="function", function=sdk.FunctionRef("echo", "1.0.0", "other-worker"))
    out = await state.rpc.call(1, node, event, {"text": input.text})
    return Reply(reply=out.decode("utf-8"))


async def status_ping(input: TextIn, event: sdk.EventMessage, state: sdk.GlobalState) -> Ok:
    await state.rpc.send_status(event, "working", {"step": 1})
    return Ok(ok=True)


server.register_functions(
    [
        sdk.new_simple_function("echo", "1.0.0", "Echo the input back", echo, tags=["conformance"]),
        sdk.new_simple_function("fail", "1.0.0", "Always fails", fail),
        sdk.new_simple_function("whoami", "1.0.0", "Report the verified caller", whoami),
        sdk.new_function("cached_upper", "1.0.0", "Upper-case with a 60s cache", cached_upper, cache_ttl=60),
        sdk.new_function("store_append", "1.0.0", "Append to a per-workflow history", store_append),
        sdk.new_function("oauth_token", "1.0.0", "Fetch a Google access token", oauth_token),
        sdk.new_function("oauth_status", "1.0.0", "List connected OAuth providers", oauth_status),
        sdk.new_function("rpc_echo", "1.0.0", "Call echo on another worker", rpc_echo),
        sdk.new_function("status_ping", "1.0.0", "Send a status message", status_ping),
    ]
)


def count_job(ctx: sdk.JobContext) -> None:
    limit = ctx.get_int_arg("limit", 0)
    label = ctx.get_string_arg("label", "items")
    ctx.logger.info("starting")
    if ctx.get_bool_arg("fail", False):
        ctx.logger.error("failing")
        raise RuntimeError("count failed")
    ctx.logger.task_started("count")
    for i in range(1, limit + 1):
        ctx.logger.progress(i, limit, f"counting {label}")
    ctx.logger.task_completed()
    ctx.logger.warn("done")


server.register_job(
    sdk.new_job(
        "count_job",
        "Count Job",
        count_job,
        parameters=[
            sdk.JobParameter("limit", "int", required=True),
            sdk.JobParameter("label", "string", required=False, default="items"),
        ],
    )
)


def reverse(query: str, stubs: List[dict], top_n: int) -> List[str]:
    if query == "error":
        raise RuntimeError("kaboom")
    return [s["name"] for s in reversed(stubs)][:top_n]


def ports(req: sdk.SelectRequest, signal: sdk.CancelSignal) -> sdk.SelectResponse:
    prefix = req.extra_inputs.get("prefix")
    prefix = prefix if isinstance(prefix, str) else ""
    selected = [s["name"] for s in req.stubs if s["name"].startswith(prefix)]
    return sdk.SelectResponse(selected=selected, extra_outputs={"count": len(selected)})


def marker(req: sdk.TransformRequest, signal: sdk.CancelSignal) -> sdk.TransformResponse:
    user = req.meta.get("user_id")
    summary = (
        f"[marker msg={req.current_message} org={req.meta.get('org_id') or ''} "
        f"user={user if user is not None else 'none'} budget={req.token_budget} turns={len(req.turns)}]"
    )
    out = [
        {"id": "marker", "role": "assistant", "date": "2026-01-01T00:00:00Z", "parts": [{"type": "text", "text": {"text": summary}}]}
    ]
    if req.turns:
        out.append(req.turns[-1])
    note = req.extra_inputs.get("note")
    return sdk.TransformResponse(turns=out, extra_outputs={"note": note} if isinstance(note, str) else None)


async def blocking(message, turns, budget, meta, signal: sdk.CancelSignal):
    await signal.wait()
    raise signal.reason


server.register_capability_provider(
    sdk.tool_search_provider("reverse", "Reverse the offered stubs", "1.0.0", select=reverse)
)
server.register_capability_provider(
    sdk.tool_search_provider(
        "ports",
        "Filter stubs by a wired prefix",
        "1.0.0",
        select_full=ports,
        extra_inputs_schema={"type": "object", "properties": {"prefix": {"type": "string"}}},
        extra_outputs_schema={"type": "object", "properties": {"count": {"type": "integer"}}},
    )
)
server.register_capability_provider(sdk.tool_search_provider("inert", "Registered without a handler", "1.0.0"))
server.register_capability_provider(
    sdk.memory_provider(
        "marker",
        "Inject a marker turn and the last turn",
        "1.0.0",
        transform_full=marker,
        max_history_fraction=0.5,
        extra_inputs_schema={"type": "object", "properties": {"note": {"type": "string"}}},
    )
)
server.register_capability_provider(
    sdk.memory_provider("blocking", "Block until the call is cancelled", "1.0.0", transform=blocking)
)

if __name__ == "__main__":
    server.run()
