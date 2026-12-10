/**
 * Virtual Model Roles Extension for Pi 1.7.0
 *
 * Registers `role/*` virtual models (`role/default`, `role/slow`, `role/plan`,
 * `role/good`, `role/smol`, `role/fast`, `role/review`, `role/judge`, `role/tiny`,
 * `role/memory`) via Pi 1.7.0's `pi.registerVirtualModel` API backed by `model-routing.json`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ROLE_DEFINITIONS,
  extractFailureMeta,
  getOllamaHealthSnapshot,
  isOllamaModelReady,
  loadModelRoutingJson,
  refreshOllamaHealthInBackground,
  resolveRoleCandidateChain,
  selectPhysicalCandidate,
  sharedCircuitBreaker,
  warmupOllamaModelAsync,
  type ThinkingLevel,
} from "./lib/model-roles-core";

export * from "./lib/model-roles-core";

const ALL_THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const OVERLOAD_OR_QUOTA_RE =
  /overloaded_error|rate_limit_error|too many requests|service unavailable|internal_server_error|bad gateway|gateway timeout|insufficient_quota|credit balance is too low/i;
const TRANSPORT_ERR_RE =
  /econnreset|etimedout|epipe|econnaborted|fetch failed|stream disconnected|websocket closed|socket hang up|premature close|\b1006\b|\b1011\b|\b1012\b|\b1013\b/i;

export default function (pi: ExtensionAPI) {
  if (typeof pi.registerVirtualModel !== "function") return;

  pi.on?.("session_start", async () => {
    refreshOllamaHealthInBackground({ force: true });
  });
  pi.on?.("after_provider_response", async (event: any, ctx: any) => {
    const provider = ctx?.model?.provider;
    const id = ctx?.model?.id;
    if (!provider || !id) return;
    const ref = `${provider}/${id}`;
    if (
      !event?.error &&
      !event?.errorMessage &&
      !event?.body &&
      !event?.message &&
      !event?.code &&
      typeof event?.status === "number" &&
      event.status >= 200 &&
      event.status < 400
    ) {
      sharedCircuitBreaker.recordSuccess(ref);
      return;
    }
    const meta = extractFailureMeta(event);
    const status = meta.status;
    const rawText = [
      typeof event?.errorMessage === "string" ? event.errorMessage : "",
      typeof event?.error?.message === "string" ? event.error.message : "",
      typeof event?.error?.type === "string" ? event.error.type : "",
      typeof event?.body === "string" ? event.body : "",
      typeof event?.message === "string" ? event.message : "",
      typeof event?.code === "string" ? event.code : "",
    ]
      .filter(Boolean)
      .join(" ");
    const isTransientStatus =
      status === 402 ||
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      status === 529;
    const isOverloadOrQuotaText = rawText.length > 0 && OVERLOAD_OR_QUOTA_RE.test(rawText);
    const isTransportErr = rawText.length > 0 && TRANSPORT_ERR_RE.test(rawText);
    if (isTransientStatus || isOverloadOrQuotaText || isTransportErr) {
      const failureStatus =
        status !== undefined && status >= 400
          ? status
          : isOverloadOrQuotaText
            ? 529
            : isTransportErr
              ? 503
              : status;
      sharedCircuitBreaker.recordFailure(ref, {
        status: failureStatus,
        retryAfterMs: meta.retryAfterMs,
        allowedFails: isOverloadOrQuotaText || isTransportErr ? 1 : undefined,
        error: meta.error ?? (rawText || undefined),
      });
    } else if (status !== undefined && status >= 200 && status < 400) {
      sharedCircuitBreaker.recordSuccess(ref);
    }
  });

  for (const role of ROLE_DEFINITIONS) {
    pi.registerVirtualModel({
      provider: "role",
      id: role.id,
      name: role.name,
      thinkingLevels: ALL_THINKING_LEVELS,
      route(request, ctx) {
        const routing = loadModelRoutingJson();
        const requested = request.thinkingLevel !== "off" ? request.thinkingLevel : undefined;

        const failed = (request as { failed?: { model?: { provider?: string; id?: string } } }).failed;
        const failedModel = failed?.model;
        if (failedModel?.provider && failedModel?.id) {
          const meta = extractFailureMeta(failed);
          sharedCircuitBreaker.recordFailure(`${failedModel.provider}/${failedModel.id}`, meta);
        }

        const ollamaSnap = getOllamaHealthSnapshot();
        if (!ollamaSnap) {
          refreshOllamaHealthInBackground();
        }
        const requireWarm = process.env.PI_OLLAMA_ALLOW_COLD !== "1";
        const tierName = role.id === "default" ? routing?.default_tier || role.tier : role.tier;
        const tierFallbacks = routing?.tiers?.[tierName]?.fallbacks ?? [];
        let hasReadyLocal = false;
        if (ollamaSnap?.alive) {
          for (const fb of tierFallbacks) {
            const isOllama = fb.provider === "ollama" || Boolean(fb.model?.startsWith("ollama/"));
            if (!isOllama || !fb.model) continue;
            if (isOllamaModelReady(fb.model, ollamaSnap, { requireWarm })) {
              hasReadyLocal = true;
            } else if (requireWarm && isOllamaModelReady(fb.model, ollamaSnap, { requireWarm: false })) {
              // Installed locally but cold: warm asynchronously for upcoming turns without stalling now.
              warmupOllamaModelAsync(fb.model);
            }
          }
        }

        const candidates = resolveRoleCandidateChain(
          routing,
          role,
          requested as ThinkingLevel | undefined,
          { preferLocalAvailable: role.preferLocal ? hasReadyLocal : true },
        );
        const picked = selectPhysicalCandidate(
          candidates,
          request,
          {
            find: (provider, id) => {
              // In Pi, OpenAI Codex auth exposes models under "openai-codex" and
              // Antigravity bridge exposes models under "antigravity".
              const direct = ctx.modelRegistry.find(provider, id);
              if (direct) return direct;
              if (provider === "openai") return ctx.modelRegistry.find("openai-codex", id);
              if (provider === "antigravity-cli") return ctx.modelRegistry.find("antigravity", id);
              return undefined;
            },
            isAvailable: (m) => {
              const info = m as { provider?: string; id?: string } | undefined;
              if (info?.provider && info?.id) {
                const ref = `${info.provider}/${info.id}`;
                if (!sharedCircuitBreaker.isHealthy(ref)) {
                  return false;
                }
                if (
                  info.provider === "ollama" &&
                  !isOllamaModelReady(info.id, ollamaSnap, { requireWarm: role.preferLocal ? requireWarm : false })
                ) {
                  if (requireWarm && isOllamaModelReady(info.id, ollamaSnap, { requireWarm: false })) {
                    warmupOllamaModelAsync(info.id);
                  }
                  return false;
                }
              }
              const reg = ctx.modelRegistry as unknown as { hasConfiguredAuth?: (model: unknown) => boolean };
              return typeof reg.hasConfiguredAuth === "function" ? reg.hasConfiguredAuth(m) : true;
            },
          },
        );
        if (!picked) {
          throw new Error(`No physical model available in registry for virtual role "role/${role.id}".`);
        }
        const pickedInfo = picked.model as { provider?: string; id?: string } | undefined;
        if (pickedInfo?.provider && pickedInfo?.id) {
          const pickedRef = `${pickedInfo.provider}/${pickedInfo.id}`;
          if (sharedCircuitBreaker.getState(pickedRef) === "HALF_OPEN") {
            sharedCircuitBreaker.tryAcquireProbe(pickedRef);
          }
        }
        return picked;
      },
    });
  }

  pi.on?.("session_shutdown", () => {});
}
