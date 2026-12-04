import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const pdf = vi.hoisted(() => {
  const renderTextLayer = vi.fn();

  class TextLayer {
    options: {
      container: HTMLElement;
      textContentSource: { items?: { str?: string }[] };
    };
    private canceled = false;

    constructor(options: TextLayer["options"]) {
      this.options = options;
    }

    async render() {
      if (this.canceled) return;
      for (const item of this.options.textContentSource.items ?? []) {
        if (!item.str) continue;
        const span = document.createElement("span");
        span.textContent = item.str;
        this.options.container.append(span);
      }
      await renderTextLayer(this.options);
    }

    cancel() {
      this.canceled = true;
    }

    get textContentItemsStr() {
      return (this.options.textContentSource.items ?? []).map(
        (item) => item.str ?? "",
      );
    }
  }

  return {
    TextLayer,
    getDocument: vi.fn(),
    loadingDestroy: vi.fn(),
    numPages: 2,
    renderCancel: vi.fn(),
    renderPage: vi.fn(),
    renderTextLayer,
    textItems: [] as { str: string }[],
  };
});
const resizeObservers: TestResizeObserver[] = [];

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  TextLayer: pdf.TextLayer,
  getDocument: pdf.getDocument,
}));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: "/pdf.worker.mjs",
}));

import { translate } from "@/i18n/language";

import { filePreviewMessages as m } from "./file-preview.messages";
import { PdfPreviewAdapter } from "./pdf-preview-adapter";

