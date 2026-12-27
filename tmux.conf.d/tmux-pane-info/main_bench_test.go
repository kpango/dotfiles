package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func silenceStdout(b *testing.B) {
	b.Helper()
	orig := os.Stdout
	os.Stdout, _ = os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	b.Cleanup(func() {
		os.Stdout.Close()
		os.Stdout = orig
	})
}

func BenchmarkReadCacheHit(b *testing.B) {
	dir := "/home/kpango/go/src/github.com/kpango/dotfiles"
	silenceStdout(b)
	paneOut(dir, false) // prime cache
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		paneOut(dir, false)
	}
}

func BenchmarkReadCacheHitBranch(b *testing.B) {
	dir := "/home/kpango/go/src/github.com/kpango/dotfiles"
	silenceStdout(b)
	paneOut(dir, true)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		paneOut(dir, true)
	}
}

func BenchmarkFindGitHeadPath(b *testing.B) {
	dir := "/home/kpango/go/src/github.com/kpango/dotfiles"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _ = findGitHeadPath(dir)
	}
}

func BenchmarkAbbreviatePath(b *testing.B) {
	dir := "/home/kpango/go/src/github.com/kpango/dotfiles"
	var buf [256]byte
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = abbreviatePath(buf[:0], dir)
	}
}

func TestAbbreviatePath(t *testing.T) {
	tests := []struct {
		name string
		dir  string
		want string
	}{
		{"exact home", homeDir, "~"},
		{"home trailing slash", homeDir + "/", "~/"},
		{"home single subfolder", homeDir + "/dotfiles", "~/dotfiles"},
		{"home nested path", homeDir + "/go/src/github.com/kpango/dotfiles", "~/g/s/g/k/dotfiles"},
		{"home deep nested", homeDir + "/foo/bar/baz/qux", "~/f/b/b/qux"},
		{"home trailing slash nested", homeDir + "/foo/bar/", "~/f/b/"},
		{"home consecutive slashes", homeDir + "//foo", "~//foo"},
		{"home prefix in other name", "/home/kpango-other/dir", "/h/k/dir"},
		{"root dir", "/", "/"},
		{"empty string", "", ""},
		{"single root subfolder", "/var", "/var"},
		{"two root subfolders", "/var/log", "/v/log"},
		{"syslog path", "/var/log/syslog", "/v/l/syslog"},
		{"nginx log path", "/var/log/nginx/access.log", "/v/l/n/access.log"},
		{"deep non-home path", "/a/b/c/d/e", "/a/b/c/d/e"},
		{"trailing slash non-home", "/a/b/c/", "/a/b/c/"},
		{"relative single", "relative", "relative"},
		{"relative two", "relative/path", "r/path"},
		{"relative three", "relative/path/to/target", "r/p/t/target"},
		{"multibyte unicode", homeDir + "/ドキュメント/開発/dotfiles", "~/ド/開/dotfiles"},
		{"emoji unicode", "/tmp/🚀project/src", "/t/🚀/src"},
	}

	var buf [256]byte
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := string(abbreviatePath(buf[:0], tc.dir))
			if got != tc.want {
				t.Fatalf("abbreviatePath(%q) = %q, want %q", tc.dir, got, tc.want)
			}
		})
	}
}

func BenchmarkReadCacheToStdout(b *testing.B) {
	dir := "/home/kpango/go/src/github.com/kpango/dotfiles"
	silenceStdout(b)
	paneOut(dir, false) // prime cache

	var cpBuf [128]byte
	cpNT := appendCachePathNT(cpBuf[:0], dir)
	headMtime, headHash := findGitHeadMtime(dir)
	var keyBuf [512]byte
	key := keyBuf[:0]
	key = append(key, dir...)
	key = append(key, ':')
	key = strconv.AppendInt(key, headMtime, 10)
	key = append(key, ':')
	key = strconv.AppendUint(key, headHash, 16)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		readCacheToStdout(cpNT, key, false)
	}
}

