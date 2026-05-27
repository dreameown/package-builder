package main

import "sync/atomic"

var (
	cfgGlobal Config
	storeSvc  *StoreService
	storePath string
	metrics   = struct {
		upsertTotal   atomic.Int64
		upsertFailed  atomic.Int64
		deleteTotal   atomic.Int64
		deleteFailed  atomic.Int64
		searchTotal   atomic.Int64
		searchFailed  atomic.Int64
		recallSamples atomic.Int64
		recallHitSum  atomic.Int64
		clusterTotal  atomic.Int64
		clusterFailed atomic.Int64
	}{}
)
