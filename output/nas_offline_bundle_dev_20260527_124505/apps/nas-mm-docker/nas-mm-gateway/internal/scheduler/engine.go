package scheduler

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"nas-mm-gateway/internal/config"
	"nas-mm-gateway/internal/modules"
	"nas-mm-gateway/internal/observability"
)

var (
	ErrRunNotFound        = errors.New("run not found")
	ErrTaskNotFound       = errors.New("task not found")
	ErrTaskStatusConflict = errors.New("task status conflict")
)

type Engine struct {
	mu                      sync.RWMutex
	loader                  *Loader
	modules                 *modules.Manager
	wakeCh                  chan struct{}
	maxGlobalConcurrency    int
	runs                    map[string]*Run
	activeRuns              map[string]struct{}
	pipelines               map[string]Pipeline
	runningByNode           map[string]int
	runningByConcurrencyKey map[string]int
	globalRunning           int
	maxRunsKeep             int
	runTTLSeconds           int64
	deadLetterMaxKeep       int
	lastCleanupUnix         int64
	deadLetters             []DeadLetterTask
	deadLetterStore         *deadLetterStore
	dispatchPolicy          config.DispatchPolicy
	deadlinePolicy          config.DeadlinePolicy
	admissionPolicy         config.AdmissionPolicy
	circuitBreakerPolicy    config.CircuitBreakerPolicy
	heavyRunning            int
	moduleFailures          map[string]int
	moduleCircuitOpenUntil  map[string]int64
}

func NewEngine(loader *Loader, modMgr *modules.Manager, sc config.SchedulerConfig, stateRoot string) *Engine {
	maxGlobalConcurrency := sc.MaxGlobalConcurrency
	if maxGlobalConcurrency <= 0 {
		maxGlobalConcurrency = 4
	}
	store := newDeadLetterStore(stateRoot)
	existingDL, _ := store.load()
	return &Engine{
		loader:                  loader,
		modules:                 modMgr,
		wakeCh:                  make(chan struct{}, 1),
		maxGlobalConcurrency:    maxGlobalConcurrency,
		runs:                    map[string]*Run{},
		activeRuns:              map[string]struct{}{},
		pipelines:               map[string]Pipeline{},
		runningByNode:           map[string]int{},
		runningByConcurrencyKey: map[string]int{},
		maxRunsKeep:             sc.MaxRunsKeep,
		runTTLSeconds:           sc.RunTTLSeconds,
		deadLetterMaxKeep:       sc.DeadLetterMaxKeep,
		deadLetters:             existingDL,
		deadLetterStore:         store,
		dispatchPolicy:          sc.Dispatch,
		deadlinePolicy:          sc.Deadline,
		admissionPolicy:         sc.Admission,
		circuitBreakerPolicy:    sc.CircuitBreaker,
		moduleFailures:          map[string]int{},
		moduleCircuitOpenUntil:  map[string]int64{},
	}
}

func (e *Engine) Start(stop <-chan struct{}) {
	for {
		e.dispatch()
		wait := e.nextWaitDuration()
		select {
		case <-stop:
			return
		case <-e.wakeCh:
		case <-time.After(wait):
		}
	}
}