func BenchmarkPaneSegmentCacheHit(b *testing.B) {
	dir := "/home/kpango/go/src/github.com/kpango/dotfiles"
	silenceStdout(b)
	paneSegment(dir) // prime cache
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		paneSegment(dir)
	}
}

func BenchmarkWriteSegment(b *testing.B) {
	sp := []byte("~/g/s/g/k/dotfiles")
	br := []byte(" main")
	silenceStdout(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		writeSegment(sp, br)
	}
}

// Ensure io is used (suppress LSP warning).
var _ io.Writer = io.Discard

func TestParseProcStatAndCalcCPU(t *testing.T) {
	tests := []struct {
		name       string
		snap1      string
		snap2      string
		wantTenths int
		wantOK     bool
	}{
		{
			name:       "25 percent busy",
			snap1:      "cpu  1000 0 500 8500 0 0 0 0 0 0\ncpu0 500 0 250 4250\n",
			snap2:      "cpu  1200 0 550 9250 0 0 0 0 0 0\ncpu0 600 0 275 4625\n",
			wantTenths: 250,
			wantOK:     true,
		},
		{
			name:       "idle plus iowait counted as idle",
			snap1:      "cpu  100 0 100 700 100 0 0 0\n",
			snap2:      "cpu  110 0 100 780 110 0 0 0\n",
			wantTenths: 100,
			wantOK:     true,
		},
		{
			name:       "counter reset rejected",
			snap1:      "cpu  5000 0 500 8500 0 0 0 0\n",
			snap2:      "cpu  1000 0 500 8500 0 0 0 0\n",
			wantTenths: 0,
			wantOK:     false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t1, i1, ok1 := parseProcStatCPU([]byte(tc.snap1))
			t2, i2, ok2 := parseProcStatCPU([]byte(tc.snap2))
			if !ok1 || !ok2 {
				t.Fatalf("parseProcStatCPU failed: ok1=%v ok2=%v", ok1, ok2)
			}
			got, ok := calcCPUTenths(t1, i1, t2, i2)
			if ok != tc.wantOK || got != tc.wantTenths {
				t.Fatalf("calcCPUTenths() = (%d, %v), want (%d, %v)", got, ok, tc.wantTenths, tc.wantOK)
			}
		})
	}
}

func TestParseMeminfoTenths(t *testing.T) {
	tests := []struct {
		name       string
		input      string
		wantTenths int
		wantOK     bool
	}{
		{
			name: "modern MemAvailable",
			input: "MemTotal:       32000000 kB\n" +
				"MemFree:         4000000 kB\n" +
				"MemAvailable:   20000000 kB\n" +
				"Buffers:         1000000 kB\n",
			wantTenths: 375,
			wantOK:     true,
		},
		{
			name: "legacy fallback without MemAvailable",
			input: "MemTotal:       10000000 kB\n" +
				"MemFree:         2000000 kB\n" +
				"Buffers:         1000000 kB\n" +
				"Cached:          3000000 kB\n",
			wantTenths: 400,
			wantOK:     true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parseMeminfoTenths([]byte(tc.input))
			if ok != tc.wantOK || got != tc.wantTenths {
				t.Fatalf("parseMeminfoTenths() = (%d, %v), want (%d, %v)", got, ok, tc.wantTenths, tc.wantOK)
			}
		})
	}
}

func TestParseNvidiaCSV(t *testing.T) {
	tests := []struct {
		name     string
		input    string
		wantGPU  int
		wantTemp int
		wantVRAM int
		wantOK   bool
	}{
		{
			name:     "single GPU",
			input:    "6, 45, 3510, 8192\n",
			wantGPU:  60,
			wantTemp: 45,
			wantVRAM: 428,
			wantOK:   true,
		},
		{
			name:     "dual GPU averaged util/temp and summed VRAM",
			input:    "10, 50, 2000, 8000\n30, 60, 6000, 8000\n",
			wantGPU:  200,
			wantTemp: 55,
			wantVRAM: 500,
			wantOK:   true,
		},
		{
			name:   "empty output",
			input:  "\n",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parseNvidiaCSV([]byte(tc.input))
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v", ok, tc.wantOK)
			}
			if !ok {
				return
			}
			if got.gpuTenths != tc.wantGPU || got.tempC != tc.wantTemp || got.vramTenths != tc.wantVRAM {
				t.Fatalf("got %+v, want gpu=%d temp=%d vram=%d", got, tc.wantGPU, tc.wantTemp, tc.wantVRAM)
			}
		})
	}
}

