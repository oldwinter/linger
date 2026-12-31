import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ActorAvatar } from "./actor-avatar";

afterEach(cleanup);

function renderAvatar(props: React.ComponentProps<typeof ActorAvatar>) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <ActorAvatar {...props} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("ActorAvatar malformed prop resilience", () => {
  it("renders agent and human avatars safely when name, actorId, or avatarKey are null or non-string", () => {
    renderAvatar({
      actorId: null as unknown as string,
      avatarKey: { bad: true } as unknown as string,
      kind: "agent",
      name: null as unknown as string,
    });
    expect(screen.getByRole("img")).toBeVisible();
    cleanup();

    renderAvatar({
      actorId: 123 as unknown as string,
      kind: "human",
      name: { bad: true } as unknown as string,
    });
    const humanAvatar = screen.getByRole("img");
    expect(humanAvatar).toBeVisible();
    expect(humanAvatar).toHaveTextContent("?");
    cleanup();

    renderAvatar({
      actorId: "actor-human-1",
      kind: "human",
      name: "   ",
    });
    expect(screen.getByRole("img")).toHaveTextContent("?");
  });
});