func (e *Engine) Submit(pipelineID string, input map[string]any, scheduledAtUnix int64) (*Run, error) {
	p, err := e.getOrLoadPipeline(pipelineID)
	if err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	if input == nil {
		input = map[string]any{}
	}
	run := &Run{
		ID:         fmt.Sprintf("run-%d", time.Now().UnixNano()),
		PipelineID: p.ID,
		Status:     "queued",
		Input:      input,
		Tasks:      map[string]*Task{},
		CreatedAt:  now,
		UpdatedAt:  now,
	}
	for _, n := range p.Nodes {
		notBefore := now
		switch n.RunMode {
		case ModeDelayed:
			if n.DelaySec > 0 {
				notBefore = now + int64(n.DelaySec)
			}
		case ModeScheduled:
			if scheduledAtUnix > now {
				notBefore = scheduledAtUnix
			} else if n.ScheduleDelaySec > 0 {
				notBefore = now + int64(n.ScheduleDelaySec)
			} else {
				notBefore = now + 300
			}
		}
		run.Tasks[n.ID] = &Task{
			NodeID:         n.ID,
			Status:         "pending",
			NotBeforeUnix:  notBefore,
			ConcurrencyKey: n.ConcurrencyKey,
			Attempts:       0,
			MaxAttempts:    maxAttempts(n),
			TimeoutMS:      n.TimeoutMS,
		}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.runs[run.ID] = run
	e.activeRuns[run.ID] = struct{}{}
	fileID := ""
	path := ""
	op := ""
	source := ""
	indexMode := ""
	ingestLagMS := int64(0)
	asString := func(v any) string {
		switch t := v.(type) {
		case string:
			return t
		default:
			return fmt.Sprint(v)
		}
	}
	if file, ok := input["file"].(map[string]any); ok {
		fileID = strings.TrimSpace(asString(file["id"]))
		path = strings.TrimSpace(asString(file["path"]))
	}
	if ev, ok := input["event"].(map[string]any); ok {
		if fileID == "" {
			fileID = strings.TrimSpace(asString(ev["file_id"]))
		}
		op = strings.TrimSpace(asString(ev["op"]))
		source = strings.TrimSpace(asString(ev["source"]))
		indexMode = strings.TrimSpace(asString(ev["index_mode"]))
		switch ts := ev["ts"].(type) {
		case int64:
			if ts > 0 {
				ingestLagMS = time.Now().UnixMilli() - ts*1000
			}
		case int:
			if ts > 0 {
				ingestLagMS = time.Now().UnixMilli() - int64(ts)*1000
			}
		case float64:
			if ts > 0 {
				ingestLagMS = time.Now().UnixMilli() - int64(ts)*1000
			}
		}
	}
	observability.Debugf("ingest_event run_queued run_id=%s pipeline=%s file_id=%s path=%s op=%s source=%s index_mode=%s lag_ms=%d",
		run.ID, pipelineID, fileID, path, op, source, indexMode, ingestLagMS)
	e.notifyDispatchLocked()
	return run, nil
}

func (e *Engine) ListRuns() []*Run {
	e.mu.RLock()
	defer e.mu.RUnlock()
	out := make([]*Run, 0, len(e.runs))
	for _, r := range e.runs {
		out = append(out, r)
	}
	return out
}

func (e *Engine) GetRun(id string) (*Run, bool) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	r, ok := e.runs[id]
	return r, ok
}

func (e *Engine) ListPipelines() ([]string, error) {
	return e.loader.ListPipelineIDs()
}

func (e *Engine) ListDeadLetters() []DeadLetterTask {
	e.mu.RLock()
	defer e.mu.RUnlock()
	out := make([]DeadLetterTask, len(e.deadLetters))
	copy(out, e.deadLetters)
	return out
}

func (e *Engine) RequeueDeadLetter(id string) (*Run, error) {
	e.mu.Lock()
	idx := -1
	var item DeadLetterTask
	for i, it := range e.deadLetters {
		if it.ID == id {
			idx = i
			item = it
			break
		}
	}
	e.mu.Unlock()
	if idx < 0 {
		return nil, fmt.Errorf("dead letter not found")
	}
	run, err := e.Submit(item.PipelineID, item.InputSnapshot, 0)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	e.deadLetters = append(e.deadLetters[:idx], e.deadLetters[idx+1:]...)
	_ = e.deadLetterStore.save(e.deadLetters)
	e.mu.Unlock()
	return run, nil
}

func (e *Engine) getOrLoadPipeline(id string) (Pipeline, error) {
	e.mu.RLock()
	p, ok := e.pipelines[id]
	e.mu.RUnlock()
	if ok {
		return p, nil
	}
	loaded, err := e.loader.LoadPipeline(id)
	if err != nil {
		return Pipeline{}, err
	}
	e.mu.Lock()
	e.pipelines[id] = loaded
	e.mu.Unlock()
	return loaded, nil
}

