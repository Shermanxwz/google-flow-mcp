# google-flow-mcp

A Streamable HTTP MCP server for Google Flow. Generate images and videos, edit
a selected region with **Mask Magic**, inspect account credits and export media
to a local workspace. The browser adapter uses the same persistent Chrome
session that a person can open through [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp).

**Google Flow 图像、视频与局部编辑工具**。使用持久化 Chrome 会话，登录和验证时交还
用户接管，完成后继续原任务。支持点数查询、生成结果下载与按保留策略清理临时文件。

## Run locally

Use Node.js 24 on Linux. Tests use local fixtures and ephemeral listeners.
They do not sign into Google or spend credits.

```sh
npm ci --ignore-scripts
npm run check
npm test
export FLOW_STATE_DIR="$HOME/.local/state/google-flow-mcp"
export FLOW_WORKSPACE_DIR="$HOME/flow-workspace"
export FLOW_CDP_ENDPOINT=http://127.0.0.1:19222
export FLOW_CLOUD_BROWSER_URL=https://browser.example.com
npm start
```

Set the viewer URL to your own HTTPS endpoint before using the browser.
Check `GET http://127.0.0.1:18940/healthz` and connect a local MCP client at
`http://127.0.0.1:18940/mcp`. Keep service, maintenance and CDP ports on
loopback. Use a dedicated service account with access to its workspace.
[Example service](deploy/google-flow-mcp.service)

## Choose an adapter

- `FLOW_BACKEND=playwright-cdp` is the working adapter. The loopback CDP proxy
  wakes Chrome on demand. For browser management provide
  `FLOW_CLOUD_BROWSER_ADMIN_URL` and `FLOW_CLOUD_BROWSER_ADMIN_TOKEN` in a
  restricted environment. `FLOW_CLOUD_BROWSER_ENV_FILE` explicitly opts into
  a shared configuration. Use `FLOW_PINNED_URL` to start from a specific project.
- `FLOW_BACKEND=official-api` is an extension point. Its status and capabilities
  are inspectable. Generation methods return `OFFICIAL_FLOW_API_NOT_CONFIGURED`
  until an endpoint implementation is supplied. See the
  [backend contract](src/backends/base.mjs) and [adapter](src/backends/official-api.mjs).

## A typical session

1. Call `flow_status` with `wake: false` to inspect cached state. Use
   `flow_projects` and `flow_list_media` to select a project. If sign-in, a second
   factor or a visual check is required, open the viewer and finish it personally.
2. Use `flow_upload_media` for reference inputs. Choose `flow_generate_image`
   or `flow_generate_video`. For in-place edits use `flow_mask_edit` with
   normalized coordinates. Pass `dry_run_mask_only: true` to check the mask first.
3. Use `flow_download_media` to save a result. Review any paid upscale before
   proceeding. `GET /status` exposes lifecycle and backend telemetry.
   `POST /credits/refresh` requests a live check and may wake the browser.
4. Preview retention with `flow_cleanup` and `{"dry_run":true}`. Staging and
   temporary files default to six hours, tracked browser downloads to seven
   days and workspace outputs to fourteen days with a 1 GiB budget. Store
   permanent work in `FLOW_KEEP_DIR` or outside the managed workspace.

## Remote clients

Expose only `/google-flow/mcp` and the corresponding protected-resource
metadata route through HTTPS. Set `FLOW_OAUTH_CONFIG_FILE` to the restricted
OAuth 2.1 verifier configuration. The protected route fails closed without it.
The optional [provisioning helper](deploy/provision-oauth.py) targets a
MemoryBridge-compatible Keycloak realm. Review its scope and client settings
before use.

Combine this service with [mcp-gateway](https://github.com/Shermanxwz/mcp-gateway)
for tool discovery or set `CWEB_FLOW_MCP_URL` in
[agent-web](https://github.com/Shermanxwz/agent-web) for workspace integration.

MIT · [License](LICENSE)
