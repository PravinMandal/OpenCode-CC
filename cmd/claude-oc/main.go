// claude-oc: Windows-capable Claude Code launcher for the opencode-cc relay.
//
// Replaces the bash pair claude-t3/localmodelhelper. It selects the upstream by
// model id (oc/* -> the relay, local/* -> the local router), injects the real
// context window, and keeps the free tier inside its tool-schema budget.
//
// Usage: claude-oc [--model oc/deepseek-v4.1-flash-free] [claude args...]
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	relayBase      = "http://127.0.0.1:8787"
	defaultModel   = "oc/deepseek-v4.1-flash-free"
	catalogURL     = "https://opencode.ai/inference/v1/models"
	catalogTTL     = 15 * time.Minute
	localContext   = "32768"
	ocFallbackCtx  = "200000"
	leanToolList   = "Agent,AskUserQuestion,Bash,Edit,Read,ToolSearch,Write"
	localToolList  = "Bash,Read,Write,Edit"
	localSystemMsg = "You are a concise coding agent running locally on this machine. Use the available tools to inspect, edit, and run code. Do not print tool-call XML and do not claim to have used a tool unless you actually called it. Keep replies short and avoid dumping large files because the context window is small."
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	model := flagValue(args, "model")
	if model == "" {
		model = os.Getenv("ANTHROPIC_MODEL")
	}
	if model == "" {
		model = defaultModel
	}

	eff := effectiveModel(model)
	profile := profileFor(eff)

	settings := loadSettings(args)
	env := mapOf(settings["env"])
	if profile.base != "" {
		env["ANTHROPIC_BASE_URL"] = profile.base
		if profile.token != "" {
			env["ANTHROPIC_AUTH_TOKEN"] = profile.token
		}
	}
	if profile.context != "" {
		env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = profile.context
	}
	env["ANTHROPIC_MODEL"] = eff
	if profile.local {
		env["ANTHROPIC_CUSTOM_MODEL_OPTION"] = eff
		env["ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES"] = "effort"
		settings["effortLevel"] = "low"
	}
	settings["env"] = env

	args = applySettings(args, settings)
	args = applyTools(args, profile)
	if profile.local {
		if !hasFlag(args, "system-prompt") {
			args = append(args, "--system-prompt", localSystemMsg)
		}
		if !hasFlag(args, "effort") {
			args = append(args, "--effort", "low")
		}
		if !hasFlag(args, "name") && !hasFlag(args, "n") {
			args = append(args, "--name", "LFM3 Omni 2B (local)")
		}
	}
	if profile.lean && !hasFlag(args, "mcp-config") {
		args = append(args, "--strict-mcp-config")
	}

	bin, err := claudeBinary()
	if err != nil {
		fmt.Fprintln(os.Stderr, "claude-oc:", err)
		return 127
	}
	cmd := commandFor(bin, args)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.Env = envWith(os.Environ(), env)
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		fmt.Fprintln(os.Stderr, "claude-oc:", err)
		return 1
	}
	return 0
}

type profile struct {
	base    string
	token   string
	context string
	lean    bool
	local   bool
}

func profileFor(model string) profile {
	switch {
	case strings.HasPrefix(model, "local/"):
		p := profile{local: true, lean: true, context: localContext}
		p.base = strings.TrimSpace(os.Getenv("CLAUDE_OC_LOCAL_BASE"))
		p.token = strings.TrimSpace(os.Getenv("CLAUDE_OC_LOCAL_TOKEN"))
		return p
	case strings.HasPrefix(model, "oc/"):
		p := profile{lean: true, base: relayBase}
		p.token = relayToken()
		p.context = catalogContext(model)
		if p.context == "" {
			p.context = ocFallbackCtx
		}
		return p
	}
	return profile{}
}