func (e *Engine) dispatch() {
	now := time.Now().Unix()
	type launch struct {
		runID string
		node  Node
	}
	toLaunch := []launch{}
	type candidate struct {
		runID string
		node  Node
		score int64
	}
	candidates := []candidate{}

	e.mu.Lock()
	for runID := range e.activeRuns {
		run := e.runs[runID]
		if run == nil {
			delete(e.activeRuns, runID)
			continue
		}
		p, ok := e.pipelines[run.PipelineID]
		if !ok {
			var err error
			p, err = e.loader.LoadPipeline(run.PipelineID)
			if err != nil {
				run.Status = "error"
				run.UpdatedAt = now
				continue
			}
			e.pipelines[run.PipelineID] = p
		}
		if run.Status == "done" || run.Status == "error" {
			delete(e.activeRuns, runID)
			continue
		}
		run.Status = "running"
		for _, n := range p.Nodes {
			t := run.Tasks[n.ID]
			if t == nil || t.Status != "pending" || t.NotBeforeUnix > now {
				continue
			}
			if !depsSatisfied(run, n) {
				continue
			}
			if ok, reason := evaluateWhen(run, n.When); !ok {
				t.Status = "skipped"
				t.SkipReason = reason
				t.FinishedAtUnix = now
				run.UpdatedAt = now
				observability.Debugf("scheduler.skip run=%s node=%s reason=%s", run.ID, n.ID, reason)
				continue
			}
			if e.globalRunning >= e.maxGlobalConcurrency {
				continue
			}
			if !e.moduleCircuitAllows(n.ModuleID, now) {
				continue
			}
			nodeParallel := n.Parallelism
			if nodeParallel <= 0 {
				nodeParallel = 1
			}
			if e.runningByNode[n.ID] >= nodeParallel {
				continue
			}
			if n.ConcurrencyKey != "" && e.runningByConcurrencyKey[n.ConcurrencyKey] > 0 {
				continue
			}
			candidates = append(candidates, candidate{
				runID: run.ID,
				node:  n,
				score: e.taskPriorityScore(run, t, n, now),
			})
		}
		updateRunTerminalStatus(run)
		if run.Status == "done" || run.Status == "error" {
			delete(e.activeRuns, run.ID)
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool { return candidates[i].score > candidates[j].score })
	for _, c := range candidates {
		if e.globalRunning >= e.maxGlobalConcurrency {
			break
		}
		run := e.runs[c.runID]
		if run == nil {
			continue
		}
		t := run.Tasks[c.node.ID]
		if t == nil || t.Status != "pending" {
			continue
		}
		nodeParallel := c.node.Parallelism
		if nodeParallel <= 0 {
			nodeParallel = 1
		}
		if e.runningByNode[c.node.ID] >= nodeParallel {
			continue
		}
		if c.node.ConcurrencyKey != "" && e.runningByConcurrencyKey[c.node.ConcurrencyKey] > 0 {
			continue
		}
		if !e.admissionAllows(c.node, run) {
			continue
		}
		t.Status = "running"
		t.StartedAtUnix = now
		run.UpdatedAt = now
		e.globalRunning++
		e.runningByNode[c.node.ID]++
		if c.node.ConcurrencyKey != "" {
			e.runningByConcurrencyKey[c.node.ConcurrencyKey]++
		}
		if e.isHeavy(c.node) {
			e.heavyRunning++
		}
		toLaunch = append(toLaunch, launch{runID: c.runID, node: c.node})
	}
	e.cleanupRunsLocked(now)
	e.mu.Unlock()

	if len(toLaunch) > 0 {
		observability.Debugf("scheduler.dispatch launch=%d global_running=%d", len(toLaunch), e.globalRunning)
	}
	for _, item := range toLaunch {
		go e.execute(item.runID, item.node)
	}
}

func (e *Engine) execute(runID string, node Node) {
	var invokeErr error
	var invokeOut map[string]any

	e.mu.RLock()
	runSnapshot, okRun := e.runs[runID]
	var runInput map[string]any
	var pipelineID string
	if okRun {
		runInput = runSnapshot.Input
		pipelineID = runSnapshot.PipelineID
	}
	e.mu.RUnlock()

	mod, ok := e.modules.Get(node.ModuleID)
	delivery := nodeDelivery(node)
	if delivery == "broadcast" {
		invokeOut, invokeErr = e.executeBroadcast(context.Background(), runID, node, runInput, runSnapshot)
	} else if !ok {
		invokeErr = fmt.Errorf("module %s not found", node.ModuleID)
	} else if !mod.Enabled {
		invokeErr = fmt.Errorf("module %s disabled", node.ModuleID)
	} else {
		observability.Debugf("scheduler.invoke start run=%s node=%s module=%s action=%s", runID, node.ID, node.ModuleID, node.Action)
		timeoutMS := node.TimeoutMS
		if okRun && runSnapshot != nil {
			if t := runSnapshot.Tasks[node.ID]; t != nil && t.TimeoutMS > 0 {
				timeoutMS = t.TimeoutMS
			}
		}
		if timeoutMS <= 0 {
			timeoutMS = mod.TimeoutMS
		}
		if timeoutMS <= 0 {
			timeoutMS = 2000
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMS)*time.Millisecond)
		defer cancel()
		payload := map[string]any{
			"run_id":      runID,
			"node_id":     node.ID,
			"pipeline_id": pipelineID,
			"input":       buildNodeInput(runID, node, runInput, runSnapshot),
		}
		switch delivery {
		case "enqueue":
			enq, err := modules.EnqueueAction(ctx, mod, node.Action, payload)
			if err != nil {
				invokeErr = err
			} else {
				invokeOut = map[string]any{
					"enqueued": true,
					"task_id":  enq.TaskID,
				}
			}
		default:
			resp, err := modules.InvokeAction(ctx, mod, node.Action, payload)
			if err != nil {
				invokeErr = err
			} else {
				invokeOut = resp.Output
			}
		}
		if invokeErr != nil {
			observability.Warnf("scheduler.invoke failed run=%s node=%s module=%s action=%s err=%v", runID, node.ID, node.ModuleID, node.Action, invokeErr)
		} else {
			observability.Debugf("scheduler.invoke ok run=%s node=%s module=%s action=%s", runID, node.ID, node.ModuleID, node.Action)
		}
	}

	now := time.Now().Unix()
	e.mu.Lock()
	defer e.mu.Unlock()
	run, ok := e.runs[runID]
	if !ok {
		return
	}
	task := run.Tasks[node.ID]
	if task == nil {
		return
	}
	task.Attempts++
	if invokeErr == nil {
		if nodeDelivery(node) == "enqueue" {
			task.Status = "enqueued"
			task.Output = invokeOut
			task.Error = ""
		} else {
			task.Status = "done"
			task.Output = invokeOut
			task.Error = ""
			task.FinishedAtUnix = now
		}
		e.moduleFailures[node.ModuleID] = 0
	} else {
		task.Error = invokeErr.Error()
		e.onModuleFailureLocked(node.ModuleID, now)
		if errors.Is(invokeErr, context.DeadlineExceeded) && task.DeadlineExtensions < maxDeadlineExtensions(node) && e.allowDeadlineExtension(task) {
			task.DeadlineExtensions++
			task.TimeoutMS = task.TimeoutMS + deadlineExtensionMS(node)
			task.MaxAttempts++
			task.Status = "pending"
			task.NotBeforeUnix = now
			run.UpdatedAt = now
			e.releaseRunningLocked(node)
			updateRunTerminalStatus(run)
			return
		}
		if task.Attempts < task.MaxAttempts {
			backoffMS := retryBackoff(node, task.Attempts)
			task.LastBackoffMS = backoffMS
			task.NotBeforeUnix = now + int64((backoffMS+999)/1000)
			task.Status = "pending"
		} else {
			switch onFailureMode(node) {
			case "continue":
				task.Status = "skipped"
				task.FinishedAtUnix = now
				e.appendDeadLetterLocked(run, task, node, "exhausted_continue")
			default:
				task.Status = "failed"
				task.FinishedAtUnix = now
				e.appendDeadLetterLocked(run, task, node, "exhausted_fail")
			}
		}
	}
	run.UpdatedAt = now
	e.releaseRunningLocked(node)
	updateRunTerminalStatus(run)
	if run.Status == "done" || run.Status == "error" {
		delete(e.activeRuns, run.ID)
	}
	e.notifyDispatchLocked()
}

