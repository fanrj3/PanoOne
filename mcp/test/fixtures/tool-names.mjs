// Explicit public contract shared by source, stdio, packaged, and desktop checks.
export const EXPECTED_TOOLS = [
  "panoon_area_cancel", "panoon_area_result", "panoon_area_scan", "panoon_area_status",
  "panoon_cancel_job", "panoon_download", "panoon_job_status", "panoon_jobs",
  "panoon_network_status", "panoon_project_create", "panoon_project_import",
  "panoon_project_list", "panoon_project_open", "panoon_project_operations",
  "panoon_project_prepare_download", "panoon_project_process", "panoon_status",
  "panoon_start_worker", "panoon_wait", "panoon_workers",
  "panoon_pause_job", "panoon_resume_job",
  "metadata_catalog", "metadata_inspect", "metadata_validate", "metadata_preview",
  "metadata_process", "metadata_import", "metadata_export",
  "metadata_extension_install", "metadata_extension_list", "metadata_extension_validate",
  "metadata_job_status", "metadata_cancel",
  "metadata_flow_import", "metadata_flow_export", "metadata_workflow_validate", "metadata_desktop_contexts",
  "metadata_desktop_flow_get", "metadata_desktop_flow_apply", "metadata_desktop_request_status",
  "panoon_mapillary_scan", "panoon_scan_status", "panoon_stop_worker",
  "panoone_sources", "panoone_source_describe", "panoone_discover", "panoone_import", "panoone_acquire", "panoone_tasks",
].sort();
