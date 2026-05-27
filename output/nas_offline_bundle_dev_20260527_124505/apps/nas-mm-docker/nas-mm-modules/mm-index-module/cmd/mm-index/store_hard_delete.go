package main

import "strings"

func hardDeleteAssetLocked(st *Store, assetID string, collections []string) (int, int, bool) {
	deletedEmbeddings := 0
	deletedSegments := 0
	deletedAsset := false
	if _, ok := st.Assets[assetID]; ok {
		delete(st.Assets, assetID)
		deletedAsset = true
	}
	for segmentID, seg := range st.Segments {
		if strings.TrimSpace(asString(seg["asset_id"])) == assetID {
			delete(st.Segments, segmentID)
			deletedSegments++
		}
	}
	allowed := make(map[string]struct{}, len(collections))
	for _, c := range collections {
		allowed[strings.TrimSpace(c)] = struct{}{}
	}
	for embeddingID, emb := range st.Embeddings {
		if emb.AssetID != assetID {
			continue
		}
		if _, ok := allowed[emb.Collection]; !ok {
			continue
		}
		delete(st.Embeddings, embeddingID)
		deletedEmbeddings++
	}
	for clusterID, members := range st.ClusterMembers {
		filtered := members[:0]
		for _, embeddingID := range members {
			emb, ok := st.Embeddings[embeddingID]
			if !ok || emb.AssetID == assetID {
				continue
			}
			filtered = append(filtered, embeddingID)
		}
		if len(filtered) == 0 {
			delete(st.ClusterMembers, clusterID)
		} else {
			st.ClusterMembers[clusterID] = filtered
		}
	}
	return deletedEmbeddings, deletedSegments, deletedAsset
}
