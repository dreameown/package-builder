package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	_ "image/jpeg"
	_ "image/png"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"gateway-config-common/configcenter"
	"gateway-config-common/gatewaycfg"
	"gateway-config-common/localfs"
	"gateway-config-common/sqlitemaint"
	"github.com/nats-io/nats.go"
	_ "modernc.org/sqlite"
)

type Config struct {
	ConfigModule           string  `json:"config_module"`
	ListenAddr             string  `json:"listen_addr"`
	ListenUnixSocket       string  `json:"listen_unix_socket"`
	GatewayConfigURL       string  `json:"gateway_config_url"`
	RequestTimeoutMS       int     `json:"request_timeout_ms"`
	CompletionCallbackURL  string  `json:"completion_callback_url"`
	FileGatewayBaseURL     string  `json:"file_gateway_base_url"`
	FileGatewaySocket      string  `json:"file_gateway_socket"`
	FileGatewayTimeoutMS   int     `json:"file_gateway_timeout_ms"`
	MaxModelInputSide      int     `json:"max_model_input_side"`
	ModelServiceURL        string  `json:"model_service_url"`
	ModelServiceSocket     string  `json:"model_service_socket"`
	ProfileDBPath          string  `json:"profile_db_path"`
	AvatarRoot             string  `json:"avatar_root"`
	SimilarityThreshold    float64 `json:"similarity_threshold"`
	MaxFacesPerImage       int     `json:"max_faces_per_image"`
	MinFaceConfidence      float64 `json:"min_face_confidence"`
	MinFaceAreaRatio       float64 `json:"min_face_area_ratio"`
	MaxAvatarsPerProfile   int     `json:"max_avatars_per_profile"`
	MaxMembersPerProfile   int     `json:"max_members_per_profile"`
	PruneMemberConfidence  float64 `json:"prune_member_confidence"`
	MaxVideoFramesPerAsset int     `json:"max_video_frames_per_asset"`
	SchemaVersion          string  `json:"schema_version"`
	HeartbeatIntervalSec   int     `json:"heartbeat_interval_sec"`
	HeartbeatTTLSeconds    int     `json:"heartbeat_ttl_seconds"`
	HeartbeatSubject       string  `json:"heartbeat_subject"`
	NATSURL                string  `json:"nats_url"`
}

type InvokeRequest struct {
	Action string         `json:"action"`
	Input  map[string]any `json:"input"`
}

type InvokeResponse struct {
	OK     bool           `json:"ok"`
	Output map[string]any `json:"output,omitempty"`
	Error  string         `json:"error,omitempty"`
	TaskID string         `json:"task_id,omitempty"`
}

type FaceMember struct {
	OwnerUserID string         `json:"owner_user_id"`
	FileID      string         `json:"file_id"`
	Path        string         `json:"path"`
	SegmentID   string         `json:"segment_id"`
	AvatarPath  string         `json:"avatar_path"`
	Confidence  float64        `json:"confidence"`
	BBox        map[string]any `json:"bbox"`
	Embedding   []float64      `json:"embedding,omitempty"`
	SeenAt      string         `json:"seen_at"`
}

type FaceProfile struct {
	OwnerUserID      string       `json:"owner_user_id"`
	FaceID           string       `json:"face_id"`
	DisplayName      string       `json:"display_name"`
	PrimaryAvatar    string       `json:"primary_avatar"`
	Avatars          []string     `json:"avatars"`
	Embedding        []float64    `json:"embedding"`
	EmbeddingCount   int          `json:"embedding_count"`
	ObservationCount int          `json:"observation_count"`
	CreatedAt        string       `json:"created_at"`
	UpdatedAt        string       `json:"updated_at"`
	LastAssetID      string       `json:"last_asset_id"`
	LastPath         string       `json:"last_path"`
	Members          []FaceMember `json:"members"`
}

type FaceState struct {
	NextID         int                     `json:"next_id"`
	Profiles       map[string]*FaceProfile `json:"profiles"`
	SegmentToFace  map[string]string       `json:"segment_to_face"`
	ManualExcluded map[string]bool         `json:"manual_excluded"`
	HiddenRefs     map[string]string       `json:"hidden_refs"`
	RenameHistory  map[string][]string     `json:"rename_history"`
}

type FaceModelInput struct {
	Path   string
	ScaleX float64
	ScaleY float64
}

func applyFaceRetentionDefaults(cfg *Config) {
	if cfg == nil {
		return
	}
	if cfg.MaxAvatarsPerProfile <= 0 {
		cfg.MaxAvatarsPerProfile = 8
	}
	if cfg.MaxMembersPerProfile <= 0 {
		cfg.MaxMembersPerProfile = 64
	}
	if cfg.MaxVideoFramesPerAsset <= 0 {
		cfg.MaxVideoFramesPerAsset = 30
	}
	if cfg.MinFaceConfidence <= 0 {
		cfg.MinFaceConfidence = 0.5
	}
	if cfg.PruneMemberConfidence < 0 {
		cfg.PruneMemberConfidence = 0
	}
}

var (
	stateMu sync.Mutex
	faceDB  *sql.DB
	state   = FaceState{
		Profiles:       map[string]*FaceProfile{},
		SegmentToFace:  map[string]string{},
		ManualExcluded: map[string]bool{},
		HiddenRefs:     map[string]string{},
		RenameHistory:  map[string][]string{},
	}
)

func main() {
	var configPath string
	flag.StringVar(&configPath, "config", "./configs/config.json", "path to config file")
	flag.Parse()
	cfg, err := loadConfig(configPath)
	if err != nil {
		log.Fatalf("load config failed: %v", err)
	}
	if err := applyModuleConfig(&cfg); err != nil {
		log.Fatalf("load module config failed: %v", err)
	}
	applyGatewayPaths(&cfg)
	if cfg.RequestTimeoutMS <= 0 || strings.TrimSpace(cfg.ProfileDBPath) == "" || strings.TrimSpace(cfg.ListenUnixSocket) == "" ||
		(strings.TrimSpace(cfg.ModelServiceURL) == "" && strings.TrimSpace(cfg.ModelServiceSocket) == "") {
		log.Fatalf("invalid config")
	}
	if cfg.SimilarityThreshold <= 0 {
		cfg.SimilarityThreshold = 0.50
	}
	if cfg.MaxAvatarsPerProfile <= 0 {
		cfg.MaxAvatarsPerProfile = 8
	}
	applyFaceRetentionDefaults(&cfg)
	if err := loadState(cfg.ProfileDBPath); err != nil {
		log.Fatalf("load state failed: %v", err)
	}
	stateMu.Lock()
	retentionChanged := normalizeAllProfilesLocked(cfg)
	stateMu.Unlock()
	if retentionChanged {
		if err := saveState(cfg.ProfileDBPath); err != nil {
			log.Fatalf("persist normalized face state failed: %v", err)
		}
	}
	startHeartbeat(cfg)
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "face-pipeline-module"})
	})
	mux.HandleFunc("/capabilities", func(w http.ResponseWriter, _ *http.Request) { _ = json.NewEncoder(w).Encode(moduleCapabilities(cfg)) })
	mux.HandleFunc("/invoke", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req InvokeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: "invalid json"})
			return
		}
		out, err := handleAction(cfg, strings.TrimSpace(req.Action), moduleInput(req.Input))
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		writeInvoke(w, InvokeResponse{OK: true, Output: out})
	})
	mux.HandleFunc("/enqueue", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req InvokeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: "invalid json"})
			return
		}
		if strings.TrimSpace(req.Action) != "face.pipeline.incremental" {
			writeInvoke(w, InvokeResponse{OK: false, Error: "unsupported action"})
			return
		}
		taskID := fmt.Sprintf("faceq-%d", time.Now().UnixNano())
		in := moduleInput(req.Input)
		out, err := runFacePipeline(cfg, in)
		if err != nil {
			writeInvoke(w, InvokeResponse{OK: false, Error: err.Error()})
			return
		}
		runID := readString(req.Input, "run_id")
		nodeID := readString(req.Input, "node_id")
		if runID != "" && nodeID != "" && strings.TrimSpace(cfg.CompletionCallbackURL) != "" {
			go reportCompletion(cfg, runID, nodeID, true, out, "")
		}
		writeInvoke(w, InvokeResponse{
			OK:     true,
			TaskID: taskID,
			Output: map[string]any{"enqueued": true, "task_id": taskID, "status": "queued"},
		})
	})
	srv := &http.Server{Addr: "", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	sock := strings.TrimSpace(cfg.ListenUnixSocket)
	_ = os.MkdirAll(filepath.Dir(sock), 0o755)
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		log.Fatalf("face-pipeline-module listen unix failed: %v", err)
	}
	log.Printf("face-pipeline-module listen_unix_socket=%s", sock)
	log.Fatal(srv.Serve(ln))
}

func handleAction(cfg Config, action string, input map[string]any) (map[string]any, error) {
	switch action {
	case "face.pipeline.incremental":
		return runFacePipeline(cfg, input)
	case "face.profiles.list":
		return listProfiles(input), nil
	case "face.profiles.get":
		return getProfile(input)
	case "face.profiles.timeline":
		return getProfileTimeline(input)
	case "face.profiles.delete":
		return deleteProfile(cfg, input)
	case "face.profiles.rebuild":
		return rebuildProfiles(cfg)
	case "face.profiles.maintenance":
		return runProfileMaintenance(cfg, input)
	case "face.profiles.rename":
		return renameProfile(cfg, input)
	case "face.profiles.merge":
		return mergeProfiles(cfg, input)
	case "face.observations.delete":
		return deleteObservation(cfg, input)
	case "face.observations.visibility":
		return setObservationVisibility(input)
	case "mm.sync.ingest":
		return runMMSyncIngest(cfg, input)
	case "face.observations.remove_from_cluster":
		return removeFromCluster(cfg, input)
	case "face.observations.move_to_profile":
		return moveObservationToProfile(cfg, input)
	default:
		return nil, fmt.Errorf("unsupported action")
	}
}

