package scheduler

type RunMode string

const (
	ModeRealtime  RunMode = "realtime"
	ModeDelayed   RunMode = "delayed"
	ModeScheduled RunMode = "scheduled"
)

type JoinMode string

const (
	JoinAll JoinMode = "all"
	JoinAny JoinMode = "any"
)

type Pipeline struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Nodes []Node `json:"nodes"`
}

type Node struct {
	ID                    string             `json:"id"`
	ModuleID              string             `json:"module_id"`
	Service               string             `json:"service,omitempty"`
	Action                string             `json:"action"`
	DependsOn             []string           `json:"depends_on"`
	Join                  JoinMode           `json:"join"`
	RunMode               RunMode            `json:"run_mode"`
	DelaySec              int                `json:"delay_sec"`
	ScheduleDelaySec      int                `json:"schedule_delay_sec"`
	Parallelism           int                `json:"parallelism"`
	ConcurrencyKey        string             `json:"concurrency_key"`
	TimeoutMS             int                `json:"timeout_ms"`
	DeadlineExtensionMS   int                `json:"deadline_extension_ms"`
	MaxDeadlineExtensions int                `json:"max_deadline_extensions"`
	RetryMax              int                `json:"retry_max"`
	RetryBackoffMS        int                `json:"retry_backoff_ms"`
	OnFailure             string             `json:"on_failure"`
	Delivery              string             `json:"delivery"` // invoke|enqueue|broadcast
	When                  *Condition         `json:"when,omitempty"`
	InputMapping          []InputMappingItem `json:"input_mapping"`
}

type Condition struct {
	All    []Condition    `json:"all,omitempty"`
	Any    []Condition    `json:"any,omitempty"`
	Not    *Condition     `json:"not,omitempty"`
	Eq     *EqCondition   `json:"eq,omitempty"`
	Gt     *EqCondition   `json:"gt,omitempty"`
	Exists *OperandSource `json:"exists,omitempty"`
}

type EqCondition struct {
	Left  OperandSource `json:"left"`
	Right OperandSource `json:"right"`
}

type OperandSource struct {
	From  string `json:"from,omitempty"` // run_input|task_output|runtime|const
	Path  string `json:"path,omitempty"`
	Task  string `json:"task,omitempty"`
	Value any    `json:"value,omitempty"`
}

type InputMappingItem struct {
	To    string `json:"to"`
	From  string `json:"from"` // run_input | task_output | const | runtime
	Path  string `json:"path,omitempty"`
	Task  string `json:"task,omitempty"`
	Value any    `json:"value,omitempty"`
}

type Run struct {
	ID         string           `json:"id"`
	PipelineID string           `json:"pipeline_id"`
	Status     string           `json:"status"`
	Input      map[string]any   `json:"input"`
	Tasks      map[string]*Task `json:"tasks"`
	CreatedAt  int64            `json:"created_at"`
	UpdatedAt  int64            `json:"updated_at"`
}

type Task struct {
	NodeID             string         `json:"node_id"`
	Status             string         `json:"status"`
	NotBeforeUnix      int64          `json:"not_before_unix"`
	StartedAtUnix      int64          `json:"started_at_unix,omitempty"`
	FinishedAtUnix     int64          `json:"finished_at_unix,omitempty"`
	ConcurrencyKey     string         `json:"concurrency_key,omitempty"`
	Attempts           int            `json:"attempts"`
	MaxAttempts        int            `json:"max_attempts"`
	TimeoutMS          int            `json:"timeout_ms"`
	DeadlineExtensions int            `json:"deadline_extensions"`
	LastBackoffMS      int            `json:"last_backoff_ms,omitempty"`
	Output             map[string]any `json:"output,omitempty"`
	SkipReason         string         `json:"skip_reason,omitempty"`
	Error              string         `json:"error,omitempty"`
}

type DeadLetterTask struct {
	ID                string         `json:"id"`
	RunID             string         `json:"run_id"`
	PipelineID        string         `json:"pipeline_id"`
	NodeID            string         `json:"node_id"`
	ModuleID          string         `json:"module_id"`
	Action            string         `json:"action"`
	FinalStatus       string         `json:"final_status"`
	Reason            string         `json:"reason"`
	Attempts          int            `json:"attempts"`
	MaxAttempts       int            `json:"max_attempts"`
	FirstSeenAtUnix   int64          `json:"first_seen_at_unix"`
	LastAttemptAtUnix int64          `json:"last_attempt_at_unix"`
	InputSnapshot     map[string]any `json:"input_snapshot,omitempty"`
	LastError         string         `json:"last_error,omitempty"`
}