// relayToken prefers the explicit override, then the relay key the Go proxy
// writes when it creates its first API key.
func relayToken() string {
	if token := strings.TrimSpace(os.Getenv("CLAUDE_OC_RELAY_TOKEN")); token != "" {
		return token
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	path := filepath.Join(home, ".config", "opencode-cc", "cpa-relay-key.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var doc struct {
		PlainKey string `json:"plain_key"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	return strings.TrimSpace(doc.PlainKey)
}

// ---------------------------------------------------------------- catalogue

func catalogContext(model string) string {
	want := normalizeModel(model)
	if want == "" {
		return ""
	}
	if override := strings.TrimSpace(os.Getenv("CLAUDE_OC_CONTEXT")); override != "" {
		return override
	}
	path, err := catalogCachePath()
	if err == nil {
		if raw, err := os.ReadFile(path); err == nil {
			if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) < catalogTTL {
				if ctx := contextFromCatalog(raw, want); ctx != "" {
					return ctx
				}
			}
		}
	}
	raw, err := fetchCatalog()
	if err != nil {
		return ""
	}
	if path != "" {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err == nil {
			_ = os.WriteFile(path, raw, 0o600)
		}
	}
	return contextFromCatalog(raw, want)
}

func normalizeModel(id string) string {
	id = strings.TrimSpace(id)
	if i := strings.LastIndex(id, "/"); i >= 0 {
		id = id[i+1:]
	}
	return strings.ToLower(id)
}

func contextFromCatalog(raw []byte, want string) string {
	var doc struct {
		Data []struct {
			ID        string `json:"id"`
			Canonical string `json:"canonical_id"`
			Limit     struct {
				Context int `json:"context"`
			} `json:"limit"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	for _, model := range doc.Data {
		if model.Limit.Context <= 0 {
			continue
		}
		if normalizeModel(model.ID) == want || normalizeModel(model.Canonical) == want {
			return strconv.Itoa(model.Limit.Context)
		}
	}
	return ""
}

func catalogCachePath() (string, error) {
	if path := strings.TrimSpace(os.Getenv("CLAUDE_OC_CATALOG_FILE")); path != "" {
		return path, nil
	}
	dir, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "opencode-cc", "zen-catalog.json"), nil
}

func fetchCatalog() ([]byte, error) {
	if path := strings.TrimSpace(os.Getenv("CLAUDE_OC_CATALOG_FILE")); path != "" {
		return os.ReadFile(path)
	}
	req, err := http.NewRequest(http.MethodGet, catalogURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-opencode-client", "cli")
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("catalogue: %s", resp.Status)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 4<<20))
}

// ---------------------------------------------------------------- args

func effectiveModel(id string) string {
	if strings.HasPrefix(id, "oc/") || strings.HasPrefix(id, "local/") {
		return id
	}
	// Bare catalogue ids (deepseek-v4.1-flash-free) are free-tier too, but only
	// when the caller already routed them to the relay base URL.
	return id
}

func flagValue(args []string, name string) string {
	prefix := "--" + name + "="
	for i := 0; i < len(args); i++ {
		if strings.HasPrefix(args[i], prefix) {
			return strings.TrimPrefix(args[i], prefix)
		}
		if args[i] == "--"+name && i+1 < len(args) {
			return args[i+1]
		}
	}
	return ""
}

func hasFlag(args []string, name string) bool {
	for _, arg := range args {
		if arg == "--"+name || strings.HasPrefix(arg, "--"+name+"=") {
			return true
		}
	}
	return false
}

// applyTools rewrites an SDK "default" surface to the lean free-tier set. A
// caller that passes a real list wins.
func applyTools(args []string, p profile) []string {
	if !p.lean {
		return args
	}
	lean := leanToolList
	if p.local {
		lean = localToolList
	}
	out := make([]string, 0, len(args)+2)
	given := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--tools":
			given = true
			if i+1 < len(args) {
				value := args[i+1]
				if value == "default" {
					value = lean
				}
				out = append(out, arg, value)
				i++
				continue
			}
			out = append(out, arg, lean)
		case strings.HasPrefix(arg, "--tools="):
			given = true
			value := strings.TrimPrefix(arg, "--tools=")
			if value == "default" {
				value = lean
			}
			out = append(out, "--tools="+value)
		default:
			out = append(out, arg)
		}
	}
	if !given {
		out = append(out, "--tools", lean)
	}
	return out
}

