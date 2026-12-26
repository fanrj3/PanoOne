import type { Locale } from "../i18n";
import { invoke, isTauri } from "./invoke";
import { isWebRuntime } from "./webRuntime";

export const projectRepository = "fanrj3/PanoOne";
const repositoryUrl = `https://github.com/${projectRepository}`;
const documentationUrl = "https://fanrj3.github.io/PanoOne-docs/";
export type ProjectLink = "repository" | "releases" | "documentation";

export async function openProjectLink(target: ProjectLink, language: Locale): Promise<void> {
  const url = {
    repository: repositoryUrl,
    releases: `${repositoryUrl}/releases`,
    documentation: language === "zh" ? documentationUrl : `${documentationUrl}en/`,
  }[target];
  if (isTauri() && !isWebRuntime()) return invoke<void>("open_external_url", { url });
  window.open(url, "_blank", "noopener,noreferrer");
}
