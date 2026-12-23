(() => {
  'use strict';

  const API_URL = 'http://localhost:8080/api/tasks';
  const STORAGE_KEY = 'task-manager.tasks.v1';
  const REQUEST_TIMEOUT_MS = 4000;
  const MAX_TITLE_LENGTH = 200;

  const els = {
    form: document.getElementById('task-form'),
    titleInput: document.getElementById('title-input'),
    dueInput: document.getElementById('due-input'),
    submitButton: document.getElementById('add-button'),
    formError: document.getElementById('form-error'),
    list: document.getElementById('task-list'),
    emptyState: document.getElementById('empty-state'),
    count: document.getElementById('task-count'),
    status: document.getElementById('status'),
    statusText: document.getElementById('status-text'),
    banner: document.getElementById('offline-banner'),
    bannerText: document.getElementById('banner-text'),
    retryButton: document.getElementById('retry-button'),
    toast: document.getElementById('toast'),
  };

  /** Canonical task shape used by the UI and localStorage:
   *  { id: string, title: string, done: boolean, dueDate: 'YYYY-MM-DD' | null, createdAt: string } */
  let tasks = [];
  /** 'api' when the backend is reachable, 'local' when we are falling back to localStorage. */
  let mode = 'local';
  let toastTimer = null;

  /* ------------------------------------------------------------------ */
  /* Storage                                                            */
  /* ------------------------------------------------------------------ */

  function loadCache() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizeTask).filter(Boolean);
    } catch (error) {
      return [];
    }
  }

  function saveCache() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    } catch (error) {
      // Storage may be full or disabled (private mode); the in-memory list still works.
    }
  }

  /* ------------------------------------------------------------------ */
  /* Model / response normalization                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Accepts camelCase or snake_case payloads (and a few common aliases) so the
   * frontend keeps working if the backend uses different JSON field names.
   */
  function normalizeTask(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const rawId = raw.id ?? raw.task_id ?? raw.taskId ?? raw._id;
    if (rawId === undefined || rawId === null || rawId === '') return null;

    const rawTitle = raw.title ?? raw.name ?? raw.text;
    if (typeof rawTitle !== 'string') return null;
    const title = rawTitle.trim();
    if (!title) return null;

    const done = Boolean(raw.done ?? raw.completed ?? raw.is_done ?? raw.isDone ?? false);

    let dueDate = raw.dueDate ?? raw.due_date ?? raw.due ?? null;
    if (dueDate instanceof Date) {
      dueDate = dueDate.toISOString();
    } else if (typeof dueDate === 'number') {
      dueDate = new Date(dueDate).toISOString();
    }
    if (typeof dueDate === 'string') {
      dueDate = dueDate.slice(0, 10) || null;
    } else if (dueDate !== null && dueDate !== undefined) {
      dueDate = null;
    }

    const createdAt = raw.createdAt ?? raw.created_at ?? new Date().toISOString();

    return { id: String(rawId), title, done, dueDate, createdAt };
  }

  function extractTaskList(payload) {
    if (Array.isArray(payload)) {
      return payload.map(normalizeTask).filter(Boolean);
    }
    if (payload && Array.isArray(payload.tasks)) {
      return payload.tasks.map(normalizeTask).filter(Boolean);
    }
    if (payload && Array.isArray(payload.data)) {
      return payload.data.map(normalizeTask).filter(Boolean);
    }
    if (payload && payload.task) {
      const task = normalizeTask(payload.task);
      return task ? [task] : [];
    }
    throw new Error('unexpected response shape from the server');
  }

  function upsertTask(task) {
    const index = tasks.findIndex((item) => item.id === task.id);
    if (index === -1) tasks.push(task);
    else tasks[index] = task;
  }

  function setTaskDone(id, done) {
    const task = tasks.find((item) => item.id === id);
    if (task) task.done = done;
  }

  /** Merge a PATCH response into the matching task, tolerating partial bodies. */
  function mergeTaskResponse(id, response) {
    if (!response || typeof response !== 'object') return;
    const index = tasks.findIndex((item) => item.id === id);
    if (index === -1) return;

    const normalized = normalizeTask(response);
    if (normalized) {
      tasks[index] = { ...tasks[index], ...normalized, id: tasks[index].id };
    } else if (typeof response.done === 'boolean') {
      tasks[index].done = response.done;
    } else if (typeof response.completed === 'boolean') {
      tasks[index].done = response.completed;
    }
  }

  /* ------------------------------------------------------------------ */
  /* API                                                                */
  /* ------------------------------------------------------------------ */

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
    }
  }

  function isNetworkError(error) {
    return error instanceof TypeError
      || (Boolean(error) && typeof error.name === 'string'
        && (error.name === 'AbortError' || error.name === 'TimeoutError'));
  }

  async function apiRequest(path, options = {}) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const headers = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    try {
      const response = await fetch(`${API_URL}${path}`, {
        ...options,
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = '';
        try {
          const payload = await response.json();
          detail = payload.message || payload.error || payload.detail || '';
        } catch (error) {
          // Response body was not JSON; fall through to the status code.
        }
        throw new ApiError(response.status, detail || `request failed with HTTP ${response.status}`);
      }

      if (response.status === 204) return null;

      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch (error) {
        return null;
      }
    } finally {
      window.clearTimeout(timer);
    }
  }

  /**
   * POST /api/tasks. The payload includes both spellings of the due-date field
   * so it works with backends that use either camelCase or snake_case; unknown
   * fields are ignored by most servers and the retry covers strict ones.
   */
  async function createTaskOnServer(title, dueDate) {
    const payloads = [
      { title, dueDate: dueDate || null, due_date: dueDate || null },
      { title, due_date: dueDate || null },
      { title, dueDate: dueDate || null },
    ];
    let lastError = null;

    for (const payload of payloads) {
      try {
        const created = await apiRequest('', { method: 'POST', body: JSON.stringify(payload) });
        return { created, error: null };
      } catch (error) {
        lastError = error;
        if (!(error instanceof ApiError) || (error.status !== 400 && error.status !== 422)) break;
      }
    }
    return { created: null, error: lastError };
  }

  /** PATCH /api/tasks/:id to toggle the done flag, with the same fallback. */
  async function updateTaskOnServer(id, done) {
    const payloads = [{ done }, { completed: done }];
    let lastError = null;

    for (const payload of payloads) {
      try {
        const updated = await apiRequest(`/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        return { updated, error: null };
      } catch (error) {
        lastError = error;
        if (!(error instanceof ApiError) || (error.status !== 400 && error.status !== 422)) break;
      }
    }
    return { updated: null, error: lastError };
  }

  async function removeTaskOnServer(id) {
    try {
      await apiRequest(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (error) {
      // Deleting an already-deleted task is a success.
      if (error instanceof ApiError && error.status === 404) return;
      throw error;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Status / feedback                                                  */
  /* ------------------------------------------------------------------ */

  function setStatus(kind, text) {
    els.status.className = `status status--${kind}`;
    els.statusText.textContent = text;
    els.status.title = text;
  }

  function showBanner(text) {
    els.bannerText.textContent = text;
    els.banner.hidden = false;
  }

  function hideBanner() {
    els.banner.hidden = true;
  }

  function showToast(message, isError = false) {
    els.toast.textContent = message;
    els.toast.classList.toggle('toast--error', Boolean(isError));
    els.toast.hidden = false;
    void els.toast.offsetWidth; // restart the transition on repeated messages
    els.toast.classList.add('is-visible');

    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      els.toast.classList.remove('is-visible');
      window.setTimeout(() => { els.toast.hidden = true; }, 220);
    }, 2600);
  }

  function showFormError(message) {
    els.formError.textContent = message;
    els.formError.hidden = false;
  }

  function hideFormError() {
    els.formError.textContent = '';
    els.formError.hidden = true;
  }

  function goOffline(message) {
    mode = 'local';
    setStatus('local', 'Offline · local');
    showBanner(message);
  }

  /* ------------------------------------------------------------------ */
  /* Dates                                                              */
  /* ------------------------------------------------------------------ */

  function startOfDay(value) {
    const date = value instanceof Date ? value : new Date(value);
    date.setHours(0, 0, 0, 0);
    return date;
  }

  function parseDueDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function describeDueDate(task) {
    if (!task.dueDate) return null;

    const date = parseDueDate(task.dueDate);
    if (!date) return null;

    const today = startOfDay(new Date());
    const due = startOfDay(date);
    const daysUntilDue = Math.round((due - today) / 86400000);

    const formatted = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
    }).format(date);
    const withYear = date.getFullYear() !== today.getFullYear();
    const dateText = withYear ? `${formatted}, ${date.getFullYear()}` : formatted;

    let text;
    if (task.done) {
      text = `Due ${dateText}`;
    } else if (daysUntilDue < 0) {
      text = `Overdue · ${dateText}`;
    } else if (daysUntilDue === 0) {
      text = 'Due today';
    } else {
      text = `Due ${dateText}`;
    }

    return {
      text,
      isOverdue: !task.done && daysUntilDue < 0,
      isToday: !task.done && daysUntilDue === 0,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                          */
  /* ------------------------------------------------------------------ */

  function createTaskElement(task) {
    const item = document.createElement('li');
    item.className = task.done ? 'task task--done' : 'task';
    item.dataset.id = task.id;

    const checkLabel = document.createElement('label');
    checkLabel.className = 'task-check';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = task.done;
    checkbox.dataset.action = 'toggle';
    checkbox.dataset.id = task.id;
    checkbox.setAttribute(
      'aria-label',
      `Mark "${task.title}" as ${task.done ? 'not done' : 'done'}`,
    );

    const visual = document.createElement('span');
    visual.className = 'task-checkbox';
    visual.setAttribute('aria-hidden', 'true');

    checkLabel.append(checkbox, visual);

    const body = document.createElement('div');
    body.className = 'task-body';

    const title = document.createElement('span');
    title.className = 'task-title';
    title.textContent = task.title;
    body.append(title);

    const due = describeDueDate(task);
    if (due) {
      const dueElement = document.createElement('span');
      dueElement.className = 'task-due';
      if (due.isOverdue) dueElement.classList.add('task-due--overdue');
      else if (due.isToday) dueElement.classList.add('task-due--today');
      dueElement.textContent = due.text;
      dueElement.title = `Due date: ${task.dueDate}`;
      body.append(dueElement);
    }

    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'task-delete';
    deleteButton.dataset.action = 'delete';
    deleteButton.dataset.id = task.id;
    deleteButton.setAttribute('aria-label', `Delete task: ${task.title}`);
    deleteButton.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M3 6h18"/><path d="M8 6V4h8v2"/>' +
      '<path d="M19 6l-1 14H6L5 6"/>' +
      '<path d="M10 11v5M14 11v5"/></svg>';

    item.append(checkLabel, body, deleteButton);
    return item;
  }

  function render() {
    const fragment = document.createDocumentFragment();
    for (const task of tasks) fragment.append(createTaskElement(task));
    els.list.replaceChildren(fragment);

    const isEmpty = tasks.length === 0;
    els.list.hidden = isEmpty;
    els.emptyState.hidden = !isEmpty;

    const doneCount = tasks.filter((task) => task.done).length;
    els.count.textContent = isEmpty
      ? ''
      : `${tasks.length} task${tasks.length === 1 ? '' : 's'} · ${doneCount} done`;
  }

  /* ------------------------------------------------------------------ */
  /* Data operations                                                    */
  /* ------------------------------------------------------------------ */

  async function refreshFromServer() {
    const remote = await apiRequest('');
    const list = extractTaskList(remote);
    tasks = list;
    saveCache();
    render();
  }

  async function boot() {
    // Show anything saved locally immediately, then sync with the server.
    tasks = loadCache();
    render();
    setStatus('loading', 'Connecting…');
    hideBanner();

    try {
      const remote = await apiRequest('');
      tasks = extractTaskList(remote);
      mode = 'api';
      saveCache();
      setStatus('api', 'Connected');
    } catch (error) {
      mode = 'local';
      setStatus('local', 'Offline · local');
      showBanner(
        isNetworkError(error)
          ? "Can't reach the task server at localhost:8080. Showing tasks saved in this browser — changes are stored locally."
          : `Could not load tasks from the server (${error.message}). Showing saved tasks — changes are stored locally.`,
      );
    }
    render();
  }

  async function retryConnection() {
    setStatus('loading', 'Checking…');
    try {
      const remote = await apiRequest('');
      tasks = extractTaskList(remote);
      mode = 'api';
      saveCache();
      hideBanner();
      setStatus('api', 'Connected');
      render();
      showToast('Back online');
    } catch (error) {
      mode = 'local';
      setStatus('local', 'Offline · local');
      showBanner(
        isNetworkError(error)
          ? "Still can't reach the task server. Changes are being saved in this browser."
          : `The server is still unavailable (${error.message}). Changes are being saved in this browser.`,
      );
      render();
    }
  }

  async function createTask(title, dueDate) {
    const tempTask = {
      id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      done: false,
      dueDate: dueDate || null,
      createdAt: new Date().toISOString(),
    };

    if (mode === 'api') {
      try {
        const { created, error } = await createTaskOnServer(title, dueDate);

        if (error) throw error;

        if (created) {
          const saved = normalizeTask(created);
          upsertTask(saved ?? { ...tempTask, id: String(created.id ?? tempTask.id) });
        } else {
          // Server accepted the task but returned no usable body; resync.
          await refreshFromServer();
          showToast('Task added');
          return true;
        }

        saveCache();
        render();
        showToast('Task added');
        return true;
      } catch (error) {
        if (isNetworkError(error)) {
          goOffline("Lost connection to the task server. Task saved in this browser.");
          tasks.push(tempTask);
          saveCache();
          render();
          showToast('Task added offline');
          return true;
        }
        showToast(`Couldn't add task: ${error.message}`, true);
        return false;
      }
    }

    tasks.push(tempTask);
    saveCache();
    render();
    showToast('Task added');
    return true;
  }

  async function toggleTask(id) {
    const task = tasks.find((item) => item.id === id);
    if (!task) return;

    const previous = task.done;
    const next = !previous;

    if (mode === 'api') {
      // Optimistic update; roll back if the server rejects the change.
      setTaskDone(id, next);
      saveCache();
      render();

      try {
        const { updated, error } = await updateTaskOnServer(id, next);
        if (error) throw error;
        mergeTaskResponse(id, updated);
        saveCache();
        render();
      } catch (error) {
        if (isNetworkError(error)) {
          goOffline("Lost connection to the task server. This change is saved in this browser.");
          showToast('Saved offline');
        } else {
          setTaskDone(id, previous);
          saveCache();
          render();
          showToast(`Couldn't update task: ${error.message}`, true);
        }
      }
      return;
    }

    setTaskDone(id, next);
    saveCache();
    render();
  }

  async function deleteTask(id) {
    const index = tasks.findIndex((item) => item.id === id);
    if (index === -1) return;
    const removed = tasks[index];

    // Optimistic removal; restore if the server rejects the delete.
    tasks.splice(index, 1);
    saveCache();
    render();

    if (mode === 'api') {
      try {
        await removeTaskOnServer(id);
        showToast('Task deleted');
      } catch (error) {
        if (isNetworkError(error)) {
          goOffline("Lost connection to the task server. This deletion is saved in this browser.");
          showToast('Task deleted offline');
        } else {
          tasks.splice(index, 0, removed);
          saveCache();
          render();
          showToast(`Couldn't delete task: ${error.message}`, true);
        }
      }
      return;
    }

    showToast('Task deleted');
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                             */
  /* ------------------------------------------------------------------ */

  els.form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const title = els.titleInput.value.trim();
    const dueDate = els.dueInput.value || null;

    if (!title) {
      showFormError('Please enter a task title.');
      els.titleInput.focus();
      return;
    }
    if (title.length > MAX_TITLE_LENGTH) {
      showFormError(`Task titles must be ${MAX_TITLE_LENGTH} characters or fewer.`);
      els.titleInput.focus();
      return;
    }

    hideFormError();
    els.submitButton.disabled = true;

    const added = await createTask(title, dueDate);

    els.submitButton.disabled = false;
    if (added) {
      els.titleInput.value = '';
      els.dueInput.value = '';
    }
    els.titleInput.focus();
  });

  els.list.addEventListener('change', (event) => {
    const checkbox = event.target.closest('input[type="checkbox"][data-action="toggle"]');
    if (!checkbox) return;
    toggleTask(checkbox.dataset.id);
  });

  els.list.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action="delete"]');
    if (!button) return;
    deleteTask(button.dataset.id);
  });

  els.retryButton.addEventListener('click', retryConnection);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const formError = els.formError;
    if (!formError.hidden) {
      hideFormError();
      els.titleInput.focus();
    }
  });

  boot();
})();