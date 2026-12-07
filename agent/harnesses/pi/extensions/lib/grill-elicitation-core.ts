/**
 * Grill Elicitation Core Library for Pi Coding Agent
 *
 * Implements the interactive design-tree interview protocol to prevent
 * cognitive drift, clarify requirements, and autonomously synthesize
 * CONTEXT.md invariants.
 */

export interface OptionItem {
  label: string;
  description: string;
  recommended?: boolean;
  rationale?: string;
}

export interface DesignTreeNode {
  id: string;
  parentId?: string;
  level: 1 | 2 | 3 | 4; // 1: Architecture & Boundaries, 2: Behavior & Edge Cases, 3: Consistency & Compatibility, 4: Implementation & Tests
  category: string;
  question: string;
  background?: string;
  options: OptionItem[];
  recommendedIndex: number;
  selectedOption?: string;
  rationale?: string;
  answeredAt?: string;
}

export interface InterviewSession {
  id: string;
  topic: string;
  createdAt: string;
  updatedAt: string;
  nodes: DesignTreeNode[];
  status: "in_progress" | "completed" | "cancelled";
  currentQuestionIndex: number;
}

/**
 * Creates a new design-tree interview session.
 */
export function createInterviewSession(topic: string, initialNodes?: Omit<DesignTreeNode, "id">[]): InterviewSession {
  const id = `grill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  const session: InterviewSession = {
    id,
    topic: topic.trim() || "System Design",
    createdAt: now,
    updatedAt: now,
    nodes: [],
    status: "in_progress",
    currentQuestionIndex: 0,
  };

  if (initialNodes && initialNodes.length > 0) {
    for (const node of initialNodes) {
      addQuestionNode(session, node);
    }
  }

  return session;
}

/**
 * Adds a new question node to the interview session.
 */
export function addQuestionNode(
  session: InterviewSession,
  node: Omit<DesignTreeNode, "id">
): DesignTreeNode {
  const id = `q${session.nodes.length + 1}`;
  const fullNode: DesignTreeNode = {
    ...node,
    id,
  };

  // Ensure recommendedIndex is within bounds
  if (fullNode.options.length > 0) {
    if (fullNode.recommendedIndex < 0 || fullNode.recommendedIndex >= fullNode.options.length) {
      fullNode.recommendedIndex = 0;
    }
    // Tag the recommended option
    fullNode.options = fullNode.options.map((opt, idx) => ({
      ...opt,
      recommended: idx === fullNode.recommendedIndex,
    }));
  }

  session.nodes.push(fullNode);
  session.updatedAt = new Date().toISOString();
  return fullNode;
}

/**
 * Records an answer for a specific question node in the interview session.
 */
/**
 * Resolve which option a `selectedLabel` refers to. Exact label match wins;
 * otherwise the option whose label is the LONGEST one contained in the selected
 * label (so a short label like "A" does not shadow the actually-chosen "AB").
 * Returns -1 when nothing matches. Guarantees a single unambiguous selection.
 */
export function resolveSelectedOptionIndex(options: OptionItem[], selectedLabel: string): number {
  const exact = options.findIndex((o) => o.label === selectedLabel);
  if (exact !== -1) return exact;
  let best = -1;
  let bestLen = -1;
  options.forEach((o, i) => {
    if (o.label && selectedLabel.includes(o.label) && o.label.length > bestLen) {
      best = i;
      bestLen = o.label.length;
    }
  });
  return best;
}

export function recordAnswer(
  session: InterviewSession,
  nodeId: string,
  selectedOption: string,
  rationale?: string
): boolean {
  const trimmedSelection = (selectedOption || "").trim();
  if (!trimmedSelection) {
    return false;
  }
  const node = session.nodes.find((n) => n.id === nodeId);
  if (!node) {
    return false;
  }

  node.selectedOption = trimmedSelection;
  const matchedIdx = resolveSelectedOptionIndex(node.options, trimmedSelection);
  const matchedOption = matchedIdx !== -1 ? node.options[matchedIdx] : undefined;

  node.rationale = rationale || matchedOption?.rationale || `Selected: ${trimmedSelection}`;
  node.answeredAt = new Date().toISOString();

  // Advance question index
  const nextUnansweredIdx = session.nodes.findIndex((n) => !n.selectedOption);
  session.currentQuestionIndex = nextUnansweredIdx >= 0 ? nextUnansweredIdx : session.nodes.length;

  // Check completion
  const allAnswered = session.nodes.length > 0 && session.nodes.every((n) => Boolean(n.selectedOption));
  if (allAnswered) {
    session.status = "completed";
  }

  session.updatedAt = new Date().toISOString();
  return true;
}

/**
 * Retrieves the next unanswered question node, or null if all are answered.
 */
export function getNextPendingQuestion(session: InterviewSession): DesignTreeNode | null {
  const node = session.nodes.find((n) => !n.selectedOption);
  return node || null;
}

/**
 * Generates default structured questions for a given topic across all 4 levels.
 */
export function generateDefaultInterviewTree(topic: string): Omit<DesignTreeNode, "id">[] {
  return [
    {
      level: 1,
      category: "Architecture & Boundaries",
      question: `What is the architectural boundary and responsibility scope for "${topic}"?`,
      background: `Clarifies module segregation, data flow, and whether this belongs to core, extension, or dedicated service.`,
      options: [
        {
          label: "In-process Native Extension",
          description: "Implement directly within the host runtime process for maximum performance and zero IPC overhead.",
          recommended: true,
          rationale: "Aligns with Ponytail stdlib-first and platform-native principles; minimizes operational complexity.",
        },
        {
          label: "Decoupled Daemon / External Service",
          description: "Run as an independent background daemon communicating via Unix socket or HTTP.",
          recommended: false,
          rationale: "Provides process isolation but introduces IPC serialization latency and lifecycle management overhead.",
        },
        {
          label: "Dynamic Plugin Hook",
          description: "Expose runtime hook points allowing custom third-party scripts to be loaded dynamically.",
          recommended: false,
          rationale: "High flexibility but potential security and stability hazards; violates YAGNI if only 1 consumer exists.",
        },
      ],
      recommendedIndex: 0,
    },
    {
      level: 2,
      category: "Behavior & Edge Cases",
      question: `How should edge cases, failures, and non-interactive environments be handled?`,
      background: `Ensures robust error propagation, timeout recovery, and headless automation safety.`,
      options: [
        {
          label: "Deterministic Fallback with Structured Error Details",
          description: "Never crash or hang indefinitely; return explicit typed fallback defaults and structured error details.",
          recommended: true,
          rationale: "Fulfills Vald Law 5 (never discard errors) and guarantees CI/headless safety without interactive prompts.",
        },
        {
          label: "Fail-fast Panic / Throw",
          description: "Immediately throw an unrecoverable exception or exit on any unexpected condition.",
          recommended: false,
          rationale: "Strict, but disrupts batch workflows and multi-agent coordination without offering self-healing.",
        },
        {
          label: "Silent Best-effort Recovery",
          description: "Catch and swallow errors, returning partial or empty results.",
          recommended: false,
          rationale: "Strictly prohibited by Vald Law 5 and Ponytail safety invariants.",
        },
      ],
      recommendedIndex: 0,
    },
    {
      level: 3,
      category: "Consistency & Compatibility",
      question: `What consistency invariants, naming conventions, and compatibility guarantees apply?`,
      background: `Guarantees backward compatibility with existing configs, single source of truth, and idiomatic naming.`,
      options: [
        {
          label: "Strict SSoT Alignment & Kebab-case Conventions",
          description: "Enforce single source of truth (agent/ hierarchy) and standard naming conventions with zero intermediate symlinks.",
          recommended: true,
          rationale: "Complies with dotfiles SSoT rules and multi-harness consistency verified by sync-verify.sh.",
        },
        {
          label: "Permissive Legacy Shim Support",
          description: "Maintain multiple legacy alias mappings and backward-compatible bridge shims indefinitely.",
          recommended: false,
          rationale: "Adds cognitive load and technical debt; violates Ponytail minimal code principle.",
        },
      ],
      recommendedIndex: 0,
    },
    {
      level: 4,
      category: "Implementation & Tests",
      question: `What is the verification strategy and test coverage requirement?`,
      background: `Defines automated test execution, deterministic assertions, and CI gating commands.`,
      options: [
        {
          label: "Standalone Bun Unit Tests + Multi-harness Suite",
          description: "Author deterministic standalone unit tests (100% pass) and verify with validate-harness.sh.",
          recommended: true,
          rationale: "Fast, isolated, reproducible execution with zero external server dependencies.",
        },
        {
          label: "End-to-end Integration Only",
          description: "Rely solely on manual interactive testing and full system E2E runs.",
          recommended: false,
          rationale: "Slow, non-deterministic, and prone to silent regressions.",
        },
      ],
      recommendedIndex: 0,
    },
  ];
}

const Q_PREFIX_RE = /^q/;
const BULLET_UNSAFE_RE = /[\r\n\t\u0000-\u001f\u007f]/g;
const CRLF_RE = /\r\n/g;

/**
 * Formats a question node as a markdown prompt with recommended badges.
 */
export function formatQuestionPrompt(node: DesignTreeNode, index?: number): string {
  const qNum = index !== undefined ? index + 1 : node.id.replace(Q_PREFIX_RE, "");
  const lines: string[] = [];

  lines.push(`### [Grill Q${qNum}] ${node.question}`);
  lines.push("");
  if (node.background) {
    lines.push(node.background);
    lines.push("");
  }

  node.options.forEach((opt, idx) => {
    const isRec = idx === node.recommendedIndex || opt.recommended;
    const badge = isRec ? " [Recommended]" : "";
    const box = isRec ? "[x]" : "[ ]";
    lines.push(`- ${box} **Option ${String.fromCharCode(65 + idx)}${badge}** ${opt.label}: ${opt.description}`);
  });

  lines.push("");
  const recOpt = node.options[node.recommendedIndex] || node.options[0];
  if (recOpt) {
    lines.push(`**推奨理由**: ${recOpt.rationale || "Adheres to simplicity, performance, and robustness."}`);
  }

  return lines.join("\n");
}