describe("PdfPreviewAdapter task lifecycle", () => {
  beforeEach(() => {
    pdf.numPages = 2;
    pdf.textItems = [];
    vi.clearAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
    resizeObservers.length = 0;
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    pdf.renderPage.mockImplementation(() => ({
      cancel: pdf.renderCancel,
      promise: Promise.resolve(),
    }));
    pdf.renderTextLayer.mockImplementation(() => Promise.resolve());
    const page = {
      getTextContent: vi.fn(async () => ({ items: pdf.textItems })),
      getViewport: ({ scale }: { scale: number }) => ({
        height: 900 * scale,
        scale,
        width: 600 * scale,
      }),
      render: pdf.renderPage,
    };
    const document = {
      getPage: vi.fn().mockResolvedValue(page),
      get numPages() {
        return pdf.numPages;
      },
    };
    pdf.getDocument.mockReturnValue({
      destroy: pdf.loadingDestroy,
      promise: Promise.resolve(document),
    });
  });

  it("restores the saved page and zoom when the same version reopens", async () => {
    const readingPosition = { pageNumber: 1, scale: 1 };
    const blob = new Blob(["pdf"]);
    const view = render(
      <PdfPreviewAdapter
        blob={blob}
        filename="brief.pdf"
        readingPosition={readingPosition}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Next PDF page" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom PDF in" }));
    expect(readingPosition.pageNumber).toBe(2);
    expect(readingPosition.scale).toBe(1.2);
    view.unmount();
    render(
      <PdfPreviewAdapter
        blob={blob}
        filename="brief.pdf"
        readingPosition={readingPosition}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText("PDF page 2")).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: translate(m.pdfPageNumber) }),
    ).toHaveValue("2");
    expect(
      screen.getByText(translate(m.pdfPageOf, { total: 2 })),
    ).toBeVisible();
    expect(screen.getByLabelText(translate(m.pdfZoomLevel))).toHaveTextContent(
      "120%",
    );
  });

  it("puts the page's words on the picture and copies them as a sentence", async () => {
    pdf.textItems = [{ str: "The launch slipped." }];
    render(
      <PdfPreviewAdapter
        blob={new Blob(["%PDF-1.4\n%%EOF"])}
        filename="brief.pdf"
      />,
    );
    await waitFor(() => {
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument();
      expect(screen.getByText("The launch slipped.")).toBeVisible();
      expect(screen.queryByLabelText("PDF page 1")).not.toBeInTheDocument();
    });
    const line = screen.getByText("The launch slipped.");

    const setData = vi.fn();
    const selectionSpy = vi.spyOn(document, "getSelection").mockReturnValue({
      anchorNode: line,
      toString: () => "The launch\0 slipped.",
    } as unknown as Selection);
    try {
      const event = new Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { setData } });
      line.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(setData).toHaveBeenCalledWith("text/plain", "The launch slipped.");
    } finally {
      selectionSpy.mockRestore();
    }

    pdf.textItems = [{ str: "The next page." }];
    fireEvent.click(screen.getByRole("button", { name: "Next PDF page" }));
    await waitFor(() => {
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument();
      expect(screen.getByText("The next page.")).toBeVisible();
      expect(screen.queryByText("The launch slipped.")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("PDF page 2")).not.toBeInTheDocument();
    });
  });

  it("waits for asynchronous TextLayer rendering to settle before hiding the fallback canvas label", async () => {
    const textLayerPending = deferred<void>();
    pdf.textItems = [{ str: "Deferred text layer." }];
    pdf.renderTextLayer.mockImplementationOnce(() => textLayerPending.promise);

    const { container } = render(
      <PdfPreviewAdapter
        blob={new Blob(["%PDF-1.4\n%%EOF"])}
        filename="brief.pdf"
      />,
    );

    // Even after TextLayer has appended text spans into the DOM container,
    // the fallback canvas label stays active until TextLayer.render() resolves.
    expect(await screen.findByText("Deferred text layer.")).toBeVisible();
    expect(screen.getByLabelText("PDF page 1")).toBeInTheDocument();
    expect(screen.getByText("Rendering PDF...")).toBeVisible();

    textLayerPending.resolve();

    await waitFor(() => {
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("PDF page 1")).not.toBeInTheDocument();
    });
    expect(container.querySelector("canvas")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });

  it("does not rebuild tasks or flash Rendering for the same blob and viewport", async () => {
    const blob = new Blob(["%PDF-1.4\n%%EOF"]);
    const { rerender } = render(
      <PdfPreviewAdapter blob={blob} filename="brief.pdf" onError={vi.fn()} />,
    );

    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
    expect(pdf.renderPage).toHaveBeenCalledTimes(1);

    resizeObservers[0]?.notify(768);
    resizeObservers[0]?.notify(768);
    await Promise.resolve();
    expect(pdf.renderPage).toHaveBeenCalledTimes(1);

    rerender(
      <PdfPreviewAdapter blob={blob} filename="brief.pdf" onError={vi.fn()} />,
    );

    await Promise.resolve();
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
    expect(pdf.renderPage).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument();
  });

  it("cancels the old page task and creates one replacement on zoom", async () => {
    const pending = deferred<void>();
    pdf.renderPage
      .mockReturnValueOnce({
        cancel: pdf.renderCancel,
        promise: pending.promise,
      })
      .mockReturnValue({
        cancel: pdf.renderCancel,
        promise: Promise.resolve(),
      });
    render(
      <PdfPreviewAdapter
        blob={new Blob(["%PDF-1.4\n%%EOF"])}
        filename="brief.pdf"
      />,
    );
    await waitFor(() => expect(pdf.renderPage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Zoom PDF in" }));

    await waitFor(() => expect(pdf.renderCancel).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(pdf.renderPage).toHaveBeenCalledTimes(2));
    pending.resolve();
    fireEvent.click(screen.getByRole("button", { name: "Next PDF page" }));
    await waitFor(() => expect(pdf.renderCancel).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pdf.renderPage).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
  });

  it("jumps directly to a page number, clamps out-of-range values, and restores on invalid input or Escape", async () => {
    pdf.numPages = 50;
    const readingPosition = { pageNumber: 1, scale: 1 };
    render(
      <PdfPreviewAdapter
        blob={new Blob(["%PDF-1.4\n%%EOF"])}
        filename="manual.pdf"
        readingPosition={readingPosition}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );

    const input = screen.getByRole("textbox", {
      name: translate(m.pdfPageNumber),
    });
    expect(input).toHaveValue("1");
    expect(
      screen.getByText(translate(m.pdfPageOf, { total: 50 })),
    ).toBeVisible();

    fireEvent.change(input, { target: { value: "42" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(input).toHaveValue("42"));
    expect(readingPosition.pageNumber).toBe(42);
    expect(screen.getByLabelText("PDF page 42")).toBeVisible();

    fireEvent.change(input, { target: { value: "999" } });
    fireEvent.blur(input);
    await waitFor(() => expect(input).toHaveValue("50"));

    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(input).toHaveValue("1"));

    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.blur(input);
    expect(input).toHaveValue("1");

    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("1");
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
  });

  it("displays zoom percentage and resets zoom to fit width", async () => {
    const readingPosition = { pageNumber: 1, scale: 1 };
    render(
      <PdfPreviewAdapter
        blob={new Blob(["%PDF-1.4\n%%EOF"])}
        filename="brief.pdf"
        readingPosition={readingPosition}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );

    const zoomLabel = screen.getByLabelText(translate(m.pdfZoomLevel));
    const fitWidth = screen.getByRole("button", {
      name: translate(m.fitWidth),
    });
    expect(zoomLabel).toHaveTextContent("100%");
    expect(fitWidth).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Zoom PDF in" }));
    expect(zoomLabel).toHaveTextContent("120%");
    expect(fitWidth).toBeEnabled();

    fireEvent.click(fitWidth);
    expect(zoomLabel).toHaveTextContent("100%");
    expect(readingPosition.scale).toBe(1);
    expect(fitWidth).toBeDisabled();
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
  });

  it("pages with keyboard shortcuts inside the viewer while ignoring keys inside inputs", async () => {
    pdf.numPages = 5;
    render(
      <PdfPreviewAdapter
        blob={new Blob(["%PDF-1.4\n%%EOF"])}
        filename="slides.pdf"
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );

    const viewer = screen.getByRole("document", {
      name: "PDF preview slides.pdf",
    });
    const input = screen.getByRole("textbox", {
      name: translate(m.pdfPageNumber),
    });

    fireEvent.keyDown(viewer, { key: "ArrowRight" });
    await waitFor(() => expect(input).toHaveValue("2"));

    fireEvent.keyDown(viewer, { key: "PageDown" });
    await waitFor(() => expect(input).toHaveValue("3"));

    // Keys typed inside the page input must not turn pages.
    fireEvent.keyDown(input, { key: "ArrowRight" });
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(input).toHaveValue("3");

    fireEvent.keyDown(viewer, { key: "ArrowLeft" });
    await waitFor(() => expect(input).toHaveValue("2"));

    fireEvent.keyDown(viewer, { key: "PageUp" });
    await waitFor(() => expect(input).toHaveValue("1"));
    await waitFor(() =>
      expect(screen.queryByText("Rendering PDF...")).not.toBeInTheDocument(),
    );
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

class TestResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObservers.push(this);
  }

  disconnect() {}
  observe() {}
  unobserve() {}

  notify(width: number) {
    this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
  }
}
