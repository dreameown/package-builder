package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type chatMemorySummary struct {
	ShouldRemember bool
	DiscardReason  string
	Summary        string
	Topics         []string
	Facts          []map[string]any
	Preferences    []map[string]any
}

func (s *server) summarizeChat(ctx context.Context, input map[string]any) (map[string]any, error) {
	ownerUserID := readString(input, "owner_user_id")
	if ownerUserID == "" {
		ownerUserID = readString(input, "user_id")
	}
	conversationID := readString(input, "conversation_id")
	if conversationID == "" {
		conversationID = readString(input, "session_id")
	}
	if ownerUserID == "" || conversationID == "" {
		return nil, fmt.Errorf("owner_user_id/user_id and conversation_id/session_id are required")
	}
	messages := normalizeChatMessages(input["messages"])
	if len(messages) == 0 {
		if text := readString(input, "text"); text != "" {
			messages = []map[string]string{{"role": "user", "content": text}}
		}
	}
	if len(messages) == 0 {
		return nil, fmt.Errorf("messages or text is required")
	}
	maxMessages := int(readInt64(input, "max_messages"))
	if maxMessages <= 0 {
		maxMessages = s.cfg.ChatSummaryMaxMessages
	}
	if maxMessages > 0 && len(messages) > maxMessages {
		messages = messages[len(messages)-maxMessages:]
	}
	transcript := renderChatTranscript(messages)
	transcript, textTruncated := truncateBytesUTF8(transcript, s.cfg.MaxEpisodeTextBytes)
	if strings.TrimSpace(transcript) == "" {
		return nil, fmt.Errorf("messages have no content")
	}
	artifactID := readString(input, "artifact_id")
	if artifactID == "" {
		artifactID = stableID("chat:" + ownerUserID + ":" + conversationID)
	}
	summary, err := s.callChatMemoryLLM(ctx, ownerUserID, conversationID, transcript)
	if err != nil {
		return nil, err
	}
	if !summary.ShouldRemember {
		reason := strings.TrimSpace(summary.DiscardReason)
		if reason == "" {
			reason = "llm_low_value"
		}
		visibility := normalizeVisibility(input)
		_ = s.recordDecision(ctx, artifactID, "", ownerUserID, visibility, "chat_summarize", Decision{
			Process: false,
			Reason:  reason,
			Tier:    "discard",
			Kind:    "chat",
		})
		return map[string]any{
			"processed":       false,
			"artifact_id":     artifactID,
			"conversation_id": conversationID,
			"owner_user_id":   ownerUserID,
			"decision":        "discard",
			"reason":          reason,
		}, nil
	}
	upsertInput := map[string]any{
		"artifact_id":      artifactID,
		"owner_user_id":    ownerUserID,
		"conversation_id":  conversationID,
		"source":           "memory.chat.summarize",
		"title":            "chat:" + conversationID,
		"text":             transcript,
		"summary":          summary.Summary,
		"topics":           summary.Topics,
		"facts":            factsForUpsert(summary.Facts, summary.Preferences),
		"preferences":      summary.Preferences,
		"text_truncated":   textTruncated,
		"summary_messages": len(messages),
		"visibility":       normalizeVisibility(input),
	}
	out, err := s.upsert(ctx, upsertInput, "chat")
	if err != nil {
		return nil, err
	}
	out["conversation_id"] = conversationID
	out["owner_user_id"] = ownerUserID
	out["facts_count"] = len(summary.Facts)
	out["preferences_count"] = len(summary.Preferences)
	out["llm_summary"] = true
	return out, nil
}