func runFacePipeline(cfg Config, input map[string]any) (map[string]any, error) {
	path := readString(input, "path")
	fileID := firstNonEmpty(readString(input, "file_id"), readString(input, "asset_id"))
	ownerUserID := readString(input, "owner_user_id")
	storageBucket := readString(input, "storage_bucket")
	if path == "" {
		return nil, fmt.Errorf("path is required")
	}
	if skipped, reason := shouldSkipVideoFrame(input, cfg); skipped {
		return map[string]any{"file_id": fileID, "path": path, "segments": []any{}, "detected": 0, "pipeline": "face.pipeline.incremental", "skipped": reason}, nil
	}
	if isTrashPath(path) {
		stateMu.Lock()
		changed, err := setRefsVisibilityLocked(ownerUserID, buildInputFileRefs(input, fileID, path), false)
		stateMu.Unlock()
		if err != nil {
			return nil, err
		}
		return map[string]any{"file_id": fileID, "path": path, "segments": []any{}, "detected": 0, "hidden_refs": changed, "pipeline": "face.pipeline.incremental", "skipped": "trash_path"}, nil
	}
	localPath, cleanup, err := materializeFileViaGateway(cfg, path, ownerUserID, storageBucket)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	modelInput, err := prepareFaceModelInput(localPath, cfg.MaxModelInputSide)
	if err != nil {
		return nil, err
	}
	modelOut, err := invokeModelService(cfg, modelInput.Path, fileID)
	if err != nil {
		return nil, fmt.Errorf("face model service path=%s: %w", modelInput.Path, err)
	}
	segments, _ := modelOut["segments"].([]any)
	rescaleSegmentBBoxes(segments, modelInput.ScaleX, modelInput.ScaleY)
	img, _ := loadImage(localPath)
	segments = filterFaceSegments(segments, img, cfg)
	if len(segments) == 0 {
		return map[string]any{"file_id": fileID, "path": path, "segments": []any{}, "detected": 0, "pipeline": "face.pipeline.incremental"}, nil
	}
	now := time.Now().UTC().Format(time.RFC3339)
	enriched := make([]any, 0, len(segments))
	faceIDs := make([]string, 0, len(segments))
	changedProfiles := map[string]*FaceProfile{}
	stateMu.Lock()
	defer stateMu.Unlock()
	fileRefs := buildFileRefs(fileID, path)
	if isVideoFrameInput(input) {
		fileRefs = buildFileRefs(path)
	}
	if refsHiddenLocked(ownerUserID, fileRefs) {
		return map[string]any{"file_id": fileID, "path": path, "segments": []any{}, "detected": 0, "pipeline": "face.pipeline.incremental", "skipped": "hidden_ref"}, nil
	}
	_, _, _, affectedProfiles, err := deleteObservationsForRefsLocked(cfg, ownerUserID, fileRefs, "")
	if err != nil {
		return nil, err
	}
	for _, p := range affectedProfiles {
		changedProfiles[p.FaceID] = p
	}
	for _, segAny := range segments {
		seg, ok := segAny.(map[string]any)
		if !ok {
			continue
		}
		segmentID := readString(seg, "segment_id")
		if state.ManualExcluded[segmentID] {
			continue
		}
		_, _, _, affectedProfiles, err := deleteObservationsForRefsLocked(cfg, ownerUserID, nil, segmentID)
		if err != nil {
			return nil, err
		}
		for _, p := range affectedProfiles {
			changedProfiles[p.FaceID] = p
		}
		vec := readFaceEmbedding(seg)
		if len(vec) == 0 {
			continue
		}
		profile := matchOrCreateProfileLocked(cfg, ownerUserID, vec, fileID, path, now)
		changedProfiles[profile.FaceID] = profile
		attrs, _ := seg["attributes"].(map[string]any)
		if attrs == nil {
			attrs = map[string]any{}
		}
		confidence := toFloat(attrs["confidence"])
		member := FaceMember{
			OwnerUserID: ownerUserID,
			FileID:      fileID,
			Path:        path,
			SegmentID:   segmentID,
			AvatarPath:  "",
			Confidence:  confidence,
			BBox:        asMap(seg["bbox"]),
			Embedding:   vec,
			SeenAt:      now,
		}
		profile.Members = append(profile.Members, member)
		if img != nil {
			avatarFull, avatarRel, err := saveAvatar(cfg, profile.FaceID, segmentID, img, seg["bbox"])
			if err == nil {
				member.AvatarPath = firstNonEmpty(avatarRel, avatarFull)
				attrs["avatar_path"] = member.AvatarPath
				profile.PrimaryAvatar = firstNonEmpty(profile.PrimaryAvatar, avatarRel)
				profile.Avatars = appendAvatar(profile.Avatars, avatarRel, cfg.MaxAvatarsPerProfile)
			}
		}
		profile.Members[len(profile.Members)-1] = member
		normalizeProfileForRetentionLocked(cfg, profile)

		profile.ObservationCount = len(profile.Members)
		profile.LastAssetID = fileID
		profile.LastPath = path
		profile.UpdatedAt = now
		state.SegmentToFace[segmentOwnerKey(ownerUserID, segmentID)] = profile.FaceID
		attrs["face_id"] = profile.FaceID
		attrs["display_name"] = profile.DisplayName
		attrs["profile_observations"] = profile.ObservationCount
		seg["attributes"] = attrs
		enriched = append(enriched, seg)
		faceIDs = append(faceIDs, profile.FaceID)
	}
	toPersist := make([]*FaceProfile, 0, len(changedProfiles))
	for _, p := range changedProfiles {
		normalizeProfileForRetentionLocked(cfg, p)
		toPersist = append(toPersist, p)
	}
	if err := persistProfilesLocked(toPersist...); err != nil {
		return nil, err
	}
	return map[string]any{
		"file_id":       fileID,
		"path":          path,
		"segments":      enriched,
		"detected":      len(enriched),
		"face_ids":      faceIDs,
		"pipeline":      "face.pipeline.incremental",
		"model_ver":     readString(modelOut, "model_version"),
		"model_service": readString(modelOut, "model_service"),
	}, nil
}

func matchOrCreateProfileLocked(cfg Config, ownerUserID string, vec []float64, fileID, path, now string) *FaceProfile {
	var best *FaceProfile
	bestScore := -1.0
	for _, p := range state.Profiles {
		if !profileMatchesOwner(p, ownerUserID) {
			continue
		}
		if len(p.Embedding) == 0 {
			continue
		}
		score := profileSimilarity(vec, p)
		if score > bestScore {
			bestScore = score
			best = p
		}
	}
	if best != nil && bestScore >= cfg.SimilarityThreshold {
		best.UpdatedAt = now
		best.LastAssetID = fileID
		best.LastPath = path
		return best
	}
	state.NextID++
	faceID := fmt.Sprintf("face-%06d", state.NextID)
	profile := &FaceProfile{
		OwnerUserID:      ownerUserID,
		FaceID:           faceID,
		DisplayName:      faceID,
		Embedding:        vec,
		EmbeddingCount:   1,
		ObservationCount: 0,
		CreatedAt:        now,
		UpdatedAt:        now,
		LastAssetID:      fileID,
		LastPath:         path,
		Avatars:          []string{},
		Members:          []FaceMember{},
	}
	state.Profiles[faceID] = profile
	return profile
}

func profileSimilarity(vec []float64, p *FaceProfile) float64 {
	if p == nil {
		return 0
	}
	best := cosine(vec, p.Embedding)
	for _, m := range activeFaceMembers(p.Members) {
		if len(m.Embedding) == 0 {
			continue
		}
		if score := cosine(vec, m.Embedding); score > best {
			best = score
		}
	}
	return best
}

func filterFaceSegments(segments []any, img image.Image, cfg Config) []any {
	type candidate struct {
		segment    any
		bbox       map[string]any
		area       int
		confidence float64
		index      int
	}
	imgArea := 0
	if img != nil {
		imgArea = img.Bounds().Dx() * img.Bounds().Dy()
	}
	candidates := make([]candidate, 0, len(segments))
	for i, segAny := range segments {
		seg, ok := segAny.(map[string]any)
		if !ok {
			continue
		}
		attrs, _ := seg["attributes"].(map[string]any)
		if readBool(attrs, "fallback_detector") {
			continue
		}
		confidence := toFloat(attrs["confidence"])
		if cfg.MinFaceConfidence > 0 && confidence < cfg.MinFaceConfidence {
			continue
		}
		bbox := asMap(seg["bbox"])
		area := maxInt(0, readNumberAsInt(bbox["w"])) * maxInt(0, readNumberAsInt(bbox["h"]))
		if cfg.MinFaceAreaRatio > 0 && imgArea > 0 && float64(area)/float64(imgArea) < cfg.MinFaceAreaRatio {
			continue
		}
		candidates = append(candidates, candidate{segment: segAny, bbox: bbox, area: area, confidence: confidence, index: i})
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].area != candidates[j].area {
			return candidates[i].area > candidates[j].area
		}
		if candidates[i].confidence != candidates[j].confidence {
			return candidates[i].confidence > candidates[j].confidence
		}
		return candidates[i].index < candidates[j].index
	})
	out := make([]any, 0, len(candidates))
	for _, c := range candidates {
		duplicate := false
		for _, keptAny := range out {
			kept, ok := keptAny.(map[string]any)
			if !ok {
				continue
			}
			if faceBBoxIoU(c.bbox, asMap(kept["bbox"])) >= 0.65 {
				duplicate = true
				break
			}
		}
		if duplicate {
			continue
		}
		out = append(out, c.segment)
		if cfg.MaxFacesPerImage > 0 && len(out) >= cfg.MaxFacesPerImage {
			break
		}
	}
	return out
}

func faceBBoxIoU(a, b map[string]any) float64 {
	ax := float64(readNumberAsInt(a["x"]))
	ay := float64(readNumberAsInt(a["y"]))
	aw := float64(readNumberAsInt(a["w"]))
	ah := float64(readNumberAsInt(a["h"]))
	bx := float64(readNumberAsInt(b["x"]))
	by := float64(readNumberAsInt(b["y"]))
	bw := float64(readNumberAsInt(b["w"]))
	bh := float64(readNumberAsInt(b["h"]))
	if aw <= 0 || ah <= 0 || bw <= 0 || bh <= 0 {
		return 0
	}
	ix1 := math.Max(ax, bx)
	iy1 := math.Max(ay, by)
	ix2 := math.Min(ax+aw, bx+bw)
	iy2 := math.Min(ay+ah, by+bh)
	iw := ix2 - ix1
	ih := iy2 - iy1
	if iw <= 0 || ih <= 0 {
		return 0
	}
	intersection := iw * ih
	union := aw*ah + bw*bh - intersection
	if union <= 0 {
		return 0
	}
	return intersection / union
}

func shouldSkipVideoFrame(input map[string]any, cfg Config) (bool, string) {
	if !isVideoFrameInput(input) {
		return false, ""
	}
	ctx := asMap(input["context"])
	if cfg.MaxVideoFramesPerAsset <= 0 {
		return false, ""
	}
	frameIndex := readInt(ctx, "frame_index")
	if frameIndex < 0 {
		return false, ""
	}
	if frameIndex > cfg.MaxVideoFramesPerAsset {
		return true, "video_frame_limit"
	}
	return false, ""
}

func isVideoFrameInput(input map[string]any) bool {
	return readBool(asMap(input["context"]), "from_video")
}

func normalizeAllProfilesLocked(cfg Config) bool {
	changed := false
	for faceID, p := range state.Profiles {
		if p == nil {
			delete(state.Profiles, faceID)
			changed = true
			continue
		}
		if normalizeProfileForRetentionLocked(cfg, p) {
			changed = true
		}
		if p.ObservationCount == 0 {
			delete(state.Profiles, faceID)
			changed = true
		}
	}
	return changed
}

