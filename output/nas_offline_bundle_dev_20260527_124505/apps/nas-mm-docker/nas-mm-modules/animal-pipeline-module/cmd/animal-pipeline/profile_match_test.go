package main

import "testing"

func TestMatchOrCreateProfileKeepsDifferentSpeciesSeparate(t *testing.T) {
	resetAnimalStateForTest()
	cfg := Config{SimilarityThreshold: 0.90}
	now := "2026-05-19T00:00:00Z"
	vec := []float64{1, 0, 0}

	cat := matchOrCreateProfileLocked(cfg, "cat", vec, "file-cat", "/cat.jpg", now)
	dog := matchOrCreateProfileLocked(cfg, "dog", vec, "file-dog", "/dog.jpg", now)

	if cat.AnimalID == dog.AnimalID {
		t.Fatalf("cat and dog were merged into %s", cat.AnimalID)
	}
	if len(state.Profiles) != 2 {
		t.Fatalf("profile count = %d, want 2", len(state.Profiles))
	}
}

func TestMatchOrCreateProfileMergesSameSpeciesBySimilarity(t *testing.T) {
	resetAnimalStateForTest()
	cfg := Config{SimilarityThreshold: 0.90}
	now := "2026-05-19T00:00:00Z"

	first := matchOrCreateProfileLocked(cfg, "cat", []float64{1, 0, 0}, "file-1", "/cat-1.jpg", now)
	second := matchOrCreateProfileLocked(cfg, "cat", []float64{0.99, 0.01, 0}, "file-2", "/cat-2.jpg", now)

	if first.AnimalID != second.AnimalID {
		t.Fatalf("same-species similar vectors created %s and %s, want one profile", first.AnimalID, second.AnimalID)
	}
	if first.EmbeddingCount != 2 {
		t.Fatalf("embedding_count = %d, want 2", first.EmbeddingCount)
	}
}

func TestMatchOrCreateProfileUpgradesGenericAnimalLabel(t *testing.T) {
	resetAnimalStateForTest()
	cfg := Config{SimilarityThreshold: 0.90}
	now := "2026-05-19T00:00:00Z"

	generic := matchOrCreateProfileLocked(cfg, "animal_or_object", []float64{1, 0, 0}, "file-1", "/pet-1.jpg", now)
	cat := matchOrCreateProfileLocked(cfg, "cat", []float64{0.99, 0.01, 0}, "file-2", "/pet-2.jpg", now)

	if generic.AnimalID != cat.AnimalID {
		t.Fatalf("generic animal and cat created %s and %s, want one profile", generic.AnimalID, cat.AnimalID)
	}
	if got := cat.Label; got != "cat" {
		t.Fatalf("label = %q, want cat", got)
	}
}

func resetAnimalStateForTest() {
	stateMu.Lock()
	defer stateMu.Unlock()
	state = AnimalState{Profiles: map[string]*AnimalProfile{}}
}
