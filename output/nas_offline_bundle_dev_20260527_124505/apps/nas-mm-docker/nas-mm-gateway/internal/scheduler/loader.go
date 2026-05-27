package scheduler

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type Loader struct {
	root string
}

func NewLoader(root string) *Loader { return &Loader{root: root} }

func (l *Loader) ListPipelineIDs() ([]string, error) {
	entries, err := os.ReadDir(l.root)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasSuffix(name, ".json") {
			out = append(out, strings.TrimSuffix(name, ".json"))
		}
	}
	return out, nil
}

func (l *Loader) LoadPipeline(id string) (Pipeline, error) {
	raw, err := os.ReadFile(filepath.Join(l.root, id+".json"))
	if err != nil {
		return Pipeline{}, err
	}
	var p Pipeline
	if err := json.Unmarshal(raw, &p); err != nil {
		return Pipeline{}, err
	}
	if strings.TrimSpace(p.ID) == "" {
		p.ID = id
	}
	if err := validatePipeline(p); err != nil {
		return Pipeline{}, err
	}
	return p, nil
}

func validatePipeline(p Pipeline) error {
	if strings.TrimSpace(p.ID) == "" {
		return fmt.Errorf("pipeline id is required")
	}
	if len(p.Nodes) == 0 {
		return fmt.Errorf("pipeline nodes is empty")
	}
	seen := map[string]struct{}{}
	for _, n := range p.Nodes {
		if strings.TrimSpace(n.ID) == "" {
			return fmt.Errorf("node id is required")
		}
		if _, ok := seen[n.ID]; ok {
			return fmt.Errorf("duplicate node id: %s", n.ID)
		}
		seen[n.ID] = struct{}{}
	}
	for _, n := range p.Nodes {
		delivery := strings.TrimSpace(strings.ToLower(n.Delivery))
		if delivery == "" {
			delivery = "invoke"
		}
		if delivery == "broadcast" {
			if strings.TrimSpace(n.Service) == "" {
				return fmt.Errorf("node %s service is required for broadcast delivery", n.ID)
			}
		} else if strings.TrimSpace(n.ModuleID) == "" {
			return fmt.Errorf("node %s module_id is required", n.ID)
		}
		if strings.TrimSpace(n.Action) == "" {
			return fmt.Errorf("node %s action is required", n.ID)
		}
		if n.Parallelism < 0 {
			return fmt.Errorf("node %s parallelism cannot be negative", n.ID)
		}
		if n.RetryMax < 0 {
			return fmt.Errorf("node %s retry_max cannot be negative", n.ID)
		}
		if n.MaxDeadlineExtensions < 0 {
			return fmt.Errorf("node %s max_deadline_extensions cannot be negative", n.ID)
		}
		if n.DeadlineExtensionMS < 0 {
			return fmt.Errorf("node %s deadline_extension_ms cannot be negative", n.ID)
		}
		for _, m := range n.InputMapping {
			if strings.TrimSpace(m.To) == "" {
				return fmt.Errorf("node %s input_mapping.to is required", n.ID)
			}
			switch strings.TrimSpace(m.From) {
			case "", "run_input", "task_output", "const", "runtime":
			default:
				return fmt.Errorf("node %s input_mapping.from invalid: %s", n.ID, m.From)
			}
			if strings.TrimSpace(m.From) == "task_output" && strings.TrimSpace(m.Task) == "" {
				return fmt.Errorf("node %s input_mapping.task is required for task_output", n.ID)
			}
		}
		if strings.TrimSpace(n.Delivery) != "" {
			switch strings.TrimSpace(strings.ToLower(n.Delivery)) {
			case "invoke", "enqueue", "broadcast":
			default:
				return fmt.Errorf("node %s delivery must be invoke|enqueue|broadcast", n.ID)
			}
		}
		if n.When != nil {
			if err := validateCondition(*n.When); err != nil {
				return fmt.Errorf("node %s when invalid: %w", n.ID, err)
			}
		}
		for _, dep := range n.DependsOn {
			if _, ok := seen[dep]; !ok {
				return fmt.Errorf("node %s depends on unknown node %s", n.ID, dep)
			}
		}
	}
	if err := checkCycle(p); err != nil {
		return err
	}
	return nil
}

func validateCondition(c Condition) error {
	hasAny := false
	if len(c.All) > 0 {
		hasAny = true
		for _, sub := range c.All {
			if err := validateCondition(sub); err != nil {
				return err
			}
		}
	}
	if len(c.Any) > 0 {
		hasAny = true
		for _, sub := range c.Any {
			if err := validateCondition(sub); err != nil {
				return err
			}
		}
	}
	if c.Not != nil {
		hasAny = true
		if err := validateCondition(*c.Not); err != nil {
			return err
		}
	}
	if c.Eq != nil {
		hasAny = true
	}
	if c.Gt != nil {
		hasAny = true
	}
	if c.Exists != nil {
		hasAny = true
	}
	if !hasAny {
		return fmt.Errorf("empty condition")
	}
	return nil
}

func checkCycle(p Pipeline) error {
	adj := map[string][]string{}
	in := map[string]int{}
	for _, n := range p.Nodes {
		if _, ok := in[n.ID]; !ok {
			in[n.ID] = 0
		}
		for _, dep := range n.DependsOn {
			adj[dep] = append(adj[dep], n.ID)
			in[n.ID]++
		}
	}
	queue := make([]string, 0, len(in))
	for id, deg := range in {
		if deg == 0 {
			queue = append(queue, id)
		}
	}
	visited := 0
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		visited++
		for _, nxt := range adj[cur] {
			in[nxt]--
			if in[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}
	if visited != len(in) {
		return fmt.Errorf("pipeline %s has cycle dependency", p.ID)
	}
	return nil
}