func (e *Engine) CompleteEnqueuedTask(runID, nodeID string, success bool, output map[string]any, errMsg string) error {
	now := time.Now().Unix()
	e.mu.Lock()
	defer e.mu.Unlock()
	run := e.runs[runID]
	if run == nil {
		return fmt.Errorf("%w: run_id=%s", ErrRunNotFound, runID)
	}
	task := run.Tasks[nodeID]
	if task == nil {
		return fmt.Errorf("%w: run_id=%s node_id=%s", ErrTaskNotFound, runID, nodeID)
	}
	if task.Status != "enqueued" && task.Status != "running" {
		return fmt.Errorf("%w: run_id=%s node_id=%s status=%s", ErrTaskStatusConflict, runID, nodeID, task.Status)
	}
	if success {
		task.Status = "done"
		task.Output = output
		task.Error = ""
	} else {
		task.Status = "failed"
		task.Error = errMsg
	}
	task.FinishedAtUnix = now
	run.UpdatedAt = now
	updateRunTerminalStatus(run)
	if run.Status == "done" || run.Status == "error" {
		delete(e.activeRuns, run.ID)
	}
	e.notifyDispatchLocked()
	return nil
}

func nodeDelivery(node Node) string {
	d := strings.ToLower(strings.TrimSpace(node.Delivery))
	if d == "" {
		return "invoke"
	}
	if d != "invoke" && d != "enqueue" && d != "broadcast" {
		return "invoke"
	}
	return d
}

