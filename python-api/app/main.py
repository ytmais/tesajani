"""Simple in-memory task API.

``create_app`` builds a fresh FastAPI application with its own task store, so
every app instance is isolated and starts empty.  The module-level ``app`` is
used by uvicorn and is a single, independently created instance.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import datetime, timezone

from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel, ConfigDict, StrictBool, field_validator, model_validator

MAX_TITLE_LENGTH = 200
NOT_FOUND_DETAIL = "Task not found"


class TaskCreate(BaseModel):
    """Payload for creating a task."""

    model_config = ConfigDict(extra="forbid")

    title: str
    done: StrictBool = False

    @field_validator("title")
    @classmethod
    def _strip_and_validate_title(cls, value: str) -> str:
        """Trim the title and reject blank or over-long values."""
        title = value.strip()
        if not title:
            raise ValueError("title must not be blank")
        if len(title) > MAX_TITLE_LENGTH:
            raise ValueError(f"title must be at most {MAX_TITLE_LENGTH} characters")
        return title


class TaskPatch(BaseModel):
    """Payload for updating a task: exactly one of ``done`` or ``toggle``."""

    model_config = ConfigDict(extra="forbid")

    done: StrictBool | None = None
    toggle: StrictBool | None = None

    @model_validator(mode="after")
    def _exactly_one_field(self) -> "TaskPatch":
        """Require exactly one known field, and ``toggle`` must be true."""
        provided = [name for name in ("done", "toggle") if name in self.model_fields_set]
        if len(provided) != 1:
            raise ValueError("provide exactly one of 'done' or 'toggle'")
        if provided[0] == "toggle" and self.toggle is not True:
            raise ValueError("'toggle' must be true")
        if provided[0] == "done" and self.done is None:
            raise ValueError("'done' must be a boolean")
        return self


class TaskOut(BaseModel):
    """Task representation returned by the API."""

    id: int
    title: str
    done: bool
    created_at: str


@dataclass(frozen=True)
class Task:
    """Internal, immutable task record."""

    id: int
    title: str
    done: bool
    created_at: str


class TaskStore:
    """Thread-safe in-memory task storage."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._tasks: list[Task] = []
        self._next_id = 1

    def list(self) -> list[Task]:
        """Return a copy of the tasks in creation order."""
        with self._lock:
            return list(self._tasks)

    def get(self, task_id: int) -> Task | None:
        """Return the task with the given id, or ``None``."""
        with self._lock:
            return next((task for task in self._tasks if task.id == task_id), None)

    def create(self, title: str, done: bool) -> Task:
        """Append a task and assign it the next id."""
        with self._lock:
            task = Task(
                id=self._next_id,
                title=title,
                done=done,
                created_at=datetime.now(timezone.utc).isoformat(),
            )
            self._tasks.append(task)
            self._next_id += 1
            return task

    def set_done(self, task_id: int, done: bool) -> Task | None:
        """Update ``done`` in place and return the updated task, or ``None``."""
        with self._lock:
            for index, task in enumerate(self._tasks):
                if task.id == task_id:
                    updated = Task(
                        id=task.id,
                        title=task.title,
                        done=done,
                        created_at=task.created_at,
                    )
                    self._tasks[index] = updated
                    return updated
            return None

    def delete(self, task_id: int) -> bool:
        """Remove the task with the given id; return whether it existed."""
        with self._lock:
            for index, task in enumerate(self._tasks):
                if task.id == task_id:
                    del self._tasks[index]
                    return True
            return False


def _to_out(task: Task) -> TaskOut:
    """Build the public representation of an internal task."""
    return TaskOut(
        id=task.id,
        title=task.title,
        done=task.done,
        created_at=task.created_at,
    )


def _parse_task_id(raw: str) -> int:
    """Convert a path segment to a positive id, raising 404 when invalid."""
    try:
        task_id = int(raw)
    except ValueError:
        raise HTTPException(status_code=404, detail=NOT_FOUND_DETAIL) from None
    if task_id <= 0:
        raise HTTPException(status_code=404, detail=NOT_FOUND_DETAIL)
    return task_id


def create_app() -> FastAPI:
    """Create a new FastAPI app with a fresh, isolated task store."""
    store = TaskStore()
    app = FastAPI(title="Task API", version="1.0.0")

    @app.get("/health")
    def health() -> dict[str, str]:
        """Liveness probe."""
        return {"status": "ok"}

    @app.get("/api/tasks", response_model=list[TaskOut])
    def list_tasks() -> list[TaskOut]:
        """Return all tasks in creation order."""
        return [_to_out(task) for task in store.list()]

    @app.post("/api/tasks", status_code=201, response_model=TaskOut)
    def create_task(payload: TaskCreate, response: Response) -> TaskOut:
        """Create a task and return it with a ``Location`` header."""
        task = _to_out(store.create(payload.title, payload.done))
        response.headers["Location"] = f"/api/tasks/{task.id}"
        return task

    @app.patch("/api/tasks/{task_id}", response_model=TaskOut)
    def update_task(task_id: str, payload: TaskPatch) -> TaskOut:
        """Set ``done`` explicitly, or flip it with ``toggle``."""
        task_id_value = _parse_task_id(task_id)
        if payload.done is not None:
            new_done = payload.done
        else:
            current = store.get(task_id_value)
            if current is None:
                raise HTTPException(status_code=404, detail=NOT_FOUND_DETAIL)
            new_done = not current.done
        task = store.set_done(task_id_value, new_done)
        if task is None:
            raise HTTPException(status_code=404, detail=NOT_FOUND_DETAIL)
        return _to_out(task)

    @app.delete("/api/tasks/{task_id}")
    def delete_task(task_id: str) -> Response:
        """Delete a task and return 204 with an empty body."""
        task_id_value = _parse_task_id(task_id)
        if not store.delete(task_id_value):
            raise HTTPException(status_code=404, detail=NOT_FOUND_DETAIL)
        return Response(status_code=204)

    return app


app = create_app()