func normalizeProfileForRetentionLocked(cfg Config, p *FaceProfile) bool {
	if p == nil {
		return false
	}
	beforeMembers := len(p.Members)
	beforeAvatars := len(p.Avatars)
	beforePrimary := p.PrimaryAvatar
	beforeEmbeddingCount := p.EmbeddingCount
	beforeEmbedding := append([]float64(nil), p.Embedding...)
	beforeSignature := profileRetentionSignature(p)
	allKnownAvatars := knownProfileAvatars(p)

	members := activeFaceMembers(p.Members)
	filtered := make([]FaceMember, 0, len(members))
	for _, m := range members {
		if cfg.PruneMemberConfidence > 0 && m.Confidence > 0 && m.Confidence < cfg.PruneMemberConfidence {
			delete(state.SegmentToFace, segmentOwnerKey(m.OwnerUserID, m.SegmentID))
			continue
		}
		filtered = append(filtered, m)
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		if hasAvatar(filtered[i]) != hasAvatar(filtered[j]) {
			return hasAvatar(filtered[i])
		}
		if filtered[i].Confidence != filtered[j].Confidence {
			return filtered[i].Confidence > filtered[j].Confidence
		}
		return filtered[i].SeenAt > filtered[j].SeenAt
	})
	if cfg.MaxMembersPerProfile > 0 && len(filtered) > cfg.MaxMembersPerProfile {
		for _, m := range filtered[cfg.MaxMembersPerProfile:] {
			delete(state.SegmentToFace, segmentOwnerKey(m.OwnerUserID, m.SegmentID))
		}
		filtered = filtered[:cfg.MaxMembersPerProfile]
	}
	sort.SliceStable(filtered, func(i, j int) bool { return filtered[i].SeenAt < filtered[j].SeenAt })
	for i := range filtered {
		if strings.TrimSpace(filtered[i].OwnerUserID) == "" {
			filtered[i].OwnerUserID = strings.TrimSpace(p.OwnerUserID)
		}
	}
	p.Members = filtered
	p.ObservationCount = len(filtered)
	recomputeProfileEmbedding(p)

	avatarSeen := map[string]bool{}
	avatars := make([]string, 0, len(p.Avatars))
	if strings.TrimSpace(p.PrimaryAvatar) != "" {
		avatarSeen[p.PrimaryAvatar] = true
		avatars = append(avatars, p.PrimaryAvatar)
	}
	memberAvatars := make([]FaceMember, 0, len(filtered))
	for _, m := range filtered {
		if strings.TrimSpace(m.AvatarPath) != "" {
			memberAvatars = append(memberAvatars, m)
		}
	}
	sort.SliceStable(memberAvatars, func(i, j int) bool {
		if memberAvatars[i].Confidence != memberAvatars[j].Confidence {
			return memberAvatars[i].Confidence > memberAvatars[j].Confidence
		}
		return memberAvatars[i].SeenAt > memberAvatars[j].SeenAt
	})
	for _, m := range memberAvatars {
		if avatarSeen[m.AvatarPath] {
			continue
		}
		avatarSeen[m.AvatarPath] = true
		avatars = append(avatars, m.AvatarPath)
	}
	for _, avatar := range p.Avatars {
		avatar = strings.TrimSpace(avatar)
		if avatar == "" || avatarSeen[avatar] {
			continue
		}
		avatarSeen[avatar] = true
		avatars = append(avatars, avatar)
	}
	if cfg.MaxAvatarsPerProfile > 0 && len(avatars) > cfg.MaxAvatarsPerProfile {
		avatars = avatars[:cfg.MaxAvatarsPerProfile]
	}
	p.Avatars = avatars
	if len(p.Avatars) > 0 {
		p.PrimaryAvatar = p.Avatars[0]
	} else {
		p.PrimaryAvatar = ""
	}
	keptAvatars := map[string]bool{}
	for _, avatar := range p.Avatars {
		keptAvatars[avatar] = true
	}
	for i := range p.Members {
		if strings.TrimSpace(p.Members[i].AvatarPath) != "" && !keptAvatars[p.Members[i].AvatarPath] {
			p.Members[i].AvatarPath = ""
		}
	}
	pruneUnkeptAvatarFiles(cfg, p.FaceID, allKnownAvatars, keptAvatars)
	return beforeMembers != len(p.Members) || beforeAvatars != len(p.Avatars) || beforePrimary != p.PrimaryAvatar || beforeEmbeddingCount != p.EmbeddingCount || !sameFloatSlice(beforeEmbedding, p.Embedding) || beforeSignature != profileRetentionSignature(p)
}

func recomputeProfileEmbedding(p *FaceProfile) {
	if p == nil {
		return
	}
	var sum []float64
	count := 0
	for _, m := range p.Members {
		if len(m.Embedding) == 0 {
			continue
		}
		if len(sum) == 0 {
			sum = make([]float64, len(m.Embedding))
		}
		n := min(len(sum), len(m.Embedding))
		for i := 0; i < n; i++ {
			sum[i] += m.Embedding[i]
		}
		count++
	}
	if count == 0 {
		if p.EmbeddingCount < 0 {
			p.EmbeddingCount = 0
		}
		return
	}
	div := float64(count)
	for i := range sum {
		sum[i] /= div
	}
	p.Embedding = sum
	p.EmbeddingCount = count
}

func sameFloatSlice(a, b []float64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if math.Abs(a[i]-b[i]) > 1e-12 {
			return false
		}
	}
	return true
}

func hasAvatar(m FaceMember) bool {
	return strings.TrimSpace(m.AvatarPath) != ""
}

func knownProfileAvatars(p *FaceProfile) []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			return
		}
		seen[s] = true
		out = append(out, s)
	}
	if p != nil {
		add(p.PrimaryAvatar)
		for _, avatar := range p.Avatars {
			add(avatar)
		}
		for _, m := range p.Members {
			add(m.AvatarPath)
		}
	}
	return out
}

func removeProfileAvatarRefs(p *FaceProfile, removed map[string]bool) bool {
	if p == nil || len(removed) == 0 {
		return false
	}
	changed := false
	if removed[strings.TrimSpace(p.PrimaryAvatar)] {
		p.PrimaryAvatar = ""
		changed = true
	}
	avatars := make([]string, 0, len(p.Avatars))
	for _, avatar := range p.Avatars {
		avatar = strings.TrimSpace(avatar)
		if avatar == "" || removed[avatar] {
			if avatar != "" {
				changed = true
			}
			continue
		}
		avatars = append(avatars, avatar)
	}
	if len(avatars) != len(p.Avatars) {
		changed = true
	}
	p.Avatars = avatars
	for i := range p.Members {
		if removed[strings.TrimSpace(p.Members[i].AvatarPath)] {
			p.Members[i].AvatarPath = ""
			changed = true
		}
	}
	return changed
}

func pruneUnkeptAvatarFiles(cfg Config, faceID string, known []string, kept map[string]bool) {
	root := strings.TrimSpace(cfg.AvatarRoot)
	if root == "" {
		return
	}
	for _, avatar := range known {
		avatar = strings.TrimSpace(avatar)
		if avatar == "" || kept[avatar] {
			continue
		}
		full, ok := avatarPathUnderRoot(root, faceID, avatar)
		if !ok {
			continue
		}
		_ = os.Remove(full)
	}
}

func removeFaceAvatarFile(cfg Config, avatar string) {
	localfs.RemoveWithinRoot(cfg.AvatarRoot, avatar)
}

func avatarPathUnderRoot(root, faceID, avatar string) (string, bool) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", false
	}
	var full string
	if filepath.IsAbs(avatar) {
		full = avatar
	} else {
		full = filepath.Join(rootAbs, filepath.FromSlash(avatar))
	}
	fullAbs, err := filepath.Abs(full)
	if err != nil {
		return "", false
	}
	profileDir := filepath.Join(rootAbs, faceID)
	rel, err := filepath.Rel(profileDir, fullAbs)
	if err != nil || rel == "." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || rel == ".." {
		return "", false
	}
	return fullAbs, true
}

func profileRetentionSignature(p *FaceProfile) string {
	if p == nil {
		return ""
	}
	type row struct {
		SegmentID  string  `json:"segment_id"`
		AvatarPath string  `json:"avatar_path"`
		Confidence float64 `json:"confidence"`
		SeenAt     string  `json:"seen_at"`
	}
	rows := make([]row, 0, len(p.Members))
	for _, m := range p.Members {
		rows = append(rows, row{SegmentID: m.SegmentID, AvatarPath: m.AvatarPath, Confidence: m.Confidence, SeenAt: m.SeenAt})
	}
	raw, _ := json.Marshal(rows)
	return string(raw)
}

