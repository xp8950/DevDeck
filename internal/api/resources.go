package api

import (
	"context"
	"net/http"
	"time"

	"devdeck/internal/docker"
)

func (s *Server) handleCreateContainer(w http.ResponseWriter, r *http.Request) {
	var in docker.ContainerCreateInput
	if !decodeJSON(w, r, 1<<20, &in) {
		return
	}
	s.withClient(w, r, 3*time.Minute, func(ctx context.Context, c *docker.Client) error {
		cid, err := c.CreateContainer(ctx, in)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusCreated, map[string]string{"id": cid})
		return nil
	})
}

func (s *Server) handleRemoveContainer(w http.ResponseWriter, r *http.Request) {
	cid := r.PathValue("cid")
	force := queryBool(r, "force")
	s.withClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.RemoveContainer(ctx, cid, force); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func (s *Server) handleListImages(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 20*time.Second, func(ctx context.Context, c *docker.Client) error {
		list, err := c.ListImages(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, list)
		return nil
	})
}

func (s *Server) handlePullImage(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Image string `json:"image"`
	}
	if !decodeJSON(w, r, 64<<10, &body) {
		return
	}
	s.withClient(w, r, 5*time.Minute, func(ctx context.Context, c *docker.Client) error {
		msg, err := c.PullImage(ctx, body.Image)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "message": msg})
		return nil
	})
}

func (s *Server) handleRemoveImage(w http.ResponseWriter, r *http.Request) {
	imgID := r.PathValue("imgId")
	force := queryBool(r, "force")
	s.withClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.RemoveImage(ctx, imgID, force); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func (s *Server) handlePruneImages(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 60*time.Second, func(ctx context.Context, c *docker.Client) error {
		reclaimed, err := c.PruneImages(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, docker.PruneResult{SpaceReclaimed: reclaimed})
		return nil
	})
}

func (s *Server) handleListVolumes(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 20*time.Second, func(ctx context.Context, c *docker.Client) error {
		list, err := c.ListVolumes(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, list)
		return nil
	})
}

func (s *Server) handleCreateVolume(w http.ResponseWriter, r *http.Request) {
	var in docker.VolumeCreateInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	s.withClient(w, r, 20*time.Second, func(ctx context.Context, c *docker.Client) error {
		vol, err := c.CreateVolume(ctx, in)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusCreated, vol)
		return nil
	})
}

func (s *Server) handleRemoveVolume(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	force := queryBool(r, "force")
	s.withClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.RemoveVolume(ctx, name, force); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func (s *Server) handlePruneVolumes(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 60*time.Second, func(ctx context.Context, c *docker.Client) error {
		res, err := c.PruneVolumes(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func (s *Server) handleListNetworks(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 20*time.Second, func(ctx context.Context, c *docker.Client) error {
		list, err := c.ListNetworks(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, list)
		return nil
	})
}

func (s *Server) handleCreateNetwork(w http.ResponseWriter, r *http.Request) {
	var in docker.NetworkCreateInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	s.withClient(w, r, 20*time.Second, func(ctx context.Context, c *docker.Client) error {
		nid, err := c.CreateNetwork(ctx, in)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusCreated, map[string]string{"id": nid})
		return nil
	})
}

func (s *Server) handleRemoveNetwork(w http.ResponseWriter, r *http.Request) {
	nid := r.PathValue("nid")
	s.withClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.RemoveNetwork(ctx, nid); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func (s *Server) handlePruneNetworks(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 60*time.Second, func(ctx context.Context, c *docker.Client) error {
		res, err := c.PruneNetworks(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func (s *Server) handleListStacks(w http.ResponseWriter, r *http.Request) {
	s.withClient(w, r, 20*time.Second, func(ctx context.Context, c *docker.Client) error {
		stacks, err := c.ListStacks(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, stacks)
		return nil
	})
}

func (s *Server) handleGetStackConfig(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	s.withClient(w, r, 25*time.Second, func(ctx context.Context, c *docker.Client) error {
		cfg, err := c.ReadStackConfig(ctx, name)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, cfg)
		return nil
	})
}

func (s *Server) handleDownStack(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	s.withClient(w, r, 2*time.Minute, func(ctx context.Context, c *docker.Client) error {
		out, err := c.DownComposeStack(ctx, name)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "output": out})
		return nil
	})
}

func (s *Server) handleStackAction(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	action := r.PathValue("action")
	s.withClient(w, r, 60*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.StackAction(ctx, name, action); err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "action": action})
		return nil
	})
}

func (s *Server) handleDeployStack(w http.ResponseWriter, r *http.Request) {
	var in docker.ComposeDeployInput
	if !decodeJSON(w, r, 2<<20, &in) {
		return
	}
	s.withClient(w, r, 5*time.Minute, func(ctx context.Context, c *docker.Client) error {
		out, err := c.DeployComposeStack(ctx, in)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "output": out})
		return nil
	})
}
