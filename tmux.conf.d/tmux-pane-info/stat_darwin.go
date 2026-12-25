//go:build darwin

package main

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

// statMtimeNs returns st's mtime in nanoseconds. Darwin's syscall.Stat_t
// exposes this as the Mtimespec field (Linux uses Mtim instead — see
// stat_linux.go). Field name is the only difference; Timespec.Sec/Nsec are
// int64 on both platforms.
func statMtimeNs(st *syscall.Stat_t) int64 {
	return st.Mtimespec.Sec*1e9 + st.Mtimespec.Nsec
}

// statBuf stats the path given as a null-terminated byte slice (Darwin fallback).
func statBuf(path []byte, st *syscall.Stat_t) syscall.Errno {
	if len(path) == 0 {
		return syscall.EINVAL
	}
	if err := syscall.Stat(string(path[:len(path)-1]), st); err != nil {
		return err.(syscall.Errno)
	}
	return 0
}

// openBuf opens the path given as a null-terminated byte slice (Darwin fallback).
func openBuf(path []byte, flags int) (int, syscall.Errno) {
	if len(path) == 0 {
		return -1, syscall.EINVAL
	}
	fd, err := syscall.Open(string(path[:len(path)-1]), flags, 0)
	if err != nil {
		return -1, err.(syscall.Errno)
	}
	return fd, 0
}

func diskUsageGB() (used, total uint64, pct int, ok bool) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs("/", &stat); err != nil {
		return 0, 0, 0, false
	}
	bsize := uint64(stat.Bsize)
	totalBytes := stat.Blocks * bsize
	freeBytes := stat.Bfree * bsize
	pct = diskUsagePct(totalBytes, freeBytes)
	var usedBytes uint64
	if totalBytes > freeBytes {
		usedBytes = totalBytes - freeBytes
	}
	return usedBytes / (1024 * 1024 * 1024), totalBytes / (1024 * 1024 * 1024), pct, true
}

func diskSegment() {
	used, total, pct, ok := diskUsageGB()
	if !ok {
		return
	}
	var buf [64]byte
	os.Stdout.Write(appendDiskUsage(buf[:0], used, total, pct))
}

func rightSegment() {
	cpuTenths, ramTenths := darwinSysMetrics()
	var kbuf [256]byte
	kube := appendKubeSegment(kbuf[:0], "green", "brightcyan")
	var buf [512]byte
	os.Stdout.Write(buildRightStatusBytes(
		buf[:0],
		cpuTenths,
		0, false,
		ramTenths,
		gpuMetrics{}, false,
		0, 0, 0, false,
		kube,
	))
}

func darwinSysMetrics() (cpuTenths, ramTenths int) {
	cp := cacheDir + "/tmux-sys-darwin"
	now := time.Now().UnixNano()
	if cdata, err := os.ReadFile(cp); err == nil {
		ts, r1, ok1 := parseUintField(cdata)
		c, r2, ok2 := parseUintField(r1)
		m, _, ok3 := parseUintField(r2)
		if ok1 && ok2 && ok3 && now-int64(ts) >= 0 && now-int64(ts) < int64(3*time.Second) {
			return int(c), int(m)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()

	if out, err := exec.CommandContext(ctx, "ps", "-A", "-o", "%cpu").Output(); err == nil {
		var sumTenths int64
		for _, line := range bytes.Split(out, []byte{'\n'}) {
			line = bytes.TrimSpace(line)
			if len(line) == 0 || line[0] == '%' {
				continue
			}
			if f, ferr := strconv.ParseFloat(string(line), 64); ferr == nil {
				sumTenths += int64(f*10 + 0.5)
			}
		}
		ncpu := int64(runtime.NumCPU())
		if ncpu < 1 {
			ncpu = 1
		}
		cpuTenths = int((sumTenths + ncpu/2) / ncpu)
		if cpuTenths > 1000 {
			cpuTenths = 1000
		}
	}

	if out, err := exec.CommandContext(ctx, "vm_stat").Output(); err == nil {
		var usedCached, cached, free uint64
		for _, line := range bytes.Split(out, []byte{'\n'}) {
			idx := bytes.IndexByte(line, ':')
			if idx < 0 {
				continue
			}
			key := line[:idx]
			val, _, ok := parseUintField(line[idx+1:])
			if !ok {
				continue
			}
			switch {
			case bytes.Equal(key, []byte("Pages active")),
				bytes.Equal(key, []byte("Pages inactive")),
				bytes.Equal(key, []byte("Pages speculative")),
				bytes.Equal(key, []byte("Pages wired down")),
				bytes.Equal(key, []byte("Pages occupied by compressor")):
				usedCached += val
			case bytes.Equal(key, []byte("Pages purgeable")),
				bytes.Equal(key, []byte("File-backed pages")):
				cached += val
			case bytes.Equal(key, []byte("Pages free")):
				free += val
			}
		}
		var used uint64
		if usedCached > cached {
			used = usedCached - cached
		}
		tot := usedCached + free
		if tot > 0 {
			ramTenths = int((used*1000 + tot/2) / tot)
		}
	}

	var buf [96]byte
	b := strconv.AppendInt(buf[:0], now, 10)
	b = append(b, ' ')
	b = strconv.AppendInt(b, int64(cpuTenths), 10)
	b = append(b, ' ')
	b = strconv.AppendInt(b, int64(ramTenths), 10)
	b = append(b, '\n')
	tmp := tempCachePath(cp)
	if err := os.WriteFile(tmp, b, 0o644); err == nil {
		_ = os.Rename(tmp, cp)
	} else if os.IsNotExist(err) {
		_ = os.MkdirAll(cacheDir, 0o755)
		if err := os.WriteFile(tmp, b, 0o644); err == nil {
			_ = os.Rename(tmp, cp)
		}
	}
	return cpuTenths, ramTenths
}
