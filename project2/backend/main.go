// Command backend implements a small task-management HTTP API using only the
// Go standard library. Tasks live in memory, so they are lost on restart.
package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	listenAddr   = ":8080"
	maxBodyBytes = 1 << 20 // 1 MiB
)

// Task is a single task-management item.
type Task struct {
	ID      int    `json:"id"`
	Title   string `json:"title"`
	DueDate string `json:"due_date"`
	Done    bool   `json:"done"`
}

// Store keeps tasks in a slice behind a mutex.
type Store struct {
	mu     sync.Mutex
	tasks  []Task
	nextID int
}

// NewStore returns an empty store whose task IDs start at 1.
func NewStore() *Store {
	return &Store{tasks: make([]Task, 0), nextID: 1}
}

// List returns a copy of all tasks in creation order.
func (s *Store) List() []Task {
	s.mu.Lock()
	defer s.mu.Unlock()

	tasks := make([]Task, len(s.tasks))
	copy(tasks, s.tasks)
	return tasks
}

// create appends a new task and returns it with its assigned ID.
func (s *Store) create(title, dueDate string) Task {
	s.mu.Lock()
	defer s.mu.Unlock()

	task := Task{ID: s.nextID, Title: title, DueDate: dueDate}
	s.nextID++
	s.tasks = append(s.tasks, task)
	return task
}

// setDone sets the done flag for the task with the given ID.
func (s *Store) setDone(id int, done bool) (Task, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.tasks {
		if s.tasks[i].ID == id {
			s.tasks[i].Done = done
			return s.tasks[i], true
		}
	}
	return Task{}, false
}

// toggle flips the done flag for the task with the given ID.
func (s *Store) toggle(id int) (Task, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.tasks {
		if s.tasks[i].ID == id {
			s.tasks[i].Done = !s.tasks[i].Done
			return s.tasks[i], true
		}
	}
	return Task{}, false
}

// delete removes the task with the given ID and reports whether it existed.
func (s *Store) delete(id int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.tasks {
		if s.tasks[i].ID == id {
			s.tasks = append(s.tasks[:i], s.tasks[i+1:]...)
			return true
		}
	}
	return false
}

// API exposes the task endpoints over HTTP.
type API struct {
	store *Store
}

// NewAPI creates an API backed by store.
func NewAPI(store *Store) *API {
	return &API{store: store}
}

// Routes returns the HTTP handler tree with CORS support enabled.
func (a *API) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tasks", a.handleList)
	mux.HandleFunc("POST /api/tasks", a.handleCreate)
	mux.HandleFunc("PATCH /api/tasks/{id}", a.handlePatch)
	mux.HandleFunc("DELETE /api/tasks/{id}", a.handleDelete)
	return cors(mux)
}

type createTaskRequest struct {
	Title   string `json:"title"`
	DueDate string `json:"due_date"`
}

type patchTaskRequest struct {
	Done   *bool `json:"done"`
	Toggle *bool `json:"toggle"`
}

func (a *API) handleList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, a.store.List())
}

func (a *API) handleCreate(w http.ResponseWriter, r *http.Request) {
	var req createTaskRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "request body must be a JSON object")
		return
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeError(w, http.StatusBadRequest, "title is required")
		return
	}

	task := a.store.create(title, strings.TrimSpace(req.DueDate))
	w.Header().Set("Location", "/api/tasks/"+strconv.Itoa(task.ID))
	writeJSON(w, http.StatusCreated, task)
}

func (a *API) handlePatch(w http.ResponseWriter, r *http.Request) {
	id, ok := parseTaskID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "task not found")
		return
	}

	body, err := readBody(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, "request body must be valid JSON")
		return
	}

	var req patchTaskRequest
	if len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, &req); err != nil {
			writeError(w, http.StatusBadRequest, "request body must be a JSON object")
			return
		}
	}

	var task Task
	if req.Done != nil {
		// {"done": bool} sets the field explicitly.
		task, ok = a.store.setDone(id, *req.Done)
	} else {
		// An empty body or {"toggle": true} flips the done flag.
		task, ok = a.store.toggle(id)
	}
	if !ok {
		writeError(w, http.StatusNotFound, "task not found")
		return
	}
	writeJSON(w, http.StatusOK, task)
}

func (a *API) handleDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := parseTaskID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "task not found")
		return
	}
	if !a.store.delete(id) {
		writeError(w, http.StatusNotFound, "task not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func parseTaskID(r *http.Request) (int, bool) {
	id, err := strconv.Atoi(r.PathValue("id"))
	if err != nil || id <= 0 {
		return 0, false
	}
	return id, true
}

func readBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	return io.ReadAll(r.Body)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	return json.Unmarshal(body, dst)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		log.Printf("encode response: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

// cors adds CORS headers for the frontend origins and answers preflight requests.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if origin := r.Header.Get("Origin"); isAllowedOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
			w.Header().Set("Access-Control-Max-Age", "600")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// isAllowedOrigin permits http://localhost and http://127.0.0.1 on any port,
// plus file:// pages. Browsers report a file:// page with the opaque "null"
// origin, and some tooling sends the literal "file://" value.
func isAllowedOrigin(origin string) bool {
	if origin == "null" || origin == "file://" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Scheme != "http" {
		return false
	}
	host := u.Hostname()
	return host == "localhost" || host == "127.0.0.1"
}

func main() {
	api := NewAPI(NewStore())
	server := &http.Server{
		Addr:              listenAddr,
		Handler:           api.Routes(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	log.Printf("task API listening on http://localhost%s", listenAddr)
	log.Fatal(server.ListenAndServe())
}
