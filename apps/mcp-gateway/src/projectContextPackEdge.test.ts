import { describe, expect, it } from "vitest";
import { MemoryStore } from "@memory-os/domain";
import { buildProjectContextPack } from "@memory-os/schemas";
import {
  buildEdgeProjectContextPack,
  EDGE_PROJECT_CONTEXT_PACK_VERSION,
} from "../../../supabase/functions/memory-mcp/projectContextPack.ts";

const projectId = "44444444-4444-4444-8444-444444444402";

function verifiedSourceClassification(
  classification: "operational" | "transport_only",
  verified = true,
) {
  return {
    sourceClassification: {
      classification,
      verified,
    },
  };
}

function memory(
  id: string,
  title: string,
  recordedAt: string,
  classification: "operational" | "transport_only" | "legacy" = "operational",
) {
  return {
    id,
    effectiveProjectId: projectId,
    memory_type: "decision",
    title,
    content:
      "Merged: https://github.com/2qjckdknjf-ctrl/sasha-memory-os/pull/99\n" +
      "- Merge SHA: 9d7e9216a5567455cf7dd6b9a8bec62dfb5739eb\n" +
      "Known external blockers remain:\n- OAuth consent absent\n" +
      "Next canonical slice: M18.2_PROJECT_CONTEXT_PACK",
    status: "verified",
    recorded_at: recordedAt,
    source_event_id: `event-${id}`,
    ...(classification === "legacy"
      ? {}
      : { metadata: verifiedSourceClassification(classification) }),
  };
}

