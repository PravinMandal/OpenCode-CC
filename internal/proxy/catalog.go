package proxy

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Protocol names the upstream wire API a Zen model is served on. Zen's model
// catalog publishes one entry per model and can add a new API family without
// warning; routing therefore asks the catalog instead of matching model names.
const (
	ProtocolChat      = "chat-completions"
	ProtocolResponses = "responses"
	ProtocolMessages  = "messages"
)

// ModelAPISpec is the subset of a Zen catalog entry the router needs. The
// fields mirror https://opencode.ai/inference/v1/models; unknown fields are
// ignored so future additions do not require a code change.
type ModelAPISpec struct {
	ID             string
	CanonicalID    string
	RecommendedAPI string
	APIs           map[string]ModelAPI
	Context        int
	Output         int
	Efforts        []string
	Free           bool
	FetchedAt      time.Time
}

// ModelAPI is one protocol entry inside a model's catalog record.
type ModelAPI struct {
	BaseURL string
	SDK     string
}

// Known reports whether the spec came from a successful catalog fetch.
func (s ModelAPISpec) Known() bool { return s.ID != "" }

var (
	catalogMu    sync.RWMutex
	catalogByID  = map[string]ModelAPISpec{}
	catalogAt    time.Time
	catalogError string
)

// normalizeCatalogID strips routing prefixes and provider namespaces so
// "oc/muse-ember-1.1-free", "opencode/muse-ember-1.1-free", and
// "meta/muse-ember-1.1" all resolve to a catalog entry when one matches.
func normalizeCatalogID(model string) string {
	m := strings.ToLower(strings.TrimSpace(model))
	m = strings.TrimPrefix(m, "models/")
	parts := strings.Split(m, "/")
	if len(parts) > 1 {
		m = parts[len(parts)-1]
	}
	return m
}

// ModelCatalog returns a copy of the last successful catalog.
func ModelCatalog() map[string]ModelAPISpec {
	catalogMu.RLock()
	defer catalogMu.RUnlock()
	out := make(map[string]ModelAPISpec, len(catalogByID))
	for k, v := range catalogByID {
		out[k] = v
	}
	return out
}

// ModelCatalogAge reports when the catalog was last refreshed and the most
// recent refresh error, if any. Used by the health panel and tests.
func ModelCatalogAge() (time.Time, string) {
	catalogMu.RLock()
	defer catalogMu.RUnlock()
	return catalogAt, catalogError
}

// LookupModel returns the catalog record for a model id. Both the full id and
// its last path segment are indexed.
func LookupModel(model string) (ModelAPISpec, bool) {
	id := normalizeCatalogID(model)
	catalogMu.RLock()
	defer catalogMu.RUnlock()
	if spec, ok := catalogByID[id]; ok {
		return spec, true
	}
	return ModelAPISpec{}, false
}

// SetModelCatalog replaces the cached catalog. It is exported so the server
// can warm the cache at startup and tests can inject a catalog.
func SetModelCatalog(specs map[string]ModelAPISpec) {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	catalogByID = specs
	catalogAt = time.Now()
	catalogError = ""
}

func setCatalogError(err error) {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	if err != nil {
		catalogError = err.Error()
	} else {
		catalogError = ""
	}
}

