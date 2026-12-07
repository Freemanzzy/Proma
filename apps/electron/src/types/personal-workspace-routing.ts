export interface RoutingWorkspace { id: string; slug: string; name: string; externalAccess?: string; projectRootPath?: string }
export interface RoutingEntry { slug: string; name: string; description?: string; aliases?: string[] }
export interface WorkspaceRoutingSettings {
  enabled: boolean
  workspaces: Record<string, { description: string; aliases?: string[] }>
}
export interface NewWorkspaceProposal { name: string; description: string }
export interface CreatedRoutingWorkspace { id: string; slug: string; name: string }
export interface WorkspaceMoveRequest { workspace?: string; newWorkspace?: NewWorkspaceProposal; reason: string }
export type WorkspaceMoveSuggestion = { reason: string; status: 'pending' | 'dismissed' | 'accepted' } & (
  | { workspace: string; newWorkspace?: never; createdWorkspace?: never }
  | { workspace?: never; newWorkspace: NewWorkspaceProposal; createdWorkspace?: CreatedRoutingWorkspace }
)
export type WorkspaceMoveBanner = WorkspaceMoveSuggestion & { sessionId: string; targetWorkspaceId?: string; targetWorkspaceName: string }
export interface RoutingState { version: 1; workspaceId: string; directory: RoutingEntry[]; instructions?: string; suggestion?: WorkspaceMoveSuggestion }

export const PERSONAL_ROUTING_CHANNELS = {
  get: 'agent:personal-workspace-move-get',
  dismiss: 'agent:personal-workspace-move-dismiss',
  create: 'agent:personal-workspace-move-create',
  changed: 'agent:personal-workspace-move-changed',
} as const
