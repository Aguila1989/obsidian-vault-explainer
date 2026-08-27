import { App, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_LLM_SETTINGS, LlmSettings } from "./llm";
import type VaultExplainerPlugin from "./main";

/** Full settings shape: shared LLM fields plus this plugin's own knobs. */
export interface VaultExplainerSettings extends LlmSettings {
  /** Max number of hub notes to surface in the report and send to the LLM. */
  maxHubs: number;
  /** Max characters of excerpt taken from each sampled hub note. */
  sampleExcerptChars: number;
}

export const DEFAULT_SETTINGS: VaultExplainerSettings = {
  ...DEFAULT_LLM_SETTINGS,
  maxHubs: 12,
  sampleExcerptChars: 400,
};

export class VaultExplainerSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: VaultExplainerPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("API base URL")
      .setDesc("OpenAI-compatible endpoint, e.g. https://api.openai.com/v1 or http://localhost:11434/v1 for Ollama.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_LLM_SETTINGS.baseUrl)
          .setValue(this.plugin.settings.baseUrl)
          .onChange(async (value) => {
            this.plugin.settings.baseUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("API key")
      .setDesc("Left empty for local endpoints that don't require one.")
      .addText((text) => {
        text
          .setPlaceholder("sk-...")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "password";
      });

    new Setting(containerEl)
      .setName("Chat model")
      .setDesc("Model used to turn structural stats into the vault map.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_LLM_SETTINGS.chatModel)
          .setValue(this.plugin.settings.chatModel)
          .onChange(async (value) => {
            this.plugin.settings.chatModel = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Analysis").setHeading();

    new Setting(containerEl)
      .setName("Max hub notes")
      .setDesc("How many top hub notes (by link degree) to surface and send to the LLM.")
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.maxHubs))
          .setValue(String(this.plugin.settings.maxHubs))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            this.plugin.settings.maxHubs = Number.isFinite(n) && n > 0 ? n : DEFAULT_SETTINGS.maxHubs;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Sample excerpt length")
      .setDesc("Max characters of excerpt taken from each hub note sent to the LLM.")
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.sampleExcerptChars))
          .setValue(String(this.plugin.settings.sampleExcerptChars))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            this.plugin.settings.sampleExcerptChars =
              Number.isFinite(n) && n > 0 ? n : DEFAULT_SETTINGS.sampleExcerptChars;
            await this.plugin.saveSettings();
          })
      );
  }
}
