import { memo, type Dispatch, type SetStateAction } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { I18nResource } from "../i18n";
import type { JobConfig } from "../lib/appStorage";
import { formatTemplate } from "../lib/uiFormatters";
import { workspaceImageDir } from "../lib/workspace";

export type DownloadWorkspaceFieldProps = {
  config: JobConfig;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  chooseWorkspaceRoot: () => void;
  resource: Pick<I18nResource, "download">;
};

/**
 * The named workspace behind the save location: one root folder plus a per-run folder name.
 * Choosing a root pins the image directory to `<root>/<name>/images`, so the free-form
 * output field stays available only while no root is selected. Closed by default under the
 * save location, which already shows the folder it leads to.
 */
export const DownloadWorkspaceField = memo(function DownloadWorkspaceField({
  config,
  onSetConfig,
  chooseWorkspaceRoot,
  resource,
}: DownloadWorkspaceFieldProps) {
  const { download } = resource;
  return (
    <Collapsible className="workspace-disclosure">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="details-trigger">
          {download.changeWorkspace} <ChevronDown className="details-chevron" size={15} aria-hidden="true" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="workspace-fields">
        <Field>
          <FieldLabel htmlFor="workspace-root">{download.workspaceRoot}</FieldLabel>
          <div className="workspace-control">
            <Input
              id="workspace-root"
              value={config.workspaceRoot}
              readOnly
              title={config.workspaceRoot}
              placeholder={download.workspaceRootPlaceholder}
            />
            <Button type="button" variant="outline" onClick={chooseWorkspaceRoot}>{download.chooseWorkspaceRoot}</Button>
          </div>
        </Field>
        <Field>
          <FieldLabel htmlFor="workspace-name">{download.workspaceName}</FieldLabel>
          <Input
            id="workspace-name"
            value={config.workspaceName}
            onChange={(event) => {
              const workspaceName = event.target.value;
              onSetConfig((current) => ({
                ...current,
                workspaceName,
                outputDir: current.workspaceRoot ? workspaceImageDir(current.workspaceRoot, workspaceName) : current.outputDir,
              }));
            }}
            placeholder={download.workspaceNamePlaceholder}
          />
          <div className="muted workspace-path-hint">
            {config.workspaceRoot
              ? formatTemplate(download.workspaceHint, { path: workspaceImageDir(config.workspaceRoot, config.workspaceName) })
              : download.workspaceHintEmpty}
          </div>
        </Field>
      </CollapsibleContent>
    </Collapsible>
  );
});
