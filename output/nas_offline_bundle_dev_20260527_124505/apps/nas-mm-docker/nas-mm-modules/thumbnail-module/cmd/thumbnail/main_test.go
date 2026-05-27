package main

import (
	"image"
	"image/color"
	"testing"
	"time"
)

func TestVideoFrameQualityScoreRejectsBlackFrame(t *testing.T) {
	black := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			black.Set(x, y, color.RGBA{R: 1, G: 1, B: 1, A: 255})
		}
	}

	score := videoFrameQualityScore(black)
	if score >= 0.28 {
		t.Fatalf("black frame score = %.3f, want below selection threshold", score)
	}
}

func TestVideoFrameQualityScoreAcceptsDetailedFrame(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			r := uint8((x * 4) % 256)
			g := uint8((y * 4) % 256)
			b := uint8(((x + y) * 2) % 256)
			img.Set(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}

	score := videoFrameQualityScore(img)
	if score < 0.28 {
		t.Fatalf("detailed frame score = %.3f, want at or above selection threshold", score)
	}
}

func TestUniqueSeekCandidatesRoundsAndDeduplicates(t *testing.T) {
	got := uniqueSeekCandidates([]float64{1, 1.02, 1.08, 3.04, 3.05, -1})
	want := []float64{1, 1.1, 3, 3.1}
	if len(got) != len(want) {
		t.Fatalf("uniqueSeekCandidates length = %d, want %d: %#v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("uniqueSeekCandidates[%d] = %.1f, want %.1f; all=%#v", i, got[i], want[i], got)
		}
	}
}

func TestRemainingThumbnailDecodeTimeoutHonorsDeadline(t *testing.T) {
	if got := remainingThumbnailDecodeTimeout(time.Now().Add(10*time.Second), 5*time.Second); got != 5*time.Second {
		t.Fatalf("timeout = %v, want 5s", got)
	}
	if got := remainingThumbnailDecodeTimeout(time.Now().Add(500*time.Millisecond), 5*time.Second); got != 0 {
		t.Fatalf("expired timeout = %v, want 0", got)
	}
}