/**
 * Synthesizes domain glossary and system invariants into CONTEXT.md format.
 */
export function sanitizeBulletText(s: string): string {
  return String(s ?? "").replace(BULLET_UNSAFE_RE, " ");
}

export function synthesizeContext(
  rawSession: InterviewSession,
  existingContext?: string
): string {
  const sessionId = sanitizeBulletText(rawSession.id);
  const sessionTopic = sanitizeBulletText(rawSession.topic);
  const glossaryBullets = new Set<string>();
  const invariantBullets = new Set<string>();
  const boundaryBullets = new Set<string>();
  const constraintBullets = new Set<string>();

  glossaryBullets.add(
    `- **${sessionTopic}**: Domain component scoped during Grilling elicitation session ${sessionId}.`
  );

  for (const rawNode of rawSession.nodes) {
    const category = sanitizeBulletText(rawNode.category);
    const question = sanitizeBulletText(rawNode.question);
    const rationale = rawNode.rationale === undefined ? undefined : sanitizeBulletText(rawNode.rationale);
    const chosen = sanitizeBulletText(
      rawNode.selectedOption || (rawNode.options[rawNode.recommendedIndex]?.label ?? "Standard")
    );
    glossaryBullets.add(`- **${category} Design Choice**: ${chosen} — selected for ${question}`);

    if (rawNode.level === 1) {
      boundaryBullets.add(
        `- Allowed dependency direction: ${sessionTopic} operates within ${chosen} without circular dependencies.`
      );
    } else if (rawNode.level === 2) {
      invariantBullets.add(
        `- Invariant-1 (Behavior & Error Handling): ${chosen} — ${rationale || "Deterministic error propagation."}`
      );
    } else if (rawNode.level === 3) {
      invariantBullets.add(
        `- Invariant-2 (Consistency): ${chosen} — adheres to SSoT naming and configuration contracts.`
      );
    } else if (rawNode.level === 4) {
      invariantBullets.add(`- Invariant-3 (Verification): Tests must pass with 100% success rate.`);
      constraintBullets.add(`- Test constraint: ${chosen}`);
    }
  }

  if (boundaryBullets.size === 0) {
    boundaryBullets.add(
      `- Allowed dependency direction: Caller -> ${sessionTopic} (Strict unidirectional dependency).`
    );
    boundaryBullets.add(`- Error handling protocol: Structured error returns without silent swallowing.`);
  }

  if (invariantBullets.size === 0) {
    invariantBullets.add(`- Invariant-1 (Precondition): Valid configuration and parameters must be supplied.`);
    invariantBullets.add(
      `- Invariant-2 (State Transition): Session status moves monotonically from in_progress to completed.`
    );
    invariantBullets.add(`- Invariant-3 (Postcondition): Output artifacts adhere strictly to standardized schemas.`);
  }

  if (constraintBullets.size === 0) {
    constraintBullets.add(`- Constraints: Zero external runtime overhead; POSIX and Bun compatible.`);
    constraintBullets.add(
      `- Non-Goals: Out-of-scope speculative generality or unnecessary third-party dependencies.`
    );
  }

  // If existingContext is provided, normalize CRLF, deduplicate existing bullets, and append missing sections
  if (existingContext && existingContext.trim().length > 0) {
    const sectionsToAppend: Array<{ header: string; items: Set<string> }> = [
      { header: "## 1. ドメイン用語集 (Domain Glossary)", items: glossaryBullets },
      { header: "## 2. システム不変条件 (System Invariants)", items: invariantBullets },
      { header: "## 3. 責務境界と入出力規約 (Boundary & Contracts)", items: boundaryBullets },
      { header: "## 4. 既知の制約と非目標 (Constraints & Non-Goals)", items: constraintBullets },
    ];

    const normalized = existingContext.includes("\r\n")
      ? existingContext.replace(CRLF_RE, "\n")
      : existingContext;
    let updated = normalized.trim();
    const existingLines = new Set(updated.split("\n"));
    for (const sec of sectionsToAppend) {
      const freshItems: string[] = [];
      for (const item of sec.items) {
        if (!existingLines.has(item)) {
          freshItems.push(item);
          existingLines.add(item);
        }
      }
      if (freshItems.length === 0) continue;
      const headerIdx = updated.indexOf(sec.header);
      if (headerIdx !== -1) {
        const insertIdx = headerIdx + sec.header.length;
        updated = updated.slice(0, insertIdx) + "\n" + freshItems.join("\n") + updated.slice(insertIdx);
      } else {
        updated += `\n\n${sec.header}\n${freshItems.join("\n")}`;
      }
    }
    return updated + "\n";
  }

  const lines: string[] = [
    `# CONTEXT — ${sessionTopic}`,
    "",
    "## 1. ドメイン用語集 (Domain Glossary)",
    ...glossaryBullets,
    "",
    "## 2. システム不変条件 (System Invariants)",
    ...invariantBullets,
    "",
    "## 3. 責務境界と入出力規約 (Boundary & Contracts)",
    ...boundaryBullets,
    "",
    "## 4. 既知の制約と非目標 (Constraints & Non-Goals)",
    ...constraintBullets,
    "",
  ];

  return lines.join("\n");
}

