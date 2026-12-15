package server

import (
	"context"
	"log"
	"time"

	"github.com/PravinMandal/OpenCode-CC/internal/proxy"
)

// The Zen model catalogue is the routing authority: it publishes each model's
// recommended wire protocol, context/output limits and reasoning scale, and it
// is public (no credential needed). Reading it here is what lets a model Zen
// drops tomorrow work without a code change — the alternative, a table of
// model-name prefixes, is wrong by construction the moment upstream adds a
// family.
//
// The catalogue is refreshed on a timer and never blocks a request: until the
// first successful fetch, ProtocolForModel falls back to the legacy prefix
// tables, which keeps a cold start or an upstream outage from breaking routing.
const (
	modelCatalogRefresh = 30 * time.Minute
	modelCatalogTimeout = 15 * time.Second
)

// StartModelCatalog warms the catalogue and keeps it fresh in the background.
// It returns immediately; a failure is logged once per cycle, never fatal.
func (s *Server) StartModelCatalog() {
	if s == nil || s.cfg == nil {
		return
	}
	s.modelCatalogOnce.Do(func() {
		base := s.cfg.Snapshot().UpstreamBase
		if base == "" {
			return
		}
		go func() {
			ticker := time.NewTicker(modelCatalogRefresh)
			defer ticker.Stop()
			for {
				ctx, cancel := context.WithTimeout(context.Background(), modelCatalogTimeout)
				err := proxy.RefreshModelCatalog(ctx, s.httpClient, base)
				cancel()
				if err != nil {
					// Stale-but-known beats no catalogue: routing keeps using
					// the last good copy and the next cycle retries.
					log.Printf("opencode-cc: model catalog refresh failed: %v", err)
				}
				select {
				case <-s.done:
					return
				case <-ticker.C:
				}
			}
		}()
	})
}
