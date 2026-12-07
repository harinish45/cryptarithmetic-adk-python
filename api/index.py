"""
FastAPI REST API & ADK Agent Chat Backend
Endpoints:
  - GET  /, /api
  - GET  /health, /api/health
  - POST /solve, /api/solve
  - POST /explain, /api/explain
  - POST /validate, /api/validate
  - GET  /generate, /api/generate
  - POST /chat, /api/chat
  - GET  /history, /api/history
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import sys
import uuid
from contextlib import asynccontextmanager
from typing import Any

from pydantic import BaseModel, Field

# Ensure root directory is on Python path
ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from fastapi import FastAPI, Header, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from cryptarithmetic_agent.agent import (
    explain_solution,
    generate_puzzle,
    get_root_agent,
    solve_puzzle,
    validate_puzzle,
)
from cryptarithmetic_agent.solver import (
    CryptarithmeticError,
    generate_column_constraints,
    parse_puzzle_details,
)

logger = logging.getLogger("cryptarithmetic_api")
logging.basicConfig(level=logging.INFO)

PUBLIC_DIR = os.path.join(ROOT_DIR, "public")
ASSETS_DIR = os.path.join(PUBLIC_DIR, "assets")
INDEX_HTML_PATH = os.path.join(PUBLIC_DIR, "index.html")

app = FastAPI(
    title="Cryptarithmetic ADK Solver API",
    description="REST API and ADK Agent for solving and explaining cryptarithmetic puzzles.",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

if os.path.isdir(ASSETS_DIR):
    app.mount("/assets", StaticFiles(directory=ASSETS_DIR), name="assets")


# ─── Pydantic Request & Response Models ───────────────────────────────────────

class HealthResponse(BaseModel):
    status: str = Field(..., examples=["healthy"])
    service: str = Field(..., examples=["cryptarithmetic-adk-python"])
    version: str = Field(..., examples=["1.0.0"])
    gemini_configured: bool = False


class SolveRequest(BaseModel):
    expression: str = Field(..., examples=["SEND + MORE = MONEY"])
    max_solutions: int = Field(default=5, ge=1, le=50, examples=[5])


class SolutionItem(BaseModel):
    mapping: dict[str, int]
    substituted: str


class SolverStatsModel(BaseModel):
    nodes_explored: int
    backtracks: int
    solve_time_ms: float


class SolveResponse(BaseModel):
    success: bool
    solutions: list[SolutionItem]
    stats: SolverStatsModel | None = None
    reasoning_trace: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)
    column_equations: list[str] = Field(default_factory=list)
    error: str | None = None


class ExplainRequest(BaseModel):
    expression: str = Field(..., examples=["SEND + MORE = MONEY"])
    hint_level: int = Field(default=1, ge=1, le=3, examples=[1])


class ExplainResponse(BaseModel):
    success: bool
    expression: str
    level: int
    hints: list[str]
    reasoning_steps: list[str]
    column_equations: list[str]
    deductions: list[str] = Field(default_factory=list)
    error: str | None = None


class ValidateRequest(BaseModel):
    expression: str = Field(..., examples=["SEND + MORE = MONEY"])


class ValidateResponse(BaseModel):
    valid: bool
    solvable: bool
    unique_letters: int
    letters: list[str]
    leading_letters: list[str]
    operands: list[str]
    result: str
    solutions_count: int
    error: str | None = None


class ChatRequest(BaseModel):
    message: str = Field(..., examples=["Solve SEND + MORE = MONEY"])
    session_id: str | None = None
    api_key: str | None = None
    hint_level: int | None = Field(default=None, ge=1, le=3)


class ChatResponse(BaseModel):
    reply: str
    session_id: str
    tool_calls: list[str] = Field(default_factory=list)
    mode: str = "local-csp"
    puzzle_context: dict[str, Any] | None = None


# In-memory session caches (bounded to prevent unbounded growth in warm instances)
MAX_CACHED_SESSIONS = 200
SESSION_HISTORY: dict[str, list[dict[str, str]]] = {}
SESSION_LAST_PUZZLE: dict[str, str] = {}
_BYOK_ENV_LOCK = asyncio.Lock()

_EXPRESSION_RE = re.compile(r"\b([A-Za-z]+(?:\s*\+\s*[A-Za-z]+)+)\s*=\s*([A-Za-z]+)\b")


def _record_session_message(session_id: str, role: str, text: str) -> None:
    """Append message to session memory with simple eviction."""
    if session_id not in SESSION_HISTORY:
        if len(SESSION_HISTORY) >= MAX_CACHED_SESSIONS:
            oldest_id = next(iter(SESSION_HISTORY))
            SESSION_HISTORY.pop(oldest_id, None)
            SESSION_LAST_PUZZLE.pop(oldest_id, None)
        SESSION_HISTORY[session_id] = []
    SESSION_HISTORY[session_id].append({"role": role, "text": text})


def _extract_puzzle_expression(text: str) -> str | None:
    """Extract a normalized 'WORD + WORD = RESULT' expression from natural language."""
    match = _EXPRESSION_RE.search(text)
    if not match:
        return None
    lhs_raw, rhs_raw = match.group(1), match.group(2)
    operands = [part.strip().upper() for part in lhs_raw.split("+") if part.strip()]
    if len(operands) < 2:
        return None
    return f"{' + '.join(operands)} = {rhs_raw.strip().upper()}"


def _build_puzzle_context(
    expression: str,
    include_solution: bool = True,
) -> dict[str, Any] | None:
    """Build structured puzzle metadata & optional solution for live 3D visualization."""
    try:
        parsed = parse_puzzle_details(expression)
    except CryptarithmeticError:
        return None

    constraints = generate_column_constraints(parsed)
    col_equations = [c.formula for c in constraints]
    context: dict[str, Any] = {
        "expression": f"{' + '.join(parsed.operands)} = {parsed.result}",
        "operands": parsed.operands,
        "result": parsed.result,
        "letters": parsed.all_letters,
        "leading_letters": sorted(parsed.leading_letters),
        "column_equations": col_equations,
        "solved": False,
        "mapping": None,
        "substituted": None,
        "stats": None,
    }

    if include_solution:
        solved = solve_puzzle(expression, max_solutions=1)
        if solved.get("success") and solved.get("solutions"):
            first_sol = solved["solutions"][0]
            context["solved"] = True
            context["mapping"] = first_sol["mapping"]
            context["substituted"] = first_sol["substituted"]
            context["stats"] = solved.get("stats")

    return context


# ─── Core Solver Endpoints ───────────────────────────────────────────────────

@app.get("/", tags=["General"])
def root(request: Request) -> Any:
    """Serve interactive UI for browsers, or API service metadata for JSON clients."""
    accept = request.headers.get("accept", "")
    if "text/html" in accept and os.path.isfile(INDEX_HTML_PATH):
        return FileResponse(INDEX_HTML_PATH)
    return JSONResponse(
        content={
            "status": "ok",
            "service": "Cryptarithmetic ADK Solver API",
            "docs_url": "/docs",
        }
    )


@app.get("/api", tags=["General"])
def api_root() -> dict[str, str]:
    """API root returning service metadata."""
    return {
        "status": "ok",
        "service": "Cryptarithmetic ADK Solver API",
        "docs_url": "/docs",
    }


@app.get("/health", response_model=HealthResponse, tags=["General"])
@app.get("/api/health", response_model=HealthResponse, tags=["General"])
def health_check() -> HealthResponse:
    """Service health and liveness probe."""
    has_key = bool(os.environ.get("GOOGLE_API_KEY") or os.environ.get("GEMINI_API_KEY"))
    return HealthResponse(
        status="healthy",
        service="cryptarithmetic-adk-python",
        version="1.0.0",
        gemini_configured=has_key,
    )


@app.post("/solve", response_model=SolveResponse, tags=["Solver"])
@app.post("/api/solve", response_model=SolveResponse, tags=["Solver"])
def solve_endpoint(req: SolveRequest) -> SolveResponse:
    """Solve cryptarithmetic puzzle and return solutions with reasoning trace."""
    res = solve_puzzle(expression=req.expression, max_solutions=req.max_solutions)
    stats_data = res.get("stats")
    stats_model = SolverStatsModel(**stats_data) if stats_data else None

    col_equations: list[str] = []
    try:
        parsed = parse_puzzle_details(req.expression)
        col_equations = [c.formula for c in generate_column_constraints(parsed)]
    except CryptarithmeticError:
        col_equations = []

    return SolveResponse(
        success=res.get("success", False),
        solutions=[SolutionItem(**s) for s in res.get("solutions", [])],
        stats=stats_model,
        reasoning_trace=res.get("reasoning_trace", []),
        metadata=res.get("metadata", {}),
        column_equations=col_equations,
        error=res.get("error"),
    )


@app.post("/explain", response_model=ExplainResponse, tags=["Solver"])
@app.post("/api/explain", response_model=ExplainResponse, tags=["Solver"])
def explain_endpoint(req: ExplainRequest) -> ExplainResponse:
    """Generate progressive hints and column-by-column deduction steps."""
    res = explain_solution(expression=req.expression, hint_level=req.hint_level)
    return ExplainResponse(
        success=res.get("success", False),
        expression=res.get("expression", req.expression),
        level=res.get("level", req.hint_level),
        hints=res.get("hints", []),
        reasoning_steps=res.get("reasoning_steps", []),
        column_equations=res.get("column_equations", []),
        deductions=res.get("deductions", []),
        error=res.get("error"),
    )


@app.post("/validate", response_model=ValidateResponse, tags=["Solver"])
@app.post("/api/validate", response_model=ValidateResponse, tags=["Solver"])
def validate_endpoint(req: ValidateRequest) -> ValidateResponse:
    """Validate puzzle syntax, token alphabets, unique letters count, and solvability."""
    res = validate_puzzle(expression=req.expression)
    return ValidateResponse(
        valid=res.get("valid", False),
        solvable=res.get("solvable", False),
        unique_letters=res.get("unique_letters", 0),
        letters=res.get("letters", []),
        leading_letters=res.get("leading_letters", []),
        operands=res.get("operands", []),
        result=res.get("result", ""),
        solutions_count=res.get("solutions_count", 0),
        error=res.get("error"),
    )


@app.get("/generate", tags=["Solver"])
@app.get("/api/generate", tags=["Solver"])
def generate_endpoint(difficulty: str = "medium") -> dict[str, Any]:
    """Generate a verified solvable puzzle at easy, medium, or hard difficulty."""
    generated = generate_puzzle(difficulty=difficulty)
    puzzle_context = _build_puzzle_context(generated["expression"], include_solution=False)
    return {**generated, "puzzle_context": puzzle_context}


@app.get("/history", tags=["History"])
@app.get("/api/history", tags=["History"])
def get_history(session_id: str | None = None) -> dict[str, Any]:
    """Retrieve chat session history."""
    if session_id:
        return {"session_id": session_id, "messages": SESSION_HISTORY.get(session_id, [])}
    return {"total_sessions": len(SESSION_HISTORY), "sessions": list(SESSION_HISTORY.keys())}


# ─── Local CSP Agent Fallback ────────────────────────────────────────────────

def _detect_hint_level(lower_msg: str, explicit_level: int | None) -> int:
    """Infer progressive hint level from explicit parameter or prompt text."""
    if explicit_level in (1, 2, 3):
        return explicit_level
    if "level 1" in lower_msg or "l1" in lower_msg:
        return 1
    if "level 3" in lower_msg or "l3" in lower_msg or "explain" in lower_msg or "step" in lower_msg:
        return 3
    return 2


def _format_solve_reply(expression: str, solved: dict[str, Any]) -> str:
    """Format a rich Markdown explanation for a solved or unsolvable puzzle."""
    if not solved.get("success"):
        err = solved.get("error")
        if err:
            return f"**Could not parse `{expression}`**\n\n{err}"
        return (
            f"**No valid solution exists for `{expression}`.**\n\n"
            + "\n".join(f"- {line}" for line in solved.get("reasoning_trace", []))
        )

    solutions = solved["solutions"]
    primary = solutions[0]
    mapping_pairs = ", ".join(f"{k}={v}" for k, v in sorted(primary["mapping"].items()))
    stats = solved.get("stats", {})
    trace = "\n".join(f"- {step}" for step in solved.get("reasoning_trace", []))

    extra_note = ""
    if len(solutions) > 1:
        others = "\n".join(f"  - `{s['substituted']}`" for s in solutions[1:4])
        extra_note = f"\n\n**Additional valid solutions found ({len(solutions)} total):**\n{others}"

    return (
        f"**Solved `{expression}`** using Column-wise CSP + Forward Checking + MRV + LCV:\n\n"
        f"```\n{primary['substituted']}\n```\n\n"
        f"**Digit Mapping:** `{mapping_pairs}`\n"
        f"**Performance:** {stats.get('solve_time_ms', 0)} ms · "
        f"{stats.get('nodes_explored', 0)} nodes explored · "
        f"{stats.get('backtracks', 0)} backtracks\n\n"
        f"**Reasoning Trace:**\n{trace}"
        f"{extra_note}"
    )


def _run_local_csp_agent(
    message: str,
    session_id: str,
    explicit_hint_level: int | None = None,
    fallback_notice: str | None = None,
) -> ChatResponse:
    """Execute deterministic local CSP tool routing when Gemini API key is absent/unavailable."""
    lower_msg = message.lower().strip()
    extracted_expr = _extract_puzzle_expression(message)
    active_expr = extracted_expr or SESSION_LAST_PUZZLE.get(session_id)
    if extracted_expr:
        SESSION_LAST_PUZZLE[session_id] = extracted_expr

    prefix = f"_{fallback_notice}_\n\n" if fallback_notice else ""

    # 1. Generate a new verified puzzle
    if any(kw in lower_msg for kw in ("generate", "new puzzle", "random puzzle", "create a puzzle")):
        diff = "hard" if "hard" in lower_msg else ("easy" if "easy" in lower_msg else "medium")
        gen = generate_puzzle(difficulty=diff)
        expr = gen["expression"]
        SESSION_LAST_PUZZLE[session_id] = expr
        ctx = _build_puzzle_context(expr, include_solution=False)
        letters = ", ".join(ctx["letters"]) if ctx else ""
        reply = (
            f"{prefix}**Generated {diff.title()} Cryptarithmetic Puzzle:**\n\n"
            f"```\n{expr}\n```\n\n"
            f"Unique letters: `{letters}`.\n"
            f"Ask me to **solve `{expr}`**, **give a hint at level 2**, or **validate** it!"
        )
        _record_session_message(session_id, "ai", reply)
        return ChatResponse(
            reply=reply,
            session_id=session_id,
            tool_calls=["generate_puzzle"],
            mode="local-csp",
            puzzle_context=ctx,
        )

    # 2. Validate expression
    if any(kw in lower_msg for kw in ("valid", "validate", "solvable", "verify")) and active_expr:
        val = validate_puzzle(active_expr)
        ctx = _build_puzzle_context(active_expr, include_solution=False)
        if not val["valid"]:
            reply = f"{prefix}**Invalid puzzle `{active_expr}`:** {val['error']}"
        else:
            status_label = "Solvable" if val["solvable"] else "No solution exists"
            reply = (
                f"{prefix}**Validation for `{active_expr}` — {status_label}**\n\n"
                f"- **Operands:** {', '.join(val['operands'])}\n"
                f"- **Result:** `{val['result']}`\n"
                f"- **Unique letters ({val['unique_letters']}/10):** {', '.join(val['letters'])}\n"
                f"- **Leading non-zero constraints:** {', '.join(val['leading_letters'])} != 0"
            )
        _record_session_message(session_id, "ai", reply)
        return ChatResponse(
            reply=reply,
            session_id=session_id,
            tool_calls=["validate_puzzle"],
            mode="local-csp",
            puzzle_context=ctx,
        )

    # 3. Progressive hints / step-by-step explanation
    if any(kw in lower_msg for kw in ("hint", "clue", "explain", "column", "deduc", "step", "why")):
        target_expr = active_expr or "SEND + MORE = MONEY"
        SESSION_LAST_PUZZLE[session_id] = target_expr
        level = _detect_hint_level(lower_msg, explicit_hint_level)
        exp = explain_solution(target_expr, hint_level=level)
        ctx = _build_puzzle_context(target_expr, include_solution=False)
        if not exp["success"]:
            reply = f"{prefix}**Could not explain `{target_expr}`:** {exp['error']}"
        else:
            hints_md = "\n".join(f"- {h}" for h in exp["hints"])
            reply = (
                f"{prefix}**Progressive Hints for `{target_expr}` (Level {level}/3):**\n\n"
                f"{hints_md}\n\n"
                f"Ask **\"Solve {target_expr}\"** when you want the complete digit mapping!"
            )
        _record_session_message(session_id, "ai", reply)
        return ChatResponse(
            reply=reply,
            session_id=session_id,
            tool_calls=["explain_solution"],
            mode="local-csp",
            puzzle_context=ctx,
        )

    # 4. Solve puzzle (explicit expression or follow-up "solve it")
    if extracted_expr or (
        active_expr and any(kw in lower_msg for kw in ("solve", "answer", "solution"))
    ):
        target_expr = extracted_expr or active_expr or "SEND + MORE = MONEY"
        SESSION_LAST_PUZZLE[session_id] = target_expr
        solved = solve_puzzle(target_expr, max_solutions=5)
        ctx = _build_puzzle_context(target_expr, include_solution=True)
        reply = prefix + _format_solve_reply(target_expr, solved)
        _record_session_message(session_id, "ai", reply)
        return ChatResponse(
            reply=reply,
            session_id=session_id,
            tool_calls=["solve_puzzle"],
            mode="local-csp",
            puzzle_context=ctx,
        )

    # 5. Algorithm explanation
    if any(kw in lower_msg for kw in ("algorithm", "how does", "mrv", "lcv", "csp", "backtrack")):
        reply = (
            f"{prefix}**How the Cryptarithmetic CSP Engine Works:**\n\n"
            "1. **Column-wise Constraint Formulation:** Words are aligned right-to-left (Units, Tens, Hundreds, ...) "
            "into column equations with explicit carries `c1, c2, ...`.\n"
            "2. **Leading-Zero & Uniqueness Pruning:** Leading letters are restricted to `1..9`, and a used-digit set "
            "enforces `AllDifferent` across all variables.\n"
            "3. **Forward Checking & Early Carry Pruning:** As soon as a column's operands are bound, `digit_out = total % 10` "
            "and `carry_out = total // 10` immediately constrain or prune the result letter.\n"
            "4. **MRV & LCV Heuristics:** Minimum Remaining Values picks the tightest domain first (such as carry digits "
            "like `M = 1`), and Least Constraining Value preserves flexibility for remaining letters.\n\n"
            "Try asking: `Solve SEND + MORE = MONEY` or `Solve FORTY + TEN + TEN = SIXTY`!"
        )
        _record_session_message(session_id, "ai", reply)
        return ChatResponse(
            reply=reply,
            session_id=session_id,
            tool_calls=[],
            mode="local-csp",
            puzzle_context=None,
        )

    # 6. General helpful guide
    reply = (
        f"{prefix}**Local CSP Solver Mode Active** (no Gemini API key needed for solving!).\n\n"
        "Here is what I can do right away:\n"
        "- **Solve any puzzle:** `Solve SEND + MORE = MONEY` or `Solve FORTY + TEN + TEN = SIXTY`\n"
        "- **Progressive hints:** `Give me a hint for CROSS + ROADS = DANGER at level 2`\n"
        "- **Validate syntax & solvability:** `Is BASE + BALL = GAMES valid?`\n"
        "- **Generate puzzles:** `Generate a hard puzzle`\n\n"
        "_Optional:_ Click **API Key** in the top bar to bring your own Gemini key for full ADK conversation."
    )
    _record_session_message(session_id, "ai", reply)
    return ChatResponse(
        reply=reply,
        session_id=session_id,
        tool_calls=[],
        mode="local-csp",
        puzzle_context=None,
    )


# ─── ADK Conversational Agent Endpoint ────────────────────────────────────────

@asynccontextmanager
async def _scoped_google_api_key(override_key: str | None) -> Any:
    """Temporarily bind a BYOK key to GOOGLE_API_KEY under an async lock."""
    if not override_key:
        yield
        return

    async with _BYOK_ENV_LOCK:
        prev_google = os.environ.get("GOOGLE_API_KEY")
        os.environ["GOOGLE_API_KEY"] = override_key
        try:
            yield
        finally:
            if prev_google is None:
                os.environ.pop("GOOGLE_API_KEY", None)
            else:
                os.environ["GOOGLE_API_KEY"] = prev_google


@app.post("/chat", response_model=ChatResponse, tags=["Agent"])
@app.post("/api/chat", response_model=ChatResponse, tags=["Agent"])
async def chat_endpoint(
    req: ChatRequest,
    x_gemini_api_key: str | None = Header(default=None),
) -> ChatResponse:
    """Conversational endpoint using Google ADK with Gemini, or rich Local CSP Agent fallback."""
    session_id: str = req.session_id or str(uuid.uuid4())
    _record_session_message(session_id, "user", req.message)

    byok_key = (req.api_key or x_gemini_api_key or "").strip() or None
    env_key = os.environ.get("GOOGLE_API_KEY") or os.environ.get("GEMINI_API_KEY")
    effective_key = byok_key or env_key

    if not effective_key:
        return _run_local_csp_agent(
            message=req.message,
            session_id=session_id,
            explicit_hint_level=req.hint_level,
        )

    try:
        from google.adk.runners import Runner
        from google.adk.sessions import InMemorySessionService
        from google.genai import types as genai_types

        async with _scoped_google_api_key(byok_key):
            session_service = InMemorySessionService()
            runner = Runner(
                agent=get_root_agent(),
                app_name="cryptarithmetic",
                session_service=session_service,
            )

            existing = await session_service.get_session(
                app_name="cryptarithmetic",
                user_id="web-user",
                session_id=session_id,
            )
            if not existing:
                await session_service.create_session(
                    app_name="cryptarithmetic",
                    user_id="web-user",
                    session_id=session_id,
                )

            user_message = genai_types.Content(
                role="user",
                parts=[genai_types.Part(text=req.message)],
            )

            reply_text = ""
            tool_calls_used: list[str] = []

            async for event in runner.run_async(
                user_id="web-user",
                session_id=session_id,
                new_message=user_message,
            ):
                if (
                    hasattr(event, "is_final_response")
                    and event.is_final_response()
                    and hasattr(event, "content")
                    and event.content
                ):
                    for part in event.content.parts or []:
                        if hasattr(part, "text") and part.text:
                            reply_text += part.text

                if hasattr(event, "content") and event.content:
                    for part in event.content.parts or []:
                        if hasattr(part, "function_call") and part.function_call:
                            name = getattr(part.function_call, "name", None)
                            if name and name not in tool_calls_used:
                                tool_calls_used.append(name)

        final_reply: str = (
            reply_text or "I'm ready to help! Try asking me to solve a puzzle like SEND + MORE = MONEY."
        )
        extracted_expr = _extract_puzzle_expression(req.message)
        puzzle_ctx = (
            _build_puzzle_context(extracted_expr, include_solution="solve_puzzle" in tool_calls_used)
            if extracted_expr
            else None
        )
        if extracted_expr:
            SESSION_LAST_PUZZLE[session_id] = extracted_expr
        _record_session_message(session_id, "ai", final_reply)
        return ChatResponse(
            reply=final_reply,
            session_id=session_id,
            tool_calls=tool_calls_used,
            mode="gemini-adk",
            puzzle_context=puzzle_ctx,
        )

    except Exception as exc:  # noqa: BLE001 - intentional boundary fallback for external Gemini ADK SDK errors
        logger.warning("ADK runner unavailable (%s); falling back to local CSP agent.", exc)
        return _run_local_csp_agent(
            message=req.message,
            session_id=session_id,
            explicit_hint_level=req.hint_level,
            fallback_notice=f"Gemini ADK fallback triggered ({exc.__class__.__name__}); answered via Local CSP Engine",
        )