func TestColorAndFormatHelpers(t *testing.T) {
	if got := string(appendLoadColor(nil, 299)); got != "#[fg=green]" {
		t.Fatalf("29.9%% color = %q", got)
	}
	if got := string(appendLoadColor(nil, 300)); got != "#[fg=yellow]" {
		t.Fatalf("30.0%% color = %q", got)
	}
	if got := string(appendLoadColor(nil, 800)); got != "#[fg=red]" {
		t.Fatalf("80.0%% color = %q", got)
	}
	if got := string(appendTempColor(nil, 79)); got != "#[fg=green]" {
		t.Fatalf("79C color = %q", got)
	}
	if got := string(appendTempColor(nil, 80)); got != "#[fg=yellow]" {
		t.Fatalf("80C color = %q", got)
	}
	if got := string(appendTempColor(nil, 90)); got != "#[fg=red]" {
		t.Fatalf("90C color = %q", got)
	}
	if got := string(appendPctTenths(nil, 60)); got != "6.0%" {
		t.Fatalf("appendPctTenths(60) = %q", got)
	}
	if got := string(appendTempC(nil, 9)); got != " 9C" {
		t.Fatalf("appendTempC(9) = %q", got)
	}
	if got := string(appendDiskUsage(nil, 75, 100, 75)); got != "#[fg=#f9e2af]75/100GB" {
		t.Fatalf("appendDiskUsage(75,100,75) = %q", got)
	}
	// Rounding the displayed GiB down must not hide a raw-KiB utilization >=90%.
	if got := string(appendDiskUsage(nil, 0, 1, 96)); got != "#[fg=#f38ba8]0/1GB" {
		t.Fatalf("appendDiskUsage(0,1,96) = %q", got)
	}
}

func BenchmarkDiskSegment(b *testing.B) {
	silenceStdout(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		diskSegment()
	}
}

func BenchmarkRightSegmentCacheHit(b *testing.B) {
	silenceStdout(b)
	rightSegment() // prime caches
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rightSegment()
	}
}

func TestBranchFromHead(t *testing.T) {
	tmpDir := t.TempDir()

	tests := []struct {
		name     string
		content  string
		want     string
		fileMiss bool
	}{
		{
			name:    "standard branch",
			content: "ref: refs/heads/main\n",
			want:    "main",
		},
		{
			name:    "nested feature branch",
			content: "ref: refs/heads/feature/perf-opt\n",
			want:    "feature/perf-opt",
		},
		{
			name:    "detached HEAD commit hash",
			content: "4a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b\n",
			want:    "4a1b2c3",
		},
		{
			name:    "short detached HEAD hash",
			content: "abc12\n",
			want:    "abc12",
		},
		{
			name:    "tag reference",
			content: "ref: refs/tags/v1.0.0\n",
			want:    "v1.0.0",
		},
		{
			name:    "empty file",
			content: "",
			want:    "",
		},
		{
			name:     "non-existent file",
			fileMiss: true,
			want:     "",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			path := tmpDir + "/" + tc.name
			if !tc.fileMiss {
				if err := os.WriteFile(path, []byte(tc.content), 0644); err != nil {
					t.Fatal(err)
				}
			}
			got := string(branchFromHead(path))
			if got != tc.want {
				t.Fatalf("branchFromHead(%q) = %q, want %q", tc.name, got, tc.want)
			}
		})
	}
}

