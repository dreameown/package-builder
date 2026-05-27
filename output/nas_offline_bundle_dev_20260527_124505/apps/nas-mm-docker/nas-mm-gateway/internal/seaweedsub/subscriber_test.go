package seaweedsub

import (
	"testing"

	"nas-mm-gateway/internal/events"

	"github.com/seaweedfs/seaweedfs/weed/pb/filer_pb"
)

func TestToIngestEvents_MoveAcrossDirectoriesSameName(t *testing.T) {
	resp := &filer_pb.SubscribeMetadataResponse{
		Directory: "/old/dir",
		EventNotification: &filer_pb.EventNotification{
			OldEntry:      &filer_pb.Entry{Name: "same.txt"},
			NewEntry:      &filer_pb.Entry{Name: "same.txt"},
			NewParentPath: "/new/dir",
		},
	}

	evs := toIngestEvents(resp, "", map[string]struct{}{".txt": {}}, 0)
	if len(evs) != 2 {
		t.Fatalf("expected 2 events, got %d", len(evs))
	}
	if evs[0].Op != events.OpDelete || evs[0].Path != "/old/dir/same.txt" {
		t.Fatalf("unexpected old event: %#v", evs[0])
	}
	if evs[1].Op != events.OpUpsert || evs[1].Path != "/new/dir/same.txt" {
		t.Fatalf("unexpected new event: %#v", evs[1])
	}
}

func TestToIngestEvents_DeleteWithoutDeleteChunksStillDeletes(t *testing.T) {
	resp := &filer_pb.SubscribeMetadataResponse{
		Directory: "/docs",
		EventNotification: &filer_pb.EventNotification{
			OldEntry:     &filer_pb.Entry{Name: "a.txt"},
			NewEntry:     nil,
			DeleteChunks: false,
		},
	}

	evs := toIngestEvents(resp, "", map[string]struct{}{".txt": {}}, 0)
	if len(evs) != 1 {
		t.Fatalf("expected 1 event, got %d", len(evs))
	}
	if evs[0].Op != events.OpDelete || evs[0].Path != "/docs/a.txt" {
		t.Fatalf("unexpected delete event: %#v", evs[0])
	}
}

func TestToIngestEvents_DirectoryUpsertIsKeptAsIndexOnly(t *testing.T) {
	resp := &filer_pb.SubscribeMetadataResponse{
		Directory: "/users",
		EventNotification: &filer_pb.EventNotification{
			NewEntry: &filer_pb.Entry{
				Name:        "alice",
				IsDirectory: true,
			},
		},
	}

	evs := toIngestEvents(resp, "", map[string]struct{}{".txt": {}}, 0)
	if len(evs) != 1 {
		t.Fatalf("expected 1 event, got %d", len(evs))
	}
	if evs[0].Op != events.OpUpsert || evs[0].Path != "/users/alice" || evs[0].IndexMode != "directory" {
		t.Fatalf("unexpected directory event: %#v", evs[0])
	}
}

func TestToIngestEvents_TrashPathIsDropped(t *testing.T) {
	resp := &filer_pb.SubscribeMetadataResponse{
		Directory: "/users/u1/.trash",
		EventNotification: &filer_pb.EventNotification{
			NewEntry: &filer_pb.Entry{Name: "deleted.jpg"},
		},
	}

	evs := toIngestEvents(resp, "", map[string]struct{}{".jpg": {}}, 0)
	if len(evs) != 0 {
		t.Fatalf("expected trash event to be dropped, got %#v", evs)
	}
}
