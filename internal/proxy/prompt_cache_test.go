package proxy

import "testing"

func TestAnthropicPromptCacheHintConversationFingerprint(t *testing.T) {
	mk := func(firstUser string, extra int, tools []AnthropicTool) *AnthropicRequest {
		msgs := []AnthropicMessage{{Role: "user", Content: AnthropicMessageContent{Text: firstUser, IsStr: true}}}
		for i := 0; i < extra; i++ {
			msgs = append(msgs,
				AnthropicMessage{Role: "assistant", Content: AnthropicMessageContent{Text: "ok", IsStr: true}},
				AnthropicMessage{Role: "user", Content: AnthropicMessageContent{Text: "next step", IsStr: true}})
		}
		return &AnthropicRequest{
			System:   AnthropicSystem{Blocks: []AnthropicContent{{Type: "text", Text: "stable system"}}},
			Tools:    tools,
			Messages: msgs,
		}
	}
	tools := []AnthropicTool{{Name: "Read"}, {Name: "Bash"}}
	a := AnthropicPromptCacheHint(mk("fix the bug", 0, tools))
	b := AnthropicPromptCacheHint(mk("fix the bug", 12, tools))
	if a == "" || b == "" {
		t.Fatalf("hints empty: %q %q", a, b)
	}
	if a != b {
		t.Errorf("grown conversation hint changed: %q -> %q", a, b)
	}
	c := AnthropicPromptCacheHint(mk("a different task", 0, tools))
	if c == a {
		t.Errorf("different first prompt produced same hint %q", c)
	}
	if got := AnthropicPromptCacheHint(nil); got != "" {
		t.Errorf("nil request hint = %q", got)
	}
	empty := AnthropicPromptCacheHint(&AnthropicRequest{})
	if empty != "" {
		t.Errorf("empty request hint = %q, want ''", empty)
	}
}
