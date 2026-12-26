//go:build linux

package main

import "testing"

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
