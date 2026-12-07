"""
Unit and integration tests for FastAPI REST endpoints.
Covers /, /health, /solve, /explain, /validate, /generate, /history, /chat, and /assets.
"""
from fastapi.testclient import TestClient

from api.index import app

client = TestClient(app)


def test_root_endpoint_json() -> None:
    """Test GET / returns JSON service information for API clients."""
    response = client.get("/", headers={"Accept": "application/json"})
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"


def test_root_endpoint_html() -> None:
    """Test GET / serves interactive HTML UI when text/html is requested."""
    response = client.get("/", headers={"Accept": "text/html"})
    assert response.status_code == 200
    assert "text/html" in response.headers["content-type"]
    assert "three-stage" in response.text
    assert "Cryptarithmetic" in response.text


def test_static_assets_served() -> None:
    """Test static frontend assets load cleanly with HTTP 200."""
    for path in ["/assets/styles.css", "/assets/scene3d.js", "/assets/app.js"]:
        response = client.get(path)
        assert response.status_code == 200


def test_health_endpoints() -> None:
    """Test GET /health and GET /api/health."""
    for path in ["/health", "/api/health"]:
        response = client.get(path)
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "healthy"
        assert data["service"] == "cryptarithmetic-adk-python"
        assert data["version"] == "1.0.0"
        assert "gemini_configured" in data


def test_solve_endpoint_valid() -> None:
    """Test POST /solve with valid puzzle."""
    payload = {"expression": "SEND + MORE = MONEY", "max_solutions": 1}
    response = client.post("/solve", json=payload)
    assert response.status_code == 200
    data = response.json()
    assert data["success"] is True
    assert len(data["solutions"]) == 1
    assert data["solutions"][0]["substituted"] == "9567 + 1085 = 10652"
    assert data["stats"]["solve_time_ms"] > 0
    assert len(data["reasoning_trace"]) > 0
    assert len(data["column_equations"]) == 5


def test_solve_endpoint_multi_addend() -> None:
    """Test POST /api/solve with multi-addend expression."""
    payload = {"expression": "FORTY + TEN + TEN = SIXTY", "max_solutions": 1}
    response = client.post("/api/solve", json=payload)
    assert response.status_code == 200
    data = response.json()
    assert data["success"] is True
    assert len(data["solutions"]) == 1
    assert "29786 + 850 + 850 = 31486" in data["solutions"][0]["substituted"]


def test_solve_endpoint_invalid_syntax() -> None:
    """Test POST /solve with malformed puzzle expression."""
    payload = {"expression": "INVALID PUZZLE"}
    response = client.post("/solve", json=payload)
    assert response.status_code == 200
    data = response.json()
    assert data["success"] is False
    assert data["solutions"] == []
    assert data["error"] is not None


def test_explain_endpoint() -> None:
    """Test POST /explain and /api/explain."""
    for path in ["/explain", "/api/explain"]:
        payload = {"expression": "SEND + MORE = MONEY", "hint_level": 2}
        response = client.post(path, json=payload)
        assert response.status_code == 200
        data = response.json()
        assert data["success"] is True
        assert data["level"] == 2
        assert len(data["hints"]) > 0
        assert len(data["column_equations"]) == 5


def test_validate_endpoint_valid_solvable() -> None:
    """Test POST /validate for valid solvable puzzle."""
    payload = {"expression": "SEND + MORE = MONEY"}
    response = client.post("/validate", json=payload)
    assert response.status_code == 200
    data = response.json()
    assert data["valid"] is True
    assert data["solvable"] is True
    assert data["unique_letters"] == 8
    assert data["error"] is None


def test_validate_endpoint_invalid_syntax() -> None:
    """Test POST /validate for invalid syntax."""
    payload = {"expression": "BAD_EXPRESSION"}
    response = client.post("/validate", json=payload)
    assert response.status_code == 200
    data = response.json()
    assert data["valid"] is False
    assert data["solvable"] is False
    assert data["error"] is not None


def test_generate_endpoint() -> None:
    """Test GET /api/generate returns solvable puzzle and 3D context."""
    response = client.get("/api/generate?difficulty=hard")
    assert response.status_code == 200
    data = response.json()
    assert data["solvable"] is True
    assert data["difficulty"] == "hard"
    assert "expression" in data
    assert data["puzzle_context"] is not None


def test_history_endpoint() -> None:
    """Test GET /history endpoint."""
    response = client.get("/history")
    assert response.status_code == 200
    data = response.json()
    assert "total_sessions" in data
    assert "sessions" in data


def test_chat_endpoint_solves_locally_without_key() -> None:
    """Test POST /api/chat solves puzzles locally with full trace when no API key is set."""
    response = client.post("/api/chat", json={"message": "Solve SEND + MORE = MONEY"})
    assert response.status_code == 200
    data = response.json()
    assert data["mode"] == "local-csp"
    assert "solve_puzzle" in data["tool_calls"]
    assert "9567 + 1085 = 10652" in data["reply"]
    assert data["puzzle_context"]["solved"] is True
    assert data["puzzle_context"]["mapping"]["M"] == 1
    assert data["session_id"]


def test_chat_endpoint_local_hints_validate_generate_and_followup() -> None:
    """Test local CSP chat handles generate, validate, hints, and session follow-up."""
    gen_res = client.post("/api/chat", json={"message": "Generate a hard puzzle"})
    assert gen_res.status_code == 200
    gen_data = gen_res.json()
    assert "generate_puzzle" in gen_data["tool_calls"]
    sid = gen_data["session_id"]

    hint_res = client.post(
        "/api/chat",
        json={"message": "Give me a hint at level 2", "session_id": sid},
    )
    assert hint_res.status_code == 200
    hint_data = hint_res.json()
    assert "explain_solution" in hint_data["tool_calls"]
    assert "Level 2/3" in hint_data["reply"]

    val_res = client.post(
        "/api/chat",
        json={"message": "Is BASE + BALL = GAMES valid?", "session_id": sid},
    )
    assert val_res.status_code == 200
    val_data = val_res.json()
    assert "validate_puzzle" in val_data["tool_calls"]
    assert "Solvable" in val_data["reply"]

    algo_res = client.post(
        "/api/chat",
        json={"message": "How does the algorithm work?", "session_id": sid},
    )
    assert algo_res.status_code == 200
    assert "MRV" in algo_res.json()["reply"]
