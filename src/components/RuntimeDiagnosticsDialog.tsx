import { getI18nResource, readStoredLocale } from "../i18n";
import { RuntimeDiagnosticsPanel } from "./RuntimeDiagnosticsPanel";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { ScrollArea } from "./ui/scroll-area";
import { Button } from "./ui/button";
import { X } from "lucide-react";

export function RuntimeDiagnosticsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const resources = getI18nResource(readStoredLocale());
  const labels = resources.runtimeDiagnostics;
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="runtime-diagnostics-dialog" showCloseButton={false}>
      <DialogHeader className="runtime-diagnostics-dialog-header">
        <DialogTitle>{labels.title}</DialogTitle>
        <DialogDescription>{labels.privacy}</DialogDescription>
      </DialogHeader>
      <ScrollArea className="runtime-diagnostics-scroll"><RuntimeDiagnosticsPanel settings embedded /></ScrollArea>
      <DialogClose asChild><Button variant="ghost" size="icon-sm" className="absolute top-2 right-2" aria-label={resources.common.close}><X aria-hidden="true" /></Button></DialogClose>
    </DialogContent>
  </Dialog>;
}