func listProfiles(input map[string]any) map[string]any {
	ownerUserID := readOwnerUserID(input)
	limit := readInt(input, "limit")
	if limit <= 0 {
		limit = 50
	}
	offset := readInt(input, "offset")
	if offset < 0 {
		offset = 0
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	items := make([]*FaceProfile, 0, len(state.Profiles))
	for _, p := range state.Profiles {
		if !profileMatchesOwner(p, ownerUserID) {
			continue
		}
		if len(visibleFaceMembers(p.Members)) > 0 {
			items = append(items, p)
		}
	}
	sort.Slice(items, func(i, j int) bool {
		return len(visibleFaceMembers(items[i].Members)) > len(visibleFaceMembers(items[j].Members))
	})
	total := len(items)
	if offset > total {
		offset = total
	}
	end := min(offset+limit, total)
	out := make([]map[string]any, 0, end-offset)
	for _, p := range items[offset:end] {
		vp := visibleProfile(p)
		activeMembers := vp.Members
		out = append(out, map[string]any{
			"owner_user_id":       vp.OwnerUserID,
			"face_id":             vp.FaceID,
			"display_name":        vp.DisplayName,
			"primary_avatar":      vp.PrimaryAvatar,
			"avatars":             vp.Avatars,
			"observation_count":   len(activeMembers),
			"embedding_count":     vp.EmbeddingCount,
			"updated_at":          vp.UpdatedAt,
			"last_asset_id":       vp.LastAssetID,
			"last_path":           vp.LastPath,
			"manual_rename_count": len(state.RenameHistory[vp.FaceID]),
		})
	}
	return map[string]any{"profiles": out, "count": len(out), "total": total, "limit": limit, "offset": offset, "has_more": end < total}
}

func getProfile(input map[string]any) (map[string]any, error) {
	faceID := readString(input, "face_id")
	ownerUserID := readOwnerUserID(input)
	if faceID == "" {
		return nil, fmt.Errorf("face_id required")
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	p, ok := state.Profiles[faceID]
	if !ok || !profileMatchesOwner(p, ownerUserID) {
		return nil, fmt.Errorf("face profile not found")
	}
	return map[string]any{"profile": visibleProfile(p)}, nil
}

func getProfileTimeline(input map[string]any) (map[string]any, error) {
	faceID := readString(input, "face_id")
	ownerUserID := readOwnerUserID(input)
	if faceID == "" {
		return nil, fmt.Errorf("face_id required")
	}
	limit := readInt(input, "limit")
	if limit <= 0 {
		limit = 50
	}
	offset := readInt(input, "offset")
	if offset < 0 {
		offset = 0
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	p, ok := state.Profiles[faceID]
	if !ok || !profileMatchesOwner(p, ownerUserID) {
		return nil, fmt.Errorf("face profile not found")
	}
	items := visibleFaceMembers(p.Members)
	sort.Slice(items, func(i, j int) bool { return items[i].SeenAt > items[j].SeenAt })
	total := len(items)
	if offset > total {
		offset = total
	}
	end := min(offset+limit, total)
	return map[string]any{"face_id": faceID, "timeline": items[offset:end], "count": end - offset, "total": total, "limit": limit, "offset": offset, "has_more": end < total}, nil
}

func renameProfile(cfg Config, input map[string]any) (map[string]any, error) {
	faceID := readString(input, "face_id")
	displayName := readString(input, "display_name")
	ownerUserID := readOwnerUserID(input)
	if faceID == "" || displayName == "" {
		return nil, fmt.Errorf("face_id and display_name required")
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	p, ok := state.Profiles[faceID]
	if !ok || !profileMatchesOwner(p, ownerUserID) {
		return nil, fmt.Errorf("face profile not found")
	}
	old := p.DisplayName
	p.DisplayName = displayName
	p.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	entry := old + " -> " + displayName
	state.RenameHistory[faceID] = append(state.RenameHistory[faceID], entry)
	if err := persistProfilesLocked(p); err != nil {
		return nil, err
	}
	if err := persistRenameLocked(faceID, entry); err != nil {
		return nil, err
	}
	return map[string]any{"face_id": faceID, "display_name": displayName, "updated": true}, nil
}

func mergeProfiles(cfg Config, input map[string]any) (map[string]any, error) {
	sourceFaceID := firstNonEmpty(readString(input, "source_face_id"), readString(input, "from_face_id"))
	targetFaceID := firstNonEmpty(readString(input, "target_face_id"), readString(input, "to_face_id"))
	ownerUserID := readOwnerUserID(input)
	if sourceFaceID == "" || targetFaceID == "" {
		return nil, fmt.Errorf("source_face_id and target_face_id required")
	}
	if sourceFaceID == targetFaceID {
		return map[string]any{"source_face_id": sourceFaceID, "target_face_id": targetFaceID, "merged": false, "reason": "same_profile"}, nil
	}

	stateMu.Lock()
	defer stateMu.Unlock()
	src, ok := state.Profiles[sourceFaceID]
	if !ok || !profileMatchesOwner(src, ownerUserID) {
		return nil, fmt.Errorf("source face profile not found")
	}
	dst, ok := state.Profiles[targetFaceID]
	if !ok || !profileMatchesOwner(dst, ownerUserID) {
		return nil, fmt.Errorf("target face profile not found")
	}
	if strings.TrimSpace(ownerUserID) == "" && strings.TrimSpace(src.OwnerUserID) != "" && strings.TrimSpace(dst.OwnerUserID) != "" && strings.TrimSpace(src.OwnerUserID) != strings.TrimSpace(dst.OwnerUserID) {
		return nil, fmt.Errorf("source and target face profiles belong to different owners")
	}

	beforeTargetMembers := len(dst.Members)
	seenMembers := map[string]bool{}
	mergedSegmentIDs := []string{}
	mergedMembers := make([]FaceMember, 0, len(dst.Members)+len(src.Members))
	addMember := func(m FaceMember) bool {
		if strings.TrimSpace(m.OwnerUserID) == "" {
			m.OwnerUserID = firstNonEmpty(dst.OwnerUserID, src.OwnerUserID)
		}
		key := faceMemberKey(m)
		if key == "" || seenMembers[key] {
			return false
		}
		seenMembers[key] = true
		mergedMembers = append(mergedMembers, m)
		if strings.TrimSpace(m.SegmentID) != "" {
			state.SegmentToFace[segmentOwnerKey(m.OwnerUserID, m.SegmentID)] = targetFaceID
			delete(state.ManualExcluded, m.SegmentID)
			mergedSegmentIDs = append(mergedSegmentIDs, m.SegmentID)
		}
		return true
	}
	for _, m := range dst.Members {
		addMember(m)
	}
	movedMembers := 0
	for _, m := range src.Members {
		if addMember(m) {
			movedMembers++
		}
	}
	dst.Members = mergedMembers

	avatarSeen := map[string]bool{}
	avatars := make([]string, 0, len(dst.Avatars)+len(src.Avatars)+2)
	addAvatar := func(avatar string) {
		avatar = strings.TrimSpace(avatar)
		if avatar == "" || avatarSeen[avatar] {
			return
		}
		avatarSeen[avatar] = true
		avatars = append(avatars, avatar)
	}
	addAvatar(dst.PrimaryAvatar)
	for _, avatar := range dst.Avatars {
		addAvatar(avatar)
	}
	addAvatar(src.PrimaryAvatar)
	for _, avatar := range src.Avatars {
		addAvatar(avatar)
	}
	for _, m := range mergedMembers {
		addAvatar(m.AvatarPath)
	}
	dst.Avatars = avatars
	if strings.TrimSpace(dst.PrimaryAvatar) == "" && len(dst.Avatars) > 0 {
		dst.PrimaryAvatar = dst.Avatars[0]
	}
	if strings.TrimSpace(dst.DisplayName) == "" && strings.TrimSpace(src.DisplayName) != "" {
		dst.DisplayName = src.DisplayName
	}
	sort.SliceStable(dst.Members, func(i, j int) bool { return dst.Members[i].SeenAt < dst.Members[j].SeenAt })
	dst.ObservationCount = len(activeFaceMembers(dst.Members))
	if strings.TrimSpace(dst.OwnerUserID) == "" {
		dst.OwnerUserID = src.OwnerUserID
	}
	recomputeProfileEmbedding(dst)
	updateProfileLastSeenLocked(dst)
	dst.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	for _, m := range src.Members {
		if strings.TrimSpace(m.SegmentID) != "" {
			state.SegmentToFace[segmentOwnerKey(m.OwnerUserID, m.SegmentID)] = targetFaceID
			delete(state.ManualExcluded, m.SegmentID)
		}
	}
	delete(state.Profiles, sourceFaceID)
	if entries := state.RenameHistory[sourceFaceID]; len(entries) > 0 {
		state.RenameHistory[targetFaceID] = append(state.RenameHistory[targetFaceID], entries...)
		delete(state.RenameHistory, sourceFaceID)
	}
	if err := persistProfileMergeLocked(dst, sourceFaceID, mergedSegmentIDs); err != nil {
		return nil, err
	}
	return map[string]any{
		"source_face_id":        sourceFaceID,
		"target_face_id":        targetFaceID,
		"merged":                true,
		"moved_members":         movedMembers,
		"target_members_before": beforeTargetMembers,
		"target_observations":   dst.ObservationCount,
		"profile":               visibleProfile(dst),
	}, nil
}

func removeFromCluster(cfg Config, input map[string]any) (map[string]any, error) {
	segmentID := readString(input, "segment_id")
	ownerUserID := readOwnerUserID(input)
	if segmentID == "" {
		return nil, fmt.Errorf("segment_id required")
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	faceID := lookupSegmentFaceLocked(ownerUserID, segmentID)
	if faceID == "" {
		return nil, fmt.Errorf("segment not in any face profile")
	}
	p, ok := state.Profiles[faceID]
	if !ok || !profileMatchesOwner(p, ownerUserID) {
		return nil, fmt.Errorf("face profile not found")
	}
	nextMembers := make([]FaceMember, 0, len(p.Members))
	removed := 0
	for _, m := range p.Members {
		if m.SegmentID == segmentID {
			removed++
			continue
		}
		nextMembers = append(nextMembers, m)
	}
	p.Members = nextMembers
	if removed > 0 && p.ObservationCount >= removed {
		p.ObservationCount -= removed
	}
	delete(state.SegmentToFace, segmentOwnerKey(ownerUserID, segmentID))
	state.ManualExcluded[segmentID] = true
	deletedEmpty := p.ObservationCount == 0
	if p.ObservationCount == 0 {
		delete(state.Profiles, faceID)
	}
	if deletedEmpty {
		if err := deleteProfilesLocked(faceID); err != nil {
			return nil, err
		}
	} else if err := persistProfilesLocked(p); err != nil {
		return nil, err
	}
	if err := persistManualExcludedLocked(segmentID); err != nil {
		return nil, err
	}
	return map[string]any{"segment_id": segmentID, "removed": removed, "face_id": faceID, "deleted_empty_profile": deletedEmpty}, nil
}

func moveObservationToProfile(cfg Config, input map[string]any) (map[string]any, error) {
	segmentID := readString(input, "segment_id")
	targetFaceID := readString(input, "target_face_id")
	ownerUserID := readOwnerUserID(input)
	if segmentID == "" || targetFaceID == "" {
		return nil, fmt.Errorf("segment_id and target_face_id required")
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	sourceFaceID := lookupSegmentFaceLocked(ownerUserID, segmentID)
	if sourceFaceID == "" {
		return nil, fmt.Errorf("segment not in any face profile")
	}
	src, ok := state.Profiles[sourceFaceID]
	if !ok || !profileMatchesOwner(src, ownerUserID) {
		return nil, fmt.Errorf("source face profile not found")
	}
	dst, ok := state.Profiles[targetFaceID]
	if !ok || !profileMatchesOwner(dst, ownerUserID) {
		return nil, fmt.Errorf("target face profile not found")
	}
	if sourceFaceID == targetFaceID {
		return map[string]any{"segment_id": segmentID, "source_face_id": sourceFaceID, "target_face_id": targetFaceID, "moved": false, "reason": "same_profile"}, nil
	}
	var movedMember *FaceMember
	nextMembers := make([]FaceMember, 0, len(src.Members))
	for _, m := range src.Members {
		if m.SegmentID == segmentID && movedMember == nil {
			cp := m
			movedMember = &cp
			continue
		}
		nextMembers = append(nextMembers, m)
	}
	if movedMember == nil {
		return nil, fmt.Errorf("segment not found in source profile")
	}
	src.Members = nextMembers
	src.ObservationCount = len(src.Members)
	src.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	dst.Members = append(dst.Members, *movedMember)
	normalizeProfileForRetentionLocked(cfg, dst)
	dst.ObservationCount = len(dst.Members)
	dst.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	state.SegmentToFace[segmentOwnerKey(ownerUserID, segmentID)] = targetFaceID
	delete(state.ManualExcluded, segmentID)
	deletedEmpty := false
	if src.ObservationCount == 0 {
		delete(state.Profiles, sourceFaceID)
		deletedEmpty = true
	}
	if deletedEmpty {
		if err := deleteProfilesLocked(sourceFaceID); err != nil {
			return nil, err
		}
	} else if err := persistProfilesLocked(src); err != nil {
		return nil, err
	}
	if err := persistProfilesLocked(dst); err != nil {
		return nil, err
	}
	if err := deleteManualExcludedLocked(segmentID); err != nil {
		return nil, err
	}
	return map[string]any{
		"segment_id":             segmentID,
		"source_face_id":         sourceFaceID,
		"target_face_id":         targetFaceID,
		"moved":                  true,
		"deleted_source_profile": deletedEmpty,
		"target_observations":    dst.ObservationCount,
	}, nil
}

func deleteObservation(cfg Config, input map[string]any) (map[string]any, error) {
	fileID := readString(input, "file_id")
	filePath := readString(input, "path")
	segmentID := readString(input, "segment_id")
	ownerUserID := readOwnerUserID(input)
	stateMu.Lock()
	defer stateMu.Unlock()
	refs := buildInputFileRefs(input, fileID, filePath)
	deleted, affected, deletedEmpty, _, err := deleteObservationsForRefsLocked(cfg, ownerUserID, refs, segmentID)
	if err != nil {
		return nil, err
	}
	return map[string]any{"deleted_observations": deleted, "affected_profiles": affected, "deleted_empty_profiles": deletedEmpty}, nil
}

func setObservationVisibility(input map[string]any) (map[string]any, error) {
	fileID := readString(input, "file_id")
	filePath := readString(input, "path")
	ownerUserID := readOwnerUserID(input)
	visible := readBool(input, "visible")
	stateMu.Lock()
	defer stateMu.Unlock()
	changed, err := setRefsVisibilityLocked(ownerUserID, buildInputFileRefs(input, fileID, filePath), visible)
	if err != nil {
		return nil, err
	}
	return map[string]any{"visible": visible, "changed_refs": changed}, nil
}

func deleteObservationsForRefsLocked(cfg Config, ownerUserID string, fileRefs map[string]bool, segmentID string) (int, []string, int, []*FaceProfile, error) {
	deleted := 0
	affected := map[string]bool{}
	removedAvatars := map[string]bool{}
	hiddenChanged := clearHiddenRefsLocked(ownerUserID, fileRefs)
	for faceID, p := range state.Profiles {
		if !profileMatchesOwner(p, ownerUserID) {
			continue
		}
		nextMembers := make([]FaceMember, 0, len(p.Members))
		for _, m := range p.Members {
			if !faceMemberMatchesOwner(m, ownerUserID) {
				nextMembers = append(nextMembers, m)
				continue
			}
			matchFile := len(fileRefs) > 0 && (fileRefs[normalizeRef(m.FileID)] || fileRefs[normalizeRef(m.Path)])
			matchSeg := segmentID != "" && m.SegmentID == segmentID
			if matchFile || matchSeg {
				deleted++
				affected[faceID] = true
				delete(state.SegmentToFace, segmentOwnerKey(m.OwnerUserID, m.SegmentID))
				if strings.TrimSpace(m.AvatarPath) != "" {
					removedAvatars[m.AvatarPath] = true
				}
				continue
			}
			nextMembers = append(nextMembers, m)
		}
		p.Members = nextMembers
		p.ObservationCount = len(nextMembers)
	}

	deletedEmpty := 0
	deletedProfileIDs := []string{}
	remainingAffected := []*FaceProfile{}
	for faceID, p := range state.Profiles {
		if !profileMatchesOwner(p, ownerUserID) {
			continue
		}
		if p.ObservationCount == 0 {
			deletedEmpty++
			deletedProfileIDs = append(deletedProfileIDs, faceID)
			for _, avatar := range knownProfileAvatars(p) {
				removedAvatars[avatar] = true
			}
			delete(state.Profiles, faceID)
		} else if affected[faceID] {
			p.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			removeProfileAvatarRefs(p, removedAvatars)
			normalizeProfileForRetentionLocked(cfg, p)
			remainingAffected = append(remainingAffected, p)
		}
	}
	if len(deletedProfileIDs) > 0 {
		if err := deleteProfilesLocked(deletedProfileIDs...); err != nil {
			return 0, nil, 0, nil, err
		}
	}
	if len(remainingAffected) > 0 {
		if err := persistProfilesLocked(remainingAffected...); err != nil {
			return 0, nil, 0, nil, err
		}
	}
	if faceDB != nil && segmentID != "" {
		if _, err := faceDB.Exec(`DELETE FROM face_members WHERE segment_id=? AND (?='' OR owner_user_id=?)`, segmentID, strings.TrimSpace(ownerUserID), strings.TrimSpace(ownerUserID)); err != nil {
			return 0, nil, 0, nil, err
		}
	}
	if faceDB != nil && len(fileRefs) > 0 {
		for ref := range fileRefs {
			if _, err := faceDB.Exec(`DELETE FROM face_members WHERE (file_id=? OR path=?) AND (?='' OR owner_user_id=?)`, ref, ref, strings.TrimSpace(ownerUserID), strings.TrimSpace(ownerUserID)); err != nil {
				return 0, nil, 0, nil, err
			}
		}
	}
	if deleted > 0 {
		if err := persistNextIDLocked(); err != nil {
			return 0, nil, 0, nil, err
		}
	}
	if hiddenChanged {
		if err := persistHiddenRefsLocked(); err != nil {
			return 0, nil, 0, nil, err
		}
	}
	for avatar := range removedAvatars {
		removeFaceAvatarFile(cfg, avatar)
	}
	ids := make([]string, 0, len(affected))
	for id := range affected {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return deleted, ids, deletedEmpty, remainingAffected, nil
}

func buildFileRefs(values ...string) map[string]bool {
	refs := map[string]bool{}
	for _, value := range values {
		ref := normalizeRef(value)
		if ref != "" {
			refs[ref] = true
		}
	}
	return refs
}

func buildInputFileRefs(input map[string]any, values ...string) map[string]bool {
	refs := buildFileRefs(values...)
	for _, ref := range readStringList(input, "file_refs") {
		normalized := normalizeRef(ref)
		if normalized != "" {
			refs[normalized] = true
		}
	}
	return refs
}

func activeFaceMembers(members []FaceMember) []FaceMember {
	out := make([]FaceMember, 0, len(members))
	seen := map[string]bool{}
	for _, m := range members {
		if isTrashPath(m.Path) || isTrashPath(m.FileID) {
			continue
		}
		key := faceMemberKey(m)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, m)
	}
	return out
}

func visibleFaceMembers(members []FaceMember) []FaceMember {
	active := activeFaceMembers(members)
	out := make([]FaceMember, 0, len(active))
	for _, m := range active {
		if faceMemberHidden(m) {
			continue
		}
		out = append(out, m)
	}
	return out
}

func visibleProfile(p *FaceProfile) *FaceProfile {
	if p == nil {
		return nil
	}
	cp := *p
	cp.Members = visibleFaceMembers(p.Members)
	cp.ObservationCount = len(cp.Members)
	avatars := make([]string, 0, len(cp.Members))
	seen := map[string]bool{}
	for _, m := range cp.Members {
		avatar := strings.TrimSpace(m.AvatarPath)
		if avatar == "" || seen[avatar] {
			continue
		}
		seen[avatar] = true
		avatars = append(avatars, avatar)
	}
	cp.Avatars = avatars
	cp.PrimaryAvatar = ""
	if len(avatars) > 0 {
		cp.PrimaryAvatar = avatars[0]
	}
	if len(cp.Members) > 0 {
		last := cp.Members[len(cp.Members)-1]
		cp.LastAssetID = last.FileID
		cp.LastPath = last.Path
	} else {
		cp.LastAssetID = ""
		cp.LastPath = ""
	}
	return &cp
}

func updateProfileLastSeenLocked(p *FaceProfile) {
	if p == nil {
		return
	}
	members := activeFaceMembers(p.Members)
	sort.SliceStable(members, func(i, j int) bool { return members[i].SeenAt < members[j].SeenAt })
	if len(members) == 0 {
		p.LastAssetID = ""
		p.LastPath = ""
		return
	}
	last := members[len(members)-1]
	p.LastAssetID = last.FileID
	p.LastPath = last.Path
}

func faceMemberKey(m FaceMember) string {
	owner := normalizeRef(m.OwnerUserID)
	fileID := normalizeRef(m.FileID)
	memberPath := normalizeRef(m.Path)
	if memberPath != "" {
		return owner + ":path:" + memberPath
	}
	if fileID != "" {
		return owner + ":file:" + fileID
	}
	if strings.TrimSpace(m.SegmentID) != "" {
		return owner + ":segment:" + strings.TrimSpace(m.SegmentID)
	}
	bbox := mustJSON(m.BBox)
	return owner + ":bbox:" + bbox
}

func hiddenRefKey(ownerUserID, ref string) string {
	ownerUserID = strings.TrimSpace(ownerUserID)
	ref = normalizeRef(ref)
	if ref == "" {
		return ""
	}
	return ownerUserID + "\x00" + ref
}

func splitHiddenRefKey(key string) (string, string, bool) {
	parts := strings.SplitN(key, "\x00", 2)
	if len(parts) != 2 || normalizeRef(parts[1]) == "" {
		return "", "", false
	}
	return strings.TrimSpace(parts[0]), normalizeRef(parts[1]), true
}

func faceMemberHidden(m FaceMember) bool {
	return refsHiddenLocked(m.OwnerUserID, buildFileRefs(m.FileID, m.Path))
}

func refsHiddenLocked(ownerUserID string, refs map[string]bool) bool {
	if len(refs) == 0 || len(state.HiddenRefs) == 0 {
		return false
	}
	for ref := range refs {
		if state.HiddenRefs[hiddenRefKey(ownerUserID, ref)] != "" {
			return true
		}
		if strings.TrimSpace(ownerUserID) != "" && state.HiddenRefs[hiddenRefKey("", ref)] != "" {
			return true
		}
	}
	return false
}

func clearHiddenRefsLocked(ownerUserID string, refs map[string]bool) bool {
	if len(refs) == 0 || len(state.HiddenRefs) == 0 {
		return false
	}
	changed := false
	for ref := range refs {
		for _, key := range []string{hiddenRefKey(ownerUserID, ref), hiddenRefKey("", ref)} {
			if key == "" {
				continue
			}
			if _, ok := state.HiddenRefs[key]; ok {
				delete(state.HiddenRefs, key)
				changed = true
			}
		}
	}
	return changed
}

func setRefsVisibilityLocked(ownerUserID string, refs map[string]bool, visible bool) (int, error) {
	if len(refs) == 0 {
		return 0, nil
	}
	if state.HiddenRefs == nil {
		state.HiddenRefs = map[string]string{}
	}
	changed := 0
	now := time.Now().UTC().Format(time.RFC3339)
	for ref := range refs {
		key := hiddenRefKey(ownerUserID, ref)
		if key == "" {
			continue
		}
		if visible {
			if _, ok := state.HiddenRefs[key]; ok {
				delete(state.HiddenRefs, key)
				changed++
			}
			continue
		}
		if state.HiddenRefs[key] == "" {
			changed++
		}
		state.HiddenRefs[key] = now
	}
	if changed == 0 {
		return 0, nil
	}
	return changed, persistHiddenRefsLocked()
}

func readOwnerUserID(input map[string]any) string {
	return firstNonEmpty(readString(input, "owner_user_id"), readString(input, "requester_user_id"))
}

func profileMatchesOwner(p *FaceProfile, ownerUserID string) bool {
	ownerUserID = strings.TrimSpace(ownerUserID)
	if ownerUserID == "" {
		return true
	}
	if p == nil {
		return false
	}
	return strings.TrimSpace(p.OwnerUserID) == ownerUserID
}

func faceMemberMatchesOwner(m FaceMember, ownerUserID string) bool {
	ownerUserID = strings.TrimSpace(ownerUserID)
	return ownerUserID == "" || strings.TrimSpace(m.OwnerUserID) == ownerUserID
}

func segmentOwnerKey(ownerUserID, segmentID string) string {
	segmentID = strings.TrimSpace(segmentID)
	if segmentID == "" {
		return ""
	}
	ownerUserID = strings.TrimSpace(ownerUserID)
	if ownerUserID == "" {
		return segmentID
	}
	return ownerUserID + "\x00" + segmentID
}

func lookupSegmentFaceLocked(ownerUserID, segmentID string) string {
	if faceID := state.SegmentToFace[segmentOwnerKey(ownerUserID, segmentID)]; faceID != "" {
		return faceID
	}
	if strings.TrimSpace(ownerUserID) == "" {
		return state.SegmentToFace[strings.TrimSpace(segmentID)]
	}
	return ""
}

func normalizeRef(value string) string {
	return strings.Trim(strings.TrimSpace(strings.ReplaceAll(value, "\\", "/")), "/")
}

func isTrashPath(value string) bool {
	for _, part := range strings.Split(normalizeRef(value), "/") {
		if part == ".trash" {
			return true
		}
	}
	return false
}

func deleteProfile(cfg Config, input map[string]any) (map[string]any, error) {
	faceID := readString(input, "face_id")
	ownerUserID := readOwnerUserID(input)
	if faceID == "" {
		return nil, fmt.Errorf("face_id required")
	}
	stateMu.Lock()
	defer stateMu.Unlock()
	p, ok := state.Profiles[faceID]
	if !ok || !profileMatchesOwner(p, ownerUserID) {
		return nil, fmt.Errorf("face profile not found")
	}
	for _, m := range p.Members {
		delete(state.SegmentToFace, segmentOwnerKey(m.OwnerUserID, m.SegmentID))
	}
	for _, avatar := range knownProfileAvatars(p) {
		removeFaceAvatarFile(cfg, avatar)
	}
	n := p.ObservationCount
	delete(state.Profiles, faceID)
	if err := deleteProfilesLocked(faceID); err != nil {
		return nil, err
	}
	return map[string]any{"face_id": faceID, "deleted": true, "deleted_observations": n}, nil
}

func rebuildProfiles(cfg Config) (map[string]any, error) {
	stateMu.Lock()
	defer stateMu.Unlock()
	for _, p := range state.Profiles {
		sort.Slice(p.Members, func(i, j int) bool { return p.Members[i].SeenAt > p.Members[j].SeenAt })
		p.ObservationCount = len(p.Members)
		if p.DisplayName == "" {
			p.DisplayName = p.FaceID
		}
	}
	if err := saveState(cfg.ProfileDBPath); err != nil {
		return nil, err
	}
	return map[string]any{"profiles": len(state.Profiles), "mode": "state_reindex"}, nil
}

func runMMSyncIngest(cfg Config, input map[string]any) (map[string]any, error) {
	path := readString(input, "path")
	fileID := firstNonEmpty(readString(input, "file_id"), readString(input, "asset_id"))
	ownerUserID := readOwnerUserID(input)
	op := strings.ToLower(readString(input, "op"))
	if op != "delete" {
		return map[string]any{
			"service":     "mm_sync",
			"action":      "mm.sync.ingest",
			"accepted":    true,
			"processed":   false,
			"skip_reason": "non-delete operation",
			"file_id":     fileID,
			"path":        path,
		}, nil
	}
	out, err := deleteObservation(cfg, map[string]any{
		"file_id":       fileID,
		"path":          path,
		"owner_user_id": ownerUserID,
	})
	if err != nil {
		return nil, err
	}
	out["service"] = "mm_sync"
	out["action"] = "mm.sync.ingest"
	out["accepted"] = true
	out["processed"] = true
	out["file_id"] = fileID
	out["path"] = path
	return out, nil
}

func runProfileMaintenance(cfg Config, input map[string]any) (map[string]any, error) {
	result, err := sqlitemaint.Run(context.Background(), faceDB, sqliteStatePath(cfg.ProfileDBPath), sqlitemaint.Options{
		Mode:                   readString(input, "mode"),
		WALThresholdBytes:      int64(readInt(input, "wal_threshold_bytes")),
		ReclaimThresholdBytes:  int64(readInt(input, "reclaim_threshold_bytes")),
		FreelistRatioThreshold: toFloat(input["freelist_ratio_threshold"]),
		ForceCheckpoint:        readBool(input, "force_checkpoint"),
		ForceVacuum:            readBool(input, "force_vacuum"),
	})
	if err != nil {
		return nil, err
	}
	return result.Map(), nil
}

func moduleCapabilities(cfg Config) map[string]any {
	return map[string]any{
		"ok":             true,
		"schema_version": cfg.SchemaVersion,
		"module_id":      "face-pipeline-module",
		"module_kind":    "face",
		"ttl_sec":        cfg.HeartbeatTTLSeconds,
		"capabilities": []string{
			"face.pipeline.incremental", "face.profiles.list", "face.profiles.get", "face.profiles.timeline",
			"face.observations.delete", "face.observations.visibility", "face.profiles.delete", "face.profiles.rebuild", "face.profiles.rename", "face.profiles.merge",
			"face.profiles.maintenance", "face.observations.remove_from_cluster", "face.observations.move_to_profile",
			"mm.sync.ingest",
		},
		"services": []map[string]any{
			{"service": "face", "action": "face.pipeline.incremental", "input_schema": "mm.pipeline.incremental.v1", "output_schema": "mm.pipeline.output.v1"},
			{"service": "mm_sync", "action": "mm.sync.ingest", "input_schema": "mm.sync.ingest.v1", "output_schema": "mm.sync.ingest.output.v1"},
			{"service": "face", "action": "face.profiles.maintenance", "input_schema": "sqlite.maintenance.v1", "output_schema": "sqlite.maintenance.output.v1"},
		},
		"delivery": []string{"invoke", "enqueue"},
	}
}

func invokeModelService(cfg Config, path, fileID string) (map[string]any, error) {
	body := map[string]any{"action": "face.model.detect_embed", "input": map[string]any{"path": path, "file_id": fileID}}
	raw, _ := json.Marshal(body)

	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	targetURL := strings.TrimSpace(cfg.ModelServiceURL)
	if sock := strings.TrimSpace(cfg.ModelServiceSocket); sock != "" {
		targetURL = "http://unix/invoke"
		tr := &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sock)
			},
		}
		client.Transport = tr
	}
	if targetURL == "" {
		return nil, fmt.Errorf("face model service url/socket is empty")
	}
	req, err := http.NewRequest(http.MethodPost, targetURL, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var result InvokeResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}
	if !result.OK {
		return nil, fmt.Errorf("face model service error: %s", result.Error)
	}
	return result.Output, nil
}

func startHeartbeat(cfg Config) {
	if strings.TrimSpace(cfg.NATSURL) == "" {
		return
	}
	nc, err := nats.Connect(cfg.NATSURL)
	if err != nil {
		log.Printf("heartbeat nats connect failed: %v", err)
		return
	}
	go func() {
		ticker := time.NewTicker(time.Duration(cfg.HeartbeatIntervalSec) * time.Second)
		defer ticker.Stop()
		defer nc.Drain()
		send := func() {
			payload := map[string]any{
				"module_id":      "face-pipeline-module",
				"module_kind":    "face",
				"base_url":       "",
				"socket_path":    cfg.ListenUnixSocket,
				"timeout_ms":     cfg.RequestTimeoutMS,
				"schema_version": cfg.SchemaVersion,
				"ttl_seconds":    cfg.HeartbeatTTLSeconds,
				"capabilities":   moduleCapabilities(cfg)["capabilities"],
				"services_hash":  stablePayloadHash(moduleCapabilities(cfg)["capabilities"]),
			}
			raw, _ := json.Marshal(payload)
			_ = nc.Publish(cfg.HeartbeatSubject, raw)
		}
		send()
		for range ticker.C {
			send()
		}
	}()
}

func stablePayloadHash(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	sum := sha1.Sum(raw)
	return hex.EncodeToString(sum[:])
}

func sqliteStatePath(path string) string {
	p := strings.TrimSpace(path)
	if p == "" {
		return p
	}
	ext := filepath.Ext(p)
	if strings.EqualFold(ext, ".sqlite") || strings.EqualFold(ext, ".sqlite3") {
		return p
	}
	if ext == "" {
		return p + ".sqlite"
	}
	return strings.TrimSuffix(p, ext) + ".sqlite"
}

func loadState(path string) error {
	dbPath := sqliteStatePath(path)
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`); err != nil {
		_ = db.Close()
		return err
	}
	if err := initFaceDB(db); err != nil {
		_ = db.Close()
		return err
	}
	faceDB = db
	return loadStateFromDB(db)
}

func saveState(path string) error {
	return persistAllStateLocked()
}

func initFaceDB(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS face_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS face_profiles (
			face_id TEXT PRIMARY KEY,
			owner_user_id TEXT NOT NULL DEFAULT '',
			display_name TEXT NOT NULL,
			primary_avatar TEXT NOT NULL DEFAULT '',
			avatars_json TEXT NOT NULL DEFAULT '[]',
			embedding_json TEXT NOT NULL DEFAULT '[]',
			embedding_count INTEGER NOT NULL DEFAULT 0,
			observation_count INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL DEFAULT '',
			last_asset_id TEXT NOT NULL DEFAULT '',
			last_path TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE TABLE IF NOT EXISTS face_members (
			segment_id TEXT PRIMARY KEY,
			face_id TEXT NOT NULL,
			owner_user_id TEXT NOT NULL DEFAULT '',
			file_id TEXT NOT NULL DEFAULT '',
			path TEXT NOT NULL DEFAULT '',
			avatar_path TEXT NOT NULL DEFAULT '',
			confidence REAL NOT NULL DEFAULT 0,
			bbox_json TEXT NOT NULL DEFAULT '{}',
			embedding_json TEXT NOT NULL DEFAULT '[]',
			seen_at TEXT NOT NULL DEFAULT '',
			FOREIGN KEY(face_id) REFERENCES face_profiles(face_id) ON DELETE CASCADE
		)`,
		`ALTER TABLE face_profiles ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE face_members ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE face_members ADD COLUMN embedding_json TEXT NOT NULL DEFAULT '[]'`,
		`CREATE INDEX IF NOT EXISTS idx_face_profiles_owner ON face_profiles(owner_user_id)`,
		`CREATE INDEX IF NOT EXISTS idx_face_members_owner ON face_members(owner_user_id)`,
		`CREATE INDEX IF NOT EXISTS idx_face_members_face_seen ON face_members(face_id, seen_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_face_members_file_id ON face_members(file_id)`,
		`CREATE INDEX IF NOT EXISTS idx_face_members_path ON face_members(path)`,
		`CREATE TABLE IF NOT EXISTS face_hidden_refs (
			owner_user_id TEXT NOT NULL DEFAULT '',
			ref TEXT NOT NULL,
			hidden_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY(owner_user_id, ref)
		)`,
		`CREATE TABLE IF NOT EXISTS face_manual_excluded (segment_id TEXT PRIMARY KEY)`,
		`CREATE TABLE IF NOT EXISTS face_rename_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			face_id TEXT NOT NULL,
			entry TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			if strings.Contains(err.Error(), "duplicate column name") {
				continue
			}
			return err
		}
	}
	return nil
}

func loadStateFromDB(db *sql.DB) error {
	nextID := 0
	_ = db.QueryRow(`SELECT value FROM face_meta WHERE key='next_id'`).Scan(&nextID)
	next := FaceState{
		NextID:         nextID,
		Profiles:       map[string]*FaceProfile{},
		SegmentToFace:  map[string]string{},
		ManualExcluded: map[string]bool{},
		HiddenRefs:     map[string]string{},
		RenameHistory:  map[string][]string{},
	}
	rows, err := db.Query(`SELECT face_id, owner_user_id, display_name, primary_avatar, avatars_json, embedding_json, embedding_count, observation_count, created_at, updated_at, last_asset_id, last_path FROM face_profiles`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		p := &FaceProfile{}
		var avatarsJSON, embeddingJSON string
		if err := rows.Scan(&p.FaceID, &p.OwnerUserID, &p.DisplayName, &p.PrimaryAvatar, &avatarsJSON, &embeddingJSON, &p.EmbeddingCount, &p.ObservationCount, &p.CreatedAt, &p.UpdatedAt, &p.LastAssetID, &p.LastPath); err != nil {
			return err
		}
		_ = json.Unmarshal([]byte(avatarsJSON), &p.Avatars)
		_ = json.Unmarshal([]byte(embeddingJSON), &p.Embedding)
		if p.Avatars == nil {
			p.Avatars = []string{}
		}
		next.Profiles[p.FaceID] = p
	}
	if err := rows.Err(); err != nil {
		return err
	}
	memberRows, err := db.Query(`SELECT face_id, owner_user_id, file_id, path, segment_id, avatar_path, confidence, bbox_json, embedding_json, seen_at FROM face_members ORDER BY seen_at ASC`)
	if err != nil {
		return err
	}
	defer memberRows.Close()
	for memberRows.Next() {
		var faceID, bboxJSON, embeddingJSON string
		m := FaceMember{}
		if err := memberRows.Scan(&faceID, &m.OwnerUserID, &m.FileID, &m.Path, &m.SegmentID, &m.AvatarPath, &m.Confidence, &bboxJSON, &embeddingJSON, &m.SeenAt); err != nil {
			return err
		}
		_ = json.Unmarshal([]byte(bboxJSON), &m.BBox)
		_ = json.Unmarshal([]byte(embeddingJSON), &m.Embedding)
		if m.BBox == nil {
			m.BBox = map[string]any{}
		}
		if p := next.Profiles[faceID]; p != nil {
			if strings.TrimSpace(m.OwnerUserID) == "" {
				m.OwnerUserID = strings.TrimSpace(p.OwnerUserID)
			}
			p.Members = append(p.Members, m)
			next.SegmentToFace[segmentOwnerKey(m.OwnerUserID, m.SegmentID)] = faceID
		}
	}
	if err := memberRows.Err(); err != nil {
		return err
	}
	exRows, err := db.Query(`SELECT segment_id FROM face_manual_excluded`)
	if err != nil {
		return err
	}
	defer exRows.Close()
	for exRows.Next() {
		var segmentID string
		if err := exRows.Scan(&segmentID); err != nil {
			return err
		}
		next.ManualExcluded[segmentID] = true
	}
	if err := exRows.Err(); err != nil {
		return err
	}
	hiddenRows, err := db.Query(`SELECT owner_user_id, ref, hidden_at FROM face_hidden_refs`)
	if err != nil {
		return err
	}
	defer hiddenRows.Close()
	for hiddenRows.Next() {
		var ownerUserID, ref, hiddenAt string
		if err := hiddenRows.Scan(&ownerUserID, &ref, &hiddenAt); err != nil {
			return err
		}
		if key := hiddenRefKey(ownerUserID, ref); key != "" {
			next.HiddenRefs[key] = hiddenAt
		}
	}
	if err := hiddenRows.Err(); err != nil {
		return err
	}
	rhRows, err := db.Query(`SELECT face_id, entry FROM face_rename_history ORDER BY id ASC`)
	if err != nil {
		return err
	}
	defer rhRows.Close()
	for rhRows.Next() {
		var faceID, entry string
		if err := rhRows.Scan(&faceID, &entry); err != nil {
			return err
		}
		next.RenameHistory[faceID] = append(next.RenameHistory[faceID], entry)
	}
	if err := rhRows.Err(); err != nil {
		return err
	}
	state = next
	return nil
}

func persistAllStateLocked() error {
	if faceDB == nil {
		return nil
	}
	tx, err := faceDB.Begin()
	if err != nil {
		return err
	}
	if err := replaceAllStateTx(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

func replaceAllStateTx(tx *sql.Tx) error {
	for _, stmt := range []string{
		`DELETE FROM face_rename_history`,
		`DELETE FROM face_manual_excluded`,
		`DELETE FROM face_hidden_refs`,
		`DELETE FROM face_members`,
		`DELETE FROM face_profiles`,
		`DELETE FROM face_meta`,
	} {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`INSERT INTO face_meta(key, value) VALUES('next_id', ?)`, fmt.Sprintf("%d", state.NextID)); err != nil {
		return err
	}
	for _, p := range state.Profiles {
		if err := upsertProfileTx(tx, p); err != nil {
			return err
		}
	}
	for segmentID := range state.ManualExcluded {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO face_manual_excluded(segment_id) VALUES(?)`, segmentID); err != nil {
			return err
		}
	}
	for key, hiddenAt := range state.HiddenRefs {
		ownerUserID, ref, ok := splitHiddenRefKey(key)
		if !ok {
			continue
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO face_hidden_refs(owner_user_id, ref, hidden_at) VALUES(?, ?, ?)`, ownerUserID, ref, hiddenAt); err != nil {
			return err
		}
	}
	for faceID, entries := range state.RenameHistory {
		for _, entry := range entries {
			if _, err := tx.Exec(`INSERT INTO face_rename_history(face_id, entry) VALUES(?, ?)`, faceID, entry); err != nil {
				return err
			}
		}
	}
	return nil
}

func persistNextIDLocked() error {
	if faceDB == nil {
		return nil
	}
	_, err := faceDB.Exec(`INSERT INTO face_meta(key, value) VALUES('next_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprintf("%d", state.NextID))
	return err
}

func persistProfilesLocked(profiles ...*FaceProfile) error {
	if faceDB == nil {
		return nil
	}
	tx, err := faceDB.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO face_meta(key, value) VALUES('next_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprintf("%d", state.NextID)); err != nil {
		_ = tx.Rollback()
		return err
	}
	for _, p := range profiles {
		if p == nil {
			continue
		}
		if _, ok := state.Profiles[p.FaceID]; !ok {
			if _, err := tx.Exec(`DELETE FROM face_profiles WHERE face_id=?`, p.FaceID); err != nil {
				_ = tx.Rollback()
				return err
			}
			continue
		}
		if err := upsertProfileTx(tx, p); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func persistProfileMergeLocked(target *FaceProfile, sourceFaceID string, mergedSegmentIDs []string) error {
	if faceDB == nil {
		return nil
	}
	tx, err := faceDB.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO face_meta(key, value) VALUES('next_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprintf("%d", state.NextID)); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM face_profiles WHERE face_id=?`, sourceFaceID); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM face_rename_history WHERE face_id=?`, sourceFaceID); err != nil {
		_ = tx.Rollback()
		return err
	}
	if target != nil {
		if _, err := tx.Exec(`DELETE FROM face_rename_history WHERE face_id=?`, target.FaceID); err != nil {
			_ = tx.Rollback()
			return err
		}
		for _, entry := range state.RenameHistory[target.FaceID] {
			if _, err := tx.Exec(`INSERT INTO face_rename_history(face_id, entry) VALUES(?, ?)`, target.FaceID, entry); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		if err := upsertProfileTx(tx, target); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	seenSegments := map[string]bool{}
	for _, segmentID := range mergedSegmentIDs {
		segmentID = strings.TrimSpace(segmentID)
		if segmentID == "" || seenSegments[segmentID] {
			continue
		}
		seenSegments[segmentID] = true
		if _, err := tx.Exec(`DELETE FROM face_manual_excluded WHERE segment_id=?`, segmentID); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func upsertProfileTx(tx *sql.Tx, p *FaceProfile) error {
	avatarsJSON := mustJSON(p.Avatars)
	embeddingJSON := mustJSON(p.Embedding)
	if _, err := tx.Exec(`INSERT INTO face_profiles(face_id, owner_user_id, display_name, primary_avatar, avatars_json, embedding_json, embedding_count, observation_count, created_at, updated_at, last_asset_id, last_path)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(face_id) DO UPDATE SET
			owner_user_id=excluded.owner_user_id,
			display_name=excluded.display_name,
			primary_avatar=excluded.primary_avatar,
			avatars_json=excluded.avatars_json,
			embedding_json=excluded.embedding_json,
			embedding_count=excluded.embedding_count,
			observation_count=excluded.observation_count,
			created_at=excluded.created_at,
			updated_at=excluded.updated_at,
			last_asset_id=excluded.last_asset_id,
			last_path=excluded.last_path`,
		p.FaceID, p.OwnerUserID, p.DisplayName, p.PrimaryAvatar, avatarsJSON, embeddingJSON, p.EmbeddingCount, p.ObservationCount, p.CreatedAt, p.UpdatedAt, p.LastAssetID, p.LastPath); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM face_members WHERE face_id=?`, p.FaceID); err != nil {
		return err
	}
	for _, m := range p.Members {
		ownerUserID := firstNonEmpty(m.OwnerUserID, p.OwnerUserID)
		if _, err := tx.Exec(`INSERT OR REPLACE INTO face_members(segment_id, face_id, owner_user_id, file_id, path, avatar_path, confidence, bbox_json, embedding_json, seen_at)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.SegmentID, p.FaceID, ownerUserID, m.FileID, m.Path, m.AvatarPath, m.Confidence, mustJSON(m.BBox), mustJSON(m.Embedding), m.SeenAt); err != nil {
			return err
		}
	}
	return nil
}

func deleteProfilesLocked(faceIDs ...string) error {
	if faceDB == nil {
		return nil
	}
	tx, err := faceDB.Begin()
	if err != nil {
		return err
	}
	for _, faceID := range faceIDs {
		if _, err := tx.Exec(`DELETE FROM face_profiles WHERE face_id=?`, faceID); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func persistManualExcludedLocked(segmentID string) error {
	if faceDB == nil {
		return nil
	}
	_, err := faceDB.Exec(`INSERT OR REPLACE INTO face_manual_excluded(segment_id) VALUES(?)`, segmentID)
	return err
}

func deleteManualExcludedLocked(segmentID string) error {
	if faceDB == nil {
		return nil
	}
	_, err := faceDB.Exec(`DELETE FROM face_manual_excluded WHERE segment_id=?`, segmentID)
	return err
}

func persistHiddenRefsLocked() error {
	if faceDB == nil {
		return nil
	}
	tx, err := faceDB.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM face_hidden_refs`); err != nil {
		_ = tx.Rollback()
		return err
	}
	for key, hiddenAt := range state.HiddenRefs {
		ownerUserID, ref, ok := splitHiddenRefKey(key)
		if !ok {
			continue
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO face_hidden_refs(owner_user_id, ref, hidden_at) VALUES(?, ?, ?)`, ownerUserID, ref, hiddenAt); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func persistRenameLocked(faceID, entry string) error {
	if faceDB == nil {
		return nil
	}
	_, err := faceDB.Exec(`INSERT INTO face_rename_history(face_id, entry) VALUES(?, ?)`, faceID, entry)
	return err
}

func mustJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "null"
	}
	return string(raw)
}

func mergeEmbedding(oldVec, newVec []float64, count int) []float64 {
	if len(oldVec) == 0 {
		return newVec
	}
	n := min(len(oldVec), len(newVec))
	out := make([]float64, n)
	div := float64(count + 1)
	for i := 0; i < n; i++ {
		out[i] = (oldVec[i]*float64(count) + newVec[i]) / div
	}
	return out
}

func cosine(a, b []float64) float64 {
	n := min(len(a), len(b))
	if n == 0 {
		return 0
	}
	var dot, na, nb float64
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

func readFaceEmbedding(seg map[string]any) []float64 {
	embs, _ := seg["embeddings"].([]any)
	for _, embAny := range embs {
		emb, ok := embAny.(map[string]any)
		if !ok {
			continue
		}
		if readString(emb, "collection") == "face" {
			return toFloatSlice(emb["vector"])
		}
	}
	return nil
}

func toFloatSlice(v any) []float64 {
	arr, ok := v.([]any)
	if !ok {
		if direct, ok := v.([]float64); ok {
			return direct
		}
		return nil
	}
	out := make([]float64, 0, len(arr))
	for _, it := range arr {
		out = append(out, toFloat(it))
	}
	return out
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

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	if m == nil {
		return map[string]any{}
	}
	return m
}

func loadConfig(path string) (Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil {
		return Config{}, err
	}
	return c, nil
}

func applyModuleConfig(cfg *Config) error {
	if cfg == nil {
		return nil
	}
	if strings.TrimSpace(cfg.ConfigModule) == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	m, err := configcenter.FetchMergedModuleConfigFromGateway(
		ctx,
		cfg.GatewayConfigURL,
		cfg.ConfigModule,
		5*time.Second,
	)
	if err != nil {
		return err
	}
	baseRaw, _ := json.Marshal(cfg)
	var base map[string]any
	_ = json.Unmarshal(baseRaw, &base)
	configcenter.MergeConfigMapNonEmpty(m, base)
	raw, _ := json.Marshal(m)
	var merged Config
	if err := json.Unmarshal(raw, &merged); err != nil {
		return err
	}
	*cfg = merged
	return nil
}

func applyGatewayPaths(cfg *Config) {
	if cfg == nil {
		return
	}
	url, _, ok := gatewaycfg.ResolvePaths(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "face-pipeline", log.Printf)
	cfg.GatewayConfigURL = url
	if !ok {
		return
	}
	if _, selfRef, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "face-pipeline", "face-pipeline-module", log.Printf); found {
		if strings.TrimSpace(selfRef.SocketPath) != "" {
			cfg.ListenUnixSocket = strings.TrimSpace(selfRef.SocketPath)
		}
	}
	if _, mod, found := gatewaycfg.ResolveModuleRef(cfg.GatewayConfigURL, cfg.RequestTimeoutMS, "face-pipeline", "file-gateway-module", log.Printf); found {
		if strings.TrimSpace(cfg.FileGatewaySocket) == "" {
			cfg.FileGatewaySocket = strings.TrimSpace(mod.SocketPath)
		}
		if strings.TrimSpace(cfg.FileGatewayBaseURL) == "" {
			cfg.FileGatewayBaseURL = strings.TrimSpace(mod.BaseURL)
		}
		if cfg.FileGatewayTimeoutMS <= 0 && mod.TimeoutMS > 0 {
			cfg.FileGatewayTimeoutMS = mod.TimeoutMS
		}
	}
}

func moduleInput(input map[string]any) map[string]any {
	if input == nil {
		return map[string]any{}
	}
	if v, ok := input["input"]; ok {
		if inner, ok := v.(map[string]any); ok {
			return inner
		}
	}
	return input
}

func readString(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	s, _ := m[k].(string)
	return strings.TrimSpace(s)
}

func readInt(m map[string]any, k string) int {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case int:
		return v
	case float64:
		return int(v)
	default:
		return 0
	}
}

func readBool(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	switch v := m[k].(type) {
	case bool:
		return v
	case string:
		s := strings.TrimSpace(strings.ToLower(v))
		return s == "true" || s == "1" || s == "yes"
	case int:
		return v != 0
	case float64:
		return v != 0
	default:
		return false
	}
}

func readStringList(m map[string]any, k string) []string {
	if m == nil {
		return nil
	}
	switch v := m[k].(type) {
	case []string:
		return v
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s := strings.TrimSpace(fmt.Sprint(item)); s != "" {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return strings.TrimSpace(b)
}

func writeInvoke(w http.ResponseWriter, resp InvokeResponse) {
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func materializeFileViaGateway(cfg Config, filePath, ownerUserID, storageBucket string) (string, func(), error) {
	if strings.TrimSpace(filePath) != "" {
		if st, err := os.Stat(filePath); err == nil && !st.IsDir() {
			return filePath, func() {}, nil
		}
	}
	if strings.TrimSpace(ownerUserID) == "" {
		return "", func() {}, fmt.Errorf("owner_user_id is required for face-pipeline file gateway read")
	}
	tmpRoot := filepath.Join(filepath.Dir(strings.TrimSpace(cfg.ProfileDBPath)), "tmp")
	if strings.TrimSpace(cfg.ProfileDBPath) == "" || strings.TrimSpace(filepath.Dir(strings.TrimSpace(cfg.ProfileDBPath))) == "." {
		tmpRoot = ""
	}
	if tmpRoot != "" {
		if err := os.MkdirAll(tmpRoot, 0o700); err != nil {
			tmpRoot = ""
		}
	}
	dir, err := os.MkdirTemp(tmpRoot, "nas-face-pipeline-*")
	if err != nil {
		return "", func() {}, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }
	ext := strings.ToLower(filepath.Ext(filePath))
	if ext == "" || len(ext) > 12 {
		ext = ".img"
	}
	localPath := filepath.Join(dir, "input"+ext)
	if err := writeFileFromGateway(cfg, filePath, ownerUserID, storageBucket, localPath, 64*1024*1024); err != nil {
		cleanup()
		return "", func() {}, err
	}
	return localPath, cleanup, nil
}

func writeFileFromGateway(cfg Config, filePath, ownerUserID, storageBucket, localPath string, maxBytes int) error {
	base := strings.TrimRight(strings.TrimSpace(cfg.FileGatewayBaseURL), "/")
	socketPath := strings.TrimSpace(cfg.FileGatewaySocket)
	if base == "" && socketPath == "" {
		return fmt.Errorf("file_gateway_base_url/file_gateway_socket is empty")
	}
	if maxBytes <= 0 {
		maxBytes = 8 * 1024 * 1024
	}
	f, err := os.OpenFile(localPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	step := 1024 * 1024
	offset := 0
	written := 0
	for {
		reqBody := map[string]any{"path": filePath, "offset": offset, "limit": step}
		raw, _ := json.Marshal(reqBody)
		url := base + "/v1/files/read"
		if socketPath != "" {
			url = "http://unix/v1/files/read"
		}
		req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(raw))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-NAS-User-Id", strings.TrimSpace(ownerUserID))
		if strings.TrimSpace(storageBucket) != "" {
			req.Header.Set("X-NAS-Storage-Bucket", strings.TrimSpace(storageBucket))
		}
		client := &http.Client{Timeout: time.Duration(maxInt(4000, cfg.FileGatewayTimeoutMS)) * time.Millisecond}
		if socketPath != "" {
			sp := socketPath
			client.Transport = &http.Transport{
				DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
					var d net.Dialer
					return d.DialContext(ctx, "unix", sp)
				},
			}
		}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		var parsed struct {
			OK       bool   `json:"ok"`
			Content  string `json:"content"`
			Encoding string `json:"encoding"`
			EOF      bool   `json:"eof"`
		}
		err = json.NewDecoder(resp.Body).Decode(&parsed)
		_ = resp.Body.Close()
		if err != nil {
			return err
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || !parsed.OK {
			return fmt.Errorf("file gateway read status=%d", resp.StatusCode)
		}
		if strings.ToLower(strings.TrimSpace(parsed.Encoding)) != "base64" {
			return fmt.Errorf("unsupported encoding=%s", parsed.Encoding)
		}
		chunk, err := base64.StdEncoding.DecodeString(parsed.Content)
		if err != nil {
			return err
		}
		if written+len(chunk) > maxBytes {
			return fmt.Errorf("file too large")
		}
		if len(chunk) > 0 {
			if _, err := f.Write(chunk); err != nil {
				return err
			}
			written += len(chunk)
		}
		offset += len(chunk)
		if parsed.EOF || len(chunk) == 0 {
			break
		}
	}
	return nil
}

func prepareFaceModelInput(path string, maxSide int) (FaceModelInput, error) {
	if maxSide <= 0 {
		maxSide = 2560
	}
	f, err := os.Open(path)
	if err != nil {
		return FaceModelInput{}, err
	}
	cfg, _, err := image.DecodeConfig(f)
	_ = f.Close()
	if err != nil {
		return FaceModelInput{}, err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		return FaceModelInput{}, fmt.Errorf("invalid image dimensions")
	}
	longSide := maxInt(cfg.Width, cfg.Height)
	if longSide <= maxSide {
		return FaceModelInput{Path: path, ScaleX: 1, ScaleY: 1}, nil
	}
	src, err := loadImage(path)
	if err != nil {
		return FaceModelInput{}, err
	}
	scale := float64(maxSide) / float64(longSide)
	dstW := maxInt(1, int(math.Round(float64(cfg.Width)*scale)))
	dstH := maxInt(1, int(math.Round(float64(cfg.Height)*scale)))
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	srcBounds := src.Bounds()
	for y := 0; y < dstH; y++ {
		sy := srcBounds.Min.Y + min(srcBounds.Dy()-1, int(float64(y)/scale))
		for x := 0; x < dstW; x++ {
			sx := srcBounds.Min.X + min(srcBounds.Dx()-1, int(float64(x)/scale))
			dst.Set(x, y, src.At(sx, sy))
		}
	}
	outPath := filepath.Join(filepath.Dir(path), "model-input.jpg")
	out, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return FaceModelInput{}, err
	}
	err = jpeg.Encode(out, dst, &jpeg.Options{Quality: 90})
	closeErr := out.Close()
	if err != nil {
		return FaceModelInput{}, err
	}
	if closeErr != nil {
		return FaceModelInput{}, closeErr
	}
	return FaceModelInput{
		Path:   outPath,
		ScaleX: float64(cfg.Width) / float64(dstW),
		ScaleY: float64(cfg.Height) / float64(dstH),
	}, nil
}

func rescaleSegmentBBoxes(segments []any, scaleX, scaleY float64) {
	if scaleX <= 0 || scaleY <= 0 || (scaleX == 1 && scaleY == 1) {
		return
	}
	for _, segAny := range segments {
		seg, ok := segAny.(map[string]any)
		if !ok {
			continue
		}
		bbox, ok := seg["bbox"].(map[string]any)
		if !ok {
			continue
		}
		bbox["x"] = int(math.Round(float64(readNumberAsInt(bbox["x"])) * scaleX))
		bbox["y"] = int(math.Round(float64(readNumberAsInt(bbox["y"])) * scaleY))
		bbox["w"] = maxInt(1, int(math.Round(float64(readNumberAsInt(bbox["w"]))*scaleX)))
		bbox["h"] = maxInt(1, int(math.Round(float64(readNumberAsInt(bbox["h"]))*scaleY)))
	}
}

func loadImage(path string) (image.Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

func saveAvatar(cfg Config, faceID, segmentID string, img image.Image, bboxAny any) (string, string, error) {
	bbox := asMap(bboxAny)
	x := clampInt(readNumberAsInt(bbox["x"]), 0, img.Bounds().Dx()-1)
	y := clampInt(readNumberAsInt(bbox["y"]), 0, img.Bounds().Dy()-1)
	w := clampInt(readNumberAsInt(bbox["w"]), 1, img.Bounds().Dx()-x)
	h := clampInt(readNumberAsInt(bbox["h"]), 1, img.Bounds().Dy()-y)
	rect := image.Rect(x, y, x+w, y+h).Intersect(img.Bounds())
	if rect.Empty() {
		return "", "", fmt.Errorf("empty bbox")
	}
	dst := image.NewRGBA(image.Rect(0, 0, rect.Dx(), rect.Dy()))
	draw.Draw(dst, dst.Bounds(), img, rect.Min, draw.Src)
	dir := filepath.Join(cfg.AvatarRoot, faceID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", "", err
	}
	filename := segmentID + ".jpg"
	full := filepath.Join(dir, filename)
	out, err := os.Create(full)
	if err != nil {
		return "", "", err
	}
	defer out.Close()
	if err := jpeg.Encode(out, dst, &jpeg.Options{Quality: 88}); err != nil {
		return "", "", err
	}
	rel := filepath.ToSlash(filepath.Join(faceID, filename))
	return full, rel, nil
}

func appendAvatar(arr []string, avatar string, limit int) []string {
	if strings.TrimSpace(avatar) == "" {
		return arr
	}
	for _, it := range arr {
		if it == avatar {
			return arr
		}
	}
	arr = append([]string{avatar}, arr...)
	if limit > 0 && len(arr) > limit {
		arr = arr[:limit]
	}
	return arr
}

func readNumberAsInt(v any) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	default:
		return 0
	}
}

func clampInt(v, low, high int) int {
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func reportCompletion(cfg Config, runID, nodeID string, success bool, output map[string]any, errMsg string) {
	body := map[string]any{
		"run_id":  runID,
		"node_id": nodeID,
		"success": success,
		"output":  output,
		"error":   errMsg,
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, cfg.CompletionCallbackURL, bytes.NewReader(raw))
	if err != nil {
		return
	}
	req.Header.Set("content-type", "application/json")
	client := &http.Client{Timeout: time.Duration(cfg.RequestTimeoutMS) * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	_ = resp.Body.Close()
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
