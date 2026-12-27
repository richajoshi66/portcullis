import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../src/api/client.ts";
import type { Call, CallFilters } from "../src/api/types.ts";
import { App } from "../src/App.tsx";
import { call } from "./calls.ts";

type Request = { token: string; filters: CallFilters; after: number | null };

/** A fake gateway: answers each poll from a queue, then with nothing new. */
function fakeGateway(pages: (readonly Call[] | Error)[]) {
  const requests: Request[] = [];
  const fetcher = vi.fn((token: string, filters: CallFilters, after: number | null) => {
    requests.push({ token, filters, after });
    const next = pages.shift() ?? [];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  return { fetcher, requests };
}

function signedIn(fetcher: ReturnType<typeof fakeGateway>["fetcher"]) {
  sessionStorage.setItem("portcullis.token", "admin-token");
  return render(<App api={{ calls: fetcher }} intervalMs={20} />);
}

async function noViolations(container: HTMLElement) {
  // jsdom cannot compute colours, so contrast is checked by hand in both colour schemes.
  const result = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  expect(result.violations.map((violation) => violation.id)).toEqual([]);
}

describe("the dashboard", () => {
  it("asks for a token, keeps it in this tab, and opens the feed", async () => {
    const user = userEvent.setup();
    const { fetcher, requests } = fakeGateway([[call(1)]]);
    const { container } = render(<App api={{ calls: fetcher }} intervalMs={20} />);
    await noViolations(container);
    const open = screen.getByRole("button", { name: "Open the live feed" });
    expect(open).toBeDisabled();
    await user.type(screen.getByLabelText("Admin token"), "  admin-token ");
    await user.click(open);
    expect(sessionStorage.getItem("portcullis.token")).toBe("admin-token");
    expect(await screen.findByText("notes.search")).toBeInTheDocument();
    expect(requests[0]).toEqual({
      token: "admin-token",
      filters: expect.anything() as unknown,
      after: null,
    });
  });

  it("shows each call with its decision, rule and policy version", async () => {
    const { fetcher } = fakeGateway([
      [
        call(3, { decision: "held", reason: "approval-pending", rule: "ask", tool: "mail.send" }),
        call(2, { decision: "deny", reason: "rule", rule: "no-deleting", tool: "notes.delete" }),
        call(1, { policyVersion: null, rule: null, latencyMs: 1500 }),
      ],
    ]);
    const { container } = signedIn(fetcher);
    const denied = (await screen.findByText("notes.delete")).closest("tr")!;
    expect(within(denied).getByText("Denied")).toBeInTheDocument();
    expect(within(denied).getByText("rule")).toBeInTheDocument();
    expect(within(denied).getByText("no-deleting")).toBeInTheDocument();
    expect(within(denied).getByText("v3")).toBeInTheDocument();
    const held = screen.getByText("mail.send").closest("tr")!;
    expect(within(held).getByText("Held for approval")).toBeInTheDocument();
    const allowed = screen.getAllByRole("row")[3]!;
    expect(within(allowed).getByText("Allowed")).toBeInTheDocument();
    expect(within(allowed).getByText("1.5 s")).toBeInTheDocument();
    expect(within(allowed).getAllByText("—")).toHaveLength(2);
    await noViolations(container);
  });

  it("shows names from callers and servers as text, never as markup", async () => {
    const hostile = `<img src=x onerror="document.title='owned'">`;
    const { fetcher } = fakeGateway([[call(1, { tool: hostile, principal: hostile })]]);
    const { container } = signedIn(fetcher);
    expect(await screen.findAllByText(hostile)).toHaveLength(2);
    expect(container.querySelector("img")).toBeNull();
  });

  it("polls for calls after the newest one, adds them on top and announces them", async () => {
    const { fetcher, requests } = fakeGateway([[call(1)], [call(2)]]);
    signedIn(fetcher);
    await screen.findByText("1 new call");
    expect(requests[1]?.after).toBe(1);
    const rows = screen.getAllByRole("row");
    expect(within(rows[1]!).getByText("09:00:02")).toBeInTheDocument();
    await waitFor(() => {
      expect(requests.length).toBeGreaterThan(2);
    });
    expect(requests[2]?.after).toBe(2);
    expect(screen.getByText(/^Live, updated/)).toBeInTheDocument();
  });

  it("stops polling while paused and fetches only what is new on resume", async () => {
    const user = userEvent.setup();
    const { fetcher, requests } = fakeGateway([[call(5)]]);
    signedIn(fetcher);
    await screen.findByText("notes.search");
    const pause = screen.getByRole("button", { name: "Pause" });
    await user.click(pause);
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume" })).toHaveAttribute("aria-pressed", "true");
    const seen = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(requests.length).toBe(seen);
    await user.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => {
      expect(requests.length).toBeGreaterThan(seen);
    });
    expect(requests.at(-1)?.after).toBe(5);
  });

  it("applies filters as a new feed, and clears them", async () => {
    const user = userEvent.setup();
    // Answers by filter, not by queue position, since polls keep running while the form is filled.
    const requests: Request[] = [];
    const fetcher = vi.fn((token: string, filters: CallFilters, after: number | null) => {
      requests.push({ token, filters, after });
      if (after !== null) return Promise.resolve([]);
      return Promise.resolve(
        filters.decision === "deny"
          ? [call(7, { decision: "deny", tool: "notes.delete" })]
          : [call(1)],
      );
    });
    signedIn(fetcher);
    await screen.findByText("notes.search");
    await user.selectOptions(screen.getByLabelText("Decision"), "deny");
    await user.type(screen.getByLabelText("Tool"), "notes.delete");
    await user.type(screen.getByLabelText("Caller"), "agent-1");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("notes.delete");
    expect(screen.queryByText("notes.search")).not.toBeInTheDocument();
    const filtered = requests.find((request) => request.filters.decision === "deny");
    expect(filtered).toEqual({
      token: "admin-token",
      filters: { decision: "deny", tool: "notes.delete", principal: "agent-1" },
      after: null,
    });
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByLabelText("Decision")).toHaveValue("");
    await user.selectOptions(screen.getByLabelText("Decision"), "");
    await waitFor(() => {
      expect(requests.at(-1)?.filters.decision).toBeNull();
    });
  });

  it("goes back to sign-in, saying why, when the token is refused", async () => {
    const { fetcher } = fakeGateway([new ApiError(401, "The token was refused. Sign in again.")]);
    signedIn(fetcher);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The token was refused. Sign in again.",
    );
    expect(screen.getByLabelText("Admin token")).toBeInTheDocument();
    expect(sessionStorage.getItem("portcullis.token")).toBeNull();
  });

  it("keeps the rows and says so when the gateway is unreachable, then recovers", async () => {
    const { fetcher } = fakeGateway([
      [call(1)],
      new ApiError(0, "The gateway could not be reached."),
      [call(2)],
    ]);
    signedIn(fetcher);
    expect(await screen.findByRole("alert")).toHaveTextContent("The gateway could not be reached.");
    expect(screen.getByText("Not updating")).toBeInTheDocument();
    expect(screen.getByText("09:00:01")).toBeInTheDocument();
    await screen.findByText("09:00:02");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reports an unexpected failure without crashing", async () => {
    const { fetcher } = fakeGateway([new Error("boom")]);
    signedIn(fetcher);
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong.");
  });

  it("says when there are no calls yet, and signs out on request", async () => {
    const user = userEvent.setup();
    const { fetcher } = fakeGateway([[]]);
    signedIn(fetcher);
    expect(await screen.findByText(/No calls yet/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(screen.getByLabelText("Admin token")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not poll while the tab is hidden", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { fetcher } = fakeGateway([]);
    signedIn(fetcher);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetcher).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    await waitFor(() => {
      expect(fetcher).toHaveBeenCalled();
    });
    visibility.mockRestore();
  });
});
