# dockers/ollama.Dockerfile: the ollama server on 11434 with qwen3:4b-instruct and a 32k context.
{ pkgs, core }:

let
  # The Dockerfile baked the model into the image (needs network at build time); here it is pulled once, on first start,
  # into OLLAMA_MODELS.
  entrypoint = pkgs.writeShellScriptBin "ollama-entrypoint" ''
    ollama serve &
    pid=$!
    for _ in $(seq 1 60); do ollama list >/dev/null 2>&1 && break; sleep 1; done
    ollama list | grep -q "^$OLLAMA_MODEL" || ollama pull "$OLLAMA_MODEL" || true
    wait "$pid"
  '';
in
{
  packages = core.shell ++ [
    pkgs.ollama
    entrypoint
  ];
  env = {
    OLLAMA_MODEL = "qwen3:4b-instruct";
    OLLAMA_HOST = "0.0.0.0:11434";
    OLLAMA_CONTEXT_LENGTH = "32768";
    OLLAMA_MODELS = "/root/.ollama/models";
  };
  entrypoint = [ "/bin/ollama-entrypoint" ];
  cmd = [ ];
  workingDir = "/"; # the ollama/ollama base image had no WORKDIR
  exposedPorts."11434/tcp" = { };
  # ollama.Dockerfile: HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 CMD ollama list
  healthcheck = {
    Test = [
      "CMD-SHELL"
      "ollama list >/dev/null 2>&1 || exit 1"
    ];
    Interval = 10 * 1000000000;
    Timeout = 5 * 1000000000;
    StartPeriod = 30 * 1000000000;
    Retries = 5;
  };
}