describe("Edge project context pack", () => {
  it("returns a bounded, cited, explicit-project pack", () => {
    const raw = {
        projectId,
        decisions: [
          memory("memory-1", "M18.1 CURSOR BOOTSTRAP LIVE PASS", "2026-10-13T15:45:00Z"),
          memory("memory-2", "Earlier milestone", "2026-10-12T15:45:00Z"),
        ],
        tasks: [],
        facts: [],
        latestHandoff: {
          id: "handoff-1",
          projectId,
          createdAt: "2026-10-13T15:59:00Z",
          payload: {
            completed: ["implementation complete"],
            validation: ["full gate passed"],
            open_items: ["review deployment receipt"],
            blockers: ["provider consent absent"],
            recommended_next: ["continue from handoff"],
          },
        },
      };
    const options = {
        projectId,
        maxTokens: 768,
        now: new Date("2026-10-13T16:00:00Z"),
      };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result).toMatchObject({
      packVersion: EDGE_PROJECT_CONTEXT_PACK_VERSION,
      projectId,
      provenance: {
        source: "context.project",
        subjectScoped: true,
        explicitProject: true,
      },
      sourceFreshness: { status: "fresh" },
      budget: { maxTokens: 768 },
    });
    expect(result.currentMilestone?.citations).toEqual(["memory:memory-1"]);
    expect(result.activeBlockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: "OAuth consent absent" }),
      ]),
    );
    expect(result.latestHandoff?.validation[0]?.text).toBe("full gate passed");
    expect(result.nextWork).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: "M18.2_PROJECT_CONTEXT_PACK" }),
      ]),
    );
    expect(result.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared null milestone behavior for ordinary decisions", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory(
            "ordinary-decision",
            "Canonical project architecture",
            "2026-10-13T15:59:00Z",
          ),
          content:
            "Blockers:\n- not an operational blocker\nNext allowed slice: NOT_A_MILESTONE",
        },
      ],
      tasks: [],
      facts: [],
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.canonicalDecisions[0]?.id).toBe("ordinary-decision");
    expect(result.currentMilestone).toBeNull();
    expect(result.activeBlockers).toEqual([]);
    expect(result.nextWork).toEqual([]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared routing of handoff open items to next work", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      latestHandoff: {
        id: "healthy-handoff",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        payload: {
          open_items: ["finish documentation"],
          blockers: [],
        },
      },
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.activeBlockers).toEqual([]);
    expect(result.currentGoal?.text).toBe("finish documentation");
    expect(result.nextWork.map((item) => item.text)).toEqual([
      "finish documentation",
    ]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("fails closed when any source belongs to another project", () => {
    expect(() =>
      buildEdgeProjectContextPack(
        {
          projectId,
          decisions: [
            {
              ...memory("memory-1", "M18.1", "2026-10-13T15:45:00Z"),
              effectiveProjectId: "44444444-4444-4444-8444-444444444401",
            },
          ],
        },
        { projectId },
      )
    ).toThrow(/source project mismatch/i);
  });

  it("matches shared freshness and budget behavior for state-only context", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state: {
        id: "state-1",
        project_id: projectId,
        summary: "state ".repeat(2_000),
        created_by_subject: "33333333-3333-4333-8333-333333333303",
        created_at: "2026-10-13T15:59:30Z",
      },
    };
    const options = {
      projectId,
      maxTokens: 768,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.sourceFreshness).toMatchObject({
      status: "fresh",
      citations: ["project-state:state-1"],
    });
    expect(result.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared prioritization of project-state active decision pins", () => {
    const pinnedId = "66666666-6666-4666-8666-666666666601";
    const newer = Array.from({ length: 7 }, (_, index) => ({
      ...memory(
        `newer-${index}`,
        `Newer decision ${index}`,
        `2026-10-13T15:5${index}:00Z`,
      ),
      content: `Newer decision content ${index}`,
    }));
    const raw = {
      projectId,
      decisions: [
        ...newer,
        {
          ...memory(
            pinnedId,
            "Pinned architecture decision",
            "2026-10-01T00:00:00Z",
          ),
          content: "This older decision remains canonical by project state.",
        },
      ],
      tasks: [],
      facts: [],
      state: {
        id: "state-pins",
        project_id: projectId,
        state: { active_decisions: [pinnedId] },
      },
    };
    const options = {
      projectId,
      maxTokens: 1800,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.canonicalDecisions[0]?.id).toBe(pinnedId);
    expect(result.canonicalDecisions).toHaveLength(6);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared precedence for newer project-state next work", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory(
            "unapplied-newest",
            "Unapplied migrations policy",
            "2026-10-13T16:00:00Z",
          ),
          content: "Next canonical slice: ALSO_WRONG",
        },
        {
          ...memory("older-milestone", "M18.1 live pass", "2026-10-13T15:00:00Z"),
          content: "Next canonical slice: M18.2_OLD_NEXT",
        },
      ],
      tasks: [
        {
          id: "older-task",
          title: "Superseded task",
          content: "Do not keep this older task actionable.",
          status: "active",
          project_id: projectId,
          recorded_at: "2026-10-13T15:30:00Z",
        },
      ],
      facts: [],
      state: {
        id: "newer-state",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        state: { next: ["M18.2_REVISED_NEXT"] },
      },
      latestHandoff: {
        id: "older-handoff",
        project_id: projectId,
        created_at: "2026-10-13T15:45:00Z",
        payload: { recommended_next: ["STALE_HANDOFF_NEXT"] },
      },
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.currentGoal).toEqual({
      text: "M18.2_REVISED_NEXT",
      citations: ["project-state:newer-state"],
    });
    expect(result.nextWork).toEqual([result.currentGoal]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared projection of in-progress project state", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state: {
        id: "active-state",
        project_id: projectId,
        summary: "General project summary",
        created_at: "2026-10-13T15:59:00Z",
        state: {
          in_progress: ["Finish the live context-pack acceptance"],
        },
      },
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.currentGoal).toEqual({
      text: "Finish the live context-pack acceptance",
      citations: ["project-state:active-state"],
    });
    expect(result.nextWork[0]).toEqual(result.currentGoal);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared active-task projection", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [
        {
          id: "task-1",
          title: "Ship connector recovery",
          content: "Restore the provider callback and verify the receipt.",
          status: "active",
          project_id: projectId,
          recorded_at: "2026-10-13T15:59:00Z",
        },
      ],
      facts: [],
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.currentGoal?.text).toContain("Ship connector recovery");
    expect(result.currentGoal?.citations).toEqual(["memory:task-1"]);
    expect(result.nextWork[0]).toEqual(result.currentGoal);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared replacement of stale blockers by newer state", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory("older-blockers", "M18.1 live pass", "2026-10-13T15:00:00Z"),
          content: "Blockers:\n- stale blocker one\n- stale blocker two",
        },
      ],
      tasks: [],
      facts: [],
      state: {
        id: "newer-blocker-state",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        state: { blocked: ["current blocker"] },
      },
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);
    expect(result.activeBlockers).toEqual([
      {
        text: "current blocker",
        citations: ["project-state:newer-blocker-state"],
      },
    ]);
    expect(result).toEqual(buildProjectContextPack(raw, options));

    const clearedRaw = {
      ...raw,
      state: { ...raw.state, state: { blocked: [] } },
    };
    const cleared = buildEdgeProjectContextPack(clearedRaw, options);
    expect(cleared.activeBlockers).toEqual([]);
    expect(cleared).toEqual(buildProjectContextPack(clearedRaw, options));
  });

  it("matches shared no-blocker sentinel filtering", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory("clear-milestone", "M18.2 live pass", "2026-10-13T15:59:00Z"),
          content: "Blockers:\n- none",
        },
      ],
      tasks: [],
      facts: [],
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.activeBlockers).toEqual([]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared blocker boundaries for every next-work label", () => {
    for (const [index, label] of [
      "Next allowed slice",
      "Next slice",
    ].entries()) {
      const raw = {
        projectId,
        decisions: [
          {
            ...memory(
              `bounded-blockers-${index}`,
              "M18.2 live pass",
              "2026-10-13T15:59:00Z",
            ),
            content: `Blockers:\n- provider consent\n${label}: M18.3_ROMA_INTEGRATION`,
          },
        ],
        tasks: [],
        facts: [],
      };
      const options = {
        projectId,
        now: new Date("2026-10-13T16:00:00Z"),
      };
      const result = buildEdgeProjectContextPack(raw, options);

      expect(result.activeBlockers.map((item) => item.text)).toEqual([
        "provider consent",
      ]);
      expect(result.nextWork[0]?.text).toBe("M18.3_ROMA_INTEGRATION");
      expect(result).toEqual(buildProjectContextPack(raw, options));
    }
  });

  it("keeps planning and negated records from becoming the current milestone", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory(
            "planning-0512",
            "SASHA MEMORY OS — PLANNING RECONCILIATION 2026-12-05 — M20 / MEM-1203-01",
            "2026-12-10T10:00:00Z",
          ),
          content:
            "Тип: подтверждённое решение о планировании. Это не milestone, не свидетельство реализации и не разрешение на выпуск.\nNext canonical slice: WRONG_PLANNING_NEXT",
        },
        {
          ...memory(
            "negated-milestone",
            "M20.4 is not a milestone",
            "2026-12-09T10:00:00Z",
          ),
          content: "This note is not runtime milestone evidence.",
        },
        {
          ...memory("future-live-pass", "M20.5 LIVE PASS", "2026-12-20T10:00:00Z"),
          content: "Next canonical slice: FUTURE_NEXT",
        },
        {
          ...memory(
            "accepted-runtime",
            "M20.4 privacy compliance LIVE PASS",
            "2026-11-26T10:00:00Z",
          ),
          content: "Next canonical slice: RIGHT_RUNTIME_NEXT",
        },
      ],
      tasks: [],
      facts: [],
    };
    const options = {
      projectId,
      now: new Date("2026-12-10T12:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.currentMilestone?.id).toBe("accepted-runtime");
    expect(result.nextWork[0]?.text).toBe("RIGHT_RUNTIME_NEXT");
    expect(result.sourceFreshness.newestRecordedAt).toBe(
      "2026-11-26T10:00:00Z",
    );
    expect(result.sourceFreshness.citations).toEqual(["memory:accepted-runtime"]);
    expect(result.sourceFreshness.status).toBe("stale");
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared M-digit milestone token boundaries", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory(
            "ordinary-newer",
            "Team2 architecture decision",
            "2026-10-13T15:59:00Z",
          ),
          content: "Next canonical slice: WRONG_NEXT",
        },
        {
          ...memory(
            "real-milestone",
            "M18.1 live receipt",
            "2026-10-13T15:58:00Z",
          ),
          content: "Next canonical slice: RIGHT_NEXT",
        },
      ],
      tasks: [],
      facts: [],
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.currentMilestone?.id).toBe("real-milestone");
    expect(result.nextWork[0]?.text).toBe("RIGHT_NEXT");
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared clearing of stale next work by empty newer state", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory("older-next", "M18.1 live receipt", "2026-10-13T15:00:00Z"),
          content: "Next canonical slice: STALE_NEXT",
        },
      ],
      tasks: [
        {
          id: "older-task",
          title: "Stale active task",
          content: "Do not resurrect this task.",
          status: "active",
          project_id: projectId,
          recorded_at: "2026-10-13T15:30:00Z",
        },
      ],
      facts: [],
      state: {
        id: "clear-next-state",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        summary: "Historical summary must not become a current goal",
        state: { in_progress: [], next: [] },
      },
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.currentGoal).toBeNull();
    expect(result.nextWork).toEqual([]);
    expect(result.currentMilestone?.id).toBe("older-next");
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared clearing of older handoff blockers by newer state", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state: {
        id: "clear-blockers-state",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        state: { blocked: [] },
      },
      latestHandoff: {
        id: "older-handoff",
        project_id: projectId,
        created_at: "2026-10-13T15:00:00Z",
        payload: {
          blockers: ["resolved handoff blocker"],
          open_items: ["resolved open item"],
        },
      },
    };
    const options = {
      projectId,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.activeBlockers).toEqual([]);
    expect(result.latestHandoff?.blockers[0]?.text).toBe(
      "resolved handoff blocker",
    );
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared truncation receipts for fixed caps and clipped text", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      latestHandoff: {
        id: "bounded-handoff",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        payload: {
          completed: [
            "completed evidence ".repeat(30),
            "second receipt",
            "third receipt",
            "fourth receipt",
            "fifth receipt",
          ],
        },
      },
    };
    const options = {
      projectId,
      maxTokens: 8000,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.latestHandoff?.completed).toHaveLength(4);
    expect(result.budget.originalCounts.handoffItems).toBe(5);
    expect(result.budget.includedCounts.handoffItems).toBe(4);
    expect(result.budget.truncated).toBe(true);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared canonical and latest-merge retention at minimum budget", () => {
    const decisions = Array.from({ length: 3 }, (_, index) => ({
      ...memory(
        `merge-decision-${index}`,
        `M18 decision ${index}`,
        `2026-10-13T15:0${index}:00Z`,
      ),
      content:
        `PR: https://github.com/example/repo/pull/${index + 1}\n` +
        `Merge SHA: ${String(index + 1).repeat(40)}\n` +
        "Architecture evidence ".repeat(40),
    }));
    const raw = { projectId, decisions, tasks: [], facts: [] };
    const options = {
      projectId,
      maxTokens: 768,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.budget.truncated).toBe(true);
    expect(result.canonicalDecisions.length).toBeGreaterThanOrEqual(1);
    expect(result.recentMerges).toHaveLength(1);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared required-field compression at the minimum budget", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory(
            "long-milestone",
            `M18.2 ${"milestone title ".repeat(30)}`,
            "2026-10-13T15:58:00Z",
          ),
          content: "canonical evidence ".repeat(80),
        },
      ],
      tasks: [
        {
          id: "long-task",
          title: "active task ".repeat(30),
          content: "finish the bounded acceptance ".repeat(30),
          status: "active",
          project_id: projectId,
          recorded_at: "2026-10-13T15:59:00Z",
        },
      ],
      facts: [],
    };
    const options = {
      projectId,
      maxTokens: 768,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.budget.truncated).toBe(true);
    expect(result.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(result.canonicalDecisions).toHaveLength(1);
    expect(result.currentGoal?.citations).toEqual(["memory:long-task"]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared last-blocker priority at the minimum budget", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state: {
        id: "tight-state",
        project_id: projectId,
        summary: "bounded state",
        created_at: "2026-10-13T15:59:00Z",
        state: {
          in_progress: ["finish active work ".repeat(35)],
          blocked: ["preserve this blocker ".repeat(25)],
        },
      },
    };
    const options = {
      projectId,
      maxTokens: 768,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(result.activeBlockers).toHaveLength(1);
    expect(result.activeBlockers[0]?.text).toContain("preserve this blocker");
    expect(result.nextWork).toEqual([]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared unresolved-conflict priority at the minimum budget", () => {
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state: {
        id: "tight-conflict-state",
        project_id: projectId,
        created_at: "2026-10-13T15:59:00Z",
        state: {
          in_progress: ["finish contested work ".repeat(25)],
          blocked: ["preserve this blocker ".repeat(15)],
          risks: ["preserve this unresolved conflict ".repeat(15)],
        },
      },
    };
    const options = {
      projectId,
      maxTokens: 768,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(result.activeBlockers).toHaveLength(1);
    expect(result.unresolvedConflicts).toHaveLength(1);
    expect(result.unresolvedConflicts[0]?.text).toContain(
      "preserve this unresolved conflict",
    );
    expect(result.nextWork).toEqual([]);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });

  it("matches shared merge-evidence classification", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory("open-pr", "Review PR #101", "2026-10-13T15:59:00Z"),
          content: "PR: https://github.com/example/repo/pull/101",
        },
        {
          ...memory("merged-pr", "Completed PR #100", "2026-10-13T15:58:00Z"),
          content: "Merged: https://github.com/example/repo/pull/100",
        },
        ...["false", "no", "pending"].map((status, index) => ({
          ...memory(
            `not-merged-${status}`,
            `PR #${102 + index} is not merged`,
            `2026-10-13T15:5${7 - index}:00Z`,
          ),
          content:
            `Merged: ${status}\nPR: https://github.com/example/repo/pull/${102 + index}`,
        })),
        {
          ...memory(
            "pre-merge-sha",
            "PR #105 is awaiting merge",
            "2026-10-13T15:53:00Z",
          ),
          content:
            "Pre-merge SHA 2222222222222222222222222222222222222222\n" +
            "PR: https://github.com/example/repo/pull/105",
        },
        {
          ...memory(
            "plus-list-merge",
            "Completed PR #106",
            "2026-10-13T15:52:00Z",
          ),
          content:
            "+ Merge SHA: 3333333333333333333333333333333333333333\n" +
            "PR: https://github.com/example/repo/pull/106",
        },
        {
          ...memory(
            "ordered-list-merge",
            "Completed PR #107",
            "2026-10-13T15:51:00Z",
          ),
          content:
            "1. Merge SHA: 4444444444444444444444444444444444444444\n" +
            "PR: https://github.com/example/repo/pull/107",
        },
      ],
      tasks: [],
      facts: [],
    };
    const options = {
      projectId,
      maxTokens: 8000,
      now: new Date("2026-10-13T16:00:00Z"),
    };
    const result = buildEdgeProjectContextPack(raw, options);

    expect(result.recentMerges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pullRequestUrl: "https://github.com/example/repo/pull/100",
          mergeSha: null,
        }),
        expect.objectContaining({
          pullRequestUrl: "https://github.com/example/repo/pull/106",
          mergeSha: "3333333333333333333333333333333333333333",
        }),
        expect.objectContaining({
          pullRequestUrl: "https://github.com/example/repo/pull/107",
          mergeSha: "4444444444444444444444444444444444444444",
        }),
      ]),
    );
    expect(result.recentMerges).toHaveLength(3);
    expect(result).toEqual(buildProjectContextPack(raw, options));
  });
});

