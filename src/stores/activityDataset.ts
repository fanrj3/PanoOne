export type ActivityDatasetFilter = {
  query: string;
  status: string;
  depthMapStatus: string;
  missingOnly: boolean;
};

export type ActivityDatasetCounts = {
  success: number;
  existing: number;
  failed: number;
  noMetadata: number;
  noStreetview: number;
  missingFiles: number;
  depthSaved: number;
  depthMissing: number;
  depthError: number;
  depthDisabled: number;
};

export type ActivityDatasetBrowserRow = {
  provider: string;
  sourceId: string;
  imageType: string;
  capturedAt: string;
  sequenceId: string;
  metadataPath: string;
  index: number;
  panoid: string;
  status: string;
  stage: string;
  failureStage: string;
  failureCategory: string;
  lat: string;
  lon: string;
  year: string;
  month: string;
  heading: string;
  expectedWidth?: number | null;
  expectedHeight?: number | null;
  actualWidth?: number | null;
  actualHeight?: number | null;
  zoom: string;
  filename: string;
  absolutePath: string;
  exists: boolean;
  fileSize?: number | null;
  depthMapStatus: string;
  depthMapPath: string;
  depthMapExists: boolean;
  error: string;
};

export type ActivityDatasetBrowseResult = {
  manifestPath: string;
  runSummaryPath?: string | null;
  outputDir: string;
  totalRows: number;
  filteredRows: number;
  page: number;
  pageSize: number;
  pageCount: number;
  counts: ActivityDatasetCounts;
  rows: ActivityDatasetBrowserRow[];
};

export type ActivityDatasetState = {
  manifestPath: string;
  filter: ActivityDatasetFilter;
  page: number;
  browser: ActivityDatasetBrowseResult | null;
  busy: boolean;
  error: string;
};

export type ActivityDatasetBrowseContext = {
  manifestPath: string;
  query: string;
};

export const ACTIVITY_DATASET_PAGE_SIZE = 50;
export const ACTIVITY_DATASET_QUERY_DEBOUNCE_MS = 250;

export const defaultActivityDatasetFilter: ActivityDatasetFilter = {
  query: "",
  status: "all",
  depthMapStatus: "all",
  missingOnly: false,
};

export function openActivityDataset(state: ActivityDatasetState, manifestPath: string): ActivityDatasetState {
  return {
    ...state,
    manifestPath,
    filter: { ...defaultActivityDatasetFilter },
    page: 1,
    error: "",
  };
}

export function updateActivityDatasetFilter(
  state: ActivityDatasetState,
  patch: Partial<ActivityDatasetFilter>,
): ActivityDatasetState {
  return {
    ...state,
    filter: { ...state.filter, ...patch },
    page: 1,
  };
}

export function setActivityDatasetPage(state: ActivityDatasetState, page: number): ActivityDatasetState {
  return { ...state, page };
}

export function activityDatasetBrowseContext(state: ActivityDatasetState): ActivityDatasetBrowseContext {
  return { manifestPath: state.manifestPath, query: state.filter.query };
}

export function activityDatasetBrowseDelay(
  previous: ActivityDatasetBrowseContext,
  state: ActivityDatasetState,
): number {
  return previous.manifestPath === state.manifestPath && previous.query !== state.filter.query
    ? ACTIVITY_DATASET_QUERY_DEBOUNCE_MS
    : 0;
}