func TestParseKubeConfig(t *testing.T) {
	testYAML := `
apiVersion: v1
clusters:
- cluster:
    server: https://127.0.0.1:6443
  name: test-cluster
contexts:
- context:
    cluster: other-cluster
    namespace: other-ns
  name: other-ctx
- context:
    cluster: test-cluster
    namespace: "my-namespace" # inline comment
  name: 'my-ctx'
- context:
    cluster: default-cluster
  name: default-ctx
current-context: my-ctx # active context
users:
- name: my-ctx
  user:
    token: secret
`
	data := []byte(testYAML)
	ctx := parseKubeCurrentContext(data)
	if ctx != "my-ctx" {
		t.Fatalf("parseKubeCurrentContext = %q, want 'my-ctx'", ctx)
	}

	ns, ok := parseKubeContextNamespace(data, ctx)
	if !ok || ns != "my-namespace" {
		t.Fatalf("parseKubeContextNamespace = (%q, %v), want ('my-namespace', true)", ns, ok)
	}

	// Test default namespace fallback when omitted
	nsDefault, okDefault := parseKubeContextNamespace(data, "default-ctx")
	if !okDefault || nsDefault != "default" {
		t.Fatalf("default fallback = (%q, %v), want ('default', true)", nsDefault, okDefault)
	}

	// Test non-existent context
	if _, okMissing := parseKubeContextNamespace(data, "nonexistent"); okMissing {
		t.Fatalf("parseKubeContextNamespace for nonexistent should return false")
	}
	// '#' inside an unquoted value is preserved unless preceded by whitespace.
	if got := cleanYAMLValue([]byte("prod#blue")); got != "prod#blue" {
		t.Fatalf("cleanYAMLValue(prod#blue) = %q", got)
	}
	if got := cleanYAMLValue([]byte("prod#blue # comment")); got != "prod#blue" {
		t.Fatalf("cleanYAMLValue(prod#blue # comment) = %q", got)
	}
}

