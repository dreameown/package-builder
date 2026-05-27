package main

import "sync/atomic"

type StoreService struct {
	cmdCh    chan storeCommand
	snapshot atomic.Value
}

func NewStoreService(initial Store) *StoreService {
	st := ensureStoreMaps(initial)
	svc := &StoreService{
		cmdCh: make(chan storeCommand, 256),
	}
	svc.snapshot.Store(cloneStore(st))
	go svc.loop(st)
	return svc
}

func (s *StoreService) loop(state Store) {
	for cmd := range s.cmdCh {
		val, err := cmd.fn(&state)
		if err == nil && cmd.mutate {
			s.snapshot.Store(cloneStore(state))
		}
		cmd.resp <- storeResult{value: val, err: err}
	}
}

func (s *StoreService) DoRead(fn func(*Store) (any, error)) (any, error) {
	resp := make(chan storeResult, 1)
	s.cmdCh <- storeCommand{mutate: false, fn: fn, resp: resp}
	r := <-resp
	return r.value, r.err
}

func (s *StoreService) DoWrite(fn func(*Store) (any, error)) (any, error) {
	resp := make(chan storeResult, 1)
	s.cmdCh <- storeCommand{mutate: true, fn: fn, resp: resp}
	r := <-resp
	return r.value, r.err
}

func (s *StoreService) Snapshot() Store {
	v := s.snapshot.Load()
	if v == nil {
		return ensureStoreMaps(Store{})
	}
	st, ok := v.(Store)
	if !ok {
		return ensureStoreMaps(Store{})
	}
	return st
}

func ensureStoreMaps(st Store) Store {
	if st.Assets == nil {
		st.Assets = map[string]map[string]any{}
	}
	if st.Segments == nil {
		st.Segments = map[string]map[string]any{}
	}
	if st.Embeddings == nil {
		st.Embeddings = map[string]Embedding{}
	}
	if st.ClusterMembers == nil {
		st.ClusterMembers = map[string][]string{}
	}
	if st.DeletedAssets == nil {
		st.DeletedAssets = map[string]int64{}
	}
	return st
}

func cloneStore(in Store) Store {
	in = ensureStoreMaps(in)
	out := Store{
		Assets:         make(map[string]map[string]any, len(in.Assets)),
		Segments:       make(map[string]map[string]any, len(in.Segments)),
		Embeddings:     make(map[string]Embedding, len(in.Embeddings)),
		ClusterMembers: make(map[string][]string, len(in.ClusterMembers)),
		DeletedAssets:  make(map[string]int64, len(in.DeletedAssets)),
	}
	for k, v := range in.Assets {
		if v == nil {
			out.Assets[k] = nil
			continue
		}
		m := make(map[string]any, len(v))
		for mk, mv := range v {
			m[mk] = mv
		}
		out.Assets[k] = m
	}
	for k, v := range in.Segments {
		if v == nil {
			out.Segments[k] = nil
			continue
		}
		m := make(map[string]any, len(v))
		for mk, mv := range v {
			m[mk] = mv
		}
		out.Segments[k] = m
	}
	for k, v := range in.Embeddings {
		out.Embeddings[k] = v
	}
	for k, v := range in.ClusterMembers {
		cp := make([]string, len(v))
		copy(cp, v)
		out.ClusterMembers[k] = cp
	}
	for k, v := range in.DeletedAssets {
		out.DeletedAssets[k] = v
	}
	return out
}
