/**
 * Stable pluggable backend contract for Google Flow MCP.
 *
 * Today: `PlaywrightCloudBrowserBackend` drives the owner's persistent Cloud Chrome
 * over auto-waking CDP (0 MB idle sleep, 100% compliant human-in-the-loop).
 * Future: Drop in `OfficialFlowApiBackend` once Google exposes an official Flow API/CLI
 * for subscription credits without changing MCP schemas, Codex Web slots, or workflows.
 */
export class FlowBackend {
  constructor(config, lifecycle) {
    this.config = config;
    this.lifecycle = lifecycle;
  }

  get id() {
    return 'base';
  }

  get capabilities() {
    return {
      officialApi: false,
      browserHumanTakeover: false,
      supportsSleep: false,
      supportsProjects: false,
      supportsAgentChat: false,
      supportsUpload: false,
      supportsDownload: false,
    };
  }

  async getCachedStatusSnapshot() {
    return this.getStatus({ wake: false });
  }

  async getStatus(_opts = {}) {
    throw new Error('Not implemented: getStatus');
  }

  async configureImageSettings(_opts = {}) {
    throw new Error('Not implemented: configureImageSettings');
  }

  async auditUi() {
    throw new Error('Not implemented: auditUi');
  }

  async openPinnedProject() {
    return { ok: true, supported: false, message: 'Interactive browser focus not applicable for this backend.' };
  }

  async generateImage(_opts = {}) {
    throw new Error('Not implemented: generateImage');
  }

  async generateVideo(_opts = {}) {
    throw new Error('Not implemented: generateVideo');
  }

  async manageAsset(_opts = {}) {
    throw new Error('Not implemented: manageAsset');
  }

  async openBuiltInTool(_opts = {}) {
    throw new Error('Not implemented: openBuiltInTool');
  }

  async runMaskMagicEdit(_opts = {}) {
    throw new Error('Not implemented: runMaskMagicEdit');
  }

  async listOrOpenProjects(_opts = {}) {
    throw new Error('Not implemented: listOrOpenProjects');
  }

  async listMedia(_opts = {}) {
    throw new Error('Not implemented: listMedia');
  }

  async uploadMedia(_opts = {}) {
    throw new Error('Not implemented: uploadMedia');
  }

  async getConversation(_opts = {}) {
    throw new Error('Not implemented: getConversation');
  }

  async sendAgentPrompt(_opts = {}) {
    throw new Error('Not implemented: sendAgentPrompt');
  }

  async downloadMedia(_opts = {}) {
    throw new Error('Not implemented: downloadMedia');
  }

  async sleep() {
    return { ok: true, supported: false, message: 'Sleep not applicable for this backend.' };
  }
}
