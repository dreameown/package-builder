package main

import "testing"

func TestNormalizeVisionAnimalSignalsInfersCatFromCaption(t *testing.T) {
	out := map[string]any{
		"has_person":     true,
		"has_animal":     false,
		"animal_species": "",
		"tags":           []string{"厨房", "拟人化猫咪"},
		"main_info": map[string]any{
			"primary_subject": "穿着浴袍的橘猫",
			"summary":         "一只橘猫站在厨房台面前，背景中有人。",
			"objects":         []string{"橘猫", "厨房", "人"},
		},
		"multilingual_terms": []string{"kitchen"},
	}

	normalizeVisionAnimalSignals(out)

	if got, _ := out["has_animal"].(bool); !got {
		t.Fatalf("has_animal = false, want true")
	}
	if got, _ := out["animal_species"].(string); got != "cat" {
		t.Fatalf("animal_species = %q, want cat", got)
	}
	terms := stringListFromAny(out["multilingual_terms"])
	if !containsStringFold(terms, "cat") || !containsStringFold(terms, "猫") {
		t.Fatalf("multilingual_terms = %#v, want cat and 猫", terms)
	}
}

func TestNormalizeVisionAnimalSignalsUsesExistingSpecies(t *testing.T) {
	out := map[string]any{
		"has_animal":     false,
		"animal_species": " Dog ",
	}

	normalizeVisionAnimalSignals(out)

	if got, _ := out["has_animal"].(bool); !got {
		t.Fatalf("has_animal = false, want true")
	}
	if got, _ := out["animal_species"].(string); got != "dog" {
		t.Fatalf("animal_species = %q, want dog", got)
	}
}
