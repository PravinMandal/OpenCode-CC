package native

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The Responses lane exists because Zen serves some models only on
// /openai/v1/responses, and the free tier fingerprints the exact stock shape
// there too. These tests pin the two properties that make that work: the
// canonical identity is injected in the Responses dialect (developer item plus
// flat tools), and the caller's own history and system text survive.

func responsesUpstream(t *testing.T) (*httptest.Server, chan map[string]any) {
	t.Helper()
	bodies := make(chan map[string]any, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		if err := json.Unmarshal(raw, &body); err == nil {
			select {
			case bodies <- body:
			default:
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		completed := map[string]any{
			"id": "resp_1", "object": "response", "created_at": 1,
			"model": body["model"], "status": "completed",
			"output": []map[string]any{{
				"type": "message", "id": "msg_1", "role": "assistant", "status": "completed",
				"content": []map[string]any{{"type": "output_text", "text": "ok", "annotations": []any{}}},
			}},
			"usage": map[string]any{"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
		}
		event, _ := json.Marshal(map[string]any{"type": "response.completed", "response": completed})
		fmt.Fprintf(w, "data: %s\n\n", event)
	}))
	t.Cleanup(srv.Close)
	return srv, bodies
}

func writeResponsesIdentity(t *testing.T, dir, endpoint string, names []string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	ident := map[string]any{
		"version":    "test-version",
		"capturedAt": time.Now().UTC().Format(time.RFC3339),
		"model":      "primary-model",
		"protocol":   "responses",
		"endpoint":   endpoint,
		"system":     "- Model ID: primary-model\nToday's date: old\n<env>\n  Working directory: /capture\n</env>",
		"tools":      tools(names...),
		"headers":    map[string]string{},
	}
	raw, _ := json.Marshal(ident)
	if err := os.WriteFile(filepath.Join(dir, "identity.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func postResponses(t *testing.T, port int, body map[string]any) (int, string, http.Header) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost,
		fmt.Sprintf("http://127.0.0.1:%d/v1/responses", port), bytes.NewReader(raw))
	req.Header.Set("content-type", "application/json")
	req.Header.Set("x-bridge-token", "test-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	defer resp.Body.Close()
	text, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(text), resp.Header.Clone()
}

func TestResponsesLaneInjectsCanonicalIdentity(t *testing.T) {
	bun := testBun(t)
	upstream, bodies := responsesUpstream(t)
	dir := t.TempDir()
	writeResponsesIdentity(t, dir, upstream.URL+"/responses", []string{"read", "edit", "shell"})
	s := startSidecar(t, bun, dir)

	status, text, _ := postResponses(t, s.port, map[string]any{
		"model":  "muse-ember-1.1-free",
		"stream": false,
		"input": []map[string]any{
			{"type": "message", "role": "developer", "content": "CLIENT SYSTEM TEXT"},
			{"type": "message", "role": "user", "content": []map[string]any{
				{"type": "input_text", "text": "hello"}}},
		},
		"tools": []map[string]any{{
			"type": "function", "name": "read",
			"parameters": map[string]any{"type": "object", "properties": map[string]any{}},
		}},
	})
	if status != http.StatusOK {
		t.Fatalf("status %d: %s\nsidecar: %s", status, text, s.out.String())
	}

	var sent map[string]any
	select {
	case sent = <-bodies:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream never received the request")
	}

	// The wire is always the stock client's: streaming, unretained, encrypted
	// reasoning echoed back and a cache key present.
	if sent["stream"] != true {
		t.Errorf("stream = %v, want true", sent["stream"])
	}
	if sent["store"] != false {
		t.Errorf("store = %v, want false", sent["store"])
	}
	if _, ok := sent["prompt_cache_key"].(string); !ok {
		t.Errorf("prompt_cache_key missing: %v", sent["prompt_cache_key"])
	}

	input, ok := sent["input"].([]any)
	if !ok || len(input) < 3 {
		t.Fatalf("input = %v", sent["input"])
	}
	head := input[0].(map[string]any)
	if head["role"] != "developer" {
		t.Fatalf("input[0].role = %v, want developer", head["role"])
	}
	prompt, _ := head["content"].(string)
	if prompt == "" {
		t.Fatal("canonical prompt missing")
	}
	// The captured prompt names its own model; the free tier fingerprints the
	// model id inside the prompt, so it must be renamed to the requested one.
	if !bytes.Contains([]byte(prompt), []byte("- Model ID: muse-ember-1.1-free")) {
		t.Errorf("prompt was not renamed to the requested model: %.200q", prompt)
	}
	if !bytes.Contains([]byte(prompt), []byte("Working directory: /capture")) {
		t.Error("captured <env> block was not preserved")
	}

	// The client's own system text is kept, after the canonical identity.
	var foundClientSystem, foundUser bool
	for _, item := range input[1:] {
		m := item.(map[string]any)
		if text, ok := m["content"].(string); ok && text == "CLIENT SYSTEM TEXT" {
			foundClientSystem = true
		}
		if m["role"] == "user" {
			foundUser = true
		}
	}
	if !foundClientSystem {
		t.Error("client system message was dropped")
	}
	if !foundUser {
		t.Error("client conversation was dropped")
	}

	// Tools travel in the flat Responses shape with canonical names.
	sentTools, ok := sent["tools"].([]any)
	if !ok || len(sentTools) != 3 {
		t.Fatalf("tools = %v", sent["tools"])
	}
	for _, raw := range sentTools {
		tool := raw.(map[string]any)
		if tool["type"] != "function" {
			t.Errorf("tool type = %v", tool["type"])
		}
		if _, ok := tool["name"].(string); !ok {
			t.Errorf("tool has no flat name: %v", tool)
		}
		if _, nested := tool["function"]; nested {
			t.Errorf("tool kept the chat shape: %v", tool)
		}
	}

	// A non-streaming caller is served one JSON object built from the SSE.
	var out map[string]any
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		t.Fatalf("non-streaming body is not JSON: %v (%q)", err, text[:min(200, len(text))])
	}
	if out["object"] != "response" {
		t.Fatalf("aggregated object = %v", out["object"])
	}
}

func TestResponsesLaneRelaysStreamUnchanged(t *testing.T) {
	bun := testBun(t)
	upstream, _ := responsesUpstream(t)
	dir := t.TempDir()
	writeResponsesIdentity(t, dir, upstream.URL+"/responses", []string{"read"})
	s := startSidecar(t, bun, dir)

	status, text, headers := postResponses(t, s.port, map[string]any{
		"model":  "another-free-model",
		"stream": true,
		"input": []map[string]any{
			{"type": "message", "role": "user", "content": []map[string]any{
				{"type": "input_text", "text": "hello"}}},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("status %d: %s", status, text)
	}
	if got := headers.Get("Content-Type"); !bytes.Contains([]byte(got), []byte("text/event-stream")) {
		t.Fatalf("content-type = %q, want text/event-stream", got)
	}
	if !bytes.Contains([]byte(text), []byte("response.completed")) {
		t.Fatalf("stream was rewritten: %q", text)
	}
}

func TestResponsesLaneAcceptsChatShapedBody(t *testing.T) {
	bun := testBun(t)
	upstream, bodies := responsesUpstream(t)
	dir := t.TempDir()
	writeResponsesIdentity(t, dir, upstream.URL+"/responses", []string{"read"})
	s := startSidecar(t, bun, dir)

	status, text, _ := postResponses(t, s.port, map[string]any{
		"model":  "routed-free-model",
		"stream": false,
		"messages": []map[string]any{
			{"role": "system", "content": "CLIENT SYSTEM TEXT"},
			{"role": "user", "content": "hello"},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("status %d: %s", status, text)
	}
	var sent map[string]any
	select {
	case sent = <-bodies:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream never received the request")
	}
	input := sent["input"].([]any)
	head := input[0].(map[string]any)
	if head["role"] != "developer" {
		t.Fatalf("chat body was not converted: input[0]=%v", head)
	}
	if !bytes.Contains([]byte(text), []byte(`"object":"response"`)) &&
		!bytes.Contains([]byte(text), []byte(`"object": "response"`)) {
		t.Fatalf("unexpected body %q", text)
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