func (e *Engine) executeBroadcast(ctx context.Context, runID string, node Node, runInput map[string]any, run *Run) (map[string]any, error) {
	service := strings.TrimSpace(node.Service)
	if service == "" {
		return nil, fmt.Errorf("broadcast service is required")
	}
	candidates := e.modules.FindByService(service)
	if len(candidates) == 0 {
		observability.Warnf("scheduler.broadcast no modules run=%s node=%s service=%s", runID, node.ID, service)
		return map[string]any{
			"broadcast":      true,
			"service":        service,
			"action":         strings.TrimSpace(node.Action),
			"total_targets":  0,
			"succeeded":      0,
			"failed":         0,
			"target_modules": []any{},
			"errors":         []any{},
		}, nil
	}

	action := strings.TrimSpace(node.Action)
	input := buildNodeInput(runID, node, runInput, run)
	succeeded := make([]any, 0, len(candidates))
	failed := make([]any, 0)

	for _, mod := range candidates {
		resolvedAction := action
		if resolvedAction == "" {
			for _, svc := range mod.Services {
				if svc.Service == service && strings.TrimSpace(svc.Action) != "" {
					resolvedAction = strings.TrimSpace(svc.Action)
					break
				}
			}
		}
		if resolvedAction == "" {
			failed = append(failed, map[string]any{
				"module_id": mod.ID,
				"error":     "no action resolved for service",
			})
			continue
		}
		timeoutMS := mod.TimeoutMS
		if timeoutMS < 3000 {
			timeoutMS = 3000
		}
		callCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
		resp, err := modules.InvokeAction(callCtx, mod, resolvedAction, input)
		cancel()
		if err != nil {
			observability.Debugf("scheduler.broadcast invoke failed run=%s node=%s target_module=%s service=%s action=%s err=%v",
				runID, node.ID, mod.ID, service, resolvedAction, err)
			failed = append(failed, map[string]any{
				"module_id": mod.ID,
				"action":    resolvedAction,
				"error":     err.Error(),
			})
			continue
		}

		if processed, ok := resp.Output["processed"].(bool); ok {
			if processed {
				observability.Debugf("scheduler.broadcast invoke ok run=%s node=%s target_module=%s service=%s action=%s processed=true",
					runID, node.ID, mod.ID, service, resolvedAction)
			} else if sr := resp.Output["skip_reason"]; sr != nil {
				observability.Debugf("scheduler.broadcast invoke ok run=%s node=%s target_module=%s service=%s action=%s processed=false skip_reason=%v",
					runID, node.ID, mod.ID, service, resolvedAction, sr)
			} else {
				observability.Debugf("scheduler.broadcast invoke ok run=%s node=%s target_module=%s service=%s action=%s processed=false",
					runID, node.ID, mod.ID, service, resolvedAction)
			}
		} else {
			observability.Debugf("scheduler.broadcast invoke ok run=%s node=%s target_module=%s service=%s action=%s",
				runID, node.ID, mod.ID, service, resolvedAction)
		}

		succeeded = append(succeeded, map[string]any{
			"module_id": mod.ID,
			"action":    resolvedAction,
			"output":    resp.Output,
		})
	}

	if len(failed) > 0 && len(succeeded) == 0 {
		return map[string]any{
			"broadcast":      true,
			"service":        service,
			"action":         action,
			"total_targets":  len(candidates),
			"succeeded":      0,
			"failed":         len(failed),
			"target_modules": succeeded,
			"errors":         failed,
		}, fmt.Errorf("broadcast failed for all targets service=%s", service)
	}
	return map[string]any{
		"broadcast":      true,
		"service":        service,
		"action":         action,
		"total_targets":  len(candidates),
		"succeeded":      len(succeeded),
		"failed":         len(failed),
		"target_modules": succeeded,
		"errors":         failed,
	}, nil
}

func depsSatisfied(run *Run, node Node) bool {
	if len(node.DependsOn) == 0 {
		return true
	}
	join := node.Join
	if join == "" {
		join = JoinAll
	}
	doneCount := 0
	for _, dep := range node.DependsOn {
		t := run.Tasks[dep]
		// Treat skipped dependency as terminal/satisfied so downstream nodes can
		// evaluate their own `when` conditions instead of hanging in pending.
		if t != nil && (t.Status == "done" || t.Status == "skipped") {
			doneCount++
		}
	}
	if join == JoinAny {
		return doneCount > 0
	}
	return doneCount == len(node.DependsOn)
}

