package scheduler

import (
	"fmt"
	"strconv"
)

func evaluateWhen(run *Run, cond *Condition) (bool, string) {
	if cond == nil {
		return true, ""
	}
	ok, err := evalCondition(run, cond)
	if err != nil {
		return false, "when eval error: " + err.Error()
	}
	if !ok {
		return false, "when condition not satisfied"
	}
	return true, ""
}

func evalCondition(run *Run, cond *Condition) (bool, error) {
	if cond == nil {
		return true, nil
	}
	if len(cond.All) > 0 {
		for _, c := range cond.All {
			ok, err := evalCondition(run, &c)
			if err != nil {
				return false, err
			}
			if !ok {
				return false, nil
			}
		}
		return true, nil
	}
	if len(cond.Any) > 0 {
		for _, c := range cond.Any {
			ok, err := evalCondition(run, &c)
			if err != nil {
				return false, err
			}
			if ok {
				return true, nil
			}
		}
		return false, nil
	}
	if cond.Not != nil {
		ok, err := evalCondition(run, cond.Not)
		if err != nil {
			return false, err
		}
		return !ok, nil
	}
	if cond.Eq != nil {
		l, lok, err := resolveOperand(run, cond.Eq.Left)
		if err != nil {
			return false, err
		}
		r, rok, err := resolveOperand(run, cond.Eq.Right)
		if err != nil {
			return false, err
		}
		if !lok || !rok {
			return false, nil
		}
		return fmt.Sprintf("%v", l) == fmt.Sprintf("%v", r), nil
	}
	if cond.Gt != nil {
		l, lok, err := resolveOperand(run, cond.Gt.Left)
		if err != nil {
			return false, err
		}
		r, rok, err := resolveOperand(run, cond.Gt.Right)
		if err != nil {
			return false, err
		}
		if !lok || !rok {
			return false, nil
		}
		lf, lok := asFloat64(l)
		rf, rok := asFloat64(r)
		if !lok || !rok {
			return false, nil
		}
		return lf > rf, nil
	}
	if cond.Exists != nil {
		_, ok, err := resolveOperand(run, *cond.Exists)
		if err != nil {
			return false, err
		}
		return ok, nil
	}
	return true, nil
}

func resolveOperand(run *Run, op OperandSource) (any, bool, error) {
	from := op.From
	if from == "" {
		from = "const"
	}
	switch from {
	case "const":
		return op.Value, true, nil
	case "runtime":
		switch op.Path {
		case "run_id":
			return run.ID, true, nil
		case "pipeline_id":
			return run.PipelineID, true, nil
		default:
			return nil, false, nil
		}
	case "run_input":
		if op.Path == "" {
			return run.Input, true, nil
		}
		v, ok := getByDotPath(run.Input, op.Path)
		return v, ok, nil
	case "task_output":
		if op.Task == "" {
			return nil, false, fmt.Errorf("task_output operand requires task")
		}
		t := run.Tasks[op.Task]
		if t == nil || t.Output == nil {
			return nil, false, nil
		}
		if op.Path == "" {
			return t.Output, true, nil
		}
		v, ok := getByDotPath(t.Output, op.Path)
		return v, ok, nil
	default:
		return nil, false, fmt.Errorf("unknown operand from=%s", from)
	}
}

func asFloat64(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case string:
		f, err := strconv.ParseFloat(x, 64)
		return f, err == nil
	default:
		f, err := strconv.ParseFloat(fmt.Sprintf("%v", v), 64)
		return f, err == nil
	}
}
