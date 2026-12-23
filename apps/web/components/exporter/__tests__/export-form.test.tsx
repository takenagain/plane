/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExportForm } from "@/components/exporter/export-form";

const mocks = vi.hoisted(() => ({
  csvExport: vi.fn(),
  setToast: vi.fn(),
}));

vi.mock("@plane/i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@plane/blocks/toast", () => ({ setToast: mocks.setToast }));

vi.mock("@/components/dropdowns/project/project-select", () => ({
  ProjectSelect: ({ onChange, placeholder }: { onChange: (value: string[]) => void; placeholder: string }) => (
    <button type="button" onClick={() => onChange(["project-1"])}>
      {placeholder}
    </button>
  ),
}));

vi.mock("@/hooks/store/use-project", () => ({
  useProject: () => ({ workspaceProjectIds: ["project-1", "project-2"], getProjectById: () => undefined }),
}));

vi.mock("@/hooks/store/user", () => ({
  useUser: () => ({
    data: { id: "user-1" },
    canPerformAnyCreateAction: true,
    projectsWithCreatePermissions: { "project-1": 20, "project-2": 20 },
  }),
  useUserPermissions: () => ({ allowPermissions: () => true }),
}));

vi.mock("@/services/project/project-export.service", () => ({
  ProjectExportService: class {
    csvExport = mocks.csvExport;
  },
}));

const EXPORTS = "workspace_settings.settings.exports";

function renderForm() {
  const onClose = vi.fn();
  const mutateServices = vi.fn();
  render(<ExportForm isOpen onClose={onClose} workspaceSlug="acme" provider={null} mutateServices={mutateServices} />);
  return { onClose, mutateServices };
}

describe("ExportForm", () => {
  beforeEach(() => {
    mocks.csvExport.mockReset().mockResolvedValue({});
    mocks.setToast.mockReset();
  });

  it("exports every project even when one is selected", async () => {
    const { onClose, mutateServices } = renderForm();

    fireEvent.click(screen.getByRole("button", { name: `${EXPORTS}.all_projects` }));
    fireEvent.click(screen.getByRole("button", { name: `${EXPORTS}.export_all_projects` }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.csvExport).toHaveBeenCalledExactlyOnceWith(
      "acme",
      expect.objectContaining({ provider: "csv", project: [], multiple: true })
    );
    expect(mutateServices).toHaveBeenCalled();
  });

  it("exports only the selected project from the main button", async () => {
    const { onClose } = renderForm();

    fireEvent.click(screen.getByRole("button", { name: `${EXPORTS}.all_projects` }));
    fireEvent.click(screen.getByRole("button", { name: "export" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.csvExport).toHaveBeenCalledExactlyOnceWith(
      "acme",
      expect.objectContaining({ project: ["project-1"], multiple: false })
    );
  });
});
