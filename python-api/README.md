# Task API

A small, dependency-light task API built with FastAPI. Tasks live in an
in-memory store that is reset when the process restarts.

## Requirements

- Python 3.14 (or 3.10+)
- FastAPI, Uvicorn, pytest, httpx (see `requirements.txt`)

## Run

```bash
python3 -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Then open http://127.0.0.1:8000/docs for the interactive API documentation.

## Test

```bash
python3 -m pytest -q
```

## Endpoints

| Method | Path | Body | Success |
|---|---|---|---|
| GET | `/health` | — | `200 {"status":"ok"}` |
| GET | `/api/tasks` | — | `200` JSON array in creation order |
| POST | `/api/tasks` | `{"title": str, "done": bool?}` | `201` + `Location: /api/tasks/{id}` |
| PATCH | `/api/tasks/{id}` | exactly one of `{"done": bool}` or `{"toggle": true}` | `200` updated task |
| DELETE | `/api/tasks/{id}` | — | `204` no body |

Task object: `{"id": int, "title": str, "done": bool, "created_at": str}`
(`created_at` is an ISO-8601 UTC timestamp). IDs start at 1 per app instance.

Titles are trimmed; they must be 1–200 characters. Invalid input returns
`422`, unknown or non-positive ids return `404`, and unknown routes return
`404`.

## Layout

- `app/main.py` — app factory (`create_app`), Pydantic models, and the
  thread-safe in-memory store.
- `app/__init__.py` — package marker.