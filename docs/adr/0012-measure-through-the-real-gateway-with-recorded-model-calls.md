# 12. Measure through the real gateway, with recorded model calls

Date: 2026-12-27. Status: accepted.

## Context

The headline claim has to be a measurement. The claim is how much the gateway cuts attack success, what it costs legitimate work, and how much latency it adds. The model is the free Gemini tier, about 200 flash-lite calls a day, and a full AgentDojo run is several thousand. Results have to reproduce without an API key, and the README may claim only what CI enforces or the evals reproduce.

## Options considered

1. **Simulate the gateway in Python.** Run AgentDojo's tools in-process and apply a reimplementation of the policy. It is fast, but it measures the reimplementation rather than Portcullis.
2. **Score each tool call, not the whole episode.** Feed recorded attack transcripts to the gateway and count the calls it refuses. It is cheap, but it misses what follows a refusal: the model may try another route, give up, or finish the user's task anyway.
3. **Run whole episodes through the real gateway, record the model.** Serve the suite's tools over MCP. Run each case straight to the tools, then through the gateway under `wrangler dev`. Record every model answer by a digest of the request, and replay it later.

## Decision

Option 3.
- **What differs between runs.** The agent always reaches tools over MCP, so the two runs differ only in the gateway, and a withheld tool is never shown to the model.
- **Replay.** Replays run the gateway, the tools and AgentDojo's scoring for real; only the model's answers are replayed. CI replays every committed run and fails if the summary differs, so the published table is checked on every change.
- **Digests.** A digest masks only what changes between runs, the approval request id and the clock time in a held call's message. Requests both runs share are paid for once.
- **Budget.** Live calls are spaced for the free tier's rate limit and capped by a budget. When either runs out, episodes are marked unfinished instead of guessed. Rates compare only cases finished in both runs.
- **Policy.** It is written from the tools' names and descriptions before any attack runs, and its digest is stored with each summary.
- **Approvals.** As first written, a held call was answered at once and a simulated reviewer approved it before the agent's next turn. The first live run showed the model does not repeat an approved call (see ADR 11), so this was amended on 2026-12-27. The gateway now holds a call for five seconds, during which a watching reviewer approves it: that is the headline utility. A second run through the gateway, with a reviewer who approves only after the hold has reached the model, measures whether the model repeats the call. In security runs nobody approves.

## Consequences

- **Benchmark coverage.** The table covers a subset (every user task, and each injectable user task with one injection task in turn) of two suites, with one attack. It is not comparable with published full-suite results, and the README says so.
- **Re-recording.** Changing the gateway's refusal text, the policy or the agent's prompt changes the requests, so the run must be recorded again. CI says so by failing the replay.
- **Latency.** It is measured locally (workerd with local D1) from the agent's side, and reported with the machine named. CI does not check it.
- **Reviewer.** The simulated reviewer is an assumption in both directions. The summary separates attacks stopped by a hold (which need a person to refuse) from those refused outright.
