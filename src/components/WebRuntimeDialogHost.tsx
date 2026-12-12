import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  closeWebRuntimeDialog,
  getWebRuntimeDialogSnapshot,
  submitWebRuntimeDialog,
  subscribeWebRuntimeDialog,
} from "../lib/webRuntimeDialogStore";

export function WebRuntimeDialogHost() {
  const request = useSyncExternalStore(
    subscribeWebRuntimeDialog,
    getWebRuntimeDialogSnapshot,
    getWebRuntimeDialogSnapshot,
  );
  const [value, setValue] = useState("");

  useEffect(() => {
    setValue(request?.defaultValue ?? "");
  }, [request?.id, request?.defaultValue]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request || request.busy) return;
    void submitWebRuntimeDialog(value);
  }

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => { if (!open) closeWebRuntimeDialog(); }}
    >
      {request ? (
        <DialogContent showCloseButton={false}>
          <form className="grid gap-4" onSubmit={handleSubmit}>
            <DialogHeader>
              <DialogTitle>{request.title}</DialogTitle>
              {request.description ? <DialogDescription>{request.description}</DialogDescription> : null}
            </DialogHeader>
            <Field data-invalid={request.error ? true : undefined}>
              <FieldLabel htmlFor={`web-runtime-input-${request.id}`}>{request.label}</FieldLabel>
              <Input
                key={request.id}
                id={`web-runtime-input-${request.id}`}
                type={request.type ?? "text"}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                autoComplete="off"
                autoFocus
                disabled={request.busy}
                required={request.canCancel === false}
                spellCheck={request.type !== "password"}
                aria-invalid={request.error ? true : undefined}
                aria-describedby={request.error ? `web-runtime-error-${request.id}` : undefined}
              />
              {request.error ? <FieldError id={`web-runtime-error-${request.id}`}>{request.error}</FieldError> : null}
            </Field>
            <DialogFooter>
              {request.canCancel !== false ? (
                <Button type="button" variant="outline" disabled={request.busy} onClick={closeWebRuntimeDialog}>
                  {request.cancelLabel}
                </Button>
              ) : null}
              <Button type="submit" disabled={request.busy || request.canCancel === false && !value.trim()}>
                {request.confirmLabel}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