// FetchModelCatalog downloads the Zen model catalog. The endpoint is public,
// but the stock client identity headers are sent so the response shape stays
// identical to what the OpenCode CLI sees.
func FetchModelCatalog(ctx context.Context, client *http.Client, base string) (map[string]ModelAPISpec, error) {
	if client == nil {
		client = http.DefaultClient
	}
	url := strings.TrimRight(base, "/") + "/v1/models"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "opencode/latest/2.5.1/cli")
	req.Header.Set("x-opencode-client", "cli")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("model catalog returned HTTP %d", resp.StatusCode)
	}

	var raw struct {
		Data []struct {
			ID             string `json:"id"`
			CanonicalID    string `json:"canonical_id"`
			RecommendedAPI string `json:"recommended_api"`
			API            map[string]struct {
				BaseURL string `json:"base_url"`
				SDK     struct {
					OpencodeAI string `json:"opencodeai"`
				} `json:"sdk"`
			} `json:"api"`
			Context      int `json:"context"`
			Output       int `json:"output"`
			Capabilities *struct {
				Reasoning *struct {
					Effort []string `json:"effort"`
				} `json:"reasoning"`
			} `json:"capabilities"`
			// Zen publishes the limits under `limit`; older catalogue dumps
			// used `limits`. Both are read so a rename upstream cannot quietly
			// zero the numbers.
			Limit *struct {
				Context int `json:"context"`
				Output  int `json:"output"`
			} `json:"limit"`
			Limits *struct {
				Context int `json:"context"`
				Output  int `json:"output"`
			} `json:"limits"`
			Cost *struct {
				Text *struct {
					Input *struct {
						Price float64 `json:"price"`
					} `json:"input"`
					Output *struct {
						Price float64 `json:"price"`
					} `json:"output"`
				} `json:"text"`
			} `json:"cost"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return nil, err
	}

	out := make(map[string]ModelAPISpec, len(raw.Data))
	now := time.Now()
	for _, m := range raw.Data {
		if m.ID == "" {
			continue
		}
		spec := ModelAPISpec{
			ID:             m.ID,
			CanonicalID:    m.CanonicalID,
			RecommendedAPI: m.RecommendedAPI,
			APIs:           map[string]ModelAPI{},
			Context:        m.Context,
			Output:         m.Output,
			FetchedAt:      now,
		}
		if m.Limits != nil {
			if m.Limits.Context > 0 {
				spec.Context = m.Limits.Context
			}
			if m.Limits.Output > 0 {
				spec.Output = m.Limits.Output
			}
		}
		if m.Limit != nil {
			if m.Limit.Context > 0 {
				spec.Context = m.Limit.Context
			}
			if m.Limit.Output > 0 {
				spec.Output = m.Limit.Output
			}
		}
		if m.Capabilities != nil && m.Capabilities.Reasoning != nil {
			spec.Efforts = append([]string(nil), m.Capabilities.Reasoning.Effort...)
		}
		for api, info := range m.API {
			spec.APIs[api] = ModelAPI{
				BaseURL: info.BaseURL,
				SDK:     info.SDK.OpencodeAI,
			}
		}
		if m.Cost != nil && m.Cost.Text != nil && m.Cost.Text.Input != nil && m.Cost.Text.Output != nil {
			spec.Free = m.Cost.Text.Input.Price == 0 && m.Cost.Text.Output.Price == 0
		}
		// Every free Zen drop currently carries -free or is big-pickle; keep
		// the catalog price signal as the generic path.
		if strings.HasSuffix(strings.ToLower(m.ID), "-free") || strings.ToLower(m.ID) == "big-pickle" {
			spec.Free = true
		}
		out[m.ID] = spec
		if cid := normalizeCatalogID(m.CanonicalID); cid != "" {
			if _, exists := out[cid]; !exists {
				out[cid] = spec
			}
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("model catalog was empty")
	}
	return out, nil
}

// RefreshModelCatalog fetches and stores the catalog. Callers may ignore the
// error: routing falls back to the legacy prefix tables when the fetch fails.
func RefreshModelCatalog(ctx context.Context, client *http.Client, base string) error {
	specs, err := FetchModelCatalog(ctx, client, base)
	if err != nil {
		setCatalogError(err)
		return err
	}
	SetModelCatalog(specs)
	return nil
}

// ProtocolForModel returns the upstream protocol the catalog recommends.
// It is the single routing decision used by /v1/messages, /v1/responses and
// /v1/chat/completions. Unknown models keep the historical chat path.
func ProtocolForModel(model string) string {
	if spec, ok := LookupModel(model); ok && spec.Known() {
		return protocolFromSpec(spec)
	}
	// Fallbacks for a cold or unavailable catalog. These are deliberately
	// prefix based and small; the catalog path above is the generic one.
	if IsResponsesNativeModel(model) {
		return ProtocolResponses
	}
	if IsNativeAnthropicModel(model) {
		return ProtocolMessages
	}
	return ProtocolChat
}

// protocolFromSpec resolves one catalog record. recommended_api wins; then a
// single supported API; then a conservative preference that keeps chat last
// because it is the translation fallback.
func protocolFromSpec(spec ModelAPISpec) string {
	rec := strings.ToLower(strings.TrimSpace(spec.RecommendedAPI))
	switch rec {
	case ProtocolChat, ProtocolResponses, ProtocolMessages:
		return rec
	}
	if len(spec.APIs) == 1 {
		for api := range spec.APIs {
			switch strings.ToLower(api) {
			case ProtocolChat, ProtocolResponses, ProtocolMessages:
				return strings.ToLower(api)
			}
		}
	}
	if _, ok := spec.APIs[ProtocolResponses]; ok {
		return ProtocolResponses
	}
	if _, ok := spec.APIs[ProtocolMessages]; ok {
		return ProtocolMessages
	}
	if _, ok := spec.APIs[ProtocolChat]; ok {
		return ProtocolChat
	}
	return ProtocolChat
}

// CatalogEfforts returns the catalog-advertised reasoning effort scale for a
// model. It returns nil when the catalog does not know the model.
func CatalogEfforts(model string) []string {
	spec, ok := LookupModel(model)
	if !ok || len(spec.Efforts) == 0 {
		return nil
	}
	return append([]string(nil), spec.Efforts...)
}
