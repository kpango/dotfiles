package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestZeroAndRemoveOverwritesInode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "pin")
	if err := os.WriteFile(path, []byte("secret-pin"), 0o600); err != nil {
		t.Fatal(err)
	}
	hard := filepath.Join(dir, "hardlink")
	if err := os.Link(path, hard); err != nil {
		t.Skipf("hardlink unavailable: %v", err)
	}
	zeroAndRemove(path)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("zeroAndRemove left %s behind: %v", path, err)
	}
	data, err := os.ReadFile(hard)
	if err != nil {
		t.Fatal(err)
	}
	for i, b := range data {
		if b != 0 {
			t.Fatalf("byte %d not zeroed: %q", i, data)
		}
	}
}

func TestPrompterFailsClosedWhenTempUnavailable(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	t.Setenv("XDG_RUNTIME_DIR", missing)
	t.Setenv("TMPDIR", missing)
	p := &tmuxPrompter{sock: "/nonexistent"}
	if p.Confirm(context.Background(), "confirm?") {
		t.Fatal("Confirm must fail closed when temp file cannot be created")
	}
	if p.GetPin(context.Background(), "t", "p", "") {
		t.Fatal("GetPin must fail closed when temp file cannot be created")
	}
}

func TestEncodePinD(t *testing.T) {
	if got := string(encodePinD(nil)); got != "D \n" {
		t.Fatalf("empty pin = %q", got)
	}
	if got := string(encodePinD([]byte("p%ss"))); got != "D p%25ss\n" {
		t.Fatalf("encoded pin = %q", got)
	}
	long := bytes.Repeat([]byte("a"), 600)
	enc := encodePinD(long)
	if len(enc) != 2+len(long)+1 || !bytes.HasPrefix(enc, []byte("D ")) || enc[len(enc)-1] != '\n' {
		t.Fatalf("long pin encoding invalid: len=%d", len(enc))
	}
	if got := assuanDecode(enc[2 : len(enc)-1]); got != string(long) {
		t.Fatalf("long pin round trip len=%d", len(got))
	}
}

func TestAssuanRoundTrip(t *testing.T) {
	in := []byte("p%25ss word")
	dec := assuanDecode(in)
	enc := string(assuanEncode([]byte(dec)))
	if got := assuanDecode([]byte(enc)); got != dec {
		t.Fatalf("round trip = %q, want %q", got, dec)
	}
}