func (s *server) callChatMemoryLLM(ctx context.Context, ownerUserID, conversationID, transcript string) (chatMemorySummary, error) {
	url := strings.TrimSpace(s.cfg.LLMChatURL)
	if url == "" {
		return chatMemorySummary{}, fmt.Errorf("llm_chat_url is empty; expected nas-mm-gateway to inject it from NAS_AI_GATEWAY_URL")
	}
	prompt := `请把下面最近一段聊天整理成长期记忆。只保留未来对话或检索明显有用的信息。

低价值内容包括：寒暄、临时调试、一次性命令、无明确事实的闲聊、重复信息、用户不希望保存的内容。

必须只输出 JSON 对象，字段如下：
{
  "should_remember": true,
  "discard_reason": "",
  "summary": "一段简洁总结",
  "topics": ["主题1", "主题2"],
  "preferences": [
    {"type":"language|tone|search_scope|file_type|result_order|dislike|work_focus","value":"偏好内容","evidence":"来自聊天的简短依据","confidence":0.8}
  ],
  "facts": [
    {"subject":"用户或对象","predicate":"prefers_language|prefers_tone|prefers_search_scope|prefers_file_type|prefers_result_order|dislikes|working_on|cares_about|owns|relationship","object":"内容","fact_text":"自然语言事实","confidence":0.8}
  ]
}

要求：
- should_remember 为 false 时，summary/topics/facts 可以为空，但 discard_reason 必须说明原因。
- facts 最多 12 条，只保留可长期复用的事实。
- preferences 最多 8 条，只保留会影响未来回复风格、搜索意图、搜索范围、结果排序的偏好。
- topics 最多 8 个，短词或短语。
- 不要保存敏感凭据、token、密码、一次性验证码。
- 如果用户表达“以后都这样/别这样/我喜欢/我不喜欢/优先找/通常看/更想要”，优先抽取到 preferences，并同步生成对应 prefers_* 或 dislikes fact。

owner_user_id: ` + ownerUserID + `
conversation_id: ` + conversationID + `

聊天内容：
` + transcript
	body := map[string]any{
		"messages": []map[string]string{
			{"role": "system", "content": "你是长期记忆整理器。只输出 JSON 对象，不要 markdown，不要解释。"},
			{"role": "user", "content": prompt},
		},
		"temperature": 0.1,
	}
	if model := strings.TrimSpace(s.cfg.LLMChatModel); model != "" {
		body["model"] = model
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return chatMemorySummary{}, err
	}
	req.Header.Set("content-type", "application/json")
	if key := strings.TrimSpace(s.cfg.LLMAPIKey); key != "" {
		req.Header.Set("authorization", "Bearer "+key)
	}
	timeout := time.Duration(s.cfg.RequestTimeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return chatMemorySummary{}, err
	}
	defer resp.Body.Close()
	bodyRaw, err := io.ReadAll(resp.Body)
	if err != nil {
		return chatMemorySummary{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return chatMemorySummary{}, fmt.Errorf("llm status=%d body=%s", resp.StatusCode, shorten(string(bodyRaw), 512))
	}
	var envelope map[string]any
	if err := json.Unmarshal(bodyRaw, &envelope); err != nil {
		return chatMemorySummary{}, fmt.Errorf("decode llm envelope failed: %w", err)
	}
	content := firstChoiceContent(envelope)
	if content == "" {
		return chatMemorySummary{}, fmt.Errorf("empty llm content")
	}
	parsed, err := parseJSONFromText(content)
	if err != nil {
		return chatMemorySummary{}, fmt.Errorf("decode llm memory json failed: %w content=%s", err, shorten(content, 512))
	}
	return normalizeSummary(parsed), nil
}

func normalizeChatMessages(v any) []map[string]string {
	raw, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]map[string]string, 0, len(raw))
	for _, item := range raw {
		switch m := item.(type) {
		case string:
			if s := strings.TrimSpace(m); s != "" {
				out = append(out, map[string]string{"role": "user", "content": s})
			}
		case map[string]any:
			role := readString(m, "role")
			if role == "" {
				role = "user"
			}
			content := readString(m, "content")
			if content == "" {
				content = readString(m, "text")
			}
			if content == "" {
				continue
			}
			out = append(out, map[string]string{"role": role, "content": content})
		}
	}
	return out
}

func renderChatTranscript(messages []map[string]string) string {
	var b strings.Builder
	for _, m := range messages {
		role := strings.TrimSpace(m["role"])
		if role == "" {
			role = "user"
		}
		content := strings.TrimSpace(m["content"])
		if content == "" {
			continue
		}
		b.WriteString(role)
		b.WriteString(": ")
		b.WriteString(content)
		b.WriteString("\n")
	}
	return strings.TrimSpace(b.String())
}

func firstChoiceContent(envelope map[string]any) string {
	choices, _ := envelope["choices"].([]any)
	if len(choices) == 0 {
		return ""
	}
	ch, _ := choices[0].(map[string]any)
	msg, _ := ch["message"].(map[string]any)
	if content, _ := msg["content"].(string); strings.TrimSpace(content) != "" {
		return strings.TrimSpace(content)
	}
	content, _ := ch["text"].(string)
	return strings.TrimSpace(content)
}

func parseJSONFromText(content string) (map[string]any, error) {
	clean := strings.TrimSpace(content)
	clean = strings.TrimPrefix(clean, "```json")
	clean = strings.TrimPrefix(clean, "```")
	clean = strings.TrimSuffix(clean, "```")
	clean = strings.TrimSpace(clean)
	candidates := []string{clean}
	if obj := extractFirstJSONObject(clean); obj != "" && obj != clean {
		candidates = append(candidates, obj)
	}
	var last error
	for _, c := range candidates {
		var out map[string]any
		if err := json.Unmarshal([]byte(c), &out); err == nil {
			return out, nil
		} else {
			last = err
		}
	}
	return nil, last
}