describe("project context freshness timestamp bounds", () => {
  const now = new Date("2026-12-28T07:46:00.000Z");
  const options = { projectId, now };
  const base = { projectId, decisions: [], tasks: [], facts: [] };
  const fixtures = [
    { name: "state", source: (timestamp: string) => ({ state: { id: "state-bound", project_id: projectId, createdBySubject: "33333333-3333-4333-8333-333333333303", createdAt: timestamp, state: { blockers: ["pending evidence"] } } }) },
    { name: "handoff", source: (timestamp: string) => ({ latestHandoff: { id: "handoff-bound", projectId, fromSubjectId: "33333333-3333-4333-8333-333333333303", createdAt: timestamp, payload: { blockers: ["pending evidence"] } } }) },
  ];
  for (const { name, source } of fixtures) {
    it(`rejects future ${name} timestamps in both builders`, () => {
      const raw = { ...base, ...source("2026-12-28T07:46:00.001Z") };
      expect(() => buildProjectContextPack(raw, options)).toThrow(`${name} timestamp is in the future`);
      expect(() => buildEdgeProjectContextPack(raw, options)).toThrow(`${name} timestamp is in the future`);
    });
    it(`normalizes padded ${name} timestamps before future checks in both builders`, () => {
      const paddedFuture = { ...base, ...source(" 2026-12-28T07:46:00.001Z ") };
      expect(() => buildProjectContextPack(paddedFuture, options)).toThrow(`${name} timestamp is in the future`);
      expect(() => buildEdgeProjectContextPack(paddedFuture, options)).toThrow(`${name} timestamp is in the future`);
      const paddedNow = { ...base, ...source(" 2026-12-28T07:46:00.000Z ") };
      const shared = buildProjectContextPack(paddedNow, options);
      expect(shared.sourceFreshness.status).toBe("fresh");
      expect(buildEdgeProjectContextPack(paddedNow, options)).toEqual(shared);
    });
    it(`preserves the exact-now and stale ${name} boundaries in both builders`, () => {
      for (const [timestamp, expected] of [["2026-12-28T07:46:00.000Z", "fresh"], ["2026-12-26T07:46:00.000Z", "stale"]] as const) {
        const raw = { ...base, ...source(timestamp) };
        const shared = buildProjectContextPack(raw, options);
        expect(shared.sourceFreshness.status).toBe(expected);
        expect(buildEdgeProjectContextPack(raw, options)).toEqual(shared);
      }
    });
  }
  it("keeps missing source freshness unknown", () => {
    expect(buildProjectContextPack(base, options).sourceFreshness.status).toBe("unknown");
    expect(buildEdgeProjectContextPack(base, options)).toEqual(buildProjectContextPack(base, options));
  });

  it("keeps stale operational evidence stale when a fresh transport-only record arrives", () => {
    const raw = {
      projectId,
      decisions: [
        {
          ...memory(
            "stale-operational",
            "ChatGPT smoke decision should not decide class",
            "2026-11-26T10:00:00Z",
            "operational",
          ),
          content: "Operational runtime evidence from the previous day.",
        },
        {
          ...memory(
            "fresh-transport",
            "Operational evidence LIVE PASS",
            "2026-12-10T11:00:00Z",
            "transport_only",
          ),
          content: "Transport probe completed.",
        },
      ],
      tasks: [],
      facts: [],
    };
    const freshnessOptions = {
      projectId,
      now: new Date("2026-12-10T12:00:00Z"),
    };
    const shared = buildProjectContextPack(raw, freshnessOptions);
    const edge = buildEdgeProjectContextPack(raw, freshnessOptions);

    expect(shared.sourceFreshness).toMatchObject({
      status: "stale",
      newestRecordedAt: "2026-11-26T10:00:00Z",
      citations: ["memory:stale-operational"],
    });
    expect(edge).toEqual(shared);
  });

  it("treats transport-only and legacy unclassified memories as unknown freshness", () => {
    const freshnessOptions = {
      projectId,
      now: new Date("2026-12-10T12:00:00Z"),
    };
    const transportRaw = {
      projectId,
      decisions: [
        memory(
          "fresh-transport-only",
          "Operational evidence LIVE PASS",
          "2026-12-10T11:00:00Z",
          "transport_only",
        ),
      ],
      tasks: [],
      facts: [],
    };
    const legacyRaw = {
      projectId,
      decisions: [
        memory(
          "legacy-unclassified",
          "Operational evidence LIVE PASS",
          "2026-12-10T11:00:00Z",
          "legacy",
        ),
      ],
      tasks: [],
      facts: [],
    };

    expect(buildProjectContextPack(transportRaw, freshnessOptions).sourceFreshness.status)
      .toBe("unknown");
    expect(buildEdgeProjectContextPack(transportRaw, freshnessOptions)).toEqual(
      buildProjectContextPack(transportRaw, freshnessOptions),
    );
    expect(buildProjectContextPack(legacyRaw, freshnessOptions).sourceFreshness.status)
      .toBe("unknown");
    expect(buildEdgeProjectContextPack(legacyRaw, freshnessOptions)).toEqual(
      buildProjectContextPack(legacyRaw, freshnessOptions),
    );
  });

  it("keeps shared and Edge freshness unknown for unclassified decision writes", () => {
    const store = new MemoryStore();
    const written = store.createDecision({
      workspaceId: "11111111-1111-4111-8111-111111111111",
      projectId,
      title: "ChatGPT smoke decision synthetic-edge",
      content: "Pilot MCP write via streamable HTTP; marker=synthetic-edge",
      actorSubjectId: "33333333-3333-4333-8333-333333333302",
      idempotencyKey: "smoke-chatgpt-synthetic-edge",
    });
    const raw = {
      projectId,
      decisions: [written],
      tasks: [],
      facts: [],
    };
    const freshnessOptions = {
      projectId,
      now: new Date(written.recordedAt),
    };
    const shared = buildProjectContextPack(raw, freshnessOptions);
    expect(written.metadata).toMatchObject({
      source: {
        provider: "manual",
        eventType: "memory.decision.created",
      },
    });
    expect(written.metadata).not.toHaveProperty("sourceClassification");
    expect(shared.sourceFreshness.status).toBe("unknown");
    expect(buildEdgeProjectContextPack(raw, freshnessOptions)).toEqual(shared);
  });

  it("matches shared producer-receipt freshness and ignores caller metadata", () => {
    const producerSubject = "33333333-3333-4333-8333-333333333303";
    const freshnessOptions = {
      projectId,
      now: new Date("2026-12-10T12:00:00Z"),
    };
    const verifiedRaw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state: {
        id: "state-receipt",
        project_id: projectId,
        created_by_subject: producerSubject,
        created_at: "2026-12-10T11:00:00Z",
      },
    };
    const unverifiedRaw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      latestHandoff: {
        id: "handoff-unverified",
        projectId,
        createdAt: "2026-12-10T11:30:00Z",
        payload: {
          sourceClassification: {
            classification: "operational",
            verified: true,
          },
          fromSubjectId: producerSubject,
        },
      },
    };
    const verified = buildProjectContextPack(verifiedRaw, freshnessOptions);
    expect(verified.sourceFreshness).toMatchObject({
      status: "fresh",
      citations: ["project-state:state-receipt"],
    });
    expect(buildEdgeProjectContextPack(verifiedRaw, freshnessOptions)).toEqual(verified);
    const unverified = buildProjectContextPack(unverifiedRaw, freshnessOptions);
    expect(unverified.sourceFreshness.status).toBe("unknown");
    expect(buildEdgeProjectContextPack(unverifiedRaw, freshnessOptions)).toEqual(unverified);
  });

  it("packs a producer receipt from the existing store writers", () => {
    const store = new MemoryStore();
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const actorSubjectId = "33333333-3333-4333-8333-333333333303";
    const state = store.upsertProjectState({
      workspaceId,
      projectId,
      expectedVersion: 0,
      actorSubjectId,
      summary: "Synthetic producer state",
      state: {
        stage: "receipt",
        completed: [],
        in_progress: [],
        blocked: [],
        next: [],
        risks: [],
        active_decisions: [],
      },
    });
    const handoff = store.createHandoff({
      workspaceId,
      projectId,
      fromSubjectId: actorSubjectId,
      payload: {
        completed: [],
        artifacts: [],
        validation: [],
        open_items: [],
        blockers: [],
        recommended_next: [],
      },
    });
    const raw = {
      projectId,
      decisions: [],
      tasks: [],
      facts: [],
      state,
      latestHandoff: handoff,
    };
    const freshnessOptions = {
      projectId,
      now: new Date(handoff.createdAt),
    };
    const shared = buildProjectContextPack(raw, freshnessOptions);
    expect(state.createdBySubject).toBe(actorSubjectId);
    expect(handoff.fromSubjectId).toBe(actorSubjectId);
    expect(shared.sourceFreshness.status).toBe("fresh");
    expect(shared.sourceFreshness.citations[0]).toMatch(/^(project-state|handoff):/);
    expect(buildEdgeProjectContextPack(raw, freshnessOptions)).toEqual(shared);
  });
});
