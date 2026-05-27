package main

import (
	"math"
	"strings"
)

func asString(v any) string {
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func toFloat(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	default:
		return 0
	}
}

func moduleInput(input map[string]any) map[string]any {
	if input == nil {
		return map[string]any{}
	}
	v, ok := input["input"]
	if !ok {
		return input
	}
	inner, ok := v.(map[string]any)
	if !ok || inner == nil {
		return input
	}
	return inner
}

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	v, _ := m[k]
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func readInt(m map[string]any, k string) int {
	if m == nil {
		return 0
	}
	v, ok := m[k]
	if !ok {
		return 0
	}
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}

func readFloat(m map[string]any, k string) float64 {
	if m == nil {
		return 0
	}
	v, ok := m[k]
	if !ok {
		return 0
	}
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	default:
		return 0
	}
}

func readBool(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	v, ok := m[k]
	if !ok {
		return false
	}
	switch b := v.(type) {
	case bool:
		return b
	case string:
		return strings.EqualFold(strings.TrimSpace(b), "true") || strings.TrimSpace(b) == "1"
	case float64:
		return b != 0
	case int:
		return b != 0
	default:
		return false
	}
}

func readCollections(input map[string]any) []string {
	raw, ok := input["collections"]
	if !ok {
		return nil
	}
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, it := range arr {
		s, _ := it.(string)
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		out = append(out, s)
	}
	return out
}

func cosine(a, b []float64) float64 {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	if n == 0 {
		return 0
	}
	var dot float64
	var na float64
	var nb float64
	for i := 0; i < n; i++ {
		dot += a[i] * b[i]
		na += a[i] * a[i]
		nb += b[i] * b[i]
	}
	if na == 0 || nb == 0 {
		return 0
	}
	return dot / (math.Sqrt(na) * math.Sqrt(nb))
}

func toFloatSlice(v any) []float64 {
	arr, ok := v.([]any)
	if !ok {
		if direct, ok2 := v.([]float64); ok2 {
			return direct
		}
		return nil
	}
	out := make([]float64, 0, len(arr))
	for _, it := range arr {
		switch n := it.(type) {
		case float64:
			out = append(out, n)
		case int:
			out = append(out, float64(n))
		}
	}
	return out
}

func appendUnique(arr []string, v string) []string {
	for _, it := range arr {
		if it == v {
			return arr
		}
	}
	return append(arr, v)
}
