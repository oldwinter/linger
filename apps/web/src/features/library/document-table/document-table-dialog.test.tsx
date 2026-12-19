import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";
import DocumentTableDialog from "./document-table-dialog";
import {
  clearTemplates,
  readTemplates,
  templateKey,
  writeTemplates,
} from "./templates";

function localFile(name: string, content: string) {
  const file = new File([content], name);
  const read = vi.fn(async () => new TextEncoder().encode(content).buffer);
  Object.defineProperty(file, "arrayBuffer", { value: read });
  return { file, read };
}

function open() {
  const close = vi.fn();
  render(
    <DocumentTableDialog
      accountId="account"
      tenantId="space"
      onClose={close}
    />,
  );
  return close;
}

function pick(...files: File[]) {
  fireEvent.change(screen.getByLabelText("Choose local files"), {
    target: { files },
  });
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

afterEach(clearTemplates);

describe("Document table", () => {
  it("reviews conflicting and absent fields against selected lines and preserves corrections across retry", async () => {
    const close = open();
    const first = localFile(
      "one.txt",
      "Supplier: <script>never()</script>\nTotal: 20\nTotal: 30",
    );
    const other = localFile("one.txt", "Notes from 2026-12-19");
    const skipped = localFile("skip.bat", "unread");
    pick(first.file, other.file, skipped.file);
    expect(screen.getByText("Unsupported format")).toBeVisible();
    expect(first.read).not.toHaveBeenCalled();
    click("Extract table");
    await screen.findByText("Processed 3 of 3 files");
    expect(skipped.read).not.toHaveBeenCalled();
    expect(screen.getByText("<script>never()</script>")).toBeVisible();
    expect(document.querySelector("script")).toBeNull();
    click("Review row 1, column 2 · Conflict");
    expect(
      screen.getByRole("button", { name: "Apply correction" }),
    ).toBeDisabled();
    click("Line 3");
    expect(screen.getByLabelText("Value · Number")).toHaveValue("30");
    fireEvent.change(screen.getByLabelText("Value · Number"), {
      target: { value: "=5" },
    });
    expect(
      screen.getByRole("button", { name: "Apply correction" }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Value · Number"), {
      target: { value: "30.00" },
    });
    click("Apply correction");
    click("Retry row 1");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry row 1" })).toBeEnabled(),
    );
    expect(screen.getByText("30.00")).toBeVisible();
    expect(other.read).toHaveBeenCalledTimes(1);
    expect(first.read).toHaveBeenCalledTimes(2);
    click("Review row 2, column 3 · Missing");
    fireEvent.change(screen.getByLabelText("Search source text"), {
      target: { value: "Notes" },
    });
    click("Line 1");
    fireEvent.change(screen.getByLabelText("Value · Date"), {
      target: { value: "2026-12-19" },
    });
    click("Apply correction");
    click("Review row 2, column 3 · Corrected");
    expect(screen.getByText("Selected source · Line 1")).toBeVisible();
    click("Undo correction");
    click("Close");
    expect(close).not.toHaveBeenCalled();
    click("Discard table");
    expect(close).toHaveBeenCalledOnce();
  });

  it("stops mid-read, resumes only remaining rows, and ignores stale bytes", async () => {
    open();
    const a = localFile("a.txt", "Supplier: Kept");
    const b = localFile("b.md", "Supplier: Resumed");
    let release!: (bytes: ArrayBuffer) => void;
    b.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const c = localFile("c.txt", "Supplier: Final");
    pick(a.file, b.file, c.file);
    click("Extract table");
    await screen.findByText("Kept");
    click("Stop extraction");
    expect(c.read).not.toHaveBeenCalled();
    click("Resume extraction");
    await screen.findByText("Final");
    await act(async () =>
      release(new TextEncoder().encode("Supplier: Stale").buffer),
    );
    expect(screen.getByText("Resumed")).toBeVisible();
    expect(screen.queryByText("Stale")).toBeNull();
    expect(a.read).toHaveBeenCalledOnce();
    expect(b.read).toHaveBeenCalledTimes(2);
    expect(c.read).toHaveBeenCalledOnce();
  });

  it("allows one failed read to recover independently", async () => {
    open();
    const bad = localFile("retry.txt", "Total: 18");
    bad.read.mockRejectedValueOnce(new Error("private error"));
    pick(bad.file);
    click("Extract table");
    await screen.findByText(/Couldn.t read this file/u);
    expect(screen.queryByText("private error")).toBeNull();
    click("Retry row 1");
    await screen.findByText("18");
    expect(bad.read).toHaveBeenCalledTimes(2);
  });

  it("saves only column definitions, isolates scopes, and clears templates on logout", () => {
    open();
    pick(localFile("private.txt", "secret").file);
    fireEvent.click(screen.getByText("Column templates"));
    fireEvent.change(screen.getByLabelText("Column 1"), {
      target: { value: "Vendor | Company" },
    });
    fireEvent.change(screen.getByLabelText("Template name"), {
      target: { value: "Orders" },
    });
    click("Save template");
    const key = templateKey("account", "space");
    expect(window.localStorage.getItem(key)).not.toMatch(/private|secret/u);
    expect(readTemplates(templateKey("account", "other"))).toEqual([]);
    expect(readTemplates(templateKey("other", "space"))).toEqual([]);
    click("Remove column 1");
    click("Apply");
    expect(screen.getByLabelText("Column 1")).toHaveValue("Vendor | Company");
    clearAccountPreferenceKeys();
    expect(readTemplates(key)).toEqual([]);
  });

  it("treats malformed and blocked storage as unavailable", () => {
    const key = templateKey("a", "b");
    window.localStorage.setItem(
      key,
      '[{"name":"Bad","fields":[{"name":"X","type":"code"}]}]',
    );
    expect(readTemplates(key)).toEqual([]);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(
      writeTemplates(key, [
        { name: "New", fields: [{ name: "X", type: "text" }] },
      ]),
    ).toBe(false);
  });
});
