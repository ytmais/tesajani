package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const jsonContentType = "application/json"

func newTestHandler() http.Handler {
	return NewAPI(NewStore()).Routes()
}

func request(t *testing.T, h http.Handler, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()

	req := httptest.NewRequest(method, path, strings.NewReader(body))
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func decodeTasks(t *testing.T, rec *httptest.ResponseRecorder) []Task {
	t.Helper()
	var tasks []Task
	if err := json.Unmarshal(rec.Body.Bytes(), &tasks); err != nil {
		t.Fatalf("decode tasks: %v (body: %s)", err, rec.Body.String())
	}
	return tasks
}

func createTask(t *testing.T, h http.Handler, title, dueDate string) Task {
	t.Helper()
	body := `{"title":` + jsonString(title) + `,"due_date":` + jsonString(dueDate) + `}`
	rec := request(t, h, http.MethodPost, "/api/tasks", body, map[string]string{"Content-Type": jsonContentType})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status = %d, want %d (body: %s)", rec.Code, http.StatusCreated, rec.Body.String())
	}
	var task Task
	if err := json.Unmarshal(rec.Body.Bytes(), &task); err != nil {
		t.Fatalf("decode created task: %v", err)
	}
	return task
}

func jsonString(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func TestListEmptyIsArray(t *testing.T) {
	rec := request(t, newTestHandler(), http.MethodGet, "/api/tasks", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if got := strings.TrimSpace(rec.Body.String()); got != "[]" {
		t.Fatalf("body = %s, want []", got)
	}
}

func TestCreateAndList(t *testing.T) {
	h := newTestHandler()

	created := createTask(t, h, "Write report", "2026-12-31")
	if created.ID != 1 || created.Title != "Write report" || created.DueDate != "2026-12-31" || created.Done {
		t.Fatalf("unexpected created task: %+v", created)
	}

	rec := request(t, h, http.MethodGet, "/api/tasks", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d, want %d", rec.Code, http.StatusOK)
	}
	tasks := decodeTasks(t, rec)
	if len(tasks) != 1 || tasks[0].ID != 1 {
		t.Fatalf("unexpected list: %+v", tasks)
	}
}

func TestCreateAssignsIncrementingIDs(t *testing.T) {
	h := newTestHandler()
	first := createTask(t, h, "One", "")
	second := createTask(t, h, "Two", "")
	if first.ID != 1 || second.ID != 2 {
		t.Fatalf("ids = %d, %d; want 1, 2", first.ID, second.ID)
	}
}

func TestCreateRequiresTitle(t *testing.T) {
	h := newTestHandler()
	for _, body := range []string{`{}`, `{"title":"   "}`, `{"title":""}`} {
		rec := request(t, h, http.MethodPost, "/api/tasks", body, map[string]string{"Content-Type": jsonContentType})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("body %s: status = %d, want 400 (body: %s)", body, rec.Code, rec.Body.String())
		}
	}
}

func TestCreateRejectsInvalidJSON(t *testing.T) {
	rec := request(t, newTestHandler(), http.MethodPost, "/api/tasks", `{not json`, map[string]string{"Content-Type": jsonContentType})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestPatchSetsAndTogglesDone(t *testing.T) {
	h := newTestHandler()
	createTask(t, h, "Task", "")

	rec := request(t, h, http.MethodPatch, "/api/tasks/1", `{"done":true}`, map[string]string{"Content-Type": jsonContentType})
	if rec.Code != http.StatusOK {
		t.Fatalf("set done status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	var task Task
	if err := json.Unmarshal(rec.Body.Bytes(), &task); err != nil {
		t.Fatalf("decode task: %v", err)
	}
	if !task.Done || task.ID != 1 || task.Title != "Task" {
		t.Fatalf("unexpected task: %+v", task)
	}

	// Empty body toggles it back to false.
	rec = request(t, h, http.MethodPatch, "/api/tasks/1", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("toggle status = %d, want 200", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &task); err != nil {
		t.Fatalf("decode task: %v", err)
	}
	if task.Done {
		t.Fatal("expected done=false after toggle, got true")
	}

	// {"toggle": true} toggles again.
	rec = request(t, h, http.MethodPatch, "/api/tasks/1", `{"toggle":true}`, map[string]string{"Content-Type": jsonContentType})
	if rec.Code != http.StatusOK {
		t.Fatalf("toggle status = %d, want 200", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &task); err != nil {
		t.Fatalf("decode task: %v", err)
	}
	if !task.Done {
		t.Fatal("expected done=true after toggle, got false")
	}
}

func TestPatchUnknownTask(t *testing.T) {
	h := newTestHandler()
	rec := request(t, h, http.MethodPatch, "/api/tasks/999", `{"done":true}`, map[string]string{"Content-Type": jsonContentType})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

func TestDeleteTask(t *testing.T) {
	h := newTestHandler()
	createTask(t, h, "Task", "")

	rec := request(t, h, http.MethodDelete, "/api/tasks/1", "", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete status = %d, want 204", rec.Code)
	}
	if body := strings.TrimSpace(rec.Body.String()); body != "" {
		t.Fatalf("delete body = %q, want empty", body)
	}

	rec = request(t, h, http.MethodGet, "/api/tasks", "", nil)
	if tasks := decodeTasks(t, rec); len(tasks) != 0 {
		t.Fatalf("tasks after delete = %+v, want empty", tasks)
	}

	rec = request(t, h, http.MethodDelete, "/api/tasks/1", "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("second delete status = %d, want 404", rec.Code)
	}
}

func TestCorsAllowsFrontendOrigins(t *testing.T) {
	h := newTestHandler()
	tests := []string{
		"http://localhost:5173",
		"http://localhost",
		"http://127.0.0.1:3000",
		"null", // file:// page
	}
	for _, origin := range tests {
		rec := request(t, h, http.MethodGet, "/api/tasks", "", map[string]string{"Origin": origin})
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Errorf("origin %q: ACAO = %q, want %q", origin, got, origin)
		}
	}
}

func TestCorsPreflight(t *testing.T) {
	h := newTestHandler()
	rec := request(t, h, http.MethodOptions, "/api/tasks", "", map[string]string{
		"Origin":                         "http://localhost:5173",
		"Access-Control-Request-Method":  "PATCH",
		"Access-Control-Request-Headers": "Content-Type",
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "http://localhost:5173" {
		t.Errorf("ACAO = %q, want origin", got)
	}
	if got := rec.Header().Get("Access-Control-Allow-Methods"); !strings.Contains(got, "PATCH") {
		t.Errorf("Allow-Methods = %q, want PATCH", got)
	}
}

func TestCorsRejectsForeignOrigins(t *testing.T) {
	h := newTestHandler()
	rec := request(t, h, http.MethodGet, "/api/tasks", "", map[string]string{"Origin": "https://evil.example"})
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("ACAO = %q, want empty for disallowed origin", got)
	}
}

func TestMethodNotAllowed(t *testing.T) {
	h := newTestHandler()
	rec := request(t, h, http.MethodPost, "/api/tasks/1", `{"title":"x"}`, map[string]string{"Content-Type": jsonContentType})
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", rec.Code)
	}
}
