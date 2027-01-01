//go:build linux

package main

import (
	"sync"
	"testing"
	"time"
)

func TestClassifyCPUSensor(t *testing.T) {
	for _, name := range []string{"coretemp", "k10temp", "zenpower"} {
		primary, fallback := classifyCPUSensor([]byte(name))
		if !primary || fallback {
			t.Fatalf("classifyCPUSensor(%q) = (%v,%v), want primary", name, primary, fallback)
		}
	}
	for _, name := range []string{"cpu_thermal", "acpitz"} {
		primary, fallback := classifyCPUSensor([]byte(name))
		if primary || !fallback {
			t.Fatalf("classifyCPUSensor(%q) = (%v,%v), want fallback", name, primary, fallback)
		}
	}
	if primary, fallback := classifyCPUSensor([]byte("nvme")); primary || fallback {
		t.Fatalf("classifyCPUSensor(nvme) = (%v,%v), want neither", primary, fallback)
	}
}

func TestReserveGPURefreshSerializes(t *testing.T) {
	cp := t.TempDir() + "/tmux-gpu-out"
	now := time.Now().UnixNano()
	m := gpuMetrics{gpuTenths: 500, hasTemp: true, tempC: 40}

	results := make(chan bool, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results <- reserveGPURefresh(cp, now, m)
		}()
	}
	wg.Wait()
	close(results)
	trues := 0
	for r := range results {
		if r {
			trues++
		}
	}
	if trues != 1 {
		t.Fatalf("reserveGPURefresh concurrent claims = %d, want 1", trues)
	}
	if reserveGPURefresh(cp, now+int64(time.Second), m) {
		t.Fatal("reserveGPURefresh should skip a fresh lease")
	}
	writeGPUCache(cp, now-int64(20*time.Second), m, true)
	if !reserveGPURefresh(cp, now, m) {
		t.Fatal("reserveGPURefresh should claim a stale lease")
	}
}
