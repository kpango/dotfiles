import { getActiveTierInfo } from "../model-hub";

let pass = 0;
let fail = 0;

function check(name: string, ok: boolean, msg?: string) {
  if (ok) {
    console.log(`ok: ${name}`);
    pass++;
  } else {
    console.error(`FAIL: ${name}: ${msg || ""}`);
    fail++;
  }
}

const tierStr = getActiveTierInfo();
check("getActiveTierInfo returns non-empty string", typeof tierStr === "string" && tierStr.length > 0);
check("getActiveTierInfo contains High", tierStr.includes("High"));
check("getActiveTierInfo contains model identifier", tierStr.includes("claude-sonnet-5-5") || tierStr.includes("Sonnet"));

const opusStr = getActiveTierInfo("anthropic/claude-opus-5-5");
check("getActiveTierInfo(anthropic/claude-opus-5-5) does not falsely report High", !opusStr.includes("[High:") && opusStr.includes("claude-opus-5-5"));
check("getActiveTierInfo(anthropic/claude-opus-5-5) resolves XHigh", opusStr.includes("[XHigh: claude-opus-5-5]"), opusStr);

const codexStr = getActiveTierInfo("openai-codex/gpt-6.2-astra");
check("getActiveTierInfo maps openai-codex alias to XHigh", codexStr.includes("[XHigh: gpt-6.2-astra]"), codexStr);

const unknownStr = getActiveTierInfo("custom/my-model");
check("getActiveTierInfo falls back to Active for unmapped model", unknownStr === "🎯 [Active: my-model]", unknownStr);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