func allDone(run *Run) bool {
	for _, t := range run.Tasks {
		if t.Status != "done" && t.Status != "skipped" {
			return false
		}
	}
	return true
}

func hasFailed(run *Run) bool {
	for _, t := range run.Tasks {
		if t.Status == "failed" {
			return true
		}
	}
	return false
}

func updateRunTerminalStatus(run *Run) {
	if hasFailed(run) {
		run.Status = "error"
		return
	}
	if allDone(run) {
		run.Status = "done"
		return
	}
	run.Status = "running"
}

func maxAttempts(node Node) int {
	if node.RetryMax < 0 {
		return 1
	}
	return node.RetryMax + 1
}

func retryBackoff(node Node, attempts int) int {
	base := node.RetryBackoffMS
	if base <= 0 {
		base = 500
	}
	if attempts <= 0 {
		return base
	}
	out := base << (attempts - 1)
	if out > 30000 {
		return 30000
	}
	return out
}

func onFailureMode(node Node) string {
	mode := node.OnFailure
	switch mode {
	case "continue", "fail_fast":
		return string(mode)
	default:
		return "fail_fast"
	}
}

func maxDeadlineExtensions(node Node) int {
	if node.MaxDeadlineExtensions < 0 {
		return 0
	}
	return node.MaxDeadlineExtensions
}

func deadlineExtensionMS(node Node) int {
	if node.DeadlineExtensionMS <= 0 {
		return 2000
	}
	return node.DeadlineExtensionMS
}

func (e *Engine) releaseRunningLocked(node Node) {
	e.globalRunning--
	if e.globalRunning < 0 {
		e.globalRunning = 0
	}
	e.runningByNode[node.ID]--
	if e.runningByNode[node.ID] < 0 {
		e.runningByNode[node.ID] = 0
	}
	if node.ConcurrencyKey != "" {
		e.runningByConcurrencyKey[node.ConcurrencyKey]--
		if e.runningByConcurrencyKey[node.ConcurrencyKey] < 0 {
			e.runningByConcurrencyKey[node.ConcurrencyKey] = 0
		}
	}
	if e.isHeavy(node) {
		e.heavyRunning--
		if e.heavyRunning < 0 {
			e.heavyRunning = 0
		}
	}
}

func (e *Engine) taskPriorityScore(run *Run, task *Task, node Node, now int64) int64 {
	var base int64
	switch node.RunMode {
	case ModeRealtime:
		base = int64(effectiveDefaultInt(e.dispatchPolicy.PriorityRealtime, 3000))
	case ModeDelayed:
		base = int64(effectiveDefaultInt(e.dispatchPolicy.PriorityDelayed, 2000))
	case ModeScheduled:
		base = int64(effectiveDefaultInt(e.dispatchPolicy.PriorityScheduled, 1000))
	default:
		base = 1500
	}
	waitAge := now - task.NotBeforeUnix
	if waitAge < 0 {
		waitAge = 0
	}
	agingBonus := waitAge * int64(effectiveDefaultInt(e.dispatchPolicy.AgingFactor, 10))
	retryBonus := int64(task.Attempts) * int64(effectiveDefaultInt(e.dispatchPolicy.RetryBonus, 50))
	costPenalty := int64(node.Parallelism)
	if costPenalty < 1 {
		costPenalty = int64(effectiveDefaultInt(e.dispatchPolicy.CostPenalty, 1))
	}
	return base + agingBonus + retryBonus - costPenalty
}

func (e *Engine) cleanupRunsLocked(now int64) {
	if e.lastCleanupUnix > 0 && now-e.lastCleanupUnix < 15 {
		return
	}
	e.lastCleanupUnix = now
	remove := []string{}
	for id, run := range e.runs {
		if _, active := e.activeRuns[id]; active {
			continue
		}
		if run == nil {
			remove = append(remove, id)
			continue
		}
		if run.Status != "done" && run.Status != "error" {
			continue
		}
		if now-run.UpdatedAt >= e.runTTLSeconds {
			remove = append(remove, id)
		}
	}
	for _, id := range remove {
		delete(e.runs, id)
	}
	if len(e.runs) <= e.maxRunsKeep {
		return
	}
	type pair struct {
		id string
		ts int64
	}
	donePairs := make([]pair, 0, len(e.runs))
	for id, run := range e.runs {
		if run == nil {
			continue
		}
		if _, active := e.activeRuns[id]; active {
			continue
		}
		if run.Status == "done" || run.Status == "error" {
			donePairs = append(donePairs, pair{id: id, ts: run.UpdatedAt})
		}
	}
	sort.Slice(donePairs, func(i, j int) bool { return donePairs[i].ts < donePairs[j].ts })
	for len(e.runs) > e.maxRunsKeep && len(donePairs) > 0 {
		p := donePairs[0]
		donePairs = donePairs[1:]
		delete(e.runs, p.id)
	}
}

