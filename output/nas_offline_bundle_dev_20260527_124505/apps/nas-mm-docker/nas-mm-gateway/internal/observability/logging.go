package observability

import (
	"log"
	"strings"
)

type Level int

const (
	LevelDebug Level = iota
	LevelInfo
	LevelWarn
	LevelError
)

var current = LevelInfo

func SetLevel(raw string) {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch s {
	case "debug":
		current = LevelDebug
	case "warn", "warning":
		current = LevelWarn
	case "error":
		current = LevelError
	default:
		current = LevelInfo
	}
}

func Debugf(format string, args ...any) {
	if current <= LevelDebug {
		log.Printf("[debug] "+format, args...)
	}
}

func Infof(format string, args ...any) {
	if current <= LevelInfo {
		log.Printf("[info] "+format, args...)
	}
}

func Warnf(format string, args ...any) {
	if current <= LevelWarn {
		log.Printf("[warn] "+format, args...)
	}
}

func Errorf(format string, args ...any) {
	if current <= LevelError {
		log.Printf("[error] "+format, args...)
	}
}