func extractFirstJSONObject(s string) string {
	start := strings.Index(s, "{")
	if start < 0 {
		return ""
	}
	depth := 0
	inString := false
	escaped := false
	for i := start; i < len(s); i++ {
		c := s[i]
		if inString {
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
			continue
		}
		if c == '"' {
			inString = true
			continue
		}
		if c == '{' {
			depth++
		} else if c == '}' {
			depth--
			if depth == 0 {
				return s[start : i+1]
			}
		}
	}
	return ""
}

func normalizeSummary(m map[string]any) chatMemorySummary {
	out := chatMemorySummary{
		ShouldRemember: readBool(m, "should_remember"),
		DiscardReason:  readString(m, "discard_reason"),
		Summary:        readString(m, "summary"),
		Topics:         stringList(m["topics"], 8),
		Facts:          factList(m["facts"], 12),
		Preferences:    preferenceList(m["preferences"], 8),
	}
	if len(out.Preferences) > 0 {
		out.Facts = appendPreferenceFacts(out.Facts, out.Preferences, 12)
	}
	if _, ok := m["should_remember"]; !ok {
		out.ShouldRemember = strings.TrimSpace(out.Summary) != "" || len(out.Topics) > 0 || len(out.Facts) > 0 || len(out.Preferences) > 0
	}
	if !out.ShouldRemember && out.DiscardReason == "" {
		out.DiscardReason = "low_value"
	}
	return out
}

func preferenceList(v any, limit int) []map[string]any {
	raw, ok := v.([]any)
	if !ok {
		return nil
	}
	out := []map[string]any{}
	for _, item := range raw {
		m, _ := item.(map[string]any)
		if m == nil {
			continue
		}
		prefType := strings.ToLower(readString(m, "type"))
		value := readString(m, "value")
		if value == "" {
			value = readString(m, "object")
		}
		if prefType == "" || value == "" {
			continue
		}
		conf := 0.6
		if v, ok := m["confidence"].(float64); ok {
			conf = v
		}
		if conf < 0 {
			conf = 0
		}
		if conf > 1 {
			conf = 1
		}
		out = append(out, map[string]any{
			"type":       prefType,
			"value":      value,
			"evidence":   readString(m, "evidence"),
			"confidence": conf,
		})
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out
}

func appendPreferenceFacts(facts []map[string]any, prefs []map[string]any, limit int) []map[string]any {
	seen := map[string]struct{}{}
	out := make([]map[string]any, 0, limit)
	for _, fact := range facts {
		key := strings.ToLower(readString(fact, "predicate") + "\x00" + readString(fact, "object") + "\x00" + readString(fact, "fact_text"))
		if key != "\x00\x00" {
			seen[key] = struct{}{}
		}
		out = append(out, fact)
	}
	for _, pref := range prefs {
		if limit > 0 && len(out) >= limit {
			break
		}
		prefType := strings.ToLower(readString(pref, "type"))
		value := readString(pref, "value")
		if prefType == "" || value == "" {
			continue
		}
		predicate := "prefers_" + prefType
		if prefType == "dislike" || prefType == "dislikes" {
			predicate = "dislikes"
		}
		factText := "用户" + predicate + "：" + value
		key := strings.ToLower(predicate + "\x00" + value + "\x00" + factText)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		conf := 0.6
		if v, ok := pref["confidence"].(float64); ok {
			conf = v
		}
		out = append(out, map[string]any{
			"subject":    "用户",
			"predicate":  predicate,
			"object":     value,
			"fact_text":  factText,
			"confidence": conf,
			"preference": pref,
		})
	}
	return out
}

func stringList(v any, limit int) []string {
	items := parseCSVish(v)
	seen := map[string]struct{}{}
	out := []string{}
	for _, item := range items {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		key := strings.ToLower(item)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, item)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out
}

func factList(v any, limit int) []map[string]any {
	raw, ok := v.([]any)
	if !ok {
		return nil
	}
	out := []map[string]any{}
	for _, item := range raw {
		m, _ := item.(map[string]any)
		if m == nil {
			continue
		}
		factText := readString(m, "fact_text")
		if factText == "" {
			factText = strings.TrimSpace(readString(m, "subject") + " " + readString(m, "predicate") + " " + readString(m, "object"))
		}
		if factText == "" {
			continue
		}
		conf := 0.6
		if v, ok := m["confidence"].(float64); ok {
			conf = v
		}
		if conf < 0 {
			conf = 0
		}
		if conf > 1 {
			conf = 1
		}
		out = append(out, map[string]any{
			"subject":    readString(m, "subject"),
			"predicate":  readString(m, "predicate"),
			"object":     readString(m, "object"),
			"fact_text":  factText,
			"confidence": conf,
		})
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out
}

func factsForUpsert(facts []map[string]any, preferences []map[string]any) []any {
	merged := appendPreferenceFacts(facts, preferences, 16)
	out := make([]any, 0, len(merged))
	for _, fact := range merged {
		out = append(out, fact)
	}
	return out
}

func shorten(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || len(s) <= max {
		return s
	}
	return s[:max] + "...(truncated)"
}