func (e *Engine) appendDeadLetterLocked(run *Run, task *Task, node Node, reason string) {
	if run == nil || task == nil {
		return
	}
	item := DeadLetterTask{
		ID:                fmt.Sprintf("dl-%d", time.Now().UnixNano()),
		RunID:             run.ID,
		PipelineID:        run.PipelineID,
		NodeID:            node.ID,
		ModuleID:          node.ModuleID,
		Action:            node.Action,
		FinalStatus:       task.Status,
		Reason:            reason,
		Attempts:          task.Attempts,
		MaxAttempts:       task.MaxAttempts,
		FirstSeenAtUnix:   run.CreatedAt,
		LastAttemptAtUnix: time.Now().Unix(),
		InputSnapshot:     buildNodeInput(run.ID, node, run.Input, run),
		LastError:         task.Error,
	}
	e.deadLetters = append(e.deadLetters, item)
	if len(e.deadLetters) > 5000 {
		maxKeep := effectiveDefaultInt(e.deadLetterMaxKeep, 5000)
		e.deadLetters = e.deadLetters[len(e.deadLetters)-maxKeep:]
	}
	_ = e.deadLetterStore.save(e.deadLetters)
}

func (e *Engine) nextWaitDuration() time.Duration {
	e.mu.RLock()
	defer e.mu.RUnlock()
	now := time.Now().Unix()
	next := int64(0)
	for runID := range e.activeRuns {
		run := e.runs[runID]
		if run == nil {
			continue
		}
		for _, t := range run.Tasks {
			if t.Status != "pending" {
				continue
			}
			if t.NotBeforeUnix <= now {
				return 10 * time.Millisecond
			}
			if next == 0 || t.NotBeforeUnix < next {
				next = t.NotBeforeUnix
			}
		}
	}
	if next == 0 {
		return 5 * time.Second
	}
	waitSec := next - now
	if waitSec <= 0 {
		return 10 * time.Millisecond
	}
	return time.Duration(waitSec) * time.Second
}

func (e *Engine) notifyDispatchLocked() {
	select {
	case e.wakeCh <- struct{}{}:
	default:
	}
}

func (e *Engine) admissionAllows(node Node, run *Run) bool {
	if !e.admissionPolicy.Enable {
		return true
	}
	if e.isHeavy(node) && e.heavyRunning >= effectiveDefaultInt(e.admissionPolicy.MaxHeavyRunning, 1) {
		return false
	}
	_ = run
	return true
}

func (e *Engine) isHeavy(node Node) bool {
	threshold := effectiveDefaultInt(e.admissionPolicy.HeavyTimeoutMS, 120000)
	tm := node.TimeoutMS
	if tm <= 0 {
		tm = 0
	}
	return tm >= threshold
}

func (e *Engine) moduleCircuitAllows(moduleID string, now int64) bool {
	if !e.circuitBreakerPolicy.Enable {
		return true
	}
	until := e.moduleCircuitOpenUntil[moduleID]
	return until <= now
}

func (e *Engine) onModuleFailureLocked(moduleID string, now int64) {
	if !e.circuitBreakerPolicy.Enable {
		return
	}
	e.moduleFailures[moduleID]++
	threshold := effectiveDefaultInt(e.circuitBreakerPolicy.FailureThreshold, 5)
	if e.moduleFailures[moduleID] >= threshold {
		openSec := int64(effectiveDefaultInt(e.circuitBreakerPolicy.OpenSeconds, 30))
		e.moduleCircuitOpenUntil[moduleID] = now + openSec
		e.moduleFailures[moduleID] = 0
	}
}

func (e *Engine) allowDeadlineExtension(task *Task) bool {
	if task == nil {
		return false
	}
	if !e.deadlinePolicy.RequireProgressForExtension {
		return true
	}
	// Progress-gated extension: only allow one extension per successful attempt change.
	return task.Attempts > task.DeadlineExtensions
}

func effectiveDefaultInt(v, d int) int {
	if v <= 0 {
		return d
	}
	return v
}

