import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/modules/inbox/bus", () => ({ publishNotification: vi.fn() }));

import { publishNotification } from "../../src/modules/inbox/bus";
import { collectForPublish, publishAfterCommit } from "../../src/modules/inbox/publishAfterCommit";
import type { NotificationItem } from "../../src/modules/inbox/types";

const publish = vi.mocked(publishNotification);

function item(id: string): NotificationItem {
  return { id, type: "RIDE_COMPLETED", title: "t", body: "b", link: "/bookings/mine", createdAt: "x", readAt: null };
}

beforeEach(() => {
  publish.mockReset();
});

describe("publishAfterCommit", () => {
  it("resolves without waiting for a slow publish, having started every publish in order", async () => {
    publish.mockReturnValue(new Promise<void>(() => {})); // never settles: a stalled Redis

    const result = await publishAfterCommit(async () => {
      collectForPublish("u1", item("a"));
      collectForPublish("u2", item("b"));
      return "committed";
    });

    expect(result).toBe("committed");
    expect(publish.mock.calls).toEqual([
      ["u1", item("a")],
      ["u2", item("b")],
    ]);
  });

  it("a finished collector does not swallow a later independent call's items", async () => {
    publish.mockResolvedValue(undefined);
    let later: Promise<void> | undefined;

    await publishAfterCommit(async () => {
      // Started inside the first call, so it inherits that (soon finished) context.
      later = new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() =>
        publishAfterCommit(async () => {
          collectForPublish("u2", item("late"));
        }),
      );
    });
    await later;

    expect(publish).toHaveBeenCalledWith("u2", item("late"));
  });
});