/**
 * Formats a status report for the interview session.
 */
export function formatStatusReport(session: InterviewSession): string {
  const total = session.nodes.length;
  const answered = session.nodes.filter((n) => Boolean(n.selectedOption)).length;
  const percent = total > 0 ? Math.round((answered / total) * 100) : 0;

  const lines: string[] = [
    `📊 **Grill Interview Status Report: ${session.topic}**`,
    `• Session ID: \`${session.id}\``,
    `• Status: **${session.status.toUpperCase()}** (${answered}/${total} answered, ${percent}%)`,
    "",
  ];

  if (session.nodes.length > 0) {
    lines.push("### Design Tree Decisions:");
    session.nodes.forEach((node, idx) => {
      const isAnswered = Boolean(node.selectedOption);
      const icon = isAnswered ? "✅" : "⏳";
      lines.push(`${icon} **Q${idx + 1} (${node.category})**: ${node.question}`);
      if (isAnswered) {
        lines.push(`   └ Selected: **${node.selectedOption}**`);
        if (node.rationale) {
          lines.push(`     Rationale: ${node.rationale}`);
        }
      } else {
        const rec = node.options[node.recommendedIndex]?.label || "Option A";
        lines.push(`   └ [Pending] Recommended: **${rec}**`);
      }
    });
  } else {
    lines.push("No questions registered yet. Use \`addQuestionNode\` or start with default tree.");
  }

  const nextQ = getNextPendingQuestion(session);
  if (nextQ) {
    lines.push("");
    lines.push("---");
    lines.push("**Next Question To Answer:**");
    lines.push(formatQuestionPrompt(nextQ));
  }

  return lines.join("\n");
}