func buildNodeInput(runID string, node Node, runInput map[string]any, run *Run) map[string]any {
	// Backward-compatible default: passthrough full run input.
	if len(node.InputMapping) == 0 {
		return runInput
	}
	out := map[string]any{}
	for _, m := range node.InputMapping {
		to := m.To
		if to == "" {
			continue
		}
		from := m.From
		if from == "" {
			from = "run_input"
		}
		switch from {
		case "const":
			out[to] = m.Value
		case "runtime":
			switch m.Path {
			case "run_id":
				out[to] = runID
			case "node_id":
				out[to] = node.ID
			case "pipeline_id":
				if run != nil {
					out[to] = run.PipelineID
				}
			}
		case "task_output":
			if run == nil {
				continue
			}
			t := run.Tasks[m.Task]
			if t == nil || t.Output == nil {
				continue
			}
			if m.Path == "" {
				out[to] = t.Output
			} else if v, ok := getByDotPath(t.Output, m.Path); ok {
				out[to] = v
			}
		default: // run_input
			if m.Path == "" {
				out[to] = runInput
			} else if v, ok := getByDotPath(runInput, m.Path); ok {
				out[to] = v
			}
		}
	}
	normalizeFileGatewayPathInput(node.ModuleID, out)
	return out
}

func normalizeFileGatewayPathInput(moduleID string, input map[string]any) {
	if input == nil || !moduleUsesFileGateway(moduleID) {
		return
	}
	rawPath, _ := input["path"].(string)
	rawPath = strings.TrimSpace(rawPath)
	if rawPath == "" {
		return
	}
	ownerUserID, _ := input["owner_user_id"].(string)
	ownerUserID = strings.TrimSpace(ownerUserID)
	if ownerUserID == "" {
		ownerUserID = ownerUserIDFromPath(rawPath)
	}
	input["path"] = fileGatewayLogicalReadPath(rawPath, ownerUserID)
}

func moduleUsesFileGateway(moduleID string) bool {
	switch strings.TrimSpace(moduleID) {
	case "context-gate-module", "thumbnail-module", "animal-pipeline-module", "text-index-module", "doc-ocr-module":
		return true
	default:
		return false
	}
}

func ownerUserIDFromPath(p string) string {
	segs := splitPath(p)
	for i := 0; i+1 < len(segs); i++ {
		if strings.EqualFold(segs[i], "users") {
			return strings.TrimSpace(segs[i+1])
		}
	}
	return ""
}

func fileGatewayLogicalReadPath(pathValue, ownerUserID string) string {
	p := strings.TrimSpace(strings.ReplaceAll(pathValue, "\\", "/"))
	if p == "" {
		return ""
	}
	if !strings.HasPrefix(p, "/") {
		return strings.TrimLeft(p, "/")
	}
	uid := strings.TrimSpace(ownerUserID)
	if uid != "" {
		lowerP := strings.ToLower(p)
		needle := "/users/" + strings.ToLower(uid) + "/"
		if idx := strings.Index(lowerP, needle); idx >= 0 {
			start := idx + len(needle)
			if start < len(p) {
				if out := strings.TrimLeft(p[start:], "/"); out != "" {
					return out
				}
			}
		}
	}
	for _, root := range []string{
		"/mnt/data/tank/", "/data/tank/", "/tank/",
		"/mnt/data/users/", "/mnt/data/",
	} {
		if len(p) >= len(root) && strings.EqualFold(p[:len(root)], root) {
			if out := strings.TrimLeft(p[len(root):], "/"); out != "" {
				return out
			}
			break
		}
	}
	return strings.TrimLeft(p, "/")
}

func splitPath(p string) []string {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	p = strings.Trim(p, "/")
	if p == "" {
		return nil
	}
	raw := strings.Split(p, "/")
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		s = strings.TrimSpace(s)
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func getByDotPath(src map[string]any, path string) (any, bool) {
	if src == nil {
		return nil, false
	}
	cur := any(src)
	parts := splitDot(path)
	for _, p := range parts {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		v, ok := m[p]
		if !ok {
			return nil, false
		}
		cur = v
	}
	return cur, true
}

func splitDot(path string) []string {
	out := []string{}
	buf := ""
	for _, r := range path {
		if r == '.' {
			if buf != "" {
				out = append(out, buf)
				buf = ""
			}
			continue
		}
		buf += string(r)
	}
	if buf != "" {
		out = append(out, buf)
	}
	return out
}
