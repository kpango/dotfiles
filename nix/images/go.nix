# dockers/go.Dockerfile: the Go toolchain, golangci-lint, the go-bins and the go.tools list.
{
  pkgs,
  core,
  c,
  src,
}:

let
  # go.Dockerfile ran `go install` for every line of dockers/go.tools (the @upgrade versions). Nixpkgs ships most of
  # them (`tools` below); go-tools-sync installs the whole list at run time, which is the way to get the rest.
  goToolsList = pkgs.writeText "go.tools" (builtins.readFile "${src}/dockers/go.tools");
  goToolsSync = pkgs.writeShellScriptBin "go-tools-sync" ''
    # Installs the dockers/go.tools list like go.Dockerfile's go-tools stage (3 attempts each, parallel).
    # Usage: go-tools-sync [tools-file]
    list="''${1:-${goToolsList}}"
    export CGO_ENABLED=0 GOFLAGS="-trimpath -buildvcs=false"
    xargs -P "$(nproc)" -n 1 sh -c '
      n=1
      until go install -ldflags="-s -w" "$1" >/dev/null 2>&1; do
        [ "$n" -ge 3 ] && { echo "failed: $1" >&2; exit 255; }
        n=$((n + 1)); sleep $((n * 5))
      done' -- < "$list"
  '';

  tools = with pkgs; [
    delve
    dbmate
    evans
    efm-langserver
    errcheck
    flamegraph
    ghalint
    ghatm
    git-codereview
    gomodifytags
    gosec
    gotags
    gotests
    gotestfmt
    gotools
    govulncheck
    gowrap
    goimports-reviser
    golines
    gqlgen
    ghz
    hugo
    iferr
    impl
    kind
    kubeconform
    mcp-language-server
    pinact
    protoc-gen-connect-go
    pulumi
    reftools
    scion
    tinygo
    tparse
    vegeta
    witr
    yamlfmt
    entire
    gotip
  ];
in
{
  packages =
    core.shell
    ++ core.cc
    ++ c.go
    ++ tools
    ++ c.proto
    ++ [
      pkgs.fzf
      pkgs.gh
      goToolsSync
    ]
    # go.tools entries that nixpkgs ships under other groups (shell, k8s, lspFormat) and that the Dockerfile image had
    ++ (with pkgs; [
      actionlint
      direnv
      dockerfmt
      duf
      ghq
      kubecolor
      kustomize
      shfmt
    ]);

  # Not packaged in nixpkgs (go-tools-sync installs them): chidley crlfmt dagger dragon-imports fillstruct godoc
  # goimports-update-ignore gojson goreturns helix-assist k8sviz kubectl-check-ownerreferences kubectl-fzf dlayer
  # reddit2wallpaper ruleguard strictgoimports syncmap unk vgrun waza
}
