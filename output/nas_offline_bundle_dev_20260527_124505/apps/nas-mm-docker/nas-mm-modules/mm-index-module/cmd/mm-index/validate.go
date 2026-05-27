package main

import (
	"fmt"
	"strings"
)

func validateUpsertSchema(input map[string]any, expectedDim int) ([]any, []string) {
	rawSegments, ok := input["segments"].([]any)
	if !ok || len(rawSegments) == 0 {
		return nil, []string{"segments must be a non-empty array"}
	}
	errs := make([]string, 0)
	allowedCollections := map[string]struct{}{
		"face": {}, "object": {}, "image_global": {},
	}
	for i, segAny := range rawSegments {
		seg, ok := segAny.(map[string]any)
		if !ok {
			errs = append(errs, fmt.Sprintf("segments[%d] must be object", i))
			continue
		}
		if strings.TrimSpace(readString(seg, "segment_id")) == "" {
			errs = append(errs, fmt.Sprintf("segments[%d].segment_id required", i))
		}
		if strings.TrimSpace(readString(seg, "modality")) == "" {
			errs = append(errs, fmt.Sprintf("segments[%d].modality required", i))
		}
		embs, ok := seg["embeddings"].([]any)
		if !ok || len(embs) == 0 {
			errs = append(errs, fmt.Sprintf("segments[%d].embeddings must be non-empty array", i))
			continue
		}
		for j, embAny := range embs {
			emb, ok := embAny.(map[string]any)
			if !ok {
				errs = append(errs, fmt.Sprintf("segments[%d].embeddings[%d] must be object", i, j))
				continue
			}
			collection := strings.TrimSpace(readString(emb, "collection"))
			if _, ok := allowedCollections[collection]; !ok {
				errs = append(errs, fmt.Sprintf("segments[%d].embeddings[%d].collection invalid", i, j))
			}
			vec := toFloatSlice(emb["vector"])
			if len(vec) == 0 {
				errs = append(errs, fmt.Sprintf("segments[%d].embeddings[%d].vector empty", i, j))
				continue
			}
			if expectedDim > 0 && len(vec) != expectedDim {
				errs = append(errs, fmt.Sprintf("segments[%d].embeddings[%d].vector dim=%d expected=%d", i, j, len(vec), expectedDim))
			}
		}
	}
	return rawSegments, errs
}
