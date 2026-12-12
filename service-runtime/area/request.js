// Area job requests (/v1/area). Their region, GSV collection settings and plan
// identity are normalized in panoone.gsv (gsv-collector.js), after the service has
// checked the request's proxy settings.
export {
  AREA_LEGACY_PLANNER_VERSION, AREA_REGION_GEOMETRY_SCHEMA_VERSION, AREA_REGION_PLANNER_VERSION,
  areaJobPlanIdentity, normalizeAreaJobRequest, updateAreaJobRequest,
} from "./gsv-collector.js";
