package proxy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// The catalogue is the only routing authority: a model Zen drops tomorrow must
// work without touching this codebase. These tests feed the exact wire shape
// the public endpoint returns and assert that protocol, limits and effort come
// from the payload rather than from a model-name table.
const catalogFixture = `{
  "object": "list",
  "data": [
    {
      "id": "chat-model-free",
      "object": "model",
      "canonical_id": "vendor/chat-model",
      "recommended_api": "chat-completions",
      "api": {"chat-completions": {"base_url": "https://opencode.ai/inference/openai/v1"}},
      "limit": {"context": 120000, "output": 32000},
      "capabilities": {"reasoning": {"effort": ["low", "medium", "high"]}},
      "cost": {"text": {"input": {"price": 0}, "output": {"price": 0}}}
    },
    {
      "id": "responses-model-1.1-free",
      "object": "model",
      "canonical_id": "vendor/responses-model-1.1",
      "recommended_api": "responses",
      "api": {"responses": {"base_url": "https://opencode.ai/inference/openai/v1"}},
      "limit": {"context": 1048576, "output": 270000},
      "capabilities": {"reasoning": {"effort": ["minimal", "low", "medium", "high", "xhigh", "max"]}}
    },
    {
      "id": "anthropic-model",
      "object": "model",
      "recommended_api": "messages",
      "api": {"messages": {"base_url": "https://opencode.ai/inference/anthropic/v1"}}
    },
    {
      "id": "recommendation-missing",
      "object": "model",
      "api": {"responses": {"base_url": "https://opencode.ai/inference/openai/v1"},
              "chat-completions": {"base_url": "https://opencode.ai/inference/openai/v1"}}
    },
    {
      "id": "single-api-model",
      "object": "model",
      "api": {"responses": {"base_url": "https://opencode.ai/inference/openai/v1"}}
    }
  ]
}`

func setCatalogForTest(t *testing.T) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/inference/v1/models" {
			t.Errorf("catalog path = %q", r.URL.Path)
		}
		_, _ = w.Write([]byte(catalogFixture))
	}))
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := RefreshModelCatalog(ctx, srv.Client(), srv.URL+"/inference"); err != nil {
		t.Fatalf("refresh catalog: %v", err)
	}
}

func TestProtocolForModelComesFromCatalog(t *testing.T) {
	setCatalogForTest(t)
	cases := map[string]string{
		"chat-model-free":                   ProtocolChat,
		"responses-model-1.1-free":          ProtocolResponses,
		"anthropic-model":                   ProtocolMessages,
		"recommendation-missing":            ProtocolResponses,
		"single-api-model":                  ProtocolResponses,
		"opencode/responses-model-1.1-free": ProtocolResponses,
		"oc/chat-model-free":                ProtocolChat,
		"vendor/chat-model":                 ProtocolChat,
	}
	for model, want := range cases {
		if got := ProtocolForModel(model); got != want {
			t.Errorf("ProtocolForModel(%q) = %q, want %q", model, got, want)
		}
	}
}

func TestProtocolForModelUnknownFallsBackToChat(t *testing.T) {
	setCatalogForTest(t)
	if got := ProtocolForModel("a-model-from-next-month-free"); got != ProtocolChat {
		t.Fatalf("unknown model protocol = %q, want %q", got, ProtocolChat)
	}
}

func TestCatalogLimitsAndEfforts(t *testing.T) {
	setCatalogForTest(t)
	spec, ok := LookupModel("responses-model-1.1-free")
	if !ok {
		t.Fatal("responses model missing from catalog")
	}
	if spec.Context != 1048576 || spec.Output != 270000 {
		t.Fatalf("limits = %d/%d, want 1048576/270000", spec.Context, spec.Output)
	}
	if !spec.Free {
		t.Fatal("model with -free suffix must be catalogued as free")
	}
	got := CatalogEfforts("responses-model-1.1-free")
	want := []string{"minimal", "low", "medium", "high", "xhigh", "max"}
	if len(got) != len(want) {
		t.Fatalf("efforts = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("efforts = %v, want %v", got, want)
		}
	}
	if efforts := CatalogEfforts("not-in-catalog"); efforts != nil {
		t.Fatalf("unknown model efforts = %v, want nil", efforts)
	}
}

func TestCatalogBaseURLIsRecorded(t *testing.T) {
	setCatalogForTest(t)
	spec, ok := LookupModel("chat-model-free")
	if !ok {
		t.Fatal("chat model missing")
	}
	if got := spec.APIs[ProtocolChat].BaseURL; got != "https://opencode.ai/inference/openai/v1" {
		t.Fatalf("base url = %q", got)
	}
}

func TestCatalogFetchRejectsEmptyPayload(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": []any{}})
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := RefreshModelCatalog(ctx, srv.Client(), srv.URL); err == nil {
		t.Fatal("an empty catalogue must not silently replace a good one")
	}
}
