import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toastManager } from "@plane/blocks/toast";
import type { IAgentConfig, IAgentProvider } from "@plane/types";
import { WorkspaceAIAgentSettings } from "../ai-agent-settings";

const mocks = vi.hoisted(() => ({
  getProviderCatalog: vi.fn(),
  getWorkspaceConfig: vi.fn(),
  saveWorkspaceConfig: vi.fn(),
  fetchConfig: vi.fn(),
  setLegacyToast: vi.fn(),
}));

vi.mock("@plane/i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@plane/propel/button", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock("@plane/propel/toast", () => ({
  TOAST_TYPE: { ERROR: "error", SUCCESS: "success" },
  setToast: mocks.setLegacyToast,
}));

vi.mock("@/components/agent/model-select", () => ({
  AgentModelSelect: ({
    models,
    value,
    onChange,
  }: {
    models: Array<{ id: string; name: string }>;
    value: string;
    onChange: (value: string) => void;
  }) => (
    <select aria-label="Model" value={value} onChange={(event) => onChange(event.target.value)}>
      {models.map((model) => (
        <option key={model.id} value={model.id}>
          {model.name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock("@/hooks/store/use-agent", () => ({
  useAgent: () => ({ fetchConfig: mocks.fetchConfig }),
}));

vi.mock("@/services/agent.service", () => ({
  AgentService: class {
    getProviderCatalog = mocks.getProviderCatalog;
    getWorkspaceConfig = mocks.getWorkspaceConfig;
    saveWorkspaceConfig = mocks.saveWorkspaceConfig;
  },
  getAgentErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

vi.mock("@/components/settings/heading", () => ({
  SettingsHeading: () => null,
}));

const providers = [
  {
    id: "openai",
    name: "OpenAI",
    default_model: "gpt-5.6-sol",
    models: [
      {
        id: "gpt-5.6-sol",
        name: "GPT-5.6 Sol",
        input_price: 5,
        output_price: 30,
        lifecycle: "stable",
        pricing_note: "",
        supports_reasoning_with_tools: true,
      },
      {
        id: "gpt-5.6-luna",
        name: "GPT-5.6 Luna",
        input_price: 0.2,
        output_price: 1.2,
        lifecycle: "stable",
        pricing_note: "",
        supports_reasoning_with_tools: true,
      },
      {
        id: "unsupported-reasoning-tools-model",
        name: "Unsupported reasoning/tools model",
        input_price: 0,
        output_price: 0,
        lifecycle: "stable",
        pricing_note: "",
        supports_reasoning_with_tools: false,
      },

      {
        id: "gpt-5.5",
        name: "GPT-5.5",
        input_price: 5,
        output_price: 30,
        lifecycle: "previous",
        pricing_note: "",
        supports_reasoning_with_tools: true,
      },
    ],
  },
  {
    id: "mistral",
    name: "Mistral",
    default_model: "mistral-small-2603",
    models: [
      {
        id: "mistral-small-2603",
        name: "Mistral Small 4",
        input_price: 0.15,
        output_price: 0.6,
        lifecycle: "stable",
        pricing_note: "",
        supports_reasoning_with_tools: true,
      },
    ],
  },
] as IAgentProvider[];

const workspaceConfig: IAgentConfig = {
  id: "config-1",
  provider: "openai",
  api_key_set: true,
  model: "gpt-5.5",
  default_model: "gpt-5.6-sol",
  max_steps: 25,
  reasoning_level: "medium",
  is_enabled: true,
  system_prompt: "",
  available_models: providers[0].models.map((model) => model.id),
  available_model_details: providers[0].models,
};

describe("WorkspaceAIAgentSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderCatalog.mockResolvedValue(providers);
    mocks.getWorkspaceConfig.mockResolvedValue(workspaceConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves a valid saved model and selects the provider default when switching", async () => {
    render(<WorkspaceAIAgentSettings workspaceSlug="acme" />);

    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveValue("gpt-5.5");

    fireEvent.click(screen.getByRole("button", { name: "Mistral" }));

    expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue("mistral-small-2603");
  });

  it("blocks an unsupported model and reasoning combination", async () => {
    render(<WorkspaceAIAgentSettings workspaceSlug="acme" />);

    const modelSelect = await screen.findByRole("combobox", { name: "Model" });
    fireEvent.change(modelSelect, { target: { value: "unsupported-reasoning-tools-model" } });

    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent(
      "Unsupported reasoning/tools model does not support reasoning together with the function tools used by Plane."
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.change(screen.getByRole("combobox", { name: "Reasoning" }), { target: { value: "none" } });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("uses the settings error path when the provider catalog cannot load", async () => {
    mocks.getProviderCatalog.mockRejectedValue(new Error("catalog unavailable"));

    render(<WorkspaceAIAgentSettings workspaceSlug="acme" />);

    await waitFor(() =>
      expect(mocks.setLegacyToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          message: "Unable to load AI Agent settings.",
        })
      )
    );
  });

  it("sends successful Save feedback to the workspace toast manager", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("toast-1");
    mocks.saveWorkspaceConfig.mockResolvedValueOnce(workspaceConfig);
    render(<WorkspaceAIAgentSettings workspaceSlug="acme" />);

    await screen.findByRole("option", { name: "GPT-5.5" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(addToast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          title: "Saved",
          description: "AI Agent workspace settings updated.",
          data: expect.objectContaining({ variant: "success" }),
        })
      )
    );
    expect(mocks.setLegacyToast).not.toHaveBeenCalled();
  });

  it("sends rejected Save feedback to the workspace toast manager", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("toast-1");
    mocks.saveWorkspaceConfig.mockRejectedValueOnce(new Error("save rejected"));
    render(<WorkspaceAIAgentSettings workspaceSlug="acme" />);

    await screen.findByRole("option", { name: "GPT-5.5" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(addToast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          title: "Error",
          description: "Unable to save AI Agent settings.",
          data: expect.objectContaining({ variant: "danger" }),
        })
      )
    );
    expect(mocks.setLegacyToast).not.toHaveBeenCalled();
  });
});
