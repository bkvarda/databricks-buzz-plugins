// Agent presets: named starting points for a hosted agent ("New agent from
// preset"), published by an organization for its own environments. A preset
// is a HostedConfig (kind, harness, model, tools, skills, instructions,
// availability, scope) plus a name and description, and the hosted-only
// settings the form doesn't show: the relay's endpoint when the community is a
// Databricks App reached through a tunnel URL, and the requester gate's trust
// rules. Nothing about any organization ships in this plugin: presets are a
// JSON file in the workspace (by default /Workspace/Shared/buzz/agent-presets.json),
// so they reach exactly the people who can read it there.
//
//   { "presets": [ { "id": "team-claude", "name": "Team agent (Claude Code)",
//       "description": "…", "config": { "kind": "sandbox", "harness": "claude", … } } ] }
import type { DatabricksClient } from "@dbx/core/client";
import type { DatabricksService } from "@dbx/core/service";
import { type HostedConfig, normalizeHosted } from "./hosted";

export const PRESETS_PREFERENCE = "agentPresetsPath";
export const DEFAULT_PRESETS_PATH = "/Workspace/Shared/buzz/agent-presets.json";

export type AgentPreset = Readonly<{
  id: string;
  name: string;
  description?: string;
  /** The settings it starts from (normalized like a saved agent's; a profile is never taken from a preset). */
  config: HostedConfig;
}>;

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The presets in a file's JSON: each valid one, the first of each id, at most 50. */
export function normalizePresets(value: unknown): AgentPreset[] {
  const list = (value as { presets?: unknown } | undefined)?.presets;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: AgentPreset[] = [];
  for (const item of list) {
    const preset = item as Partial<{ id: unknown; name: unknown; description: unknown; config: unknown }>;
    if (typeof preset?.id !== "string" || !ID.test(preset.id) || seen.has(preset.id)) continue;
    if (typeof preset.name !== "string" || !preset.name.trim()) continue;
    if (!preset.config || typeof preset.config !== "object") continue;
    seen.add(preset.id);
    // The person's own workspace choice stays theirs.
    const { profile: _profile, ...config } = normalizeHosted(preset.config);
    out.push({
      id: preset.id,
      name: preset.name.trim().slice(0, 80),
      ...(typeof preset.description === "string" && preset.description.trim() && { description: preset.description.trim().slice(0, 300) }),
      config,
    });
    if (out.length >= 50) break;
  }
  return out;
}

/** A new agent's settings from a preset: the preset's, in the workspace the form already has. */
export function fromPreset(preset: AgentPreset, current: Pick<HostedConfig, "profile">): HostedConfig {
  return normalizeHosted({ ...preset.config, ...(current.profile && { profile: current.profile }) });
}

/** Reads the presets file from the workspace; none (not an error) when there's no file. */
export async function loadPresets(client: DatabricksClient, path: string, signal?: AbortSignal): Promise<AgentPreset[]> {
  try {
    const response = await client.get<{ content?: string }>("/api/2.0/workspace/export", { query: { path, format: "AUTO" }, ...(signal && { signal }) });
    if (!response.content) return [];
    const text = new TextDecoder().decode(Uint8Array.from(atob(response.content), (char) => char.charCodeAt(0)));
    return normalizePresets(JSON.parse(text));
  } catch (error) {
    const code = (error as { errorCode?: string; status?: number }).errorCode;
    if (code === "RESOURCE_DOES_NOT_EXIST" || (error as { status?: number }).status === 404) return [];
    throw error;
  }
}

/** Where this person's presets come from: their preference, or the shared default. */
export const presetsPath = (service: Pick<DatabricksService, "preferences">) => service.preferences.get<string>(PRESETS_PREFERENCE) || DEFAULT_PRESETS_PATH;
