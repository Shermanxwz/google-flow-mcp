import { FlowBackend } from './base.mjs';

/**
 * Future-ready adapter slot for Google's official Flow CLI / Agent API once
 * Google opens subscription-credit programmatic access.
 *
 * Activate via `FLOW_BACKEND=official-api` + `FLOW_OFFICIAL_API_BASE_URL` +
 * `FLOW_OFFICIAL_API_KEY` without changing any MCP tool schemas or Codex Web UI.
 */
export class OfficialFlowApiBackend extends FlowBackend {
  get id() {
    return 'official-api';
  }

  get capabilities() {
    return {
      officialApi: true,
      browserHumanTakeover: false,
      supportsSleep: false,
      supportsProjects: true,
      supportsAgentChat: true,
      supportsUpload: true,
      supportsDownload: true,
    };
  }

  _notConfigured(action) {
    return {
      ok: false,
      backend: this.id,
      error: 'OFFICIAL_FLOW_API_NOT_CONFIGURED',
      action,
      message:
        'Official Google Flow API/CLI backend is a pluggable adapter slot. Configure FLOW_OFFICIAL_API_BASE_URL and implement the official endpoint mapping when Google opens subscription Flow API access, or use FLOW_BACKEND=playwright-cdp.',
    };
  }

  async getStatus() {
    return {
      ok: Boolean(this.config.officialApiBaseUrl),
      backend: this.id,
      configured: Boolean(this.config.officialApiBaseUrl),
      baseUrl: this.config.officialApiBaseUrl || null,
      capabilities: this.capabilities,
      storage: this.lifecycle.getStorageReport(),
    };
  }

  async listOrOpenProjects() { return this._notConfigured('listOrOpenProjects'); }
  async listMedia() { return this._notConfigured('listMedia'); }
  async uploadMedia() { return this._notConfigured('uploadMedia'); }
  async configureImageSettings() { return this._notConfigured('configureImageSettings'); }
  async getConversation() { return this._notConfigured('getConversation'); }
  async sendAgentPrompt() { return this._notConfigured('sendAgentPrompt'); }
  async generateImage() { return this._notConfigured('generateImage'); }
  async manageAsset() { return this._notConfigured('manageAsset'); }
  async openBuiltInTool() { return this._notConfigured('openBuiltInTool'); }
  async runMaskMagicEdit() { return this._notConfigured('runMaskMagicEdit'); }
  async downloadMedia() { return this._notConfigured('downloadMedia'); }
  async auditUi() { return this._notConfigured('auditUi'); }
}