// applySettings merges our env into the caller's --settings (JSON or path) and
// hands Claude Code a temp file, because the env block in settings.json wins
// over the process environment.
func applySettings(args []string, settings map[string]any) []string {
	caller := ""
	out := make([]string, 0, len(args)+2)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case strings.HasPrefix(arg, "--settings="):
			caller = strings.TrimPrefix(arg, "--settings=")
		case arg == "--settings":
			if i+1 < len(args) {
				caller = args[i+1]
				i++
			}
		default:
			out = append(out, arg)
		}
	}
	if caller != "" {
		settings = mergeSettings(caller, settings)
	}
	raw, err := json.Marshal(settings)
	if err != nil {
		return append(out, args...)
	}
	path := filepath.Join(os.TempDir(), fmt.Sprintf("claude-oc-%d.json", os.Getpid()))
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return append(out, args...)
	}
	return append(out, "--settings", path)
}

func loadSettings(args []string) map[string]any {
	path := ""
	for i := 0; i < len(args); i++ {
		switch {
		case strings.HasPrefix(args[i], "--settings="):
			path = strings.TrimPrefix(args[i], "--settings=")
		case args[i] == "--settings" && i+1 < len(args):
			path = args[i+1]
		}
	}
	if path == "" {
		return map[string]any{}
	}
	return mergeSettings(path, map[string]any{})
}

func mergeSettings(caller string, ours map[string]any) map[string]any {
	base := map[string]any{}
	raw := []byte(caller)
	if !strings.HasPrefix(strings.TrimSpace(caller), "{") {
		file, err := os.ReadFile(caller)
		if err != nil {
			return ours
		}
		raw = file
	}
	_ = json.Unmarshal(raw, &base)
	baseEnv := mapOf(base["env"])
	for key, value := range mapOf(ours["env"]) {
		baseEnv[key] = value
	}
	base["env"] = baseEnv
	for key, value := range ours {
		if key != "env" {
			base[key] = value
		}
	}
	return base
}

func mapOf(value any) map[string]any {
	if existing, ok := value.(map[string]any); ok && existing != nil {
		return existing
	}
	return map[string]any{}
}

// envWith applies the settings env to the child process too: settings files
// are applied by Claude Code, but a caller's own env block has lost to the
// process environment in some versions, and the base URL must not be.
func envWith(base []string, env map[string]any) []string {
	want := map[string]string{}
	for key, value := range env {
		if text, ok := value.(string); ok {
			want[key] = text
		}
	}
	out := make([]string, 0, len(base)+len(want))
	for _, entry := range base {
		key := entry
		if i := strings.IndexByte(entry, '='); i >= 0 {
			key = entry[:i]
		}
		if _, replaced := want[key]; replaced {
			continue
		}
		out = append(out, entry)
	}
	for key, value := range want {
		out = append(out, key+"="+value)
	}
	return out
}

// ---------------------------------------------------------------- process

func claudeBinary() (string, error) {
	if path := strings.TrimSpace(os.Getenv("CLAUDE_OC_CLAUDE")); path != "" {
		return path, nil
	}
	for _, name := range []string{"claude", "claude.exe", "claude.cmd"} {
		if path, err := exec.LookPath(name); err == nil {
			return path, nil
		}
	}
	return "", errors.New("claude CLI not found on PATH (set CLAUDE_OC_CLAUDE to its full path)")
}

func commandFor(bin string, args []string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		// npm and the native installer both leave shims (claude.cmd, or an
		// extensionless script) that CreateProcess cannot start directly.
		if !strings.HasSuffix(strings.ToLower(bin), ".exe") {
			return exec.Command("cmd.exe", append([]string{"/c", bin}, args...)...)
		}
	}
	return exec.Command(bin, args...)
}
