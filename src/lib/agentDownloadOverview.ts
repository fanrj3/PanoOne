export type AgentDownloadGeography = {
  source: 'verified_image_metadata';
  locatedImages: number;
  unlocatedImages: number;
  complete: boolean;
  partialReasons: string[];
  bounds: [number, number, number, number] | null;
  cells: { id: string; latitude: number; longitude: number; images: number; bounds: [number, number, number, number]; label?: string }[];
  resolutionDegrees?: number;
};

export type AgentDownloadOverviewData = {
  generatedAt: number;
  scope: 'known_local_outputs';
  complete: boolean;
  partialReasons: string[];
  refreshPartialReasons?: string[];
  verification?: { checkedAt: number | null; pending: boolean };
  geography?: AgentDownloadGeography;
  totals: { images: number | null; bytes: number | null; projects: number; datasets: number };
  tasks: {
    total: number;
    running: number;
    queued: number;
    paused?: number;
    completed: number;
    failed: number;
    cancelled: number;
    unknown: number;
    source?: 'checkpoint' | 'recorded' | 'mixed';
    updatedAt?: number | null;
  };
  recent: {
    id: string;
    outputDir: string;
    name: string;
    images: number | null;
    bytes: number | null;
    updatedAt: number | null;
    state: string;
  }[];
  sources: { workspacePaths: string[]; historyPaths: string[]; checkedOutputs: number; unavailable: number };
};
