package api

import (
	"context"
	"errors"
	"net/http"
	"time"

	"devdeck/internal/docker"
	"devdeck/internal/store"
)

func (s *Server) registerTunnelRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/tunnels", s.handleListTunnels)
	mux.HandleFunc("POST /api/servers/{id}/tunnels", s.handleCreateTunnel)
	mux.HandleFunc("DELETE /api/tunnels/{tid}", s.handleDeleteTunnel)
}

func (s *Server) handleListTunnels(w http.ResponseWriter, _ *http.Request) {
	if s.tunnels == nil {
		writeJSON(w, http.StatusOK, []docker.TunnelView{})
		return
	}
	writeJSON(w, http.StatusOK, s.tunnels.List())
}

func (s *Server) handleCreateTunnel(w http.ResponseWriter, r *http.Request) {
	if s.tunnels == nil {
		writeError(w, http.StatusServiceUnavailable, "端口转发服务未初始化")
		return
	}
	var in docker.TunnelCreateInput
	if !decodeJSON(w, r, 16<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	tun, err := s.tunnels.Start(ctx, r.PathValue("id"), in)
	if err != nil {
		var badInput *docker.BadInputError
		switch {
		case errors.Is(err, store.ErrNotFound):
			writeError(w, http.StatusNotFound, "主机不存在")
		case errors.As(err, &badInput):
			writeErrorCode(w, http.StatusBadRequest, badInput.Message, badInput.Code)
		default:
			s.maybeInvalidate(r.PathValue("id"), err)
			writeError(w, http.StatusBadGateway, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusCreated, tun)
}

func (s *Server) handleDeleteTunnel(w http.ResponseWriter, r *http.Request) {
	if s.tunnels == nil {
		writeError(w, http.StatusServiceUnavailable, "端口转发服务未初始化")
		return
	}
	if err := s.tunnels.Stop(r.PathValue("tid")); err != nil {
		if errors.Is(err, docker.ErrTunnelNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
