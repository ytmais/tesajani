# Task API backend

A small task-management HTTP API built with Go and the standard library only.
Tasks are stored in memory, so they disappear when the server restarts.

## Run

```bash
cd /workspaces/tesajani/project2/backend
go run main.go
```

The API listens on `http://localhost:8080`.

To build a binary:

```bash
go build -o backend .
./backend
```

`go build ./...` only checks that everything compiles.

## API

| Method | Path                | Description                              | Success response |
|--------|---------------------|------------------------------------------|------------------|
| GET    | `/api/tasks`        | List all tasks                           | 200 JSON array   |
| POST   | `/api/tasks`        | Create a task (`title` required)          | 201 created task |
| PATCH  | `/api/tasks/{id}`   | Set `done`, or toggle it                  | 200 updated task |
| DELETE | `/api/tasks/{id}`   | Delete a task                            | 204 no content   |

A task looks like this:

```json
{
  "id": 1,
  "title": "Write report",
  "due_date": "2026-12-31",
  "done": false
}
```

`due_date` is optional; when omitted it is an empty string.

PATCH behavior:

- `{"done": true}` or `{"done": false}` sets the field.
- An empty body (or `{"toggle": true}`) flips the current value.

Examples:

```bash
curl -s http://localhost:8080/api/tasks

curl -s -X POST http://localhost:8080/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Write report","due_date":"2026-12-31"}'

curl -s -X PATCH http://localhost:8080/api/tasks/1 \
  -H 'Content-Type: application/json' \
  -d '{"done":true}'

curl -i -X DELETE http://localhost:8080/api/tasks/1
```

## CORS

The API allows requests from `http://localhost` and `http://127.0.0.1` on any
port, and from `file://` pages (browsers report these as `Origin: null`).
`OPTIONS` preflight requests are answered automatically, so a frontend opened
directly from disk can call the API.

## Errors

- `400` for malformed JSON or a missing/blank `title`
- `404` for an unknown or non-numeric task ID