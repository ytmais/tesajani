# Python task API — build contract

Location: `/workspaces/tesajani/python-api`
Stack: Python 3.14, FastAPI 0.168.4, uvicorn 0.58.0, pytest 9.2.0, httpx 0.28.1.
Use the system `python3` (dependencies are already installed). Do not create a venv
and do not install packages.

## API contract

| Method | Path | Body | Success | Notes |
|---|---|---|---|---|
| GET | `/health` | — | 200 `{"status":"ok"}` | liveness |
| GET | `/api/tasks` | — | 200 JSON array | creation order |
| POST | `/api/tasks` | `{"title": str, "done": bool?}` | 201 + `Location: /api/tasks/{id}` | title trimmed, 1–200 chars; `done` default false |
| PATCH | `/api/tasks/{id}` | exactly one of `{"done": bool}` or `{"toggle": true}` | 200 updated task | unknown/non-numeric id or id <= 0 -> 404 |
| DELETE | `/api/tasks/{id}` | — | 204 no body | unknown/non-numeric id or id <= 0 -> 404 |

Task object:
`{"id": int, "title": str, "done": bool, "created_at": str}`
`created_at` is an ISO-8601 UTC timestamp. IDs start at 1 per app instance.

Validation / errors:
- Missing, blank (after trim), non-string, or >200-char `title` -> 422.
- Wrong types, unknown JSON fields, PATCH body with both or neither of `done`/`toggle` -> 422.
- Malformed JSON -> 422.
- Unknown route -> 404 (JSON is fine).
- Do not leak stack traces or internal details in responses.

## Implementation requirements

- `app/main.py` exposes `create_app()` returning a new FastAPI app with a fresh
  in-memory store per call, plus a module-level `app = create_app()` for uvicorn.
- `app/__init__.py` exists.
- In-memory store guarded by a `threading.Lock` (sync endpoints run in a threadpool).
- Pydantic models with `extra="forbid"`; strip `title` and reject empty.
- Run: `python3 -m uvicorn app.main:app --host 127.0.0.1 --port 8000`
- Test: `python3 -m pytest -q` from `/workspaces/tesajani/python-api`.
- No auth, database, or persistence required. Keep it simple and readable.
- Comments/docstrings in English.

## Coordination rules (read before acting)

- Agent 1 owns: `app/main.py`, `app/__init__.py`, `requirements.txt`, `README.md`.
  It must smoke-test the app and then create `/workspaces/tesajani/python-api/app/.ready`.
  It must not modify anything under `tests/`.
- Agent 2 owns: `tests/test_api.py`. It waits for `app/.ready` (poll up to 300s),
  writes tests with a function-scoped fixture that builds a fresh app via
  `create_app()` and uses `fastapi.testclient.TestClient`, runs the full suite,
  and creates `tests/.green` only when everything passes. It must not modify
  `app/main.py` or `tests/test_hardening.py`.
- Agent 3 owns: hardening changes in `app/main.py` and new `tests/test_hardening.py`.
  It waits for `app/.ready` and `tests/.green` (poll up to 600s), applies needed
  hardening, reruns the full suite, and creates `app/.hardened` when green.
  It must not modify `tests/test_api.py` and must not weaken Agent 2's tests.
  Hardening may add `413` for oversized bodies, security headers, JSON 500 handler,
  and default localhost binding; it must not change the success/status codes or
  JSON shapes in the contract above.
- All commands run from `/workspaces/tesajani/python-api` with `python3`.
- No secrets or credentials. Keep the final report in Indonesian: files, changes,
  test commands/results, issues, and residual risks.