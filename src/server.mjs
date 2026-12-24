#!/usr/bin/env node
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';

import { loadConfig } from './config.mjs';
import { buildProtectedResourceMetadata, createOAuthVerifier, loadOAuthConfig } from './oauth.mjs';
import { LifecycleManager } from './lifecycle.mjs';
import { PlaywrightCloudBrowserBackend } from './backends/playwright-cloud-browser.mjs';
import { OfficialFlowApiBackend } from './backends/official-api.mjs';

export function createBackend(config, lifecycle) {
  if (config.backend === 'official-api') {
    return new OfficialFlowApiBackend(config, lifecycle);
  }
  return new PlaywrightCloudBrowserBackend(config, lifecycle);
}

export const TOOLS = [
  {
    name: 'flow_status',
    description:
      'Check Google Flow MCP backend status, Cloud Browser wake/sleep state, remaining Google Flow account credits (cached when sleeping, live when awake/wake=true), pinned project, and storage lifecycle report. By default wake=false preserves 0 MB sleep; pass wake=true to wake Cloud Chrome and read live credits and tab state.',
    inputSchema: {
      type: 'object',
      properties: {
        wake: {
          type: 'boolean',
          default: false,
          description: 'If true, wake Cloud Chrome and inspect the active Google Flow tab and live account credits.',
        },
        include_credits: {
          type: 'boolean',
          default: true,
          description: 'When awake, also inspect Account details dialog to refresh remaining Google Flow credits and reset time.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_projects',
    description:
      'List Google Flow projects or switch the pinned Flow tab to a specific project by name, project ID, or URL.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'open'],
          default: 'list',
          description: 'List available projects or open a specific project.',
        },
        project: {
          type: 'string',
          description: 'Target project name substring, project UUID, or full https://flow.google.com/project/... URL (required when action="open").',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_list_media',
    description:
      'List generated images, videos, or uploaded reference assets currently visible in the active Google Flow project.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          enum: ['all', 'images', 'videos', 'uploads'],
          default: 'all',
          description: 'Filter media tab in the left navigation rail.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          default: 24,
          description: 'Maximum number of tiles to return.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_upload_media',
    description:
      'Upload a local image/video file from the host into the active Google Flow project (and optionally attach it to the Flow Agent prompt box).',
    inputSchema: {
      type: 'object',
      properties: {
        local_path: {
          type: 'string',
          description: 'Absolute local file path on the host to upload.',
        },
        attach_to_prompt: {
          type: 'boolean',
          default: false,
          description: 'Whether to immediately attach the uploaded asset to the right-side Flow Agent prompt box.',
        },
      },
      required: ['local_path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'flow_image_settings',
    description:
      'Read or deterministically configure Google Flow project image defaults (model: Nano Banana 3 / Nano Banana Pro / Nano Banana 2.1 / Nano Banana 2 Lite; aspect ratio: 1:1, 4:3, 3:4, 16:9, 9:16; output count: 1–4; resolution: 1K/2K; thinking level: low/medium/high/deep). Pass no arguments to read current settings without modifying anything.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Target image model name (e.g. "Nano Banana 3", "Nano Banana Pro", "Nano Banana 2.1", "Nano Banana 2 Lite").',
        },
        aspect_ratio: {
          type: 'string',
          description: 'Target aspect ratio (e.g. "1:1", "4:3", "3:4", "16:9", "9:16").',
        },
        output_count: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Batch output count per generation (1 to 4).',
        },
        resolution: {
          type: 'string',
          enum: ['1K', '2K'],
          description: 'Target generation resolution (1K or 2K).',
        },
        thinking_level: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'deep'],
          description: 'Reasoning/thinking effort level for Nano Banana models.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_generate_image',
    description:
      'PRIMARY image generation tool: switches Google Flow to Direct Composer Mode (Flow Agent OFF, bypassing Flow’s built-in AI middleman), configures exact Image parameters (model, aspect ratio, count x1-x4, resolution 1K/2K, thinking level), checks live credit cost guardrail (pauses if >0 credits unless allow_paid_credits=true), optionally uploads/attaches 1-3 reference images, generates directly with Nano Banana, and returns the new rendered media tiles + refreshed account credits.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Exact visual image prompt crafted by Codex Web AI (no Flow Agent middleman).',
        },
        upload_local_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional host file paths of product/reference images to upload and attach (recommended <= 3).',
        },
        attach_asset_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Existing project media IDs or unique titles from flow_list_media. Use IDs when two files share a title.',
        },
        model: {
          type: 'string',
          description: 'Optional model override ("Nano Banana 3", "Nano Banana Pro", "Nano Banana 2.1", "Nano Banana 2 Lite"). Defaults to currently synced project setting.',
        },
        aspect_ratio: {
          type: 'string',
          description: 'Optional aspect ratio override ("1:1", "4:3", "3:4", "16:9", "9:16", "4:5", "3:2", etc.).',
        },
        output_count: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Optional batch output count override (1 to 4).',
        },
        resolution: {
          type: 'string',
          enum: ['1K', '2K'],
          description: 'Optional resolution override (1K or 2K, supported on Nano Banana 3).',
        },
        thinking_level: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Optional thinking level override (low/medium/high, supported on Nano Banana 3).',
        },
        allow_paid_credits: {
          type: 'boolean',
          default: false,
          description: 'Guardrail: keep false by default so >0 credit generations pause for user confirmation; set true only when user explicitly approves paid credits.',
        },
        wait_for_completion: {
          type: 'boolean',
          default: true,
          description: 'Wait until rendered image tile(s) finish and settle.',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 15000,
          maximum: 300000,
          default: 120000,
          description: 'Maximum wait time in milliseconds when wait_for_completion=true.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'flow_generate_video',
    description:
      'PRIMARY video generation tool: switches Google Flow to Direct Composer Video Mode (Flow Agent OFF), configures video sub-mode (ingredients/frames), model (e.g. Omni 1.2 Flash / Veo), aspect ratio (16:9 or 9:16), resolution (360p/720p/1080p), and count (x1-x4), checks live credit cost guardrail (pauses if >0 credits unless allow_paid_credits=true), uploads/attaches reference images or keyframes (no silent fallback), renders the video, and returns the new video tile + refreshed account credits.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Exact video motion, camera movement, and product action prompt.',
        },
        video_mode: {
          type: 'string',
          enum: ['ingredients', 'frames'],
          default: 'ingredients',
          description: 'Flow video mode: ingredients (素材, reference assets) or frames (帧, start/end keyframes).',
        },
        upload_local_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional host file paths of product images/keyframes to upload and attach.',
        },
        attach_asset_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional existing Flow project asset titles (from flow_list_media) to attach.',
        },
        model: {
          type: 'string',
          description: 'Optional video model override (e.g. "Omni 1.2 Flash", "Veo"). Defaults to current Flow video model.',
        },
        aspect_ratio: {
          type: 'string',
          enum: ['16:9', '9:16'],
          default: '16:9',
          description: 'Video aspect ratio (16:9 landscape or 9:16 vertical).',
        },
        resolution: {
          type: 'string',
          enum: ['360p', '720p', '1080p'],
          default: '720p',
          description: 'Video output resolution.',
        },
        output_count: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: 1,
          description: 'Number of video clips to generate (1 to 4).',
        },
        allow_paid_credits: {
          type: 'boolean',
          default: false,
          description: 'Guardrail: keep false by default so >0 credit video generations pause and report exact credit cost; set true only after user approval.',
        },
        wait_for_completion: {
          type: 'boolean',
          default: true,
          description: 'Wait for video rendering to finish (default true).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 30000,
          maximum: 480000,
          default: 240000,
          description: 'Max wait time in ms for video rendering (default 240000ms = 4 min).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'flow_manage_asset',
    description:
      'Manage a media card inside the active Google Flow project using native official card menu actions: rename (clean SKU naming for @ references), favorite (star keepers), trash (move defective outputs to Trash), or reuse_prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['rename', 'favorite', 'trash', 'reuse_prompt'],
          description: 'Native card action to perform.',
        },
        index: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: '0-based tile index from flow_list_media (ignored if match is provided).',
        },
        match: {
          type: 'string',
          description: 'Optional case-insensitive substring matching a tile title.',
        },
        new_name: {
          type: 'string',
          description: 'New asset name (required when action="rename").',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'flow_mask_edit',
    description:
      'AUTONOMOUS AI-driven Google Flow Mask Magic local segmentation edit (zero user clicking required!): loads a host or Flow project image into Google Flow’s official Mask Magic tool, uses AI-supplied normalized coordinates (0.0–1.0) in SMART segmentation mode or BRUSH mode to lock the unmasked product silhouette 100% distortion-free while editing ONLY the selected background/region with Nano Banana Pro/2, exports the edited image straight to /var/lib/google-flow-mcp/workspace/outputs/, and returns cleanly to the project.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Local edit command to enter in Mask Magic ("ENTER COMMAND..."), e.g. "Replace the selected background with a warm light-oak office desk and corkboard". Optional only when dry_run_mask_only=true.',
        },
        local_path: {
          type: 'string',
          description: 'Optional absolute local host path of the source image to upload and edit in Mask Magic.',
        },
        match: {
          type: 'string',
          description: 'Optional case-insensitive title substring to pick an existing image from the active Flow project gallery (ignored if local_path is provided).',
        },
        index: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: '0-based image index in the Flow gallery when neither local_path nor match is set.',
        },
        selection_mode: {
          type: 'string',
          enum: ['smart', 'brush'],
          default: 'smart',
          description: 'Use "smart" for pixel-accurate SAM object click segmentation (best for selecting distinct foreground objects/elements), or "brush" with brush_boxes/brush_strokes (best for uniform/blank backgrounds or custom areas).',
        },
        mask_points: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
            },
            required: ['x', 'y'],
          },
          description: 'Normalized (0.0–1.0) click coordinates on the image canvas for SMART object segmentation.',
        },
        brush_boxes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x1: { type: 'number', minimum: 0, maximum: 1 },
              y1: { type: 'number', minimum: 0, maximum: 1 },
              x2: { type: 'number', minimum: 0, maximum: 1 },
              y2: { type: 'number', minimum: 0, maximum: 1 },
            },
            required: ['x1', 'y1', 'x2', 'y2'],
          },
          description: 'Normalized rectangular regions (0.0–1.0) to paint when selection_mode="brush".',
        },
        brush_strokes: {
          type: 'array',
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', minimum: 0, maximum: 1 },
                y: { type: 'number', minimum: 0, maximum: 1 },
              },
              required: ['x', 'y'],
            },
          },
          description: 'Optional list of normalized polyline strokes when selection_mode="brush".',
        },
        brush_size: {
          type: 'integer',
          minimum: 4,
          maximum: 100,
          description: 'Optional Mask Magic BRUSH slider size (4–100; defaults to 70 for brush_boxes and 36 for brush_strokes).',
        },
        engine: {
          type: 'string',
          enum: ['NANO BANANA PRO', 'NANO BANANA 2'],
          default: 'NANO BANANA PRO',
          description: 'AI Engine inside Mask Magic.',
        },
        allow_paid_credits: {
          type: 'boolean',
          default: false,
          description: 'Guardrail: keep false by default so Mask Magic pauses after creating maskPreviewPath before clicking GO (official UI warns tool may use credits); set true once user approves potential credit spend.',
        },
        dry_run_mask_only: {
          type: 'boolean',
          default: false,
          description: 'If true, only apply the mask and return a maskPreviewPath screenshot (0 credits, no GO click) so the AI can visually verify mask accuracy before editing.',
        },
        dest_dir: {
          type: 'string',
          description: 'Optional absolute destination directory for the exported image (defaults to /var/lib/google-flow-mcp/workspace/outputs).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 20000,
          maximum: 240000,
          default: 120000,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'flow_open_tool',
    description:
      'Launch an official zero-credit built-in Google Flow tool inside Cloud Chrome (e.g. "Mask Magic" for selective segmentation edits that lock the product silhouette while replacing background/regions, "Mockup", "Shot Explorer", "Whisk", "Image Editor", "Grid Architect"), or pass tool="project" to return cleanly to the pinned project grid.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          default: 'Mask Magic',
          description: 'Official Flow tool name ("Mask Magic", "Mockup", "Shot Explorer", "Whisk", "Image Editor", "Grid Architect") or "project" to return to the project gallery.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_agent_send',
    description:
      'Send a creative instruction to Google Flow’s official built-in right-side Agent (consuming the owner’s Flow subscription credits), optionally uploading/attaching reference images and waiting for completion.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Creative instruction or refined prompt to send to the Google Flow built-in Agent.',
        },
        upload_local_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional absolute host paths of product/reference images to upload into the project and attach to this prompt.',
        },
        attach_asset_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional existing Flow project asset titles (from flow_list_media) to attach to this prompt.',
        },
        wait_for_completion: {
          type: 'boolean',
          default: true,
          description: 'Whether to wait until the Flow Agent finishes replying and rendering new media.',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 15000,
          maximum: 300000,
          default: 120000,
          description: 'Maximum wait time in milliseconds when wait_for_completion=true.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'flow_agent_history',
    description:
      'Read the active right-side Google Flow Agent session title, generation status, and recent conversation messages.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          default: 20,
          description: 'Maximum number of recent message blocks to return.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_download_media',
    description:
      'Download a generated image or video from the active Google Flow project into the Codex Web Flow workspace outputs directory and automatically clean any duplicate copy in Cloud Chrome Downloads. Returns path, file_url, preview_url (/api/flow/outputs/<filename>), and download_url (?download=1); pass preview_url (or file_url/path) inside companion_post_reply media[].url to render inline preview and download cards. Includes a paid-upscale guardrail: defaults to free original resolution (e.g. 2K original) and blocks paid 4K/8K upscaled exports unless allow_paid_upscale=true is explicitly confirmed by the user.',
    inputSchema: {
      type: 'object',
      properties: {
        media_id: {
          type: 'string',
          description: 'Stable mediaId from flow_list_media. Takes precedence over match and index, including same-name versions.',
        },
        index: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: '0-based tile index from flow_list_media (0 = newest/top-left tile). Ignored if match is set.',
        },
        match: {
          type: 'string',
          description: 'Optional exact mediaId or unique case-insensitive substring of a title from flow_list_media.',
        },
        resolution: {
          type: 'string',
          enum: ['original', '8k', '4k', '2k', '1k'],
          default: 'original',
          description: 'Preferred resolution if Flow presents a download submenu (original avoids paid upscales).',
        },
        allow_paid_upscale: {
          type: 'boolean',
          default: false,
          description: 'Must be set to true only after explicit user confirmation to select a paid/upscaled 4K/8K export option.',
        },
        dest_dir: {
          type: 'string',
          description: 'Optional absolute destination directory (defaults to /var/lib/google-flow-mcp/workspace/outputs).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'flow_audit_ui',
    description:
      'Run a strictly read-only, zero-credit live UI calibration audit against Google Flow: reads account credits, active Image models (including Leaving deprecation tags), image defaults, download resolution tiers, and navigation links so UI drift can be detected cleanly.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'flow_cleanup',
    description:
      'Run full-lifecycle autonomous cleanup (zero-wake, never wakes Chrome) across expired staging uploads, Flow-tracked browser downloads, workspace TTL/quota LRU (preserving AGENTS.md and keep/), and runs log compaction.',
    inputSchema: {
      type: 'object',
      properties: {
        dry_run: {
          type: 'boolean',
          default: false,
          description: 'Preview reclaimable files without deleting them.',
        },
        scope: {
          type: 'string',
          enum: ['all', 'staging', 'downloads', 'workspace', 'logs'],
          default: 'all',
          description: 'Lifecycle scope to clean.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'flow_sleep',
    description:
      'Immediately put persistent Cloud Chrome into 0 MB idle sleep after finishing Flow work (it will auto-wake transparently next time a Flow tool is called).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

export function createMcpServer({ config, lifecycle, backend }) {
  const server = new Server(
    { name: 'google-flow-mcp', version: '1.1.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Google Flow MCP drives the owner’s persistent Cloud Chrome session on https://flow.google.com/ (0 MB idle auto-sleep, auto-wake on demand) via a pluggable backend ready for future official Flow API/CLI integration. Supports live account credits tracking, deterministic Nano Banana image defaults, paid 4K/8K download guardrails, and zero-credit UI calibration audits. Always obey human takeover prompts on login/2FA/CAPTCHA; never attempt verification bypass.',
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments || {};
    let result;
    try {
      switch (name) {
        case 'flow_status':
          result = await backend.getStatus({
            wake: Boolean(args.wake),
            includeCredits: args.include_credits !== false,
          });
          break;
        case 'flow_projects':
          result = await backend.listOrOpenProjects({ action: args.action || 'list', project: args.project || '' });
          break;
        case 'flow_list_media':
          result = await backend.listMedia({ filter: args.filter || 'all', limit: args.limit ?? 24 });
          break;
        case 'flow_upload_media':
          result = await backend.uploadMedia({
            localPath: args.local_path,
            attachToPrompt: Boolean(args.attach_to_prompt),
          });
          break;
        case 'flow_image_settings':
          result = await backend.configureImageSettings({
            model: args.model || '',
            aspectRatio: args.aspect_ratio || '',
            outputCount: args.output_count ?? 0,
            resolution: args.resolution || '',
            thinkingLevel: args.thinking_level || '',
          });
          break;
        case 'flow_generate_image':
          result = await backend.generateImage({
            prompt: args.prompt,
            uploadLocalPaths: args.upload_local_paths || [],
            attachAssetNames: args.attach_asset_names || [],
            model: args.model || '',
            aspectRatio: args.aspect_ratio || '',
            outputCount: args.output_count ?? 0,
            resolution: args.resolution || '',
            thinkingLevel: args.thinking_level || '',
            allowPaidCredits: Boolean(args.allow_paid_credits),
            waitForCompletion: args.wait_for_completion !== false,
            timeoutMs: args.timeout_ms ?? config.defaultWaitTimeoutMs,
          });
          break;
        case 'flow_generate_video':
          result = await backend.generateVideo({
            prompt: args.prompt,
            videoMode: args.video_mode || 'ingredients',
            uploadLocalPaths: args.upload_local_paths || [],
            attachAssetNames: args.attach_asset_names || [],
            model: args.model || '',
            aspectRatio: args.aspect_ratio || '16:9',
            resolution: args.resolution || '720p',
            outputCount: args.output_count ?? 1,
            allowPaidCredits: Boolean(args.allow_paid_credits),
            waitForCompletion: args.wait_for_completion !== false,
            timeoutMs: args.timeout_ms ?? 240_000,
          });
          break;
        case 'flow_manage_asset':
          result = await backend.manageAsset({
            action: args.action,
            index: args.index ?? 0,
            match: args.match || '',
            newName: args.new_name || '',
          });
          break;
        case 'flow_mask_edit':
          result = await backend.runMaskMagicEdit({
            prompt: args.prompt || '',
            localPath: args.local_path || '',
            match: args.match || '',
            index: args.index ?? 0,
            selectionMode: args.selection_mode || 'smart',
            maskPoints: args.mask_points || [],
            brushStrokes: args.brush_strokes || [],
            brushBoxes: args.brush_boxes || [],
            brushSize: args.brush_size ?? 0,
            engine: args.engine || 'NANO BANANA PRO',
            allowPaidCredits: Boolean(args.allow_paid_credits),
            dryRunMaskOnly: Boolean(args.dry_run_mask_only),
            destDir: args.dest_dir || '',
            timeoutMs: args.timeout_ms ?? config.defaultWaitTimeoutMs,
          });
          break;
        case 'flow_open_tool':
          result = await backend.openBuiltInTool({ tool: args.tool || 'Mask Magic' });
          break;
        case 'flow_agent_send':
          result = await backend.sendAgentPrompt({
            prompt: args.prompt,
            uploadLocalPaths: args.upload_local_paths || [],
            attachAssetNames: args.attach_asset_names || [],
            waitForCompletion: args.wait_for_completion !== false,
            timeoutMs: args.timeout_ms ?? config.defaultWaitTimeoutMs,
          });
          break;
        case 'flow_agent_history':
          result = await backend.getConversation({ limit: args.limit ?? 20 });
          break;
        case 'flow_download_media':
          result = await backend.downloadMedia({
            mediaId: args.media_id || '',
            index: args.index ?? 0,
            match: args.match || '',
            resolution: args.resolution || 'original',
            allowPaidUpscale: Boolean(args.allow_paid_upscale),
            destDir: args.dest_dir || '',
          });
          break;
        case 'flow_audit_ui':
          result = await backend.auditUi();
          break;
        case 'flow_cleanup':
          result = lifecycle.runCleanup({
            dryRun: Boolean(args.dry_run),
            scope: args.scope || 'all',
          });
          break;
        case 'flow_sleep':
          result = await backend.sleep();
          break;
        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
      }
    } catch (err) {
      if (err instanceof McpError) throw err;
      result = {
        ok: false,
        error: 'TOOL_EXECUTION_ERROR',
        tool: name,
        message: err?.message || String(err),
      };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      isError: result?.ok === false && !result?.needsHumanTakeover,
    };
  });

  return server;
}

export function createHttpServer({ config, lifecycle, backend, oauthConfig = null, fetchImpl = fetch }) {
  const resolvedOAuth = oauthConfig || loadOAuthConfig(config.oauthConfigFile);
  const verifyBearer = resolvedOAuth ? createOAuthVerifier(resolvedOAuth, { fetchImpl }) : null;

  async function handleMcpPost(req, res) {
    if (req.method === 'GET' || req.method === 'DELETE') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Stateless Streamable HTTP MCP accepts POST' }, id: null }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    let body = '';
    for await (const chunk of req) body += chunk;
    let parsedBody;
    try {
      parsedBody = body ? JSON.parse(body) : undefined;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Invalid JSON' }, id: null }));
      return;
    }

    const mcpServer = createMcpServer({ config, lifecycle, backend });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: err?.message || 'Internal error' }, id: null }));
      }
    }
  }

  async function readJsonBody(req, maxBytes = 65_536) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
      }
      chunks.push(buf);
    }
    if (total === 0) return { ok: true, data: {} };
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return { ok: true, data: parsed && typeof parsed === 'object' ? parsed : {} };
    } catch {
      return { ok: false, status: 400, error: 'INVALID_JSON' };
    }
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/healthz' && req.method === 'GET') {
      const state = lifecycle.loadState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'google-flow-mcp',
          version: '1.1.0',
          backend: backend.id,
          oauthEnabled: Boolean(resolvedOAuth),
          publicUrl: resolvedOAuth?.public_url || null,
          capabilities: backend.capabilities,
          accountCredits: state.accountCredits || null,
          storage: lifecycle.getStorageReport(),
        })
      );
      return;
    }

    // Strictly zero-wake / zero-CDP cached status endpoint for UI monitors (never resets browser sleep timer).
    if (url.pathname === '/status' && req.method === 'GET') {
      try {
        const snapshot = await backend.getCachedStatusSnapshot();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ...snapshot,
          oauthEnabled: Boolean(resolvedOAuth),
          publicUrl: resolvedOAuth?.public_url || null,
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Status read failed' }));
      }
      return;
    }

    // Explicit live credits refresh (wakes Cloud Chrome if asleep, reads Account details, disconnects CDP).
    if (url.pathname === '/credits/refresh' && req.method === 'POST') {
      try {
        const refreshed = await backend.getStatus({ wake: true, includeCredits: true });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(refreshed));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Credits refresh failed' }));
      }
      return;
    }

    // Focus or navigate Cloud Chrome straight to the pinned Google Flow project.
    if (url.pathname === '/open' && req.method === 'POST') {
      try {
        const opened = await backend.openPinnedProject();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(opened));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Open Flow project failed' }));
      }
      return;
    }

    // Apply real Flow settings (optional project switch + model/aspectRatio/outputCount/resolution/thinkingLevel) directly into Google Flow.
    if (url.pathname === '/settings' && req.method === 'POST') {
      const readRes = await readJsonBody(req, 65_536);
      if (!readRes.ok) {
        res.writeHead(readRes.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: readRes.error }));
        return;
      }
      const parsed = readRes.data;
      try {
        let projectResult = null;
        if (parsed.project && String(parsed.project).trim()) {
          projectResult = await backend.listOrOpenProjects({ action: 'open', project: String(parsed.project).trim() });
        }
        const hasImageArgs = Boolean(
          parsed.model || parsed.aspectRatio || parsed.outputCount || parsed.resolution || parsed.thinkingLevel
        );
        let settingsResult = null;
        if (hasImageArgs || !projectResult) {
          settingsResult = await backend.configureImageSettings({
            model: parsed.model || '',
            aspectRatio: parsed.aspectRatio || '',
            outputCount: Number(parsed.outputCount) || 0,
            resolution: parsed.resolution || '',
            thinkingLevel: parsed.thinkingLevel || '',
          });
        }
        const status = await backend.getCachedStatusSnapshot();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ...status,
          ok: (projectResult ? projectResult.ok !== false : true) && (settingsResult ? settingsResult.ok !== false : true),
          projectResult,
          settingsResult,
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Apply Flow settings failed' }));
      }
      return;
    }

    // Sync/list projects from Flow Home (or switch project) and return updated cached status.
    if (url.pathname === '/projects/sync' && req.method === 'POST') {
      const readRes = await readJsonBody(req, 65_536);
      if (!readRes.ok) {
        res.writeHead(readRes.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: readRes.error }));
        return;
      }
      const parsed = readRes.data;
      try {
        const proj = await backend.listOrOpenProjects({
          action: parsed.project ? 'open' : 'list',
          project: String(parsed.project || '').trim(),
        });
        const status = await backend.getCachedStatusSnapshot();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ...status, ok: proj?.ok !== false, projectResult: proj }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Project sync failed' }));
      }
      return;
    }

    // RFC 9728 OAuth 2.1 Protected Resource Metadata for public HTTPS MCP URL.
    if (url.pathname === '/.well-known/oauth-protected-resource/google-flow/mcp' && req.method === 'GET') {
      if (!resolvedOAuth) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'OAUTH_NOT_CONFIGURED' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
      res.end(JSON.stringify(buildProtectedResourceMetadata(resolvedOAuth)));
      return;
    }

    // Public OAuth-protected MCP endpoint (proxied via nginx at https://api.example.com/google-flow/mcp).
    if (url.pathname === '/google-flow/mcp') {
      if (!resolvedOAuth || !verifyBearer) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'OAUTH_NOT_CONFIGURED' }));
        return;
      }
      const authHeader = String(req.headers.authorization || '').trim();
      const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() || '';
      const valid = bearer ? await verifyBearer(bearer) : false;
      if (!valid) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer realm="google-flow-mcp", resource_metadata="${resolvedOAuth.metadata_url}", scope="${resolvedOAuth.required_scope || 'google_flow'}"`,
        });
        res.end(JSON.stringify({ error: 'unauthorized', error_description: 'Valid OAuth 2.1 Bearer token required' }));
        return;
      }
      await handleMcpPost(req, res);
      return;
    }

    // Local loopback MCP endpoint (127.0.0.1 only).
    if (url.pathname === '/mcp') {
      await handleMcpPost(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig(process.env);
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) {
    throw new Error('Keep the local MCP and maintenance endpoints on loopback. Proxy only the OAuth route.');
  }
  const lifecycle = new LifecycleManager(config);
  const backend = createBackend(config, lifecycle);
  lifecycle.startPeriodicMaintenance();

  const server = createHttpServer({ config, lifecycle, backend });
  server.listen(config.port, config.host, () => {
    console.log(`[google-flow-mcp] listening on http://${config.host}:${config.port}/mcp (backend=${backend.id})`);
  });

  const shutdown = () => {
    lifecycle.stopPeriodicMaintenance();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
