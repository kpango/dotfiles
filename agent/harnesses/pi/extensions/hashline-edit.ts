/**
 * Self-hosted Hashline Edit Extension for Pi 1.7.0
 *
 * - Annotates `read` tool results with `[PATH#TAG]` and `N#XXXX|` line anchors.
 * - Overrides built-in `edit` tool with tag-verified hashline edits + exact-string fallback.
 */

import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { CasUndoStore, HashlineInput, HashlineSessionState } from "./lib/hashline-core";

export type * from "./lib/hashline-core";

type HashlineCoreModule = typeof import("./lib/hashline-core");
type PiTuiModule = typeof import("@earendil-works/pi-tui");
let cachedCore: HashlineCoreModule | undefined;
const requireCore = (): HashlineCoreModule => (cachedCore ??= require("./lib/hashline-core") as HashlineCoreModule);
let cachedTui: PiTuiModule | undefined;
const requireTui = (): PiTuiModule => (cachedTui ??= require("@earendil-works/pi-tui") as PiTuiModule);
const stringEnum = <const T extends readonly string[]>(values: T, opts?: Record<string, unknown>) => Type.Unsafe<T[number]>({ ...opts, type: "string", enum: [...values] });

const HashlineEditOpSchema = Type.Object({
  anchor: Type.String({ description: "<n>#<4hex>" }),
  end_anchor: Type.Optional(Type.String({ description: "End anchor" })),
  op: Type.Optional(stringEnum(["replace", "insert_after", "delete"])),
  content: Type.Optional(Type.String({ description: "New text" })),
});

const EditParamsSchema = Type.Object({
  path: Type.String({ description: "Path" }),
  file_tag: Type.Optional(Type.String({ description: "[path#TAG]" })),
  edits: Type.Optional(Type.Array(HashlineEditOpSchema, { description: "Ops" })),
  oldText: Type.Optional(Type.String({ description: "Exact match" })),
  newText: Type.Optional(Type.String({ description: "Replacement" })),
});

export default function (pi: ExtensionAPI) {
  let state: HashlineSessionState | undefined;
  let undoStore: CasUndoStore | undefined;
  const getState = (): HashlineSessionState => (state ??= requireCore().createHashlineState());
  const getUndoStore = (): CasUndoStore => (undoStore ??= new (requireCore().CasUndoStore)(32));

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read" || event.isError) return;
    const rawPath = (event.input as { path?: unknown } | undefined)?.path;
    if (typeof rawPath !== "string" || !rawPath) return;
    const firstText = event.content.find((c): c is { type: "text"; text: string } => c.type === "text");
    if (!firstText || /^\[[^\]]+#[0-9a-f]{4}\]\n/i.test(firstText.text)) return;

    const core = requireCore();
    const clean = core.unwrapHashlinePath(rawPath);
    const abs = path.isAbsolute(clean) ? clean : path.resolve(ctx.cwd, clean);
    const offsetRaw = (event.input as { offset?: unknown } | undefined)?.offset;
    const offset = typeof offsetRaw === "number" && offsetRaw >= 1 ? Math.floor(offsetRaw) : 1;

    const s = getState();
    const { text } = core.annotateFileWithHashlines(rawPath, firstText.text, s, offset);
    if (abs !== rawPath) {
      core.aliasAnnotatedPath(s, rawPath, abs);
    }
    return {
      content: event.content.map((c) => (c === firstText ? { type: "text" as const, text } : c)),
    };
  });

  pi.registerTool({
    name: "edit",
    label: "Edit (Hashline)",
    description: "Edit via hashline ([{anchor:'12#a3f1',op,content}]) or oldText/newText.",
    promptSnippet: "Hashline or oldText/newText edit.",
    parameters: EditParamsSchema,
    prepareArguments(args: unknown) {
      if (!args || typeof args !== "object") return args as HashlineInput;
      const a = args as Record<string, unknown>;
      return {
        ...a,
        path: typeof a.path === "string" ? a.path : typeof a.file_path === "string" ? a.file_path : "",
        oldText: typeof a.oldText === "string" ? a.oldText : typeof a.old_string === "string" ? a.old_string : undefined,
        newText: typeof a.newText === "string" ? a.newText : typeof a.new_string === "string" ? a.new_string : undefined,
      } as HashlineInput;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return requireCore().executeHashlineFileEdit(params, ctx.cwd, getState, getUndoStore);
    },
    renderCall(args, theme) {
      const { Text } = requireTui();
      const count = Array.isArray(args.edits) ? `${args.edits.length} hashline op(s)` : "exact replace";
      return new Text(theme.fg("toolTitle", theme.bold("edit ")) + theme.fg("accent", args.path) + theme.fg("dim", ` (${count})`), 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const { Container, Text } = requireTui();
      const container = new Container();
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      const preview = expanded ? text : text.split("\n").slice(0, 8).join("\n");
      container.addChild(new Text(result.isError ? theme.fg("error", preview) : theme.fg("toolOutput", preview), 0, 0));
      return container;
    },
  });

  pi.on?.("session_shutdown", () => {
    state = undefined;
    undoStore = undefined;
  });

  pi.registerCommand("edit-undo", {
    description: "Rollback the last hashline edit via bounded CAS snapshot store (/edit-undo [path])",
    handler: async (args, ctx) => {
      const raw = (args || "").trim();
      const targetPath = raw ? (path.isAbsolute(raw) ? raw : path.resolve(ctx.cwd, raw)) : undefined;
      const entry = undoStore ? undoStore.pop(targetPath) : null;
      if (!entry) {
        ctx.ui.notify(targetPath ? `No CAS undo snapshot for ${raw}` : "CAS undo stack is empty.", "warning");
        return;
      }
      requireCore().restoreHashlineUndoEntry(entry);
      ctx.ui.notify(`Restored ${entry.absPath} from CAS snapshot ${entry.digest} (${getUndoStore().list().length} remaining).`, "info");
    },
  });
}
