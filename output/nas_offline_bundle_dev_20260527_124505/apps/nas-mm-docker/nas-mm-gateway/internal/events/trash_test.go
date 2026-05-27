package events

import "testing"

func TestIsTrashPath(t *testing.T) {
	tcs := []struct {
		path string
		want bool
	}{
		{path: "/users/u1/.trash/a.jpg", want: true},
		{path: "users/u1/gallery/.trash/a.jpg", want: true},
		{path: "/users/u1/gallery/trash/a.jpg", want: false},
		{path: "/users/u1/gallery/a.jpg", want: false},
	}
	for _, tc := range tcs {
		if got := IsTrashPath(tc.path); got != tc.want {
			t.Fatalf("IsTrashPath(%q)=%v want %v", tc.path, got, tc.want)
		}
	}
}
