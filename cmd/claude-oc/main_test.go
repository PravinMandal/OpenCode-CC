package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testCatalog = `{"data":[
 {"id":"deepseek-v4.1-flash-free","canonical_id":"deepseek/deepseek-v4.1-flash-1214","limit":{"context":200000}},
 {"id":"muse-ember-1.1-free","canonical_id":"muse/ember-1.1","limit":{"context":1048576}}
]}`

func writeCatalog(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := os.WriteFile(path, []byte(testCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestContextFromCatalog(t *testing.T) {
	if got := contextFromCatalog([]byte(testCatalog), "muse-ember-1.1-free"); got != "1048576" {
		t.Fatalf("muse context = %q, want 1048576", got)
	}
	if got := contextFromCatalog([]byte(testCatalog), "absent-model"); got != "" {
		t.Fatalf("absent model context = %q, want empty", got)
	}
}

func TestProfileForPicksUpstreamAndContext(t *testing.T) {
	t.Setenv("CLAUDE_OC_CATALOG_FILE", writeCatalog(t))
	t.Setenv("CLAUDE_OC_RELAY_TOKEN", "relay-token")
	t.Setenv("CLAUDE_OC_LOCAL_BASE", "http://127.0.0.1:9000")
	t.Setenv("CLAUDE_OC_LOCAL_TOKEN", "local-token")

	oc := profileFor("oc/muse-ember-1.1-free")
	if oc.base != relayBase || oc.token != "relay-token" || oc.context != "1048576" || !oc.lean || oc.local {
		t.Fatalf("oc profile = %+v", oc)
	}

	local := profileFor("local/lfm3-omni-2b")
	if local.base != "http://127.0.0.1:9000" || local.token != "local-token" || local.context != localContext || !local.lean || !local.local {
		t.Fatalf("local profile = %+v", local)
	}

	paid := profileFor("cx/gpt-6-luna")
	if paid.base != "" || paid.lean || paid.local || paid.context != "" {
		t.Fatalf("paid profile should be untouched, got %+v", paid)
	}
}

func TestProfileWithoutCatalogFallsBackToDeepSeekWindow(t *testing.T) {
	t.Setenv("CLAUDE_OC_CATALOG_FILE", filepath.Join(t.TempDir(), "missing.json"))
	if got := profileFor("oc/nemotron-3.5-lightning-free").context; got != ocFallbackCtx {
		t.Fatalf("fallback context = %q, want %q", got, ocFallbackCtx)
	}
}

func TestApplyTools(t *testing.T) {
	lean := profile{lean: true}
	got := applyTools([]string{"--tools", "default", "-p", "hi"}, lean)
	if strings.Join(got, " ") != "--tools "+leanToolList+" -p hi" {
		t.Fatalf("default rewrite = %q", got)
	}

	got = applyTools([]string{"--tools=Bash,Read"}, lean)
	if strings.Join(got, " ") != "--tools=Bash,Read" {
		t.Fatalf("explicit list should win, got %q", got)
	}

	got = applyTools([]string{"-p", "hi"}, lean)
	if strings.Join(got, " ") != "-p hi --tools "+leanToolList {
		t.Fatalf("missing flag = %q", got)
	}

	local := profile{lean: true, local: true}
	if got := applyTools(nil, local); strings.Join(got, " ") != "--tools "+localToolList {
		t.Fatalf("local tools = %q", got)
	}

	if got := applyTools(nil, profile{}); len(got) != 0 {
		t.Fatalf("paid model should not gain a tools flag, got %q", got)
	}
}

func TestMergeSettingsKeepsCallerKeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"effortLevel":"high","env":{"KEEP":"1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	merged := mergeSettings(path, map[string]any{
		"env": map[string]any{"ANTHROPIC_BASE_URL": relayBase},
	})
	env := mapOf(merged["env"])
	if env["KEEP"] != "1" || env["ANTHROPIC_BASE_URL"] != relayBase {
		t.Fatalf("merged env = %v", env)
	}
	if merged["effortLevel"] != "high" {
		t.Fatalf("caller effort lost: %v", merged["effortLevel"])
	}
}

func TestEnvWithReplacesInsteadOfDuplicating(t *testing.T) {
	got := envWith([]string{"PATH=/bin", "ANTHROPIC_BASE_URL=http://old"}, map[string]any{
		"ANTHROPIC_BASE_URL": "http://new",
		"IGNORED":            42,
	})
	joined := strings.Join(got, "\n")
	if strings.Contains(joined, "http://old") || !strings.Contains(joined, "ANTHROPIC_BASE_URL=http://new") {
		t.Fatalf("env = %q", joined)
	}
	if strings.Contains(joined, "IGNORED") {
		t.Fatalf("non-string values must not reach the process env: %q", joined)
	}
}
