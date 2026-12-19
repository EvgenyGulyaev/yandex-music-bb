export interface Track {
  id: string;
  title: string;
  artists: string;
  albumId: string | null;
  coverUrl: string | null;
  durationMs: number;
  previewMs: number | null;
  available: boolean;
}

export interface PlaylistSummary {
  id: string;
  kind: string;
  title: string;
  trackCount: number;
  coverUrl: string | null;
}

export interface StreamInfo {
  url: string;
  preview: boolean;
  expiresAt: number;
  eqUrl?: string;
}

export interface WaveBatch {
  sessionId: string;
  batchId: string | null;
  tracks: Track[];
  terminated?: boolean;
}

export interface AccountInfo {
  hasToken: boolean;
  authenticated: boolean;
  uid: string | null;
  name: string | null;
  error: string | null;
}

export type WaveFeedbackType = "radioStarted" | "trackStarted" | "trackFinished" | "skip";

export interface WaveFeedback {
  sessionId: string;
  type: WaveFeedbackType;
  trackId?: string;
  totalPlayedSeconds?: number;
  batchId?: string | null;
}
