import { useSyncExternalStore } from "react";
import { manualCopyStore } from "../../lib/manualCopy";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

export function ManualCopyDialog({ description, closeLabel }: { description: string; closeLabel: string }) {
  const request = useSyncExternalStore(manualCopyStore.subscribe, manualCopyStore.getSnapshot);
  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => { if (!open) manualCopyStore.close(); }}>
      {request ? (
        <DialogContent className="app-manual-copy" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{request.title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {/* The dialog focuses the text first, and focus selects all of it, ready to copy. */}
          <Textarea
            className="app-manual-copy-text"
            aria-label={request.title}
            readOnly
            value={request.value}
            rows={Math.min(10, Math.max(2, request.value.split("\n").length))}
            onFocus={(event) => event.currentTarget.select()}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => manualCopyStore.close()}>{closeLabel}</Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
