/** Read-only desktop event; never broadcast a Stop result to another window or remote client. */
export const PERSONAL_T3_STOP_CHANNELS = { feedback: 'agent:personal-t3-stop-feedback' } as const
export interface PersonalT3StopFeedback { sessionId: string; message: string; tone: 'success' | 'warning' | 'info' }
