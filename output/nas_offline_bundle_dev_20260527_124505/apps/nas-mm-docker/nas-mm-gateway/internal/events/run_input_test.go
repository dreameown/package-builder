package events

import "testing"

func TestOwnerUserIDFromPath(t *testing.T) {
	tcs := []struct {
		path string
		want string
	}{
		{path: "/users/69676eaf-32f9-4855-ad01-b8cb8313f099/documents/a.txt", want: "69676eaf-32f9-4855-ad01-b8cb8313f099"},
		{path: "users/u123/images/a.jpg", want: "u123"},
		{path: "/mnt/data/users/u777/docs", want: "u777"},
		{path: "/users//docs/a.txt", want: ""},
		{path: "/public/docs/a.txt", want: ""},
	}
	for _, tc := range tcs {
		if got := ownerUserIDFromPath(tc.path); got != tc.want {
			t.Fatalf("ownerUserIDFromPath(%q)=%q want %q", tc.path, got, tc.want)
		}
	}
}

func TestBuildSchedulerRunInput_UsesExplicitOwnerUserID(t *testing.T) {
	ev := IngestEvent{
		FileID:      "f-1",
		Path:        "/groups/g1/images/a.jpg",
		OwnerUserID: "u-explicit",
		Op:          OpUpsert,
		Source:      SourceAPI,
		TS:          123,
	}
	in := BuildSchedulerRunInput(ev)
	file, _ := in["file"].(map[string]any)
	event, _ := in["event"].(map[string]any)
	if got := file["owner_user_id"]; got != "u-explicit" {
		t.Fatalf("file.owner_user_id=%v want %q", got, "u-explicit")
	}
	if got := event["owner_user_id"]; got != "u-explicit" {
		t.Fatalf("event.owner_user_id=%v want %q", got, "u-explicit")
	}
}
