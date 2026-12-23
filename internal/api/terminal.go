package api

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"devdeck/internal/db"
	"devdeck/internal/docker"
	"devdeck/internal/store"
	"devdeck/internal/terminal"
)

func (s *Server) registerTerminalRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/servers/{id}/terminal/ws", s.handleHostTerminalWS)
	mux.HandleFunc("GET /api/servers/{id}/terminal/history", s.handleListTerminalHistory)
	mux.HandleFunc("POST /api/servers/{id}/terminal/history", s.handleRecordTerminalHistory)
	mux.HandleFunc("DELETE /api/servers/{id}/terminal/history", s.handleDeleteTerminalHistory)
	mux.HandleFunc("GET /api/terminal/snippets", s.handleListTerminalSnippets)
	mux.HandleFunc("POST /api/terminal/snippets", s.handleCreateTerminalSnippet)
	mux.HandleFunc("PUT /api/terminal/snippets/{sid}", s.handleUpdateTerminalSnippet)
	mux.HandleFunc("DELETE /api/terminal/snippets/{sid}", s.handleDeleteTerminalSnippet)
}

func (s *Server) handleHostTerminalWS(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeError(w, http.StatusBadRequest, docker.ErrShellUnsupported.Error())
		return
	}
	shellReq := r.URL.Query().Get("shell")
	cwdReq := r.URL.Query().Get("cwd")
	rawCols, _ := strconv.Atoi(r.URL.Query().Get("cols"))
	rawRows, _ := strconv.Atoi(r.URL.Query().Get("rows"))
	cols, rows := clampTermSize(rawCols, rawRows)

	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 << 10)

	sendBytes, sendErr := newWSTermSenders(ws)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	c, err := s.mgr.GetClient(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			sendErr("主机不存在")
			return
		}
		sendErr(err.Error())
		return
	}
	if !c.SupportsShell() {
		sendErr(docker.ErrShellUnsupported.Error())
		return
	}

	openCtx, openCancel := context.WithTimeout(ctx, 20*time.Second)
	sess, err := c.OpenHostShell(openCtx, docker.HostShellOptions{
		Cols:  cols,
		Rows:  rows,
		Shell: shellReq,
		Cwd:   cwdReq,
	})
	openCancel()
	if err != nil {
		if !docker.IsBadInput(err) {
			s.maybeInvalidateClient(id, c, err)
		}
		sendErr(err.Error())
		return
	}
	defer sess.Close()

	resize := func(rc, rr int) {
		_ = sess.Resize(rc, rr)
	}
	pumpPTYWebSocket(ctx, cancel, ws, sess, sess, sess, sendBytes, resize)
}

func (s *Server) handleListTerminalHistory(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeError(w, http.StatusBadRequest, docker.ErrShellUnsupported.Error())
		return
	}
	if s.termHistory == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}
	q := r.URL.Query().Get("q")
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	items, err := s.termHistory.List(r.Context(), id, q, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) handleRecordTerminalHistory(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeError(w, http.StatusBadRequest, docker.ErrShellUnsupported.Error())
		return
	}
	var body struct {
		Command string `json:"command"`
	}
	if !decodeJSON(w, r, 16<<10, &body) {
		return
	}
	if s.termHistory == nil {
		writeJSON(w, http.StatusOK, map[string]bool{"saved": false})
		return
	}
	saved, err := s.termHistory.Record(r.Context(), id, body.Command)
	if err != nil {
		if errors.Is(err, db.ErrReadOnly) {
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"saved": saved})
}

func (s *Server) handleDeleteTerminalHistory(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeError(w, http.StatusBadRequest, docker.ErrShellUnsupported.Error())
		return
	}
	if s.termHistory == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	cmd := strings.TrimSpace(r.URL.Query().Get("command"))
	var err error
	if cmd != "" {
		err = s.termHistory.Delete(r.Context(), id, cmd)
	} else {
		err = s.termHistory.Clear(r.Context(), id)
	}
	if err != nil {
		if errors.Is(err, db.ErrReadOnly) {
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleListTerminalSnippets(w http.ResponseWriter, r *http.Request) {
	if s.termSnippets == nil {
		writeJSON(w, http.StatusOK, []terminal.Snippet{})
		return
	}
	scope := r.URL.Query().Get("scope")
	items, err := s.termSnippets.List(r.Context(), scope)
	if err != nil {
		if errors.Is(err, terminal.ErrSnippetInvalid) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) handleCreateTerminalSnippet(w http.ResponseWriter, r *http.Request) {
	var in terminal.SnippetInput
	if !decodeJSON(w, r, 32<<10, &in) {
		return
	}
	if s.termSnippets == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库尚未就绪")
		return
	}
	created, err := s.termSnippets.Create(r.Context(), in)
	if err != nil {
		switch {
		case errors.Is(err, terminal.ErrSnippetInvalid):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, db.ErrReadOnly):
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateTerminalSnippet(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("sid")
	var in terminal.SnippetInput
	if !decodeJSON(w, r, 32<<10, &in) {
		return
	}
	if s.termSnippets == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库尚未就绪")
		return
	}
	updated, err := s.termSnippets.Update(r.Context(), sid, in)
	if err != nil {
		switch {
		case errors.Is(err, terminal.ErrSnippetNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, terminal.ErrSnippetInvalid):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, db.ErrReadOnly):
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteTerminalSnippet(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("sid")
	if s.termSnippets == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库尚未就绪")
		return
	}
	if err := s.termSnippets.Delete(r.Context(), sid); err != nil {
		switch {
		case errors.Is(err, terminal.ErrSnippetNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrReadOnly):
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
