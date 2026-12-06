import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DataPreviewAdapter } from "./data-preview-adapter";
import type { DataPreviewRequest } from "./data-preview-protocol";

afterEach(() => vi.unstubAllGlobals());

it("keeps one parser across callback changes and reports errors to the current callback", () => {
  const workers: EventTarget[] = [];
  const terminate = vi.fn();
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      constructor() {
        super();
        workers.push(this);
      }
      postMessage() {}
      terminate = terminate;
    },
  );
  const blob = new Blob(["a,b\n1,2"]);
  const oldError = vi.fn();
  const newError = vi.fn();
  const view = render(
    <DataPreviewAdapter
      blob={blob}
      filename="data.csv"
      mediaType="text/csv"
      onError={oldError}
    />,
  );
  view.rerender(
    <DataPreviewAdapter
      blob={blob}
      filename="data.csv"
      mediaType="text/csv"
      onError={newError}
    />,
  );
  expect(workers).toHaveLength(1);
  expect(terminate).not.toHaveBeenCalled();
  view.rerender(
    <DataPreviewAdapter
      blob={new Blob(["new,data"])}
      filename="data.csv"
      mediaType="text/csv"
      onError={newError}
    />,
  );
  expect(workers).toHaveLength(2);
  expect(terminate).toHaveBeenCalledOnce();
  act(() => {
    workers[1]!.dispatchEvent(new Event("error"));
  });
  expect(newError).toHaveBeenCalledOnce();
  expect(oldError).not.toHaveBeenCalled();
  view.unmount();
  expect(terminate).toHaveBeenCalledTimes(2);
});

it("clears a prior parse error when switching to a new valid file", () => {
  const workers: (EventTarget & { request?: DataPreviewRequest })[] = [];
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      request?: DataPreviewRequest;
      constructor() {
        super();
        workers.push(this);
      }
      postMessage(request: DataPreviewRequest) {
        this.request = request;
      }
      terminate() {}
    },
  );
  const view = render(
    <DataPreviewAdapter
      blob={new Blob(["broken"])}
      filename="broken.csv"
      mediaType="text/csv"
    />,
  );
  act(() => {
    workers[0]!.dispatchEvent(new Event("error"));
  });
  expect(screen.getByRole("alert")).toBeVisible();

  view.rerender(
    <DataPreviewAdapter
      blob={new Blob(["a,b\n1,2"])}
      filename="fixed.csv"
      mediaType="text/csv"
    />,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status")).toBeVisible();

  act(() => {
    workers[1]!.dispatchEvent(
      new MessageEvent("message", {
        data: {
          kind: "parsed",
          requestId: workers[1]!.request!.requestId,
          rows: [
            ["a", "b"],
            ["1", "2"],
          ],
          truncated: false,
        },
      }),
    );
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(
    screen.getByRole("table", { name: "Data preview fixed.csv" }),
  ).toBeVisible();
});