func TestCleanYAMLValue(t *testing.T) {
	cases := []struct {
		input string
		want  string
	}{
		{`"my-value"`, `my-value`},
		{`'my-value'`, `my-value`},
		{`"my-value" # comment`, `my-value`},
		{`my-value # comment`, `my-value`},
		{`  simple  `, `simple`},
	}
	for _, tc := range cases {
		if got := cleanYAMLValue([]byte(tc.input)); got != tc.want {
			t.Fatalf("cleanYAMLValue(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestCachePathForDir(t *testing.T) {
	tests := []struct {
		dir      string
		wantHash string
	}{
		{"", "811c9dc5"},
		{"/", "2a0c975e"},
		{"/home/kpango/go/src/github.com/kpango/dotfiles", "9edb8909"},
	}
	for _, tc := range tests {
		path, nt := cachePathForDir(tc.dir)
		wantPath := cacheFilePath + "." + tc.wantHash
		if path != wantPath {
			t.Errorf("cachePathForDir(%q) path = %q, want %q", tc.dir, path, wantPath)
		}
		if len(nt) != len(path)+1 || nt[len(nt)-1] != 0 || string(nt[:len(nt)-1]) != path {
			t.Errorf("cachePathForDir(%q) nt null termination invalid", tc.dir)
		}
	}
}

func TestBuildRightStatus(t *testing.T) {
	gpu := gpuMetrics{
		gpuTenths:  150,
		tempC:      55,
		vramTenths: 420,
		hasTemp:    true,
		hasVRAM:    true,
	}

	// Test 1: Stack buffer vs nil buffer produce identical output
	var buf [512]byte
	outStack := string(buildRightStatus(buf[:0], 250, 48, true, 450, gpu, true, 50, 100, 50, true, "my-kube"))
	outNil := string(buildRightStatus(nil, 250, 48, true, 450, gpu, true, 50, 100, 50, true, "my-kube"))
	if outStack != outNil {
		t.Fatalf("buildRightStatus stack buffer output does not match nil buffer output:\nstack: %q\nnil:   %q", outStack, outNil)
	}

	// Test 2: Invariants in output string
	if len(outStack) == 0 {
		t.Fatal("buildRightStatus returned empty output")
	}
	for _, expected := range []string{"CPU:", "25.0%", "48C", "RAM:", "45.0%", "GPU:", "15.0%", "55C", "VRAM:", "42.0%", "VOL:", "50/100GB", "my-kube"} {
		if !strings.Contains(outStack, expected) {
			t.Errorf("expected buildRightStatus output to contain %q, got: %s", expected, outStack)
		}
	}

	// Test 3: Minimal without optional metrics
	outMin := string(buildRightStatus(buf[:0], 50, 0, false, 200, gpuMetrics{}, false, 0, 0, 0, false, ""))
	for _, omitted := range []string{"GPU:", "VRAM:", "VOL:", "⎈"} {
		if strings.Contains(outMin, omitted) {
			t.Errorf("minimal output should not contain %q", omitted)
		}
	}
}

func TestGitHeadHashChangesWithSameMtime(t *testing.T) {
	td := t.TempDir()
	gitDir := filepath.Join(td, ".git")
	if err := os.MkdirAll(gitDir, 0o755); err != nil {
		t.Fatal(err)
	}
	head := filepath.Join(gitDir, "HEAD")
	if err := os.WriteFile(head, []byte("ref: refs/heads/main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fixed := time.Unix(1700000000, 0)
	if err := os.Chtimes(head, fixed, fixed); err != nil {
		t.Fatal(err)
	}
	m1, h1 := findGitHeadMtime(td)
	if err := os.WriteFile(head, []byte("ref: refs/heads/dev\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(head, fixed, fixed); err != nil {
		t.Fatal(err)
	}
	m2, h2 := findGitHeadMtime(td)
	if m1 != m2 || h1 == h2 {
		t.Fatalf("hash did not change at same mtime: m1=%d m2=%d h1=%x h2=%x", m1, m2, h1, h2)
	}
}
func TestKubeCacheKeyIncludesPathsAndColors(t *testing.T) {
	k1 := kubeCacheKey("green", "brightcyan", []string{"/tmp/a"})
	k2 := kubeCacheKey("green", "brightcyan", []string{"/tmp/b"})
	if k1 == k2 {
		t.Fatalf("kubeCacheKey did not change with KUBECONFIG paths: %q", k1)
	}
	if k3 := kubeCacheKey("red", "brightcyan", []string{"/tmp/b"}); k3 == k2 {
		t.Fatalf("kubeCacheKey did not change with colours: %q", k3)
	}
	// Relative KUBECONFIG paths must bind to their resolved working directory.
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if k4 := kubeCacheKey("green", "brightcyan", []string{"./kubeconfig"}); k4 != "v3|green|brightcyan|"+wd+"/kubeconfig" {
		t.Fatalf("relative path key = %q", k4)
	}
}

func TestReadKubeCacheValidatesKey(t *testing.T) {
	p := t.TempDir() + "/tmux-kube-out"
	key := "v3|green|brightcyan|/tmp/a"
	if err := os.WriteFile(p, []byte(key+"\n#[fg=blue]ctx\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	nt := append([]byte(p), 0)
	if got, ok := readKubeCache(nt, key, nil); !ok || string(got) != "#[fg=blue]ctx" {
		t.Fatalf("readKubeCache mismatch: ok=%v got=%q", ok, got)
	}
	if _, ok := readKubeCache(nt, "v3|green|brightcyan|/tmp/b", nil); ok {
		t.Fatal("readKubeCache accepted a different KUBECONFIG key")
	}
	// A cache larger than the fixed read buffer must be rejected (no partial output).
	long := make([]byte, 5000)
	for i := range long {
		long[i] = 'x'
	}
	p2 := t.TempDir() + "/tmux-kube-out-large"
	if err := os.WriteFile(p2, append([]byte(key+"\n"), long...), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readKubeCache(append([]byte(p2), 0), key, nil); ok {
		t.Fatal("readKubeCache accepted a truncated oversized record")
	}
	p3 := t.TempDir() + "/tmux-kube-out-unterminated"
	if err := os.WriteFile(p3, []byte(key+"\npartial"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, ok := readKubeCache(append([]byte(p3), 0), key, nil); ok {
		t.Fatal("readKubeCache accepted an unterminated record")
	}
}

func TestEscapeKubeKey(t *testing.T) {
	if got := escapeKubeKey("a%b\nc\x1fd"); got != "a%25b%0Ac%1Fd" {
		t.Fatalf("escapeKubeKey = %q", got)
	}
}

func TestKubeKeyResolvesSymlinkBeforeDotDot(t *testing.T) {
	td := t.TempDir()
	if err := os.MkdirAll(filepath.Join(td, "real", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(td, "real", "file"), []byte("real"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(td, "file"), []byte("lexical"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(td, "real", "sub"), filepath.Join(td, "link")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	viaLink := kubeCacheKey("green", "brightcyan", []string{td + "/link/../file"})
	direct := kubeCacheKey("green", "brightcyan", []string{filepath.Join(td, "real", "file")})
	lexical := kubeCacheKey("green", "brightcyan", []string{filepath.Join(td, "file")})
	if viaLink != direct {
		t.Fatalf("symlink path key %q != physical target key %q", viaLink, direct)
	}
	if viaLink == lexical {
		t.Fatalf("symlink path key collided with lexical file: %q", viaLink)
	}
}

func TestDiskUsagePctOverflowSafe(t *testing.T) {
	const piB uint64 = 1 << 50
	if got := diskUsagePct(200*piB, 20*piB); got != 90 {
		t.Fatalf("diskUsagePct(200PiB used 180PiB) = %d, want 90", got)
	}
	if got := diskUsagePct(100, 4); got != 96 {
		t.Fatalf("diskUsagePct(100,4) = %d, want 96", got)
	}
	if got := diskUsagePct(0, 0); got != 0 {
		t.Fatalf("diskUsagePct(0,0) = %d, want 0", got)
	}
}

func TestKubeShellCacheKeyInterop(t *testing.T) {
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not available")
	}
	kubeScript, err := filepath.Abs("../kube")
	if err != nil {
		t.Fatal(err)
	}
	td := t.TempDir()
	bin := filepath.Join(td, "bin")
	cache := filepath.Join(td, "cache")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"kubectl": "#!/bin/sh\necho call >> \"$KUBECTL_LOG\"\ncase \"$*\" in *current-context*) printf '%s\\n' \"$FAKE_CTX\";; *jsonpath*) printf '%s\\n' \"$FAKE_NS\";; esac\n",
		"timeout": "#!/bin/sh\necho \"$1\" >> \"$TIMEOUT_LOG\"\nshift\nexec \"$@\"\n",
	} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"a%b.yaml", "b.yaml"} {
		if err := os.WriteFile(filepath.Join(td, name), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	run := func(cfg, ctx, ns string) string {
		t.Helper()
		cmd := exec.Command(zsh, kubeScript)
		cmd.Dir = td
		cmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"), "XDG_CACHE_HOME="+cache,
			"KUBECONFIG=./"+cfg, "FAKE_CTX="+ctx, "FAKE_NS="+ns,
			"TIMEOUT_LOG="+filepath.Join(td, "timeout.log"), "KUBECTL_LOG="+filepath.Join(td, "kubectl.log"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("zsh kube failed: %v: %s", err, out)
		}
		return strings.TrimRight(string(out), "\n")
	}
	if got := run("a%b.yaml", "ctxA", "nsA"); !strings.HasSuffix(got, "]ctxA#[fg=colour250]:#[fg=brightcyan]nsA") {
		t.Fatalf("first kube output = %q", got)
	}
	raw, err := os.ReadFile(filepath.Join(cache, "tmux-kube-out"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.SplitN(string(raw), "\n", 2)
	wantKey := kubeCacheKey("green", "brightcyan", []string{filepath.Join(td, "a%b.yaml")})
	if lines[0] != wantKey {
		t.Fatalf("zsh cache key = %q, Go kubeCacheKey = %q", lines[0], wantKey)
	}
	calls := func() int {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(td, "kubectl.log"))
		if err != nil {
			t.Fatal(err)
		}
		return len(strings.Split(strings.TrimSpace(string(b)), "\n"))
	}
	if got := run("a%b.yaml", "ctxA", "nsA"); !strings.Contains(got, "ctxA") {
		t.Fatalf("same-key cache hit = %q", got)
	}
	if got := calls(); got != 2 {
		t.Fatalf("same-key cache hit ran kubectl %d times, want 2", got)
	}
	if got := run("b.yaml", "ctxB", "nsB"); !strings.Contains(got, "ctxB") || !strings.Contains(got, "nsB") {
		t.Fatalf("KUBECONFIG switch served stale cache: %q", got)
	}
	if got := run("a%b.yaml", "ctxA", "nsA"); !strings.Contains(got, "ctxA") {
		t.Fatalf("switch back served stale cache: %q", got)
	}
	// Deleting the cached source must invalidate the cache.
	if err := os.Remove(filepath.Join(td, "a%b.yaml")); err != nil {
		t.Fatal(err)
	}
	if got := run("a%b.yaml", "ctxAfterDelete", "nsAfterDelete"); !strings.Contains(got, "ctxAfterDelete") {
		t.Fatalf("deleted source served stale cache: %q", got)
	}
	// Malformed records for the current key (extra unterminated line, extra blank
	// line) must be rejected and trigger a fresh kubectl read.
	cacheFile := filepath.Join(cache, "tmux-kube-out")
	bKey := kubeCacheKey("green", "brightcyan", []string{filepath.Join(td, "b.yaml")})
	for name, payload := range map[string]string{
		"extra-unterminated": bKey + "\nSTALE\nEXTRA",
		"extra-blank-line":   bKey + "\nSTALE\n\n",
		"unterminated":       bKey + "\nSTALE",
	} {
		if err := os.WriteFile(cacheFile, []byte(payload), 0o644); err != nil {
			t.Fatal(err)
		}
		before := calls()
		if got := run("b.yaml", "ctxB", "nsB"); strings.Contains(got, "STALE") {
			t.Fatalf("%s cache served stale output: %q", name, got)
		}
		if after := calls(); after == before {
			t.Fatalf("%s cache was accepted (kubectl calls %d -> %d)", name, before, after)
		}
	}
	if _, err := os.Stat(filepath.Join(td, "timeout.log")); err != nil {
		t.Fatalf("expected timeout wrapper to be selected: %v", err)
	}
}

func TestReadFDStack(t *testing.T) {
	p := t.TempDir() + "/data"
	if err := os.WriteFile(p, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	fd, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	var buf [16]byte
	n, ok := readFDStack(int(fd.Fd()), buf[:])
	fd.Close()
	if !ok || string(buf[:n]) != "hello" {
		t.Fatalf("readFDStack = %q ok=%v", buf[:n], ok)
	}
	var tiny [3]byte
	fd2, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	_, ok = readFDStack(int(fd2.Fd()), tiny[:])
	fd2.Close()
	if ok {
		t.Fatal("readFDStack accepted an oversized file")
	}
	// Exact buffer fit is valid.
	fd3, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	var exact [5]byte
	n, ok = readFDStack(int(fd3.Fd()), exact[:])
	fd3.Close()
	if !ok || n != 5 || string(exact[:n]) != "hello" {
		t.Fatalf("readFDStack exact fit = %q n=%d ok=%v", exact[:n], n, ok)
	}
}

func TestPaneCacheStrictRecord(t *testing.T) {
	td := t.TempDir()
	cp := td + "/cache"
	key := []byte("dir:123")
	nt := append([]byte(cp), 0)
	writePaneCache(cp, key, []byte("~/x"), []byte("main"))

	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	ok := readCacheToStdout(nt, key, false)
	w.Close()
	os.Stdout = old
	out, _ := io.ReadAll(r)
	r.Close()
	if !ok || string(out) != "~/x" {
		t.Fatalf("valid cache read ok=%v out=%q", ok, out)
	}
	for name, payload := range map[string]string{
		"unterminated": "dir:123\n~/x\nmain",
		"extra-line":   "dir:123\n~/x\nmain\n\n",
		"wrong-key":    "dir:999\n~/x\nmain\n",
	} {
		if err := os.WriteFile(cp, []byte(payload), 0o644); err != nil {
			t.Fatal(err)
		}
		if readCacheToStdout(nt, key, false) {
			t.Fatalf("%s cache accepted", name)
		}
	}
}
