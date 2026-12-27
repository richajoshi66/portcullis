import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../src/api/client.ts";
import { usePoll } from "../src/api/usePoll.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("polling", () => {
  it("does not ask the gateway while the tab is hidden", async () => {
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const load = vi.fn(() => Promise.resolve(1));
    renderHook(() => usePoll(load, 10, vi.fn()));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(load).not.toHaveBeenCalled();
    hidden.mockReturnValue("visible");
    await waitFor(() => {
      expect(load).toHaveBeenCalled();
    });
  });

  it("drops an answer that arrives after the component went away", async () => {
    let answer: (value: number) => void = () => undefined;
    const load = vi.fn(() => new Promise<number>((resolve) => (answer = resolve)));
    const onUnauthorized = vi.fn();
    const { result, unmount } = renderHook(() => usePoll(load, null, onUnauthorized));
    unmount();
    answer(1);
    await Promise.resolve();
    expect(result.current.data).toBeNull();
  });

  it("ignores a failure caused by its own cancellation", async () => {
    let fail: (error: unknown) => void = () => undefined;
    const load = vi.fn(() => new Promise<number>((_, reject) => (fail = reject)));
    const onUnauthorized = vi.fn();
    const { result, unmount } = renderHook(() => usePoll(load, null, onUnauthorized));
    unmount();
    fail(new ApiError(401, "refused"));
    await Promise.resolve();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
  });

  it("names an unexpected failure plainly", async () => {
    const { result } = renderHook(() =>
      usePoll(() => Promise.reject(new Error("boom")), null, vi.fn()),
    );
    await waitFor(() => {
      expect(result.current.error).toBe("Something went wrong.");
    });
  });
});